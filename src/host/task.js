/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
// 任务管理（任务管理重构 Task 1：骨架 + 生命周期验证）——插件的「任务唯一 owner」。
// 借鉴宿主 ctx.goals 的设计与写法：revision 单调节流器（CAS 乐观锁）、phase 阶段机、
// 轮次上限、阻塞升级、会话日志留痕（history 滑动窗口）。任务持久化于
// store.state.tasks（每会话一条），重启后 reloadFromStore 降级。
// 设计依据 docs/plans/2026-12-08-task-management-design.md；plan.js / scheduler.js /
// 路由 / 工具的接线在后续任务，本文件只交付状态机本身（自足、可测）。
import { clonePlain } from './flow/model.js'

/** phase 取值（逐字对齐 brief：armed|active|paused|blocked|complete|disarmed）。 */
export const TASK_PHASES = Object.freeze(['armed', 'active', 'paused', 'blocked', 'complete', 'disarmed'])

/** activation 取值：重启降级标记（照搬 goals）。 */
export const TASK_ACTIVATIONS = Object.freeze(['armed', 'disarmed'])

/** maxRounds 默认 50（design §11 关键决策）——仅 import/直连兜底；运行真源 = DEFAULT_PREFS.taskMaxRounds（store.js 声明，plan.js taskMaxRounds() 经 clampPref 钳 [1,500] 读取；PUT /prefs 未接线 taskMaxRounds，运行期不可配——见 task-9-report §十债清单）。 */
export const DEFAULT_MAX_ROUNDS = 50

/** 自动阻塞阈值 5 轮（用户定，宿主原为 3；design §11）。 */
export const AUTO_BLOCK_ROUNDS = 5

/** history 滑动窗口 20 条（design §11：每次 mutate 追加后立即滑窗）。 */
export const HISTORY_WINDOW = 20

/** nodeStatus 摘要的有界上限：单条 history 最多记这么多个节点（防单轮爆炸写入）。 */
export const NODE_STATUS_MAX_ENTRIES = 100

/** nodeId/status 单值限长（超长截断，保护持久化文件体积）。 */
export const NODE_STATUS_VALUE_MAX = 64

/**
 * block 的 kind/detail 有界上限（Task 5.5 评审必修，与 routes/data.js 导入钳制同口径）：
 * 写路径此前无上限（实测 15 万字符被接受落盘），而导入快照钳到 kind≤64/detail≤500
 * ——两侧对齐，钳制放在 TaskManager.block（单一真源：路由 block、Task 8 工具面
 * block、内部 autoBlock 生成的有界值都不超，恰好同界）。
 */
export const BLOCK_KIND_MAX = 64

/** block detail 有界上限（同 routes/data.js 导入口径 500）。 */
export const BLOCK_DETAIL_MAX = 500

/** settleRound 的 outcome 白名单。 */
export const SETTLE_OUTCOMES = Object.freeze(['confirmed', 'adjusted', 'skipped', 'timeout', 'replaced'])

/** 任务管理错误码（薄编码，路由/工具层再映射到 FlowError）。 */
export const TASK_ERRORS = Object.freeze({
  VALIDATION: 'VALIDATION',
  NO_TASK: 'NO_TASK',
  TASK_EXISTS: 'TASK_EXISTS',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  PHASE_CONFLICT: 'PHASE_CONFLICT',
  BLOCK_REASON_REQUIRED: 'BLOCK_REASON_REQUIRED',
  PLAN_NOT_CONFIRMED: 'PLAN_NOT_CONFIRMED',
  RUN_NOT_SUCCEEDED: 'RUN_NOT_SUCCEEDED',
  STORE_WRITE: 'STORE_WRITE',
  INTERNAL: 'INTERNAL',
})

/**
 * 合法迁移矩阵（design §4 表逐行 + 实现必需的两条 publish 续轮行）。
 * from='*' 表示任意 phase；from='none' 表示任务尚未创建（∅）。
 * 本表是**显式动作**（create/publish/pause/resume/block/complete/clear）的单一真源：
 * 徽章菜单合法性与四个动作方法的相位判断都走 canTransition，不再内联比对相位。
 * 自动升级（autoBlock：await-timeout/node-error/run-failed/max-rounds）不经此表——
 * 它由各触发点自带相位前置（见 settleRound/noteNodeFailure/publish/onRunEnd 注释），
 * 与显式动作矩阵是两条并行的合法性面；Task 9 守护断言核对显式动作面即可。
 */
export const TASK_TRANSITIONS = Object.freeze([
  { from: 'none', to: 'armed', trigger: 'create' }, // ∅ → armed：create + 第一轮（轮次计在 publish）
  { from: 'armed', to: 'active', trigger: 'publish' }, // 首轮 publish
  { from: 'active', to: 'active', trigger: 'publish' }, // 轮次继续（同 phase 内 revision++）
  { from: 'disarmed', to: 'active', trigger: 'publish' }, // 重启降级后重新武装续跑
  { from: 'active', to: 'paused', trigger: 'pause' },
  { from: 'paused', to: 'active', trigger: 'resume' },
  { from: 'active', to: 'complete', trigger: 'complete' }, // 仅限 plan confirmed 且 run succeeded
  { from: 'active', to: 'blocked', trigger: 'block' }, // block(reason) / 自动升级
  { from: 'paused', to: 'blocked', trigger: 'block' }, // 同上
  { from: '*', to: 'disarmed', trigger: 'clear' }, // any → disarmed：留档不删
])

export function canTransition(fromPhase, toPhase, trigger) {
  return TASK_TRANSITIONS.some((row) => {
    if (row.to !== toPhase || row.trigger !== trigger) return false
    if (row.from === '*') return true
    if (row.from === 'none') return fromPhase == null
    return row.from === fromPhase
  })
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * nodeStatus 有界快照规范化（design §3：本轮发生变化的 nodeId→status）。
 * 只保留 string→string：裁空白、限长（NODE_STATUS_VALUE_MAX）、限量
 * （NODE_STATUS_MAX_ENTRIES）；非对象/数组/空值一律降为 {}。
 * 调用方（Task 2 的 flow_progress / settle 接线）透传「本轮变化节点」进来；
 * 缺省记 {}，但入参与落盘通路必须通——排查 CAS 冲突时要看「那一轮」的现场。
 */
function sanitizeNodeStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  let kept = 0
  for (const [nodeId, status] of Object.entries(raw)) {
    if (kept >= NODE_STATUS_MAX_ENTRIES) break
    if (typeof status !== 'string') continue
    const key = nodeId.trim().slice(0, NODE_STATUS_VALUE_MAX)
    const value = status.trim().slice(0, NODE_STATUS_VALUE_MAX)
    if (key === '' || value === '') continue
    out[key] = value
    kept += 1
  }
  return out
}

function findTask(state, sessionId) {
  const tasks = Array.isArray(state?.tasks) ? state.tasks : []
  return tasks.find((task) => task && task.sessionId === sessionId) ?? null
}

/**
 * TaskView 白名单深拷贝：调用方（路由/工具/客户端）拿到的永远是快照，
 * 改不到 store 里的任务真身（防外部就地改写破坏不变量）。
 */
function toView(task) {
  return {
    id: task.id,
    sessionId: task.sessionId,
    objective: task.objective,
    revision: task.revision,
    phase: task.phase,
    roundsStarted: task.roundsStarted,
    maxRounds: task.maxRounds,
    blocked: task.blocked ? { ...task.blocked } : null,
    activation: task.activation,
    planRef: task.planRef ? { ...task.planRef } : null,
    runRef: task.runRef ? { ...task.runRef } : null,
    history: task.history.map((entry) => clonePlain(entry)),
  }
}

/**
 * history 追加 + 立即滑窗（>20 删最旧）；revision/at/action/from/to 必填。
 * nodeStatus 入参（本轮有界变化快照）随条目落盘：调用方可传 {}，但参数与落盘
 * 通路必须通（design §3；Task 2 经 publish/settleRound 的 input.nodeStatus 透传）。
 */
function recordHistory(task, entry) {
  task.history.push({
    revision: task.revision,
    at: new Date().toISOString(),
    action: entry.action,
    from: entry.from,
    to: entry.to,
    ...(isNonEmptyString(entry.reason) ? { reason: entry.reason } : {}),
    nodeStatus: sanitizeNodeStatus(entry.nodeStatus),
  })
  if (task.history.length > HISTORY_WINDOW) {
    task.history.splice(0, task.history.length - HISTORY_WINDOW)
  }
}

/**
 * 创建任务管理器。store 需提供 { state, mutate(fn) }（真实 Store 与测试 stub 同语义）。
 * 所有公开方法经同一条 promise 写队列串行：await store.mutate 之间不会有并发调用
 * 插入，CAS 的「读比较」与「落盘」因此是一个不会被撕裂的事务。
 */
export function createTaskManager(options = {}) {
  const store = options.store
  const log = typeof options.log === 'function' ? options.log : () => {}
  if (!store || typeof store.mutate !== 'function' || store.state === null || typeof store.state !== 'object') {
    throw new Error('createTaskManager 需要 { store }（含 state 对象与 mutate 方法）')
  }

  // 阻塞计数器：sessionId → key → { count, sinceRound }。
  // key：'await-timeout'（settleRound timeout）或 'node:<nodeId>:<code>'（同节点同错误码）。
  // ── 计数器口径（既定语义，修复轮 1 明示；要改先改设计与 Task 9 断言）──
  // 'await-timeout'：被任何非 timeout 轮即时清零（条件不再持续，防陈旧计数误伤）；
  // 'node:<id>:<code>'：累计不清零（同节点同错误码的反复失败是持久故障信号，不因
  // 中间夹了正常轮而归零）；两类计数都只在 complete/clear 时随整表清零。
  const counters = new Map()
  const counterFor = (sessionId) => {
    if (!counters.has(sessionId)) counters.set(sessionId, new Map())
    return counters.get(sessionId)
  }
  const bumpCounter = (sessionId, key, round) => {
    const scoped = counterFor(sessionId)
    const prev = scoped.get(key) ?? { count: 0, sinceRound: round }
    const next = {
      count: prev.count + 1,
      sinceRound: prev.count === 0 ? round : prev.sinceRound,
    }
    scoped.set(key, next)
    return next
  }
  const resetCounter = (sessionId, key) => { counterFor(sessionId).delete(key) }
  const clearCounters = (sessionId) => { counters.delete(sessionId) }

  /** 自动阻塞：结构化原因四字段（kind/detail/sinceRound/rounds），不允许无因阻塞。 */
  const autoBlock = (task, kind, detail, sinceRound, rounds) => {
    task.blocked = { kind, detail, sinceRound, rounds }
    task.phase = 'blocked'
    log(`task ${task.sessionId} 自动阻塞：${kind}（${detail}）`)
  }

  /**
   * 内部单点：CAS 校验 → body 在草稿上执行 → revision++ → history 追加并滑窗 20
   * （条目含本轮 nodeStatus 摘要）。所有 phase 迁移必经此门（design §4「全迁移 revision++」）。
   * body(task) 先校验后改：返回 { ok:false, error } 表示业务拒绝（不动盘、不 revision++）；
   * 否则返回 { action, reason?, nodeStatus? }，一并进 history。
   */
  const mutateTask = async (sessionId, expectedRevision, body) => {
    const task = findTask(store.state, sessionId)
    if (!task) return { ok: false, error: TASK_ERRORS.NO_TASK }
    if (expectedRevision !== undefined && expectedRevision !== null && task.revision !== expectedRevision) {
      // CAS 失败：拒并回传当前 revision；任务保持原样。
      return { ok: false, error: TASK_ERRORS.REVISION_CONFLICT, revision: task.revision }
    }
    const from = task.phase
    // 业务拒绝经闭包变量回传：不能依赖 store.mutate 的返回值——测试 stub 的
    // mutate 只执行 fn 不回传结果（真实 Store 回传，两者语义差异在此抹平）。
    let rejection = null
    try {
      await store.mutate(() => {
        const outcome = body(task)
        if (outcome && outcome.ok === false) {
          rejection = outcome
          return
        }
        task.revision += 1
        recordHistory(task, { action: outcome.action, from, to: task.phase, reason: outcome.reason, nodeStatus: outcome.nodeStatus })
      })
    } catch (error) {
      return { ok: false, error: TASK_ERRORS.STORE_WRITE, message: error?.message ?? String(error) }
    }
    if (rejection) return rejection
    return { ok: true, task: toView(task) }
  }

  // 写队列：串行化所有 mutate；未预期异常兜底成 { ok:false }，绝不让队列断链。
  let chain = Promise.resolve()
  const enqueue = (fn) => {
    const run = chain.then(async () => {
      try {
        return await fn()
      } catch (error) {
        log(`task 操作异常：${error?.message ?? error}`)
        return { ok: false, error: TASK_ERRORS.INTERNAL, message: error?.message ?? String(error) }
      }
    })
    chain = run.then(() => {}, () => {})
    return run
  }

  /** create 的原子体（publish 首轮顺带创建也要走它，但不能走写队列——防自重入死锁）。 */
  const createInner = async (sessionId, input) => {
    if (!isNonEmptyString(sessionId)) {
      return { ok: false, error: TASK_ERRORS.VALIDATION, message: 'sessionId 不能为空' }
    }
    const objective = typeof input?.objective === 'string' ? input.objective.trim().slice(0, 500) : ''
    if (objective === '') {
      return { ok: false, error: TASK_ERRORS.VALIDATION, message: 'objective 不能为空' }
    }
    if (findTask(store.state, sessionId)) {
      return { ok: false, error: TASK_ERRORS.TASK_EXISTS }
    }
    const maxRounds = Number.isFinite(input?.maxRounds) && input.maxRounds >= 1
      ? Math.floor(input.maxRounds)
      : DEFAULT_MAX_ROUNDS
    const task = {
      id: `t_${sessionId}`,
      sessionId,
      objective,
      revision: 0,
      phase: 'armed',
      roundsStarted: 0,
      maxRounds,
      blocked: null,
      activation: 'armed',
      planRef: null,
      runRef: null,
      history: [],
    }
    await store.mutate((state) => {
      if (!Array.isArray(state.tasks)) state.tasks = []
      state.tasks.push(task)
      return task
    })
    log(`task ${sessionId} 创建（armed，maxRounds=${maxRounds}）`)
    return { ok: true, task: toView(task) }
  }

  const create = (sessionId, input = {}) => enqueue(() => createInner(sessionId, input))

  const get = (sessionId) => {
    const task = findTask(store.state, sessionId)
    return task ? toView(task) : null
  }

  const publish = (sessionId, input = {}, expectedRevision) => enqueue(async () => {
    if (!isNonEmptyString(sessionId)) {
      return { ok: false, error: TASK_ERRORS.VALIDATION, message: 'sessionId 不能为空' }
    }
    // 首次 publish 顺带 create（design §4：∅ → armed = create + 第一轮）。
    if (!findTask(store.state, sessionId)) {
      const created = await createInner(sessionId, input)
      if (!created.ok) return created
    }
    return mutateTask(sessionId, expectedRevision, (task) => {
      if (!canTransition(task.phase, 'active', 'publish')) {
        return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 不允许 publish` }
      }
      const objective = typeof input?.objective === 'string' ? input.objective.trim().slice(0, 500) : ''
      if (objective !== '') task.objective = objective
      if (task.phase === 'disarmed') task.activation = 'armed' // 重新武装
      task.phase = 'active'
      task.roundsStarted += 1
      task.planRef = { ...(task.planRef ?? {}), turn: task.roundsStarted }
      // maxRounds 触顶 → 自动阻塞（detail 必含轮次数字）。
      if (task.roundsStarted >= task.maxRounds) {
        autoBlock(task, 'max-rounds', `超过 ${task.maxRounds} 轮未达成`, task.roundsStarted, task.roundsStarted)
      }
      return { action: 'publish', nodeStatus: input?.nodeStatus }
    })
  })

  const settleRound = (sessionId, input = {}) => enqueue(() => {
    const outcome = input?.outcome
    if (!SETTLE_OUTCOMES.includes(outcome)) {
      return Promise.resolve({ ok: false, error: TASK_ERRORS.VALIDATION, message: `outcome 必须是 ${SETTLE_OUTCOMES.join('/')}` })
    }
    return mutateTask(sessionId, undefined, (task) => {
      // 终态守卫：complete/disarmed 不再是活任务。迟到 settle 若放行，会 revision++
      // 并覆写 planRef.planStatus——把 complete 的前置条件「plan confirmed」事后伪造
      // （修复轮 1 实测复现该覆写）。终态一律 PHASE_CONFLICT；非终态行为不变。
      if (task.phase === 'complete' || task.phase === 'disarmed') {
        return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 是终态，不允许 settleRound` }
      }
      if (outcome === 'timeout') {
        // 同一阻塞条件（awaiting 超时）连续累计；达 5 轮自动升级 blocked。
        // 口径：await-timeout 被非 timeout 轮清零（下一行）；与 node:<id>:<code>
        // 的累计不清零是两种既定语义（见 counters 声明处与 noteNodeFailure 注释）。
        const counter = bumpCounter(sessionId, 'await-timeout', task.roundsStarted)
        if (counter.count >= AUTO_BLOCK_ROUNDS && (task.phase === 'active' || task.phase === 'paused')) {
          autoBlock(task, 'await-timeout', `连续 ${counter.count} 轮计划确认超时（awaiting timeout）`, counter.sinceRound, counter.count)
        }
      } else {
        // 非 timeout：条件不再持续，await-timeout 计数清零（避免陈旧计数误伤后续轮）。
        resetCounter(sessionId, 'await-timeout')
      }
      task.planRef = { ...(task.planRef ?? {}), planStatus: outcome, turn: task.roundsStarted }
      return { action: 'settle', reason: isNonEmptyString(input?.reason) ? input.reason.trim() : outcome, nodeStatus: input?.nodeStatus }
    })
  })

  const noteNodeFailure = (sessionId, input = {}) => enqueue(() => {
    const nodeId = typeof input?.nodeId === 'string' ? input.nodeId.trim() : ''
    const code = typeof input?.code === 'string' ? input.code.trim() : ''
    if (nodeId === '' || code === '') {
      return Promise.resolve({ ok: false, error: TASK_ERRORS.VALIDATION, message: 'nodeId 与 code 均不能为空' })
    }
    return mutateTask(sessionId, undefined, (task) => {
      // 终态守卫（同 settleRound）：complete/disarmed 拒，沿用 PHASE_CONFLICT。
      if (task.phase === 'complete' || task.phase === 'disarmed') {
        return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 是终态，不允许 noteNodeFailure` }
      }
      // 同节点同错误码重复计数，喂自动阻塞（design §4 自动升级第二条路径）。
      // 口径：node:<id>:<code> 累计不清零——持久故障信号，不因中间夹了正常轮而归零
      // （与 await-timeout 被非 timeout 轮清零是两种既定语义）；仅 complete/clear 清零。
      const counter = bumpCounter(sessionId, `node:${nodeId}:${code}`, task.roundsStarted)
      if (counter.count >= AUTO_BLOCK_ROUNDS && (task.phase === 'active' || task.phase === 'paused')) {
        autoBlock(task, 'node-error', `节点 ${nodeId} 重复错误码 ${code} 第 ${counter.count} 次`, counter.sinceRound, counter.count)
      }
      return { action: 'node-failure', reason: `${nodeId}:${code}` }
    })
  })

  const pause = (sessionId, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    // 合法性走导出的 canTransition（TASK_TRANSITIONS 单一真源，防内联判断与矩阵漂移）。
    if (!canTransition(task.phase, 'paused', 'pause')) {
      return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 不允许 pause` }
    }
    task.phase = 'paused'
    return { action: 'pause' }
  }))

  const resume = (sessionId, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    // 合法性走导出的 canTransition（TASK_TRANSITIONS 单一真源，防内联判断与矩阵漂移）。
    if (!canTransition(task.phase, 'active', 'resume')) {
      return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 不允许 resume` }
    }
    task.phase = 'active'
    return { action: 'resume' }
  }))

  const block = (sessionId, input = {}, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    // 有界钳制（Task 5.5 评审必修）：写路径与 routes/data.js 导入路径同口径——
    // kind≤BLOCK_KIND_MAX、detail≤BLOCK_DETAIL_MAX，超长截断而非拒绝（宽容有界，
    // 与导入快照、objective slice(0,500) 的既有风格一致）。
    const kind = typeof input?.kind === 'string' ? input.kind.trim().slice(0, BLOCK_KIND_MAX) : ''
    const detail = typeof input?.detail === 'string' ? input.detail.trim().slice(0, BLOCK_DETAIL_MAX) : ''
    if (kind === '') {
      return { ok: false, error: TASK_ERRORS.VALIDATION, message: 'kind 不能为空' }
    }
    // detail 空 → 拒：不允许无因阻塞（design §4 硬规则）。
    if (detail === '') {
      return { ok: false, error: TASK_ERRORS.BLOCK_REASON_REQUIRED, message: '阻塞必须带 detail' }
    }
    // 合法性以 TASK_TRANSITIONS 为单一真源（矩阵行 active→blocked / paused→blocked）；
    // armed→blocked、complete→blocked 等既有拒绝行为保持不变。
    if (!canTransition(task.phase, 'blocked', 'block')) {
      return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 不允许 block` }
    }
    const counter = bumpCounter(sessionId, `manual:${kind}`, task.roundsStarted)
    task.blocked = { kind, detail, sinceRound: task.roundsStarted, rounds: counter.count }
    task.phase = 'blocked'
    return { action: 'block', reason: `${kind}: ${detail}` }
  }))

  const complete = (sessionId, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    // 合法性以 TASK_TRANSITIONS 为单一真源（active→complete 是唯一入口）；
    // 重复 complete 保留专属文案，错误码不变。
    if (!canTransition(task.phase, 'complete', 'complete')) {
      return {
        ok: false,
        error: TASK_ERRORS.PHASE_CONFLICT,
        message: task.phase === 'complete' ? '任务已 complete' : `phase=${task.phase} 不允许 complete`,
      }
    }
    // 仅当 plan confirmed 且 run succeeded 才允许 complete（design §11）。
    if (task.planRef?.planStatus !== 'confirmed') {
      return { ok: false, error: TASK_ERRORS.PLAN_NOT_CONFIRMED, message: '计划尚未 confirmed' }
    }
    if (task.runRef?.status !== 'succeeded') {
      return { ok: false, error: TASK_ERRORS.RUN_NOT_SUCCEEDED, message: 'run 尚未 succeeded' }
    }
    task.phase = 'complete'
    clearCounters(sessionId)
    return { action: 'complete' }
  }))

  const clear = (sessionId, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    // any → disarmed：留档不删，不再自动续跑；计数器整表清零。
    task.phase = 'disarmed'
    task.activation = 'disarmed'
    task.blocked = null
    clearCounters(sessionId)
    return { action: 'clear' }
  }))

  const attachRun = (sessionId, runId) => enqueue(async () => {
    if (!isNonEmptyString(runId)) {
      return { ok: false, error: TASK_ERRORS.VALIDATION, message: 'runId 不能为空' }
    }
    return mutateTask(sessionId, undefined, (task) => {
      task.runRef = { runId, status: 'running' }
      return { action: 'attach-run' }
    })
  })

  const onRunEnd = (sessionId, status, extra = {}) => enqueue(async () => {
    if (!isNonEmptyString(status)) {
      return { ok: false, error: TASK_ERRORS.VALIDATION, message: 'status 不能为空' }
    }
    return mutateTask(sessionId, undefined, (task) => {
      task.runRef = { ...(task.runRef ?? {}), status }
      if (status === 'failed') {
        // run 失败是具体条件（不等 5 轮）：立即 blocked，kind='run-failed'，
        // detail 含 code/nodeId/message（status 原文必留，便于检索）。
        // armed 也立即 blocked：arm 之后 run 就失败，用户必须立刻看到 blocked 横幅
        // （修复轮 1 放宽；disarmed/complete 保持只记录——那两端没有进行中的 run 可
        // 失败，也不该被迟到帧覆盖既有终态）。
        if (task.phase === 'active' || task.phase === 'paused' || task.phase === 'armed') {
          const detail = [
            `run 已结束（status=${status}）`,
            isNonEmptyString(extra?.nodeId) ? `node=${extra.nodeId.trim()}` : '',
            isNonEmptyString(extra?.code) ? `code=${extra.code.trim()}` : '',
            isNonEmptyString(extra?.message) ? `message=${extra.message.trim()}` : '',
          ].filter(Boolean).join('，')
          autoBlock(task, 'run-failed', detail, task.roundsStarted, 1)
        }
        return { action: 'run-ended', reason: 'run-failed' }
      }
      if (status === 'succeeded') {
        // run succeeded 且 plan confirmed → 自动 complete（design §4）。
        if (task.phase === 'active' && task.planRef?.planStatus === 'confirmed') {
          task.phase = 'complete'
          clearCounters(sessionId)
          return { action: 'run-ended', reason: 'auto-complete' }
        }
        return { action: 'run-ended', reason: 'succeeded' }
      }
      return { action: 'run-ended', reason: status }
    })
  })

  /**
   * 重启恢复：只降级不停执行——原 active 任务降为 disarmed（run 帧已失，不得自动续跑）。
   * 不动 revision/history：重启恢复不是用户操作，不消耗乐观锁语义。
   */
  const reloadFromStore = () => enqueue(async () => {
    let downgraded = 0
    try {
      await store.mutate((state) => {
        const tasks = Array.isArray(state.tasks) ? state.tasks : []
        for (const task of tasks) {
          if (task && task.phase === 'active') {
            task.phase = 'disarmed'
            task.activation = 'disarmed'
            // runRef 同步降级：重启后 run 帧已失，runRef.status 不可能再被 onRunEnd
            // 更新。若留 'running'，渲染会把一条失帧的旧 run 显示成「执行中」（假
            // 执行态，用户找不到停止入口）。故置 'unknown'（状态不可知），runId
            // 保留作日志/排查关联；本无 runRef 的任务保持 null。
            if (task.runRef) task.runRef = { ...task.runRef, status: 'unknown' }
            downgraded += 1
          }
        }
        return downgraded
      })
    } catch (error) {
      log(`reloadFromStore 失败：${error?.message ?? error}`)
      return { downgraded: 0, error: TASK_ERRORS.STORE_WRITE }
    }
    if (downgraded > 0) log(`reloadFromStore：${downgraded} 个 active 任务降级 disarmed`)
    return { downgraded }
  })

  return {
    get,
    create,
    publish,
    settleRound,
    noteNodeFailure,
    pause,
    resume,
    block,
    complete,
    clear,
    attachRun,
    onRunEnd,
    reloadFromStore,
  }
}
