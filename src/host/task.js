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

/** maxRounds 默认 50（design §11 关键决策）。 */
export const DEFAULT_MAX_ROUNDS = 50

/** 自动阻塞阈值 5 轮（用户定，宿主原为 3；design §11）。 */
export const AUTO_BLOCK_ROUNDS = 5

/** history 滑动窗口 20 条（design §11：每次 mutate 追加后立即滑窗）。 */
export const HISTORY_WINDOW = 20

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
 * Task 9 的守护断言以本表为单一真源。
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

/** history 追加 + 立即滑窗（>20 删最旧）；revision/at/action/from/to 必填。 */
function recordHistory(task, entry) {
  task.history.push({
    revision: task.revision,
    at: new Date().toISOString(),
    action: entry.action,
    from: entry.from,
    to: entry.to,
    ...(isNonEmptyString(entry.reason) ? { reason: entry.reason } : {}),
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
  // 同一阻塞条件持续累计（中间出现非该条件的轮次即清零）；complete/clear 时整表清零。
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
   * 内部单点：CAS 校验 → body 在草稿上执行 → revision++ → history 追加并滑窗 20。
   * 所有 phase 迁移必经此门（design §4「全迁移 revision++」）。
   * body(task) 先校验后改：返回 { ok:false, error } 表示业务拒绝（不动盘、不 revision++）。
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
        recordHistory(task, { action: outcome.action, from, to: task.phase, reason: outcome.reason })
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
      return { action: 'publish' }
    })
  })

  const settleRound = (sessionId, input = {}) => enqueue(() => {
    const outcome = input?.outcome
    if (!SETTLE_OUTCOMES.includes(outcome)) {
      return Promise.resolve({ ok: false, error: TASK_ERRORS.VALIDATION, message: `outcome 必须是 ${SETTLE_OUTCOMES.join('/')}` })
    }
    return mutateTask(sessionId, undefined, (task) => {
      if (outcome === 'timeout') {
        // 同一阻塞条件（awaiting 超时）连续累计；达 5 轮自动升级 blocked。
        const counter = bumpCounter(sessionId, 'await-timeout', task.roundsStarted)
        if (counter.count >= AUTO_BLOCK_ROUNDS && (task.phase === 'active' || task.phase === 'paused')) {
          autoBlock(task, 'await-timeout', `连续 ${counter.count} 轮计划确认超时（awaiting timeout）`, counter.sinceRound, counter.count)
        }
      } else {
        // 非 timeout：条件不再持续，同 kind 计数清零（避免陈旧计数误伤后续轮）。
        resetCounter(sessionId, 'await-timeout')
      }
      task.planRef = { ...(task.planRef ?? {}), planStatus: outcome, turn: task.roundsStarted }
      return { action: 'settle', reason: isNonEmptyString(input?.reason) ? input.reason.trim() : outcome }
    })
  })

  const noteNodeFailure = (sessionId, input = {}) => enqueue(() => {
    const nodeId = typeof input?.nodeId === 'string' ? input.nodeId.trim() : ''
    const code = typeof input?.code === 'string' ? input.code.trim() : ''
    if (nodeId === '' || code === '') {
      return Promise.resolve({ ok: false, error: TASK_ERRORS.VALIDATION, message: 'nodeId 与 code 均不能为空' })
    }
    return mutateTask(sessionId, undefined, (task) => {
      // 同节点同错误码重复计数，喂自动阻塞（design §4 自动升级第二条路径）。
      const counter = bumpCounter(sessionId, `node:${nodeId}:${code}`, task.roundsStarted)
      if (counter.count >= AUTO_BLOCK_ROUNDS && (task.phase === 'active' || task.phase === 'paused')) {
        autoBlock(task, 'node-error', `节点 ${nodeId} 重复错误码 ${code} 第 ${counter.count} 次`, counter.sinceRound, counter.count)
      }
      return { action: 'node-failure', reason: `${nodeId}:${code}` }
    })
  })

  const pause = (sessionId, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    if (task.phase !== 'active') {
      return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 不允许 pause` }
    }
    task.phase = 'paused'
    return { action: 'pause' }
  }))

  const resume = (sessionId, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    if (task.phase !== 'paused') {
      return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 不允许 resume` }
    }
    task.phase = 'active'
    return { action: 'resume' }
  }))

  const block = (sessionId, input = {}, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    const kind = typeof input?.kind === 'string' ? input.kind.trim() : ''
    const detail = typeof input?.detail === 'string' ? input.detail.trim() : ''
    if (kind === '') {
      return { ok: false, error: TASK_ERRORS.VALIDATION, message: 'kind 不能为空' }
    }
    // detail 空 → 拒：不允许无因阻塞（design §4 硬规则）。
    if (detail === '') {
      return { ok: false, error: TASK_ERRORS.BLOCK_REASON_REQUIRED, message: '阻塞必须带 detail' }
    }
    if (task.phase !== 'active' && task.phase !== 'paused') {
      return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 不允许 block` }
    }
    const counter = bumpCounter(sessionId, `manual:${kind}`, task.roundsStarted)
    task.blocked = { kind, detail, sinceRound: task.roundsStarted, rounds: counter.count }
    task.phase = 'blocked'
    return { action: 'block', reason: `${kind}: ${detail}` }
  }))

  const complete = (sessionId, expectedRevision) => enqueue(() => mutateTask(sessionId, expectedRevision, (task) => {
    if (task.phase === 'complete') {
      return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: '任务已 complete' }
    }
    if (task.phase !== 'active') {
      return { ok: false, error: TASK_ERRORS.PHASE_CONFLICT, message: `phase=${task.phase} 不允许 complete` }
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
        if (task.phase === 'active' || task.phase === 'paused') {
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