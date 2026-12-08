/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
import { ERROR_CODES, FlowError } from './errors.js'
import { NODE_KINDS, normalizeWorkflow, missingReliesOnRefs, clonePlain } from './flow/model.js'
import { DEFAULT_PREFS, clampPref } from './store.js'

export const PLAN_STATUS = Object.freeze({
  IDLE: 'idle',
  AWAITING: 'awaiting',
  CONFIRMED: 'confirmed',
  ADJUSTED: 'adjusted',
  SKIPPED: 'skipped',
  TIMEOUT: 'timeout',

  REPLACED: 'replaced',
})

// R6.2 单一实现：按 kind 构建节点 params（此前三份三元复制，其中子节点那份无条件 agent.task
// 形态——tool.call 子节点丢 name/argsTemplate、human.checkpoint 丢 question，执行期必失败）
export function buildStepParams(raw, kind, title) {
  if (kind === 'agent.task') {
    return { target: 'session', prompt: typeof raw.prompt === 'string' && raw.prompt !== '' ? raw.prompt : title, waitForIdle: false }
  }
  if (kind === 'tool.call') {
    return {
      name: typeof raw.tool === 'string' ? raw.tool : '',
      argsTemplate: typeof raw.args === 'string' && raw.args.trim() !== '' ? raw.args : '{}',
      allowDangerous: raw.allowDangerous === true,
    }
  }
  if (kind === 'human.checkpoint') {
    return { question: typeof raw.prompt === 'string' && raw.prompt !== '' ? raw.prompt : title, options: ['继续', '停止'] }
  }
  return { ...(raw.params && typeof raw.params === 'object' ? raw.params : {}) }
}

// M1：reliesOn 引用校验委托 model.missingReliesOnRefs 单一实现
// （此前与 validateWorkflow 各有一份 titleIds+核对循环，仅文案不同）。
export function checkReliesOn(workflow) {
  return missingReliesOnRefs(workflow).map((miss) => ({ code: 'PHASE_REF_MISSING', message: `「${miss.nodeTitle}」依赖的「${miss.ref}」在图里找不到` }))
}


export function phasesToWorkflow(input, context = {}) {
  const makeId = () => `n_${Math.random().toString(36).slice(2, 8)}`
  const phasesIn = (Array.isArray(input?.phases) ? input.phases : []).filter((phase) => phase && typeof phase === 'object')
  if (phasesIn.length === 0) {
    throw new FlowError(ERROR_CODES.VALIDATION, 'phases 至少需要一个阶段', {
      kind: 'validation',
      source: 'plan',
      hints: ['每个阶段给 title，子工作放进 subtasks'],
    })
  }
  const nodes = []
  const edges = []

  const index = []
  const phases = []
  // 主干收集：push 的先后顺序就是流程脊椎，即 mainPath。
  const mainIds = []
  let previous = null
  const push = (node) => {
    nodes.push(node)
    index.push({ id: node.id, title: node.title, phaseId: node.phaseId, reliesOn: node.reliesOn })
    mainIds.push(node.id)
    if (previous) {
      edges.push({ id: `e_${previous}_${node.id}`, from: previous, fromPort: 'out', to: node.id, fromSide: 'right', toSide: 'left' })
    }
    previous = node.id
  }
  phasesIn.slice(0, 12).forEach((rawPhase, phaseOrder) => {
    const phaseId = makeId()
    const title = typeof rawPhase.title === 'string' && rawPhase.title.trim() !== ''
      ? rawPhase.title.trim().slice(0, 120)
      : `Phase ${phaseOrder + 1}`
    const goal = typeof rawPhase.goal === 'string' && rawPhase.goal !== '' ? rawPhase.goal.slice(0, 500) : undefined
    phases.push({ id: phaseId, title, goal, order: phaseOrder })
    push({
      id: phaseId,
      kind: 'phase',
      phaseId: undefined,
      reliesOn: undefined,
      title,
      pos: { x: 80, y: 80 + phaseOrder * 240 },
      params: { goal, order: phaseOrder },
      onError: 'fail',
    })
    const subtasks = (Array.isArray(rawPhase.subtasks) ? rawPhase.subtasks : []).filter((item) => item && typeof item === 'object')
    subtasks.slice(0, 20).forEach((raw, subtaskIndex) => {
      const stepTitle = typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim().slice(0, 120) : `工作 ${subtaskIndex + 1}`
      const kind = NODE_KINDS.includes(raw.kind) ? raw.kind : 'agent.task'
      const params = buildStepParams(raw, kind, stepTitle)
      push({
        id: makeId(),
        kind,
        phaseId,
        reliesOn: Array.isArray(raw.reliesOn) ? raw.reliesOn.filter((ref) => typeof ref === 'string' && ref !== '') : undefined,
        title: stepTitle,
        pos: { x: 380, y: 80 + phaseOrder * 240 + subtaskIndex * 92 },
        params,
        onError: 'fail',
        note: typeof raw.detail === 'string' ? raw.detail.slice(0, 1000) : undefined,
      })
    })
  })
  const workflow = normalizeWorkflow({
    id: context.workflowId,
    sessionId: context.sessionId,
    name: typeof input?.title === 'string' && input.title !== '' ? input.title.slice(0, 80) : `本轮流程 ${new Date().toLocaleTimeString('zh-CN')}`,
    description: typeof input?.summary === 'string' ? input.summary.slice(0, 1000) : undefined,
    origin: context.origin ?? 'agent-plan',
    mode: input?.mode,
    layout: input?.layout,
    turn: context.turn,
    phases,
    entry: index[0]?.id,
    nodes,
    edges,
    mainPath: mainIds.length > 1 ? mainIds : undefined,
    vars: {},
  })
  const knownIds = new Set(workflow.nodes.map((node) => node.id))
  return { workflow, index, warnings: checkReliesOn(workflow), phases }
}

export function stepsToWorkflow(input, context = {}) {
  if (Array.isArray(input?.phases) && input.phases.length > 0) return phasesToWorkflow(input, context)
  const makeId = () => `n_${Math.random().toString(36).slice(2, 8)}`
  const steps = Array.isArray(input?.steps) ? input.steps.filter((step) => step && typeof step === 'object') : []
  if (steps.length === 0) {
    throw new FlowError(ERROR_CODES.VALIDATION, 'flow_plan 至少需要一个步骤', {
      kind: 'validation',
      source: 'plan',
      hints: ['把本轮要做的事拆成 steps 数组，每项至少给 title'],
    })
  }
  const nodes = []
  const edges = []

  const index = []
  let previous = null
  let y = 80
  for (const step of steps.slice(0, 40)) {
    const title = typeof step.title === 'string' && step.title.trim() !== '' ? step.title.trim().slice(0, 120) : `步骤 ${nodes.length + 1}`
    const kind = NODE_KINDS.includes(step.kind) ? step.kind : 'agent.task'
    const substeps = Array.isArray(step.substeps) ? step.substeps.filter((item) => item && typeof item === 'object') : []
    const params = buildStepParams(step, kind, title)
    const id = makeId()
    if (kind === 'group.steps' || substeps.length > 0) {
      const groupId = makeId()
      nodes.push({
        id: groupId,
        kind: 'group.steps',
        title,
        pos: { x: 80, y },
        params: { note: typeof step.detail === 'string' ? step.detail.slice(0, 500) : undefined },
        onError: 'fail',
        parentId: undefined,
      })
      let childY = y
      const childIds = []
      for (const [childIndex, child] of substeps.slice(0, 20).entries()) {
        const childId = makeId()
        const childTitle = typeof child.title === 'string' && child.title !== '' ? child.title.slice(0, 120) : `${title} · ${String.fromCharCode(97 + childIndex)}`
        nodes.push({
          id: childId,
          kind: NODE_KINDS.includes(child.kind) ? child.kind : 'agent.task',
          title: childTitle,
          pos: { x: 400, y: childY },
          params: buildStepParams(child, NODE_KINDS.includes(child.kind) ? child.kind : 'agent.task', childTitle),
          onError: 'fail',
          parentId: groupId,
        })
        childIds.push(childId)
        childY += 104
      }
      y += 140
      if (previous) edges.push({ id: `e_${previous}_${groupId}`, from: previous, fromPort: 'out', to: groupId, fromSide: 'right', toSide: 'left' })
      previous = groupId
      index.push({ id: groupId, title, children: childIds })
      continue
    }
    nodes.push({
      id,
      kind,
      title,
      pos: { x: 80, y },
      params,
      onError: step.optional === true ? 'skip' : 'fail',
      ...(Array.isArray(step.reliesOn)
        ? { reliesOn: step.reliesOn.filter((ref) => typeof ref === 'string' && ref !== '').slice(0, 16) }
        : {}),
      parentId: undefined,
    })
    if (previous) edges.push({ id: `e_${previous}_${id}`, from: previous, fromPort: 'out', to: id, fromSide: 'right', toSide: 'left' })
    previous = id
    index.push({ id, title })
    y += 130
  }
  const entry = index[0]?.id
  const workflow = normalizeWorkflow({
    id: context.workflowId,
    sessionId: context.sessionId,
    mode: input?.mode,
    layout: input?.layout,
    turn: context.turn,
    name: typeof input?.title === 'string' && input.title !== '' ? input.title.slice(0, 80) : `本轮流程 ${new Date().toLocaleTimeString('zh-CN')}`,
    description: typeof input?.summary === 'string' ? input.summary.slice(0, 1000) : undefined,
    origin: 'agent-plan',
    entry,
    nodes,
    edges,
    vars: {},
  })
  return {
    workflow,
    index,
    warnings: checkReliesOn(workflow),
    phases: [],
  }
}

export function createPlanManager(deps) {
  const { store } = deps
  const log = typeof deps.log === 'function' ? deps.log : () => {}
  // 状态水源移交（任务管理重构 Task 3 / design §5）：任务生命周期真源是
  // TaskManager（phase/revision/轮次/阻塞/持久化），plans Map 退化为「本轮
  // awaiting 工作区」——steps 快照、waiters、turn。两者分工：
  //   publish / publishIntoLane → tasks.publish（无任务则顺带 create，否则续轮）
  //   settle                   → 先 tasks.settleRound 落状态，再 splice waiters
  // tasks 缺省（旧装配、未接线的单测）时所有 task 接线静默跳过：publish 返回值
  // task 为 null，其余行为与移交前逐字一致。
  const tasks = deps.tasks && typeof deps.tasks.publish === 'function' ? deps.tasks : null

  const plans = new Map()

  const keyOf = (sessionId) => sessionId || 'global'

  const read = (sessionId) => plans.get(keyOf(sessionId)) ?? null

  // plan 侧 settle 状态 → TaskManager settleRound outcome（取值与
  // task.js SETTLE_OUTCOMES 对齐；IDLE/AWAITING 不是轮次结论，不映射）。
  const SETTLE_OUTCOME_BY_STATUS = Object.freeze({
    [PLAN_STATUS.CONFIRMED]: 'confirmed',
    [PLAN_STATUS.ADJUSTED]: 'adjusted',
    [PLAN_STATUS.SKIPPED]: 'skipped',
    [PLAN_STATUS.TIMEOUT]: 'timeout',
    [PLAN_STATUS.REPLACED]: 'replaced',
  })

  /** maxRounds 单一真源：prefs.taskMaxRounds 经 clampPref 钳制（M11），缺省 50。 */
  const taskMaxRounds = () => clampPref('taskMaxRounds', store.state?.prefs?.taskMaxRounds, DEFAULT_PREFS.taskMaxRounds)

  /**
   * publish 的 task 接线（Task 3）：无任务则顺带 create，否则续轮。
   * objective 取本轮画布名；无标题的续轮沿用原 objective——不拿「本轮流程
   * HH:mm:ss」这类时间戳覆写已确立的目标。任务侧拒绝（blocked 后 publish 的
   * PHASE_CONFLICT 等）只留痕不抛出：画布发布是主路径，等待方不能被任务
   * 相位冲突卡死；轮次是否消耗由 TaskManager 的迁移矩阵决定。
   */
  async function publishTaskRound(sessionId, workflowName, input) {
    if (!tasks) return null
    const existing = tasks.get(sessionId) ?? null
    const titled = typeof input?.title === 'string' && input.title.trim() !== '' ? input.title.trim().slice(0, 500) : ''
    const objective = titled !== ''
      ? titled
      : (existing?.objective ?? (typeof workflowName === 'string' && workflowName !== '' ? workflowName : '本轮流程'))
    try {
      const result = await tasks.publish(sessionId, {
        objective,
        maxRounds: taskMaxRounds(),
        ...(input?.nodeStatus && typeof input.nodeStatus === 'object' && !Array.isArray(input.nodeStatus) ? { nodeStatus: input.nodeStatus } : {}),
      })
      if (!result.ok) {
        log(`task publish 未受理（session ${sessionId || '(none)'}）：${result.error ?? 'unknown'}${result.message ? ` — ${result.message}` : ''}`)
        return null
      }
      return result.task
    } catch (error) {
      log(`task publish 异常（session ${sessionId || '(none)'}）：${error?.message ?? error}`)
      return null
    }
  }

  /**
   * settle 的 task 接线（Task 3）：把本轮结论（confirmed/adjusted/skipped/
   * timeout/replaced）落成 task.planRef.planStatus。awaiting 超时同样经此
   * 落 outcome='timeout'，计入 TaskManager 的 await-timeout 计数器（5 轮自动
   * 阻塞，阈值见 task.js AUTO_BLOCK_ROUNDS）。
   * 任务侧拒绝（complete/disarmed 终态守卫、自动阻塞升级）只留痕：画布侧
   * settle 的硬语义是「waiters 必解」，等待方不能因任务相位冲突永远挂起。
   */
  async function settleTaskRound(sessionId, status, extra) {
    if (!tasks) return null
    const outcome = SETTLE_OUTCOME_BY_STATUS[status]
    if (!outcome) return null
    try {
      const result = await tasks.settleRound(sessionId, {
        outcome,
        ...(typeof extra?.reason === 'string' && extra.reason.trim() !== '' ? { reason: extra.reason.trim().slice(0, 500) } : {}),
        ...(extra?.nodeStatus && typeof extra.nodeStatus === 'object' && !Array.isArray(extra.nodeStatus) ? { nodeStatus: extra.nodeStatus } : {}),
      })
      if (!result.ok) {
        log(`task settleRound 未受理（session ${sessionId || '(none)'}，${status}）：${result.error ?? 'unknown'}${result.message ? ` — ${result.message}` : ''}`)
        return null
      }
      return result.task
    } catch (error) {
      log(`task settleRound 异常（session ${sessionId || '(none)'}，${status}）：${error?.message ?? error}`)
      return null
    }
  }

  // 子代理泳道追加（用户指令②）：本会话存在 inherit 画布时，flow_plan 的产出
  // 追加到该画布的 sub 泳道（每轮替换 sub 内容，父级 main 泳道永保留）。
  // 衔接边 main 末节点 → sub 入口 + sub 入口 reliesOn，让布局引擎天然分列。
  async function publishIntoLane(inherited, sessionId, input) {
    const previous = read(sessionId)
    const turn = Math.max(inherited.turn ?? 0, previous?.turn ?? 0) + 1
    const built = stepsToWorkflow(input, { sessionId, turn })
    const saved = await store.mutate((state) => {
      const live = state.workflows.find((item) => item.id === inherited.id)
      if (!live) return null
      const mainLane = (Array.isArray(live.lanes) ? live.lanes : []).find((lane) => lane.id === 'main')
      const mainIds = new Set(mainLane?.nodeIds ?? [])
      // 1) 清掉旧 sub 泳道（非 main 泳道节点 + 关联边 + 空容器 phase）
      const keepNodes = []
      for (const node of live.nodes) {
        if (!mainIds.has(node.id)) continue
        keepNodes.push(node)
      }
      const keptIds = new Set(keepNodes.map((node) => node.id))
      live.nodes = keepNodes
      live.edges = (live.edges ?? []).filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to))
      // 2) 克隆新计划全部节点与边（id 重映射）追加为 sub 泳道
      const subLaneIds = []
      const idMap = new Map()
      for (const raw of built.workflow.nodes) {
        const nextId = `n_${Math.random().toString(36).slice(2, 8)}`
        idMap.set(raw.id, nextId)
        subLaneIds.push(nextId)
      }
      const mainLast = mainLane?.nodeIds?.[mainLane.nodeIds.length - 1]
      for (const raw of built.workflow.nodes) {
        const nextId = idMap.get(raw.id)
        live.nodes.push({
          ...clonePlain(raw),
          id: nextId,
          sessionId: undefined,
          // 入口节点挂 reliesOn 衔接父级末节点 → 拓扑深度上 sub 单元整体晚于 main
          ...(raw.id === built.workflow.entry && mainLast ? { reliesOn: [mainLast] } : {}),
        })
      }
      for (const raw of built.workflow.edges) {
        const from = idMap.get(raw.from)
        const to = idMap.get(raw.to)
        if (!from || !to) continue
        live.edges.push({ ...clonePlain(raw), id: `e_${from}_${to}`, from, to })
      }
      // 3) 衔接边：父级末节点 → sub 入口
      const subEntry = idMap.get(built.workflow.entry)
      if (mainLast && subEntry && !live.edges.some((edge) => edge.from === mainLast && edge.to === subEntry)) {
        live.edges.push({ id: `e_${mainLast}_${subEntry}`, from: mainLast, fromPort: 'out', to: subEntry, fromSide: 'right', toSide: 'left' })
      }
      // 4) 泳道元数据：main 保留 + sub 替换为当前轮计划
      live.lanes = [
        { id: 'main', label: '父级', nodeIds: [...keptIds] },
        { id: 'sub', label: '子代理', nodeIds: subLaneIds },
      ]
      live.turn = turn
      // 追加后节点 pos 是 stepsToWorkflow 的初始值（小范围堆叠），标记客户端重新布局。
      live.needsLayout = true
      live.updatedAt = new Date().toISOString()
      return live
    })
    if (!saved) {
      // inherit 画布已被删除：回退为普通发布
      return publish(sessionId, input)
    }
    const plan = {
      sessionId,
      workflowId: saved.id,
      workflowName: saved.name,
      turn,
      status: PLAN_STATUS.AWAITING,
      updatedAt: new Date().toISOString(),
      steps: built.index,
      mode: saved.mode,
      layout: saved.layout,
      phases: Array.isArray(built.workflow.phases) ? built.workflow.phases : [],
      warnings: Array.isArray(built.warnings) ? built.warnings : [],
      waiters: [],
    }
    // R4.1 容量上限（LRU 50）：plans Map 此前只增不清，随会话数无界累积
    if (plans.size >= 50) {
      const oldest = plans.keys().next().value
      if (oldest !== undefined && !plans.get(oldest)?.waiters?.length) plans.delete(oldest)
    }
    plans.set(keyOf(sessionId), plan)
    log(`plan appended into lane for session ${sessionId || '(none)'} turn ${turn} (workflow ${saved.id}, +${built.workflow.nodes.length} nodes)`)
    // 状态水源移交：泳道发布同样续一轮任务轮次（任务无会话区分，画布泳道只是呈现）。
    const task = await publishTaskRound(sessionId, built.workflow.name, input)
    return { plan, workflow: saved, task }
  }

  async function publish(sessionId, input) {
    const inherited = store.state.workflows.find((item) => item.sessionId === sessionId && item.origin === 'inherit' && !item.archivedAt)
    if (inherited) return publishIntoLane(inherited, sessionId, input)
    const previous = read(sessionId)
    if (previous && previous.waiters.length > 0) {
      // REPLACED 也走 settle（Task 3）：先 tasks.settleRound({outcome:'replaced'})
      // 再解旧等待方。此处不 await——settleTaskRound 对 tasks.settleRound 的
      // enqueue 是同步发生的（async 体首 await 前执行完），写队列顺序因此保证
      // 「replaced 落盘 → 新 publish 续轮」；await 只会平白拖慢发布路径。
      void settle(sessionId, PLAN_STATUS.REPLACED, { reason: '被本轮的新计划替换' }).catch(() => {})
    }
    const turn = (previous?.turn ?? 0) + 1
    const adopted = previous?.workflowId
      ?? store.state.workflows.find((item) => item.sessionId === sessionId && item.origin === 'session' && !item.archivedAt)?.id
    const { workflow, index, warnings } = stepsToWorkflow(input, { workflowId: adopted, sessionId, turn })
    const saved = await store.mutate((state) => {
      const existing = state.workflows.findIndex((item) => item.id === workflow.id)
      if (existing >= 0) state.workflows[existing] = workflow
      else state.workflows.push(workflow)
      return workflow
    })
    const plan = {
      sessionId,
      workflowId: saved.id,
      workflowName: saved.name,
      turn,
      status: PLAN_STATUS.AWAITING,
      updatedAt: new Date().toISOString(),
      steps: index,

      mode: workflow.mode,
      layout: workflow.layout,
      phases: Array.isArray(workflow.phases) ? workflow.phases : [],
      warnings: Array.isArray(warnings) ? warnings : [],

      waiters: [],
    }
    // R4.1 容量上限（LRU 50）：plans Map 此前只增不清，随会话数无界累积
    if (plans.size >= 50) {
      const oldest = plans.keys().next().value
      if (oldest !== undefined && !plans.get(oldest)?.waiters?.length) plans.delete(oldest)
    }
    plans.set(keyOf(sessionId), plan)
    log(`plan published for session ${sessionId || '(none)'} turn ${turn} (${index.length} steps, workflow ${saved.id})`)
    // 状态水源移交：无任务则 create，否则续轮。画布落盘之后才落任务状态——
    // 任务侧的 planRef 只描述「已发布的画布」，画布写失败时不该留下轮次。
    const task = await publishTaskRound(sessionId, workflow.name, input)
    return { plan, workflow: saved, task }
  }

  // 状态水源移交（Task 3）：settle 现为 async——先 await tasks.settleRound 把
  // 本轮结论落进任务状态（revision++、planRef.planStatus、await-timeout 计数），
  // 再 splice waiters 解等待。顺序不可反：反了等待方会在 settleRound 落盘前
  // 读到旧状态（planStatus 还是上一轮的），「确认后立即查任务」会读到陈旧相位。
  // 任务侧拒绝只留痕不中断（见 settleTaskRound）——waiters 必解是硬语义。
  async function settle(sessionId, status, extra = {}) {
    const plan = read(sessionId)
    if (!plan) return null
    await settleTaskRound(sessionId, status, extra)
    plan.status = status
    plan.updatedAt = new Date().toISOString()
    const waiters = plan.waiters.splice(0, plan.waiters.length)
    const result = {
      status,
      turn: plan.turn,
      workflowId: plan.workflowId,
      workflowName: plan.workflowName,
      steps: plan.steps,
      ...extra,
    }
    for (const resolve of waiters) {
      try {
        resolve(result)
      } catch {
      }
    }
    return result
  }

  async function confirm(sessionId, workflowInput) {
    const plan = read(sessionId)
    if (!plan) {
      throw new FlowError(ERROR_CODES.NOT_FOUND, '当前没有等待确认的计划', { kind: 'not-found', source: 'plan' })
    }
    let adjusted = false
    if (workflowInput && typeof workflowInput === 'object') {
      const normalized = normalizeWorkflow({ ...workflowInput, id: plan.workflowId })
      await store.mutate((state) => {
        const index = state.workflows.findIndex((item) => item.id === plan.workflowId)
        if (index >= 0) state.workflows[index] = normalized
      })
      adjusted = true
      // adjusted 回读（用户指令）：flow_plan 返回给模型的 steps 必须是用户调整后的
      // 画布，而不是发布时快照——否则模型按旧计划执行。容器（group/phase）带 children。
      // M4：children 收集预建索引（原每个顶层节点一次全表 filter = O(N^2)）
      const childIndex = new Map()
      for (const child of normalized.nodes) {
        const keys = [child.parentId, child.phaseId]
        for (const key of keys) {
          if (typeof key !== 'string' || key === '') continue
          if (!childIndex.has(key)) childIndex.set(key, [])
          childIndex.get(key).push(child.id)
        }
      }
      plan.steps = normalized.nodes
        .filter((item) => !item.parentId)
        .slice(0, 40)
        .map((item) => ({
          id: item.id,
          title: item.title,
          ...(item.kind === 'group.steps' || item.kind === 'phase'
            ? {
              children: (childIndex.get(item.id) ?? []).slice(0, 20),
            }
            : {}),
        }))
    }
    return settle(sessionId, adjusted ? PLAN_STATUS.ADJUSTED : PLAN_STATUS.CONFIRMED)
  }

  // skip 返回 Promise（settle 现为 async）：调用方必须 await，否则拿到的是
  // Promise 而非 settle 结果，且任务侧 skipped 落盘会与响应竞态。
  function skip(sessionId, reason) {
    return settle(sessionId, PLAN_STATUS.SKIPPED, { reason })
  }

  function waitFor(sessionId, timeoutMs, signal) {
    const plan = read(sessionId)
    if (!plan) return Promise.resolve({ status: PLAN_STATUS.IDLE })
    const waitMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 120000
    return new Promise((resolve) => {
      let timer
      const finish = (value) => {
        clearTimeout(timer)
        // R4.3 abort 摘除：此前只 resolve 不摘 waiter——残留 waiter 让 describe().waiting
        // 虚报 true，下次 settle 还会对已 resolve 的 finish 重放调用
        const index = plan.waiters.indexOf(finish)
        if (index >= 0) plan.waiters.splice(index, 1)
        resolve(value)
      }
      plan.waiters.push(finish)
      if (signal) {
        const onAbort = () => finish({ status: PLAN_STATUS.IDLE, reason: 'aborted', turn: plan.turn, workflowId: plan.workflowId })
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      timer = setTimeout(() => {
        // 超时结论同样经 settle 落任务状态（outcome='timeout' 计入 await-timeout
        // 计数器，5 轮自动阻塞）。settle 现为 async：无 plan 时它返回 null，
        // 此时自行解等待（plan 已被 LRU 淘汰等边界），返回值/异常都不是错误路径。
        void settle(sessionId, PLAN_STATUS.TIMEOUT, { reason: `等待确认超过 ${waitMs}ms` })
          .then((result) => {
            if (result === null) resolve({ status: PLAN_STATUS.TIMEOUT, turn: plan.turn, workflowId: plan.workflowId })
          })
          .catch(() => resolve({ status: PLAN_STATUS.TIMEOUT, turn: plan.turn, workflowId: plan.workflowId }))
      }, waitMs)
    })
  }

  return {
    publish,
    confirm,
    skip,
    waitFor,
    read,

    describe(sessionId) {
      const plan = read(sessionId)
      if (!plan) return { status: PLAN_STATUS.IDLE }
      return {
        status: plan.status,
        turn: plan.turn,
        workflowId: plan.workflowId,
        workflowName: plan.workflowName,
        updatedAt: plan.updatedAt,
        steps: plan.steps,
        mode: plan.mode,
        layout: plan.layout,
        phases: plan.phases,
        warnings: plan.warnings ?? [],
        waiting: plan.waiters.length > 0,
      }
    },
  }
}
