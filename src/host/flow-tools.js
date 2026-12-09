/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
// R6.1 工具定义文件化：四个 flow_* 工具的 schema/execute 与注册流程从 index.js 整体迁入。
// deps 显式注入（store/registry/plans/effectiveFor/configDefaults/log/toolRegistration），
// register 由调用方传入（= tools.register），实现宿主注入与工具定义解耦。
// 函数体自 index.js 原样搬运（除 register 参数化与外壳剥离），零语义改动。
// Task 8 工具面升级（design §7）：flow_status 响应增量任务快照摘录、flow_plan 加
// expectedRevision CAS 预条件、新增 flow_task 五动作工具。任务侧只经 registry.tasks
// 消费（与 routes/task.js 同一通路、TASK_ACTIONS 同一常量源），不建第二真源。
import { TASK_ACTIONS } from './routes/task.js'

/**
 * CAS 判型（Task 5.5 口径，与 routes/task.js 逐字同源）：仅 number 或非空 string
 * 参与 CAS；null/''/boolean/对象/缺省一律 undefined = 不带 CAS（宽松路径）。
 * 强约束：不 coerce 非参与值——旧写法 Number(raw) 把 null/''/true 变成 0/1，会在
 * revision>0 的任务上造出伪 REVISION_CONFLICT（Task 5.5 评审必修项）。判型先于任何
 * 数值转换，typeof 门禁之外的输入永不经 Number()。
 */
function casRevision(raw) {
  return (typeof raw === 'number' || typeof raw === 'string') && String(raw).trim() !== '' && Number.isFinite(Number(raw))
    ? Number(raw)
    : undefined
}

export function setupFlowTools(deps, register) {
  const { store, registry, plans, effectiveFor, configDefaults, log, toolRegistration, confirmMode = 'auto' } = deps
  // 任务面通路（Task 8 / 与 routes/task.js 同口径）：registry.tasks 优先（index.js
  // 装配后由 RunRegistry 持有），其次显式注入的 deps.tasks（测试/直配路径）；缺省
  // null 时任务面全部降级——flow_status 给 phase='none' 哨兵、flow_task 回服务不可用，
  // 画布四工具行为不变（双轨安全）。
  const tasks = registry?.tasks && typeof registry.tasks.get === 'function'
    ? registry.tasks
    : (deps.tasks && typeof deps.tasks.get === 'function' ? deps.tasks : null)
    // 统一回收：此前 disposeProgress/disposeCompose 声明后从未被任何 disposer 调用，
    // 插件重载时两个工具悬挂（旧 store 闭包滞留 + 重复注册）。
    const disposers = []
    let disposed = false
    const disposeAll = () => {
      if (disposed) return
      disposed = true
      for (const dispose of disposers.splice(0, disposers.length)) {
  try {
        dispose?.()
      } catch {
      }
    }
  }
  try {
    const dispose = register({
      name: 'flow_status',
      description:
        'Read-only Agent Flow status for this session: saved flow definitions, recent runs, the currently injected context selection, and a task snapshot excerpt ({phase, revision, roundsStarted, maxRounds, blocked, objective}). Use it before starting or debugging a flow from the canvas, and whenever you need the current task phase or the revision to pass as expectedRevision to flow_plan/flow_task. The task phase is one of armed (created, no round published yet), active (a round is running), paused, blocked (the blocked field carries the concrete reason), complete (terminal), disarmed (cleared, or downgraded after a restart); phase "none" means this session has no task yet — the first flow_plan creates one.',
      parameters: {
        type: 'object',
        properties: {
          workflowId: { type: 'string', description: 'Optional: report one flow definition in detail.' },
          includeDefinitions: { type: 'boolean', description: 'Include every saved flow definition with its node kinds.' },
        },
        additionalProperties: false,
      },
      output: {
        // Task 8 增量：任务摘录六字段随响应返回（调用方按字段读，不必解析文本）。
        // 「可空」用 oneOf[T, null] 声明：无任务时 revision 等回 null 哨兵，而宿主
        // output.schema 会校验返回值——声明 number 又回 null 会被判违规。
        schema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            phase: { type: 'string' },
            revision: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
            roundsStarted: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
            maxRounds: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
            blocked: { oneOf: [{ type: 'object' }, { type: 'null' }] },
            objective: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          },
          required: ['text'],
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      },
      async execute(args = {}, exec) {
        const sessionId = exec?.agent?.id ?? ''
        // R4.5 就绪门：Store 构造即置空 state，load 完成前的早期调用会假阴性「还没有画布」
        await store.ready()
        const lines = []
        const eff = effectiveFor(sessionId)
        lines.push(`当前注入：模式=${eff.mode} 预设=${eff.profileName ?? '（无）'} 作用域=${eff.source}`)
        lines.push(`技能：预载 ${eff.skillPreload.length} / 索引 ${eff.skillIndex.length}；工具白名单：${eff.toolAllow ? `${eff.toolAllow.length} 项` : '未限制'}`)
        const runs = registry.list().filter((run) => !sessionId || run.sessionId === sessionId).slice(0, 5)
        const bound = sessionId ? store.state.workflows.filter((item) => item.sessionId === sessionId) : []
        if (sessionId) {
          if (bound.length === 0) lines.push('会话画布：本会话还没有绑定流程（首次 flow_plan 会自动创建并绑定）。')
          else {
            const latest = bound[bound.length - 1]
            lines.push(`会话画布：${bound.length} 条绑定本会话；当前轮次 turn=${latest.turn ?? 0}（${latest.name} · ${latest.id}）`)
          }
        }
        if (runs.length === 0) lines.push('本会话没有运行记录。')
        else {
          lines.push('最近运行：')
          for (const run of runs) {
            const running = run.cursor.length > 0 ? ` 当前节点 ${run.cursor.join('、')}` : ''
            lines.push(`- ${run.id}｜${run.workflowName || run.workflowId}｜${run.status}${running}`)
          }
        }
        const wanted = typeof args.workflowId === 'string' && args.workflowId !== ''
          ? store.state.workflows.filter((item) => item.id === args.workflowId)
          : args.includeDefinitions === true
            ? store.state.workflows
            : []
        // R5.1 Token 经济：节点明细有上限——此前全库全节点逐行列出，大库一次调用吞数十 KB 上下文
        let listed = 0
        const MAX_NODE_LINES = 200
        let truncated = false
        for (const workflow of wanted) {
          lines.push(`流程 ${workflow.id}「${workflow.name}」：${workflow.nodes.length} 个节点`)
          for (const node of workflow.nodes) {
            if (listed >= MAX_NODE_LINES) { truncated = true; break }
            lines.push(`  - [${node.id}] ${node.title} (${node.kind})`)
            listed += 1
          }
          if (truncated) break
        }
        if (truncated) lines.push(`（已达 ${MAX_NODE_LINES} 行上限，已截断——用 workflowId 参数查看单个流程，或用具体流程的画布确认）`)
        // 任务快照摘录（Task 8 / design §7「一次拿全量任务快照」）：增量追加一行 +
        // 六字段随响应返回——phase/revision 是 flow_plan/flow_task 做 CAS 的前置
        // 输入，省一次额外往返。null 任务（无任务/装配降级）给 phase='none' 哨兵与
        // 全 null 字段：语义是「本会话还没有任务」，不是「任务停在 revision 0」。
        const taskView = tasks?.get?.(sessionId) ?? null
        if (taskView) {
          const tail = taskView.blocked
            ? ` · 阻塞 ${taskView.blocked.kind}：${String(taskView.blocked.detail).slice(0, 120)}`
            : ''
          const objective = taskView.objective.length > 80 ? `${taskView.objective.slice(0, 80)}…` : taskView.objective
          lines.push(`任务：phase=${taskView.phase} · 第 ${taskView.roundsStarted}/${taskView.maxRounds} 轮 · revision=${taskView.revision} · 目标：${objective}${tail}`)
        } else {
          lines.push('任务：phase=none（本会话还没有任务——首次 flow_plan 会自动创建并武装）')
        }
        return {
          text: lines.join('\n'),
          phase: taskView?.phase ?? 'none',
          revision: taskView?.revision ?? null,
          roundsStarted: taskView?.roundsStarted ?? null,
          maxRounds: taskView?.maxRounds ?? null,
          blocked: taskView?.blocked ?? null,
          objective: taskView?.objective ?? null,
        }
      },
    })
    toolRegistration.flow_status = true
    disposers.push(dispose)
    log('flow_status tool registered')

    try {
      const disposePlan = register({
        name: 'flow_plan',
        description:
          'Publish this turn\'s plan as a node graph on the Agent Flow canvas. Call this BEFORE doing the work of a turn. Default auto-confirm mode returns status=confirmed immediately (the user can still adjust the canvas afterwards; adjustments flow into the next turn). Manual mode waits for the user: confirmed/adjusted (proceed with returned steps), skipped (do not wait), or timeout (proceed and say it was not confirmed). The response carries the task view (revision included) so the next call can compare-and-set: pass expectedRevision when several turns or tools may publish concurrently — the publish happens only if the current task revision matches, otherwise it is refused with status=revision-conflict plus the current revision and no canvas is written. Omit expectedRevision for the legacy last-write-wins behavior. complete is terminal for the task: to start a new round of work after completing, call flow_task action clear and then publish again.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short plan title shown on the canvas.' },
            summary: { type: 'string', description: 'One or two lines on what this turn will do.' },
            steps: {
              type: 'array',
              description: 'The steps of this turn, in order. Each becomes a node; substeps become child steps bound to the parent node.',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Step title (required).' },
                  reliesOn: { type: 'array', items: { type: 'string' }, description: 'Titles this step logically depends on; drawn as a solid dependency arrow.' },
                  kind: { type: 'string', description: 'Optional node kind: agent.task (default), tool.call, human.checkpoint, io.output, inject.skill, flow.wait, flow.parallel, branch.condition…' },
                  prompt: { type: 'string', description: 'What to do in this step (for agent.task / human.checkpoint).' },
                  detail: { type: 'string', description: 'Extra detail for the node summary.' },
                  optional: { type: 'boolean', description: 'When true the step may be skipped on failure.' },
                  tool: { type: 'string', description: 'Tool name for kind=tool.call.' },
                  args: { type: 'string', description: 'JSON string of tool arguments for kind=tool.call.' },
                  allowDangerous: { type: 'boolean', description: 'Set true only for a deliberately dangerous tool call.' },
                  substeps: {
                    type: 'array',
                    description: 'Child steps (a/b/c) bound to this parent step.',
                    items: {
                      type: 'object',
                      properties: {
                        title: { type: 'string' },
                        kind: { type: 'string' },
                        prompt: { type: 'string' },
                      },
                      required: ['title'],
                      additionalProperties: false,
                    },
                  },
                },
                required: ['title'],
                additionalProperties: false,
              },
            },
          mode: { type: 'string', enum: ['task', 'design'], description: 'task (default): a plan produced from this turn\'s text. design: rebuild a plan from a saved experience skeleton.' },
          layout: { type: 'string', enum: ['chain', 'star', 'radial'], description: 'Preferred canvas layout; switching it later only changes coordinates, not data.' },
          // CAS 预条件（Task 8 / design §7）：传 = 严格 CAS，不传 = 向后兼容的
          // last-write-wins（老调用方不传即无感）。判型口径与 routes/task.js 同源
          // （casRevision）：null/''/boolean/对象/缺省一律不带 CAS。
          expectedRevision: {
            type: 'number',
            description: 'Compare-and-set precondition: publish only if the current task revision (from flow_status) equals this value. Pass it when several turns or tools may publish concurrently; a mismatch is refused with status=revision-conflict plus the current revision, and no canvas is written. Omit for last-write-wins. In phase "none" (this session has no task yet) the baseline revision is 0.',
          },
          phases: {
            type: 'array',
            description: 'Structured plan: Phase 1/2/3, each with its own subtasks. Prefer this over steps for anything with stages. Write logical prerequisites as reliesOn: ["<title of another step>"]; unresolvable titles are reported back as warnings instead of being dropped silently.',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'Phase title, e.g. "Phase 1 现状梳理".' },
                goal: { type: 'string', description: 'What this phase must achieve, one line.' },
                subtasks: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      title: { type: 'string', description: 'Subtask title (required).' },
                      kind: { type: 'string', description: 'Optional node kind: agent.task (default), tool.call, human.checkpoint, io.output, inject.skill, flow.wait, flow.parallel, branch.condition…' },
                      prompt: { type: 'string', description: 'What to do in this subtask (for agent.task / human.checkpoint).' },
                      detail: { type: 'string', description: 'Extra detail for the node summary.' },
                      tool: { type: 'string', description: 'Tool name for kind=tool.call.' },
                      args: { type: 'string', description: 'JSON string of tool arguments for kind=tool.call.' },
                      allowDangerous: { type: 'boolean', description: 'Set true only for a deliberately dangerous tool call.' },
                      reliesOn: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Titles (or node ids) this subtask logically depends on; drawn as a solid dependency arrow.',
                      },
                    },
                    required: ['title'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['title'],
              additionalProperties: false,
            },
          },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              text: { type: 'string' },
              workflowId: { type: 'string' },
              warnings: { type: 'array', items: { type: 'object' } },
              // Task 8：任务视图随发布返回（design §7「返回带 revision 的任务视图」）——
              // 下一次调用的 CAS 前置从这里取；拒绝/装配降级时为 null。
              task: { oneOf: [{ type: 'object' }, { type: 'null' }] },
              revision: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
            },
            required: ['text'],
          },
          render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
        },
        timeoutMs: configDefaults.planTimeoutMs + 15000,
        async execute(args = {}, exec) {
          const sessionId = exec?.agent?.id ?? ''
          // R4.5 就绪门：Store 构造即置空 state，load 完成前的早期调用会假阴性「还没有画布」
          await store.ready()
          // ── 任务面接线（Task 8 / design §7）──
          // 发布前读任务快照：CAS 预条件的比较基线，也是「本轮是否被任务侧受理」的判据。
          const taskBefore = tasks?.get?.(sessionId) ?? null
          const expectedRevision = casRevision(args.expectedRevision)
          if (expectedRevision !== undefined) {
            // 严格 CAS 预条件：不符就不发布（不落画布、不耗轮次），原样回传当前
            // revision 供重试。无任务时按「create 后 revision=0」的既定语义比较。
            const current = taskBefore ? taskBefore.revision : 0
            if (current !== expectedRevision) {
              return {
                status: 'revision-conflict',
                text: `发布被 CAS 预条件拒绝（REVISION_CONFLICT）：expectedRevision=${expectedRevision}，当前 revision=${current}（phase=${taskBefore?.phase ?? 'none'}）。本次没有发布画布、没有消耗轮次。用 flow_status 取最新 revision 后重试；确实要覆盖时省略 expectedRevision。`,
                revision: current,
              }
            }
          }
          const published = await plans.publish(sessionId, args)
          // 任务侧拒绝上浮（Task 3 疑虑③，Task 8 控制器裁决落地）：plan.js 的
          // publishTaskRound 对任务侧拒绝只留痕（task 回 null），工具面在此重建
          // 「本轮是否被受理」——受理则 revision 必 +1（createInner 落 0 再由 publish
          // 迁移 +1；mutateTask 全迁移 revision++）。不上浮就等于把
          // REVISION_CONFLICT/PHASE_CONFLICT 吞掉，agent 无法带 revision 重试。
          const taskAfter = tasks?.get?.(sessionId) ?? null
          // 受理判据的窄场景（Task 8 评审 I-2，明示而非掩盖）：taskBefore=null 且并发
          // 的他人 publish 先落地时，本轮即使被任务侧拒绝，taskAfter.revision>=1 也会
          // 判成「已受理」——画布确实更新了，只是轮次记在别人名下。精确判受理需要发布前
          // 对任务加锁/串行化；当前取「不误拒」的双轨安全取向：宁可漏报一次冲突提示，
          // 不让合法发布被自己的判据误杀。
          const roundAccepted = !tasks ? true
            : (!taskAfter ? false
              : (!taskBefore ? taskAfter.revision >= 1
                : (taskAfter.revision > taskBefore.revision || taskAfter.roundsStarted > taskBefore.roundsStarted)))
          const taskError = !tasks || roundAccepted
            ? null
            : (!taskAfter ? 'NO_TASK'
              : (expectedRevision !== undefined && taskAfter.revision !== expectedRevision ? 'REVISION_CONFLICT' : 'PHASE_CONFLICT'))
          const taskOut = published.task ?? taskAfter ?? null
          const taskNote = taskError
            ? `注意：任务侧未受理本轮发布（${taskError}，phase=${taskAfter?.phase ?? 'none'}，revision=${taskAfter?.revision ?? 0}）——画布已更新，但任务轮次/相位没动。按相位处理后再发布（paused 先 resume、blocked 先解除原因、complete/disarmed 先 flow_task clear）；带 revision 做 CAS 请以 flow_status 的最新值为准。该标签由 revision 判据推断，存储/校验类根因（STORE_WRITE、VALIDATION）也会落在此标签上——排障看插件日志。\n`
            : ''
          // R6 确认模式（用户指令）：画布滑条运行时切换（prefs 优先），config 默认兜底
          const activeConfirmMode = store.state.prefs?.confirmMode === 'manual' ? 'manual'
            : store.state.prefs?.confirmMode === 'auto' ? 'auto' : confirmMode
          // R6 确认模式（用户指令）：默认 auto——发布即确认不阻塞（用户忙时不空等待）；
          // 画布保留，用户可随时调整，调整进入下一轮。manual 模式保持阻塞等待。
          if (activeConfirmMode !== 'manual') {
            await plans.confirm(sessionId)
            const autoLines = [
              '计划已自动确认（自动确认模式，未阻塞等待）。画布上的流程可随时手动调整，调整会进入下一轮流程。',
              `画布上的流程：${published.workflow.name}（${published.workflow.nodes.length} 个节点）`,
            ]
            for (const step of published.plan.steps) {
              autoLines.push(`- [${step.id}] ${step.title}${Array.isArray(step.children) && step.children.length > 0 ? `（含 ${step.children.length} 个子步骤）` : ''}`)
            }
            const firstAuto = Array.isArray(published.plan.steps) ? published.plan.steps[0] : null
            if (firstAuto) autoLines.push(`首个执行：[${firstAuto.id}] ${firstAuto.title}；每步开始/完成/失败用 flow_progress 上报（优先 nodeId，连续变化可用 items 批量）。`)
            const autoWarnings = Array.isArray(published.plan.warnings) ? published.plan.warnings : []
            if (autoWarnings.length > 0) {
              autoLines.push('引用警告（这些 reliesOn 没找到对应节点，依赖边已跳过）：')
              for (const warning of autoWarnings.slice(0, 8)) autoLines.push(`- ${warning.message}`)
            }
            return {
              status: 'confirmed',
              text: taskNote + autoLines.join('\n'),
              workflowId: published.workflow.id,
              warnings: autoWarnings,
              task: taskOut,
              revision: taskOut?.revision ?? null,
            }
          }
          const timeoutMs = Number(store.state.prefs?.planTimeoutMs) > 0
            ? Number(store.state.prefs.planTimeoutMs)
            : configDefaults.planTimeoutMs
          const result = await plans.waitFor(sessionId, timeoutMs, exec?.signal)
          const lines = []
          if (result.status === 'confirmed') lines.push('用户已确认你的计划。'
            )
          else if (result.status === 'adjusted') lines.push('用户在画布上调整了计划，请以下面的步骤为准。')
          else if (result.status === 'skipped') lines.push('用户选择跳过确认（不想等待）。直接开始工作，不要再来问一次。')
          else if (result.status === 'replaced') lines.push('这份计划已被同一会话的下一轮计划替换（可能你在同一轮里调用了两次）。以最新一次画布内容为准，不要重复等待。')
          else if (result.status === 'timeout') lines.push(`等待确认超时（${timeoutMs}ms）：按你画的计划继续，并在回复中说明这一步未获人工确认。`)
          else lines.push('计划确认流程被中断：按你画的计划继续。')
          lines.push(`画布上的流程：${published.workflow.name}（${published.workflow.nodes.length} 个节点）`)
          for (const step of published.plan.steps) {
            // 带 id 输出：模型后续用 nodeId 上报进度（比复述标题省 token 且精确命中）
            lines.push(`- [${step.id}] ${step.title}${Array.isArray(step.children) && step.children.length > 0 ? `（含 ${step.children.length} 个子步骤）` : ''}`)
          }
          // 执行协议（用户指令）：确认后模型拿到的是可直接照做的执行序列
          const firstStep = Array.isArray(published.plan.steps) ? published.plan.steps[0] : null
          if (firstStep && (result.status === 'confirmed' || result.status === 'adjusted')) {
            lines.push(`首个执行：[${firstStep.id}] ${firstStep.title}；每步开始/完成/失败用 flow_progress 上报（优先 nodeId，连续变化可用 items 批量）。`)
          }
          if (Array.isArray(published.plan.phases) && published.plan.phases.length > 0) {
            const modeLabel = published.plan.mode === 'design' ? '设计' : '任务'
            lines.push(`阶段（${modeLabel}模式 · 布局 ${published.plan.layout}）：${published.plan.phases.map((phase) => phase.title).join(' / ')}`)
          }
          const warnings = Array.isArray(published.plan.warnings) ? published.plan.warnings : []
          if (warnings.length > 0) {
            lines.push('引用警告（这些 reliesOn 没找到对应节点，依赖边已跳过；改成图里真实存在的标题即可）：')
            for (const warning of warnings.slice(0, 8)) lines.push(`- ${warning.message}`)
          }
          return {
            status: result.status,
            text: taskNote + lines.join('\n'),
            workflowId: published.workflow.id,
            warnings,
            task: taskOut,
            revision: taskOut?.revision ?? null,
          }
        },
      })
      toolRegistration.flow_plan = true
      disposers.push(disposePlan)
      log('flow_plan tool registered')

    // 用户反馈：工作中实时更新画布——Agent 执行时经 flow_progress 上报节点状态，画布实时点亮。
    try {
      const disposeProgress = register({
        name: 'flow_progress',
        description: 'Report step status: { nodeId, status } (nodeId from flow_plan output; batch with items[]).',
        parameters: {
          type: 'object',
          properties: {
            nodeId: { type: 'string', description: 'Node id from the flow_plan output (preferred over title).' },
            title: { type: 'string', description: 'Fallback: step title exactly as drawn on the canvas (first unfinished match).' },
            status: { type: 'string', enum: ['running', 'succeeded', 'failed'], description: 'New status of the step.' },
            items: {
              type: 'array',
              description: 'Batch mode: several status changes in one call (e.g. mark the previous step done together with the next one starting). Each item: { nodeId?, title?, status }. Use this instead of repeated single calls.',
              items: {
                type: 'object',
                properties: {
                  nodeId: { type: 'string' },
                  title: { type: 'string' },
                  status: { type: 'string', enum: ['running', 'succeeded', 'failed'] },
                },
                required: ['status'],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
        },
        async execute(args = {}, exec) {
          const sessionId = exec?.agent?.id ?? ''
          // R4.5 就绪门：Store 构造即置空 state，load 完成前的早期调用会假阴性「还没有画布」
          await store.ready()
          // 批量优先：items[] 每项一条状态；单条模式取顶层 nodeId/title + status。
          const entries = Array.isArray(args.items) && args.items.length > 0
            ? args.items.slice(0, 20)
            : [{ nodeId: args.nodeId, title: args.title, status: args.status }]
          const updated = await store.mutate((state) => {
            const workflow = state.workflows.find((item) => item.sessionId === sessionId && !item.archivedAt)
              ?? state.workflows.find((item) => item.sessionId === sessionId)
            if (!workflow) return null
            const nodeStatus = { ...(workflow.nodeStatus ?? {}) }
            const okList = []
            const missList = []
            const driftList = []
            // 漂移护栏：命中的节点不在已确认计划（含子步骤）中时柔性提示，不拒绝上报
            const plan = plans?.read?.(sessionId) ?? null
            const plannedIds = new Set((Array.isArray(plan?.steps) ? plan.steps : [])
              .flatMap((step) => [step.id, ...(Array.isArray(step.children) ? step.children : [])]))
            let titleIndex = null
            for (const raw of entries) {
              const status = ['running', 'succeeded', 'failed'].includes(raw?.status) ? raw.status : 'running'
              const nodeId = typeof raw?.nodeId === 'string' ? raw.nodeId : ''
              const title = typeof raw?.title === 'string' ? raw.title : ''
              // nodeId 精确命中（省 token 的主路径）；title 兜底（同名未完成优先，避免重复标题永远点亮同一个）。
              // L9：title 兜底查表预建（原每条目最多 5 次线性 find = O(entries x N x 5)）
              if (!titleIndex) {
                titleIndex = { byId: new Map(), byTitle: new Map(), byTitleLower: new Map() }
                for (const item of workflow.nodes) {
                  titleIndex.byId.set(item.id, item)
                  if (!titleIndex.byTitle.has(item.title)) titleIndex.byTitle.set(item.title, item)
                  const lower = String(item.title).toLowerCase()
                  if (!titleIndex.byTitleLower.has(lower)) titleIndex.byTitleLower.set(lower, item)
                }
              }
              const fresh = (item) => Boolean(item) && (nodeStatus[item.id] ?? 'idle') !== 'succeeded'
              const byTitle = titleIndex.byTitle
              const byTitleLower = titleIndex.byTitleLower
              const lowerTitle = String(title).toLowerCase()
              const node = (nodeId ? (titleIndex.byId.get(nodeId) ?? null) : null)
                ?? (title
                  ? (fresh(byTitle.get(title)) ? byTitle.get(title) : null)
                    ?? (fresh(byTitleLower.get(lowerTitle)) ? byTitleLower.get(lowerTitle) : null)
                    ?? (byTitle.get(title) ?? null)
                    ?? (byTitleLower.get(lowerTitle) ?? null)
                  : null)
              if (!node) {
                missList.push(nodeId || title || '(空)')
                continue
              }
              if (status === 'running') {
                for (const [id, previous] of Object.entries(nodeStatus)) {
                  if (previous === 'running' && id !== node.id) nodeStatus[id] = 'succeeded'
                }
              }
              nodeStatus[node.id] = status
              okList.push(node.id)
              if (plannedIds.size > 0 && !plannedIds.has(node.id)) driftList.push(node.id)
            }
            if (okList.length > 0) {
              workflow.nodeStatus = nodeStatus
              workflow.updatedAt = new Date().toISOString()
            }
            // 完成信号：已确认计划内的可执行节点（排除容器）全部终态时明确告知；
            // 用户手画的计划外节点不阻塞完成信号。
            const actionable = workflow.nodes.filter((item) => item.kind !== 'group.steps' && item.kind !== 'phase')
            const plannedActionable = plannedIds.size > 0
              ? actionable.filter((item) => plannedIds.has(item.id))
              : actionable
            const allDone = plannedActionable.length > 0 && plannedActionable.every((item) => ['succeeded', 'failed'].includes(nodeStatus[item.id] ?? 'idle'))
            return { okList, missList, driftList, allDone }
          })
          if (!updated) return { text: '本会话还没有画布：先用 flow_plan 画一张。' }
          // 返回极短化：进度上报是高频调用，每次的往返 token 都是执行期开销。
          const { okList, missList, driftList, allDone } = updated
          const parts = []
          if (okList.length > 0) parts.push(entries.length > 1 ? `ok ${okList.length}/${entries.length}` : 'ok')
          if (missList.length > 0) parts.push(`未找到: ${missList.join(', ')}——请用 flow_plan 返回的节点 id 或画布标题`)
          if (driftList.length > 0) parts.push(`注意: ${driftList.join(', ')} 不在已确认计划中`)
          if (allDone) parts.push('计划已全部执行完成')
          return { text: parts.join('；') || 'no-op' }
        },
      })
      toolRegistration.flow_progress = true
      disposers.push(disposeProgress)
      log('flow_progress tool registered')
    } catch (error) {
      toolRegistration.flow_progress = false
      log(`flow_progress tool was not registered: ${error instanceof Error ? error.message : String(error)}`)
    }

    // 反向组合（批次 3）：把当前画布组合成可执行的提示词，交回给 Agent。
    try {
      const disposeCompose = register({
        name: 'flow_compose',
        description: 'Turn the current session\'s flow canvas into an executable prompt, so the arrangement on the canvas becomes work the agent can run. Use it after the user edits the canvas.',
        parameters: {
          type: 'object',
          properties: {
            goal: { type: 'string', description: 'Optional one-line goal placed at the top of the composed prompt.' },
            workflowId: { type: 'string', description: 'Optional flow id; defaults to this session\'s active canvas.' },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
        },
        async execute(args = {}, exec) {
          const sessionId = exec?.agent?.id ?? ''
          // R4.5 就绪门：Store 构造即置空 state，load 完成前的早期调用会假阴性「还没有画布」
          await store.ready()
          const workflow = args.workflowId
            ? store.state.workflows.find((item) => item.id === args.workflowId)
            : (store.state.workflows.find((item) => item.sessionId === sessionId && !item.archivedAt)
              ?? store.state.workflows.find((item) => item.sessionId === sessionId))
          if (!workflow) return { text: '当前会话还没有画布：先用 flow_plan 画一张，或在画布上手工搭一个流程。' }
          const result = composePrompt(workflow, { goal: args.goal })
          const warns = result.warnings.length > 0
            ? '\n\n> 图的结构提醒：' + result.warnings.map((item) => item.message).join('；')
            : ''
          return { text: result.text + warns }
        },
      })
      toolRegistration.flow_compose = true
      disposers.push(disposeCompose)
      log('flow_compose tool registered')
    } catch (error) {
      toolRegistration.flow_compose = false
      log(`flow_compose tool was not registered: ${error instanceof Error ? error.message : String(error)}`)
    }

    // 人工干预五动作（Task 8 / design §7）：单次一个动作 = 完整事务（revision++ +
    // history 留痕都在 TaskManager 内一次落盘），所以一次调用就产生完整价值，
    // 不需要「先查再改」两个往返。Phase 合法性以 TASK_TRANSITIONS 为单一真源
    // （TaskManager 内部 canTransition），本层不内联比对相位。
    try {
      const disposeTask = register({
        name: 'flow_task',
        description:
          'Drive this session\'s task lifecycle manually: one call performs exactly one of pause, resume, block, complete, clear as a complete transaction (revision bump plus a history entry). Use it when the task itself must change phase and the canvas menus are not at your disposal — pausing or resuming work, reporting a concrete blocking condition, marking the objective complete, or clearing the task to start fresh. Do not use it to publish plans (flow_plan does that) or to report step progress (flow_progress does that). Check ok before reading anything else: when ok is true, task is the post-action task view; when ok is false, error says why and revision (when present) is the current revision to retry with. Errors: REVISION_CONFLICT (stale expectedRevision), PHASE_CONFLICT (the action is not legal from the current phase — read flow_status for the current phase; from blocked the only exit is clear), BLOCK_REASON_REQUIRED (block without detail), PLAN_NOT_CONFIRMED / RUN_NOT_SUCCEEDED (complete preconditions: plan confirmed and run succeeded), NO_TASK (this session has no task yet). If an error is not in this table (INTERNAL means this plugin was assembled degraded, VALIDATION means the call itself was malformed), follow the returned text. complete is terminal: there is no complete→active transition — after completing, the way to start new work is flow_task action clear (the task goes disarmed, history is kept) followed by a fresh flow_plan publish.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: TASK_ACTIONS,
              description: 'Which lifecycle action to perform: pause (active→paused), resume (paused→active), block (active|paused→blocked, needs kind/detail), complete (active→complete, requires the plan confirmed and the run succeeded), clear (any phase→disarmed, keeps history and is the only exit after complete).',
            },
            expectedRevision: {
              type: 'number',
              description: 'Compare-and-set precondition from flow_status: the action applies only if the current task revision equals this value. Omit for last-write-wins; a mismatch is refused and the current revision comes back in revision.',
            },
            kind: {
              type: 'string',
              description: 'Only for action=block: short category of the blocking condition (e.g. run-failed, user-stop). Defaults to user-stop.',
            },
            detail: {
              type: 'string',
              description: 'Only for action=block: the concrete blocking condition — what blocks progress and what you tried. Required; an empty value is refused with BLOCK_REASON_REQUIRED.',
            },
          },
          required: ['action'],
          additionalProperties: false,
        },
        output: {
          // 回传原样 { ok, task?, error?, revision? }（TaskManager 返回值逐字透传：
          // 业务拒绝是任务状态机的合法答复，不是异常——先判 ok 再读 task）。
          // message 一并透传：TaskManager 的拒绝原因在那里，是排障主线索。
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              task: { oneOf: [{ type: 'object' }, { type: 'null' }] },
              error: { type: 'string' },
              revision: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
              message: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['ok', 'text'],
          },
          render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
        },
        async execute(args = {}, exec) {
          const sessionId = exec?.agent?.id ?? ''
          const action = typeof args.action === 'string' ? args.action : ''
          if (!TASK_ACTIONS.includes(action)) {
            return { ok: false, error: 'VALIDATION', text: `未知任务动作 ${action || '(空)'}（可用：${TASK_ACTIONS.join(' / ')}）` }
          }
          if (!tasks) {
            return { ok: false, error: 'INTERNAL', text: '任务服务不可用（本插件装配降级）：画布功能不受影响，任务动作暂不可用。' }
          }
          // CAS 判型同 routes/task.js 口径（casRevision）：传 null/''/boolean 等
          // 「明确不带 CAS」的输入不会变成 0/1 造出伪冲突。
          const expectedRevision = casRevision(args.expectedRevision)
          const result = action === 'block'
            // kind 缺省 user-stop（画布人工停止口径，同 routes/task.js）；detail 不预
            // 放行——空 detail 由 TaskManager 拒（BLOCK_REASON_REQUIRED）。
            ? await tasks.block(sessionId, {
              kind: typeof args.kind === 'string' && args.kind.trim() !== '' ? args.kind.trim() : 'user-stop',
              detail: typeof args.detail === 'string' ? args.detail : '',
            }, expectedRevision)
            : await tasks[action](sessionId, expectedRevision)
          const summarize = () => {
            if (result.ok) {
              const view = result.task ?? null
              const label = { pause: '已暂停', resume: '已恢复', block: '已阻塞', complete: '已完成', clear: '已解除' }[action] ?? action
              const extra = action === 'block' && view?.blocked
                ? `（${view.blocked.kind}：${view.blocked.detail}）`
                : (action === 'clear' ? '（留档不删；flow_plan 再发布即重新武装）' : '')
              return `${label}：phase=${view?.phase ?? 'none'} · revision=${view?.revision ?? 0}${extra}`
            }
            const retry = result.revision !== undefined ? `；当前 revision=${result.revision}（作为 expectedRevision 重试）` : ''
            const why = result.message ? ` — ${result.message}` : ''
            return `任务动作失败（${result.error ?? 'unknown'}）${why}${retry}`
          }
          // 透传 TaskManager 原值 + 人读文本：调用方按 ok/task/error/revision 编程，
          // 模型按 text 读。
          return { ...result, text: summarize() }
        },
      })
      toolRegistration.flow_task = true
      disposers.push(disposeTask)
      log('flow_task tool registered')
    } catch (error) {
      toolRegistration.flow_task = false
      log(`flow_task tool was not registered: ${error instanceof Error ? error.message : String(error)}`)
    }

      return disposeAll
    } catch (error) {
      log(`flow_plan tool was not registered: ${error instanceof Error ? error.message : String(error)}`)
    }

    return disposeAll
  } catch (error) {
    log(`flow_status tool was not registered: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
