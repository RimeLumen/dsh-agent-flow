/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
// /task 路由（Task 5）：TaskManager 的 HTTP 面——GET /task?sessionId= 取任务快照，
// POST /task/pause|resume|block|complete|clear 走显式动作（body 带 expectedRevision
// 做 CAS、block 带 detail）。
// 与 /plan 的关系：/plan 只描述「本轮画布工作区」（awaiting/confirmed/...），任务
// 相位/轮次/阻塞的唯一真源在 TaskManager（Task 3 状态水源移交）——本路由是它的出口。
// tasks 通路：registry.tasks（index.js 装配后由 RunRegistry 持有，Task 4/design §5）；
// 缺省 null 时 GET 降级为 { task: null }、POST 降级 503（与 routes/plan.js 的
// planUnavailable 同构的双轨安全）。
import { ERROR_CODES, FlowError } from '../errors.js'
import { SelectionError } from '../selection.js'
import { queryParam, readString, writeError, writeJson } from './http.js'

/** 显式动作白名单（五值，单一常量源——Task 8 flow_task 工具面同源复用）。 */
export const TASK_ACTIONS = Object.freeze(['pause', 'resume', 'block', 'complete', 'clear'])

export function taskRoutes(deps) {
  const { registry } = deps
  // tasks 通路（Task 5 裁决）：registry.tasks 优先（index.js 装配形态，runs 路由
  // 同样只拿 registry，tasks 随它直达），其次显式注入的 deps.tasks（测试/直配路径）。
  const tasks = registry?.tasks && typeof registry.tasks.get === 'function'
    ? registry.tasks
    : (deps.tasks && typeof deps.tasks.get === 'function' ? deps.tasks : null)

  const taskUnavailable = (res) => writeError(res, 503, new FlowError(ERROR_CODES.INTERNAL, '任务服务不可用', { kind: 'internal', source: 'task' }))

  return [
    {
      method: 'GET',
      pattern: '/task',
      handler: async ({ res, url }) => {
        // 空 sessionId 直接透传（keyOf('') 在 plan/task 两侧同走无会话条目——
        // Task 3 疑虑③的口径：路由层不做 global 重映射，语义不在本任务改）。
        const sessionId = queryParam(url, 'sessionId') ?? ''
        // tasks 缺失（旧装配降级轨）不报错刷屏：回 { task: null }，客户端按「无任务」渲染。
        const task = tasks ? tasks.get(sessionId) : null
        writeJson(res, 200, { task: task ?? null })
      },
    },
    {
      method: 'POST',
      pattern: '/task/:action',
      handler: async ({ res, params, body }) => {
        const action = params.action
        if (!TASK_ACTIONS.includes(action)) {
          writeError(res, 400, new SelectionError('validation', `未知任务动作 ${action}（可用：${TASK_ACTIONS.join(' / ')}）`))
          return
        }
        if (!tasks) {
          taskUnavailable(res)
          return
        }
        const sessionId = readString(body, 'sessionId')
        if (sessionId === '') {
          writeError(res, 400, new SelectionError('validation', 'sessionId 不能为空'))
          return
        }
        // CAS：缺省不带（迁移期 last-write-wins 兼容，Task 1 brief 口径）；
        // 带值即严格比较，TaskManager 冲突时回传当前 revision 供调用方重试。
        // 显式判型（Task 5.5 评审必修）：旧写法 Number.isFinite(Number(raw)) 会把
        // null/''/true 这类「明确表达不带 CAS」的输入 coerce 成 0/1——客户端以
        // expectedRevision: null 表意时会在 revision>0 的任务上收到伪 REVISION_CONFLICT。
        // 口径：仅 number/非空 string 参与 CAS，其余（null/''/boolean/对象/缺省）
        // 一律 undefined = 不带 CAS，保持宽松路径（mutateTask 只比对 !==undefined）。
        const raw = body?.expectedRevision
        const expectedRevision = (typeof raw === 'number' || typeof raw === 'string') && String(raw).trim() !== '' && Number.isFinite(Number(raw))
          ? Number(raw)
          : undefined
        let result
        if (action === 'pause' || action === 'resume' || action === 'complete' || action === 'clear') {
          result = await tasks[action](sessionId, expectedRevision)
        } else {
          // block：detail 必带（design §4 硬规则「不允许无因阻塞」）——空 detail 由
          // TaskManager 拒（BLOCK_REASON_REQUIRED），路由不预放行；kind 缺省
          // 'user-stop'（画布人工停止，Task 1 case6 同口径）。
          const kind = readString(body, 'kind') || 'user-stop'
          result = await tasks.block(sessionId, { kind, detail: readString(body, 'detail') }, expectedRevision)
        }
        // 业务拒绝（PHASE_CONFLICT / REVISION_CONFLICT / BLOCK_REASON_REQUIRED /
        // NO_TASK / PLAN_NOT_CONFIRMED / RUN_NOT_SUCCEEDED）按 brief 契约原样回传：
        // { ok:false, error, revision? }——客户端据此提示并可用 revision 重试（CAS），
        // HTTP 层 200（这不是传输错误，是任务状态机的合法答复）。
        writeJson(res, 200, result)
      },
    },
  ]
}
