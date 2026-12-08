/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
import { toErrorEnvelope } from '../errors.js'
import { HANDLERS, NodeError } from './handlers.js'
import { buildGraph, edgesFromPort, reachableFrom, validateWorkflow } from './model.js'
import { runExpr } from './expr.js'

const MAX_FRAMES = 2000

const MAX_RUNS = 20

export class RunRegistry {
  constructor(options = {}) {
    this.maxRuns = options.maxRuns ?? MAX_RUNS
    this.maxFrames = options.maxFrames ?? MAX_FRAMES

    this.runs = new Map()

    this.subscribers = new Map()

    this.checkpoints = new Map()

    // 任务钩子注入（Task 4 / design §5「scheduler 持 tasks 引用」）：TaskManager
    // 由 index.js 装配后经此处下发，executeRun 与 GraphRunner 都从它取。
    // 缺省 null——旧装配（未注入 tasks）时本文件全部任务接线静默跳过，
    // 调度行为与接线前逐字一致（与 plan.js 的 null 降级同构，双轨安全）。
    this.tasks = normalizeTasks(options.tasks)
  }

  add(record) {
    this.runs.set(record.id, record)
    const ids = [...this.runs.keys()]
    while (ids.length > this.maxRuns) {
      const oldest = ids.shift()
      if (oldest === undefined) break
      const candidate = this.runs.get(oldest)
      if (candidate && candidate.status === 'running') {
        ids.push(oldest)
        break
      }
      this.runs.delete(oldest)
      this.subscribers.delete(oldest)
    }
    return record
  }

  get(id) {
    return this.runs.get(id)
  }

  list() {
    return [...this.runs.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  emit(runId, frame) {
    const record = this.runs.get(runId)
    if (!record) return null
    const full = {
      seq: record.nextSeq++,
      ts: Date.now(),
      type: frame.type,
      nodeId: frame.nodeId,
      edgeId: frame.edgeId,
      data: frame.data,
    }
    record.frames.push(full)
    if (record.frames.length > this.maxFrames) record.frames.splice(0, record.frames.length - this.maxFrames)
    for (const listener of this.subscribers.get(runId) ?? []) {
      try {
        listener(full)
      } catch {
      }
    }
    return full
  }

  subscribe(runId, listener) {
    if (!this.subscribers.has(runId)) this.subscribers.set(runId, new Set())
    this.subscribers.get(runId).add(listener)
    return () => {
      this.subscribers.get(runId)?.delete(listener)
    }
  }

  framesSince(runId, since) {
    const record = this.runs.get(runId)
    if (!record) return []
    const from = Number.isFinite(Number(since)) ? Number(since) : 0
    return record.frames.filter((frame) => frame.seq > from)
  }

  requestCheckpoint(runId, nodeId, resolve) {
    this.checkpoints.set(`${runId}:${nodeId}`, { resolve, nodeId })
  }

  answerCheckpoint(runId, nodeId, answer) {
    const key = `${runId}:${nodeId}`
    const entry = this.checkpoints.get(key)
    if (!entry) return false
    this.checkpoints.delete(key)
    entry.resolve(answer)
    return true
  }

  clearCheckpoints(runId) {
    for (const [key, entry] of [...this.checkpoints.entries()]) {
      if (key.startsWith(`${runId}:`)) {
        this.checkpoints.delete(key)
        entry.resolve('（运行已结束，未收到回答）')
      }
    }
  }
}

export function createRunRecord(options) {
  return {
    id: options.id,
    workflowId: options.workflowId,
    workflowName: options.workflowName ?? '',
    workflowRevision: options.workflowRevision ?? '',
    parentRunId: options.parentRunId ?? null,
    sessionId: options.sessionId ?? null,
    status: 'queued',
    startedAt: Date.now(),
    endedAt: null,
    nodes: {},
    cursor: [],
    vars: Object.fromEntries(Object.entries(options.vars ?? {}).filter(([, value]) => typeof value === 'string')),
    frames: [],
    nextSeq: 1,
    error: null,
    paused: false,
    controller: new AbortController(),
  }
}

/**
 * 规范化 tasks 引用（Task 4）：只认「带 attachRun/onRunEnd 方法面」的对象，
 * 其余（undefined / 旧装配 / 测试 stub 残面）一律降级 null——接线后生产恒在，
 * 但降级路径必须永远可走（双轨安全）。
 */
function normalizeTasks(tasks) {
  if (!tasks || typeof tasks.attachRun !== 'function' || typeof tasks.onRunEnd !== 'function') return null
  return tasks
}

/**
 * 任务钩子的会话归属（Task 4）：只有顶层 run 挂任务。子流程与父 run 共享同一条
 * 任务（每会话一条），子 run 挂上去会把父 run 的 runRef 覆写成子 runId，父 run
 * 结束时再覆写回来——徽章/详情页会看到一次无意义的「执行中」闪跳。
 */
function taskSessionOf(record) {
  if (!record || record.parentRunId) return ''
  return typeof record.sessionId === 'string' ? record.sessionId : ''
}

/**
 * 钩子①：run start → tasks.attachRun(sessionId, runId)（design §5）。
 * await 是有意的：它与后续 noteNodeFailure / onRunEnd 走同一条 TaskManager 写
 * 队列，先落盘才可能有后续；且 store.mutate 是同步体（防抖落盘），代价是微秒级。
 * 失败只留痕不打断运行——任务状态是旁路观察面，不是调度门禁。
 */
async function attachTaskRun(tasks, sessionId, runId, logger) {
  if (!tasks || sessionId === '') return
  try {
    const result = await tasks.attachRun(sessionId, runId)
    if (result && result.ok === false) {
      logger(`task attachRun 未受理（${result.error ?? 'unknown'}）：session ${sessionId}，run ${runId}`)
    }
  } catch (error) {
    logger(`task attachRun 异常：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 钩子②：run end → tasks.onRunEnd(sessionId, status, extra)（design §5）。
 * failed → 立即 blocked（kind='run-failed'，detail 含 nodeId/code/message）；
 * succeeded 且 plan confirmed → 自动 complete（TaskManager 内裁决）。
 * extra 只在 failed 时有意义，取 record.error 的三字段（message 可能很长，
 * 截断由 task.js 的 detail 承载前在此有界）。
 */
async function endTaskRun(tasks, sessionId, status, record, logger) {
  if (!tasks || sessionId === '') return
  const failure = record?.error ?? {}
  try {
    const result = await tasks.onRunEnd(sessionId, status, {
      nodeId: typeof failure.nodeId === 'string' ? failure.nodeId : undefined,
      code: typeof failure.code === 'string' ? failure.code : undefined,
      message: typeof failure.message === 'string' ? failure.message.slice(0, 300) : undefined,
    })
    if (result && result.ok === false) {
      logger(`task onRunEnd 未受理（${result.error ?? 'unknown'}）：session ${sessionId}，run ${record?.id}`)
    }
  } catch (error) {
    logger(`task onRunEnd 异常：${error instanceof Error ? error.message : String(error)}`)
  }
}

function nodeSlot(node) {
  return {
    nodeId: node.id,
    kind: node.kind,
    title: node.title,
    status: 'pending',
    attempt: 0,
    startedAt: null,
    endedAt: null,
    input: null,
    output: null,
    branch: null,
    error: null,
    toolCalls: [],
    iterations: 0,
  }
}

class GraphRunner {

  constructor(deps) {
    this.record = deps.record
    this.registry = deps.registry
    this.workflow = deps.workflow
    this.graph = deps.graph
    this.services = deps.services
    this.store = deps.store
    this.errors = deps.errors
    this.limits = deps.limits
    this.logger = deps.logger
    this.selection = deps.selection
    this.cwd = deps.cwd
    this.workspaceId = deps.workspaceId
    this.runSubflow = deps.runSubflow
    this.depth = deps.depth ?? 0
    this.sessionId = this.record.sessionId ?? undefined
    this.agent = deps.agent

    this.allowed = deps.allowed

    // 任务钩子（Task 4）：TaskManager 引用（normalizeTasks 已规范化，可为 null）。
    // 循环体/嵌套 runner 经 describe() 透传——同一会话同一任务，不复制引用。
    this.tasks = deps.tasks ?? null

    this.pending = new Set(deps.initial ?? [])

    this.settled = new Map()

    this.activatedEdges = new Set()
  }

  /**
   * 任务钩子（Task 4）：节点硬失败上报 tasks.noteNodeFailure({nodeId, code})——
   * 计入 TaskManager 的 node:<nodeId>:<code> 计数器（同节点同错误码 5 次自动
   * 阻塞，design §4 自动升级第二条路径）。
   * 火发不等：它与 run end 的 onRunEnd 在同一条写队列上，settleFailed 先入队、
   * onRunEnd 后入队，落盘顺序因此固定为 node-failure → run-ended。
   * 只在致命失败分支调用（onError: skip / fallback 是既定容忍，不算故障信号）。
   */
  noteNodeFailure(nodeId, code) {
    const tasks = this.tasks
    const sessionId = typeof this.sessionId === 'string' ? this.sessionId : ''
    if (!tasks || sessionId === '' || typeof nodeId !== 'string' || nodeId === '' || typeof code !== 'string' || code === '') return
    try {
      const pending = tasks.noteNodeFailure(sessionId, { nodeId, code })
      if (pending && typeof pending.catch === 'function') {
        pending.catch((error) => {
          this.logger?.(`task noteNodeFailure 异常：${error?.message ?? error}`)
        })
      }
    } catch (error) {
      this.logger?.(`task noteNodeFailure 异常：${error?.message ?? error}`)
    }
  }

  get aborted() {
    return this.record.controller.signal.aborted
  }

  inEdges(id) {
    return (this.graph.inc.get(id) ?? []).filter((edge) => this.allowed.has(edge.from))
  }

  outEdges(id) {
    return (this.graph.out.get(id) ?? []).filter((edge) => this.allowed.has(edge.to))
  }

  maybeEnqueue(id) {
    if (!this.allowed.has(id) || this.settled.has(id) || this.pending.has(id)) return
    const ins = this.inEdges(id)
    if (ins.length === 0) {
      this.pending.add(id)
      return
    }
    const node = this.graph.nodes.get(id)
    const mode = node?.kind === 'flow.join' ? node.params?.mode : 'all'
    const anySettled = ins.some((edge) => this.settled.has(edge.from))
    const anyActivated = ins.some((edge) => this.activatedEdges.has(edge.id))
    if ((mode === 'any' || mode === 'first') && anySettled && anyActivated) {
      this.pending.add(id)
      return
    }
    const allSettled = ins.every((edge) => this.settled.has(edge.from))
    if (allSettled && anyActivated) this.pending.add(id)
  }

  activate(nodeId, ports) {
    for (const port of ports) {
      for (const edge of this.outEdges(nodeId)) {
        if (edge.fromPort !== port) continue
        this.activatedEdges.add(edge.id)
        this.registry.emit(this.record.id, { type: 'edge.traverse', nodeId, edgeId: edge.id, data: { port } })
        this.maybeEnqueue(edge.to)
      }
    }
  }

  async waitWhilePaused() {
    while (this.record.paused && !this.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    return !this.aborted
  }

  async run() {
    while (this.pending.size > 0) {
      if (!(await this.waitWhilePaused())) return 'cancelled'
      const wave = [...this.pending]
      this.pending.clear()
      const chunk = Math.max(1, Math.min(8, Number(this.limits.maxParallel) || 3))
      for (let index = 0; index < wave.length; index += chunk) {
        if (!(await this.waitWhilePaused())) return 'cancelled'
        const slice = wave.slice(index, index + chunk)
        await Promise.all(slice.map((id) => this.runNode(id)))
        if (this.record.status === 'failed') return 'failed'
      }
    }
    return this.record.status === 'failed' ? 'failed' : 'ok'
  }

  async runNode(id) {
    const node = this.graph.nodes.get(id)
    if (!node) {
      this.settled.set(id, 'skipped')
      return
    }
    const slot = this.record.nodes[id] ?? (this.record.nodes[id] = nodeSlot(node))
    const handler = HANDLERS[node.kind]
    if (!handler || typeof handler.run !== 'function') {
      this.settleFailed(id, slot, new NodeError('NO_HANDLER', `没有 ${node.kind} 的处理器`), node)
      return
    }

    const last = this.lastOutputOf(id)
    const retryMax = Math.max(0, Number(node.retry?.max) || 0)
    let attempt = 0
    for (;;) {
      attempt += 1
      slot.attempt = attempt
      slot.status = 'running'
      slot.startedAt = Date.now()
      if (!this.record.cursor.includes(id)) this.record.cursor.push(id)
      this.registry.emit(this.record.id, { type: 'node.enter', nodeId: id, data: { attempt, kind: node.kind, title: node.title } })

      try {
        const result = await this.invokeHandler(node, handler, last, slot)
        slot.status = 'succeeded'
        slot.endedAt = Date.now()
        slot.output = result?.output ?? null
        slot.branch = Array.isArray(result?.ports) ? result.ports.join(',') : null
        this.settled.set(id, 'succeeded')
        this.removeCursor(id)
        this.registry.emit(this.record.id, {
          type: 'node.exit',
          nodeId: id,
          data: { status: 'succeeded', ports: result?.ports ?? ['out'], output: summarize(slot.output), ms: slot.endedAt - slot.startedAt },
        })
        this.activate(id, Array.isArray(result?.ports) ? result.ports : ['out'])
        return
      } catch (error) {
        const isTimeout = error instanceof NodeError && error.code === 'TIMEOUT'
        const isCancelled = error instanceof NodeError && error.code === 'CANCELLED'
        if (isCancelled && this.aborted) {
          slot.status = 'cancelled'
          slot.endedAt = Date.now()
          slot.error = { message: '已取消', code: 'CANCELLED' }
          this.settled.set(id, 'cancelled')
          this.removeCursor(id)
          this.registry.emit(this.record.id, { type: 'node.exit', nodeId: id, data: { status: 'cancelled' } })
          return
        }
        const retryable = !(node.kind === 'tool.call' && node.params?.allowRetry !== true)
        if (!isTimeout && retryMax > 0 && !retryable && attempt === 1) {
          this.registry.emit(this.record.id, { type: 'log', nodeId: id, data: { level: 'warn', message: '该节点有副作用，按策略不重试（可在节点参数里打开 allowRetry）' } })
        }
        if (!isTimeout && attempt <= retryMax && retryable) {
          const backoff = Math.max(0, Number(node.retry?.backoffMs) || 500) * Math.max(1, attempt)
          this.registry.emit(this.record.id, { type: 'log', nodeId: id, data: { level: 'warn', message: `第 ${attempt} 次失败，${backoff}ms 后重试：${messageOf(error)}` } })
          await new Promise((resolve) => setTimeout(resolve, Math.min(backoff, 30000)))
          continue
        }
        this.settleFailed(id, slot, error, node)
        return
      }
    }
  }

  async invokeHandler(node, handler, last, slot) {
    const timeoutMs = Number(node.timeoutMs) > 0 ? Number(node.timeoutMs) : Number(this.limits.nodeTimeoutMs) || 600000
    const controller = new AbortController()
    const onOuterAbort = () => controller.abort()
    this.record.controller.signal.addEventListener('abort', onOuterAbort, { once: true })
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new NodeError('TIMEOUT', `节点超时（${timeoutMs}ms）`))
      }, timeoutMs)
    })
    const runCtx = {
      runId: this.record.id,
      workflow: this.workflow,
      node,
      sessionId: this.sessionId,
      workspaceId: this.workspaceId,
      cwd: this.cwd,
      agent: this.agent,
      vars: this.record.vars,
      outputs: this.outputsView(),
      last,
      signal: controller.signal,
      emit: (frame) => this.registry.emit(this.record.id, { ...frame, nodeId: frame.nodeId ?? node.id }),
      log: (level, message) => this.registry.emit(this.record.id, { type: 'log', nodeId: node.id, data: { level, message } }),
      checkpoint: (request) => this.checkpoint(node, request),
      services: this.services,
      store: this.store,
      selection: this.selection,
      limits: this.limits,
      depth: this.depth,
      runSubflow: this.runSubflow,
    }
    try {
      if (node.kind === 'tool.call') slot.toolCalls.push({ callId: `${node.id}:pending`, name: String(node.params?.name ?? ''), status: 'running' })
      if (node.kind === 'flow.loop') return await this.runLoop(node, runCtx, handler)
      if (node.kind === 'group.steps') return await this.runGroup(node, runCtx, handler)
      // H3 修复：race 超时赢出后，handler.run 若随后 reject 会成为 unhandled rejection
      // （无人 await 它）。挂 no-op catch 接管——超时路径已由上层处理，此处只需消除孤儿拒绝。
      const handlerRun = Promise.resolve(handler.run(node, runCtx))
      handlerRun.catch(() => {})
      return await Promise.race([handlerRun, timeout])
    } finally {
      clearTimeout(timer)
      this.record.controller.signal.removeEventListener('abort', onOuterAbort)
    }
  }

  async runLoop(node, runCtx, handler) {
    const base = await handler.run(node, runCtx)
    const maxIterations = Math.max(1, Math.min(50, Number(base?.output?.maxIterations) || 5))
    const bodyTargets = edgesFromPort(this.workflow, node.id, 'body').map((edge) => edge.to).filter((id) => this.allowed.has(id))
    const subAllowed = new Set(bodyTargets.flatMap((id) => [...reachableFrom(this.workflow, id)]).filter((id) => this.allowed.has(id)))
    const untilExpr = typeof node.params?.untilExpr === 'string' ? node.params.untilExpr : ''
    const slot = this.record.nodes[node.id]
    let iterations = 0
    let untilHit = false
    for (let i = 0; i < maxIterations; i += 1) {
      if (this.aborted) throw new NodeError('CANCELLED', '循环被取消')
      iterations += 1
      slot.iterations = iterations
      this.registry.emit(this.record.id, { type: 'log', nodeId: node.id, data: { level: 'info', message: `循环第 ${iterations} 轮` } })
      const nested = new GraphRunner({
        ...this.describe(),
        allowed: subAllowed,
        initial: bodyTargets,
      })
      const outcome = await nested.run()
      for (const [id2, status] of nested.settled) {
        this.settled.set(id2, status)
        const target = this.graph.inc.get(id2) ?? []
        for (const edge of target) this.activatedEdges.add(edge.id)
      }
      if (outcome !== 'ok') {
        // R3.5 用户取消/暂停不是执行失败：抛 CANCELLED 让上层按取消结算，
        // 此前统一抛 LOOP_ABORTED → settleFailed 记 failed，取消被误报为失败
        if (outcome === 'cancelled') throw new NodeError('CANCELLED', '循环体被取消')
        throw new NodeError('LOOP_ABORTED', '循环体执行未正常完成')
      }
      if (untilExpr.trim() !== '') {
        const parsed = runExpr(untilExpr, { vars: this.record.vars, last: this.lastOutputOf(node.id), node: this.outputsView() })
        if (!parsed.ok) throw new NodeError('BAD_EXPR', `循环条件求值失败：${parsed.error}`)
        if (Boolean(parsed.value)) {
          untilHit = true
          break
        }
      }
    }
    return { output: { iterations, untilHit, maxIterations }, ports: ['exit'] }
  }

  async runGroup(node, runCtx, handler) {
    const base = await handler.run(node, runCtx)
    const depth = (this.groupDepth ?? 0) + 1
    if (depth > 3) throw new NodeError('GROUP_DEPTH', '父级流程嵌套超过 3 层')
    this.groupDepth = depth
    try {
      const children = this.workflow.nodes
        .filter((item) => item.parentId === node.id)
        .sort((a, b) => (Number(a.pos?.y) || 0) - (Number(b.pos?.y) || 0) || a.id.localeCompare(b.id))
      const steps = []
      let last = this.lastOutputOf(node.id)
      for (const child of children) {
        if (this.aborted) throw new NodeError('CANCELLED', '父级流程被取消')
        const result = await this.runChild(child, last)
        last = result?.output ?? last
        steps.push({ id: child.id, title: child.title, kind: child.kind, output: summarize(result?.output ?? null) })
      }
      return { output: { ...(base?.output ?? {}), count: children.length, steps }, ports: ['out'] }
    } finally {
      this.groupDepth = depth - 1
    }
  }

  async runChild(child, last) {
    const slot = this.record.nodes[child.id] ?? (this.record.nodes[child.id] = nodeSlot(child))
    const handler = HANDLERS[child.kind]
    if (!handler || typeof handler.run !== 'function') {
      throw new NodeError('NO_HANDLER', `没有 ${child.kind} 的处理器`)
    }
    slot.status = 'running'
    slot.attempt = (slot.attempt ?? 0) + 1
    slot.startedAt = Date.now()
    if (!this.record.cursor.includes(child.id)) this.record.cursor.push(child.id)
    this.registry.emit(this.record.id, {
      type: 'node.enter',
      nodeId: child.id,
      data: { attempt: slot.attempt, kind: child.kind, title: child.title, parentId: child.parentId },
    })
    try {
      const result = await this.invokeHandler(child, handler, last, slot)
      slot.status = 'succeeded'
      slot.endedAt = Date.now()
      slot.output = result?.output ?? null
      slot.branch = Array.isArray(result?.ports) ? result.ports.join(',') : null
      this.removeCursor(child.id)
      this.registry.emit(this.record.id, {
        type: 'node.exit',
        nodeId: child.id,
        data: { status: 'succeeded', ports: result?.ports ?? ['out'], output: summarize(slot.output), ms: slot.endedAt - slot.startedAt },
      })
      return result
    } catch (error) {
      const policy = child.onError === 'skip' ? 'skip' : 'fail'
      slot.status = policy === 'skip' ? 'skipped' : 'failed'
      slot.endedAt = Date.now()
      const envelope = toErrorEnvelope(error, {
        source: 'node',
        runId: this.record.id,
        nodeId: child.id,
        sessionId: this.sessionId,
        workflowId: this.workflow.id,
        details: { nodeKind: child.kind, nodeTitle: child.title, parentId: child.parentId },
      })
      slot.error = { message: messageOf(error), code: error instanceof NodeError ? error.code : 'ERROR', json: envelope }
      this.removeCursor(child.id)
      this.registry.emit(this.record.id, { type: 'error', nodeId: child.id, data: envelope })
      this.registry.emit(this.record.id, { type: 'node.exit', nodeId: child.id, data: { status: slot.status, error: slot.error } })
      void this.errors?.record(error, {
        id: envelope.id,
        source: 'node',
        runId: this.record.id,
        nodeId: child.id,
        details: { nodeKind: child.kind, nodeTitle: child.title, parentId: child.parentId },
      })
      if (policy === 'skip') return { output: { skipped: true, error: slot.error }, ports: [] }
      throw error
    }
  }

  async checkpoint(node, request) {
    const timeoutMs = Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : 0
    this.registry.emit(this.record.id, {
      type: 'checkpoint.ask',
      nodeId: node.id,
      data: { question: request.question, options: request.options, timeoutMs: timeoutMs || null },
    })
    const answer = await new Promise((resolve, reject) => {
      let timer
      const onAbort = () => {
        clearTimeout(timer)
        reject(new NodeError('CANCELLED', '检查点等待被取消'))
      }
      this.registry.requestCheckpoint(this.record.id, node.id, (value) => {
        clearTimeout(timer)
        this.record.controller.signal.removeEventListener('abort', onAbort)
        this.registry.emit(this.record.id, { type: 'checkpoint.answer', nodeId: node.id, data: { answer: value } })
        resolve(value)
      })
      this.record.controller.signal.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.registry.answerCheckpoint(this.record.id, node.id, `（超时 ${timeoutMs}ms，按默认继续）`)
        }, timeoutMs)
      }
    })
    return answer
  }

  settleFailed(id, slot, error, node) {
    const message = messageOf(error)
    const code = error instanceof NodeError ? error.code : 'ERROR'
    const envelope = toErrorEnvelope(error, {
      source: 'node',
      runId: this.record.id,
      nodeId: id,
      sessionId: this.sessionId,
      workflowId: this.workflow.id,
      tool: node.kind === 'tool.call' ? String(node.params?.name ?? '') || undefined : undefined,
      details: { nodeKind: node.kind, nodeTitle: node.title, attempt: slot.attempt },
    })
    slot.status = 'failed'
    slot.endedAt = Date.now()
    slot.error = { message, code, json: envelope }
    this.removeCursor(id)
    this.registry.emit(this.record.id, { type: 'error', nodeId: id, data: envelope })
    void this.errors?.record(error, {
      id: envelope.id,
      source: 'node',
      runId: this.record.id,
      nodeId: id,
      sessionId: this.sessionId,
      workflowId: this.workflow.id,
      details: { nodeKind: node.kind, nodeTitle: node.title, attempt: slot.attempt },
    })
    const policy = node.onError ?? 'fail'
    if (policy === 'skip') {
      this.settled.set(id, 'skipped')
      this.registry.emit(this.record.id, { type: 'node.exit', nodeId: id, data: { status: 'skipped', error: slot.error } })
      this.activate(id, ['out'])
      return
    }
    if (policy === 'fallback' && typeof node.fallbackTo === 'string' && this.allowed.has(node.fallbackTo)) {
      this.settled.set(id, 'failed')
      this.registry.emit(this.record.id, { type: 'node.exit', nodeId: id, data: { status: 'failed', error: slot.error, fallbackTo: node.fallbackTo } })
      // M9 修复：原手动 pending.add 绕过 settled 闸门——fallbackTo 已 settled（此前已执行过）时会重跑；改经 !settled 守卫，与 maybeEnqueue 的准入一致。
      if (!this.settled.has(node.fallbackTo)) {
        this.maybeEnqueue(node.fallbackTo)
        if (!this.pending.has(node.fallbackTo)) this.pending.add(node.fallbackTo)
      }
      return
    }
    this.settled.set(id, 'failed')
    this.record.status = 'failed'
    this.record.error = { message, code, nodeId: id }
    // 任务钩子（Task 4）：硬失败计入 TaskManager 计数器。子流程经 describe() 透传
    // 的 tasks 同样生效——失败节点属于同一会话的同一条任务。
    this.noteNodeFailure(id, code)
    this.registry.emit(this.record.id, { type: 'node.exit', nodeId: id, data: { status: 'failed', error: slot.error } })
    this.record.controller.abort()
  }

  removeCursor(id) {
    const index = this.record.cursor.indexOf(id)
    if (index >= 0) this.record.cursor.splice(index, 1)
  }

  lastOutputOf(id) {
    const ins = this.inEdges(id)
    for (const edge of ins) {
      if (!this.activatedEdges.has(edge.id)) continue
      const source = this.record.nodes[edge.from]
      if (source && source.output !== null && source.output !== undefined) return source.output
    }
    return null
  }

  outputsView() {
    const view = {}
    for (const [id, slot] of Object.entries(this.record.nodes)) {
      if (slot.output !== null && slot.output !== undefined) view[id] = slot.output
    }
    return view
  }

  describe() {
    return {
      record: this.record,
      registry: this.registry,
      workflow: this.workflow,
      graph: this.graph,
      services: this.services,
      store: this.store,
      errors: this.errors,
      limits: this.limits,
      logger: this.logger,
      selection: this.selection,
      cwd: this.cwd,
      workspaceId: this.workspaceId,
      runSubflow: this.runSubflow,
      depth: this.depth,
      agent: this.agent,
      // H6 修复：groupDepth 必须随 describe() 透传——此前嵌套 runner 用
      // {...this.describe()} 创建但 describe 不含 groupDepth → 循环体内的
      // GROUP_DEPTH 护栏每次从 0 起算被绕过（可无限嵌套）。
      groupDepth: this.groupDepth ?? 0,
      // 任务钩子透传（Task 4）：循环体嵌套 runner 同会话同任务，共用引用。
      tasks: this.tasks ?? null,
    }
  }
}

function summarize(output) {
  if (output === null || output === undefined) return null
  try {
    const text = JSON.stringify(output)
    return text.length > 400 ? `${text.slice(0, 400)}…` : JSON.parse(text)
  } catch {
    return null
  }
}

function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

export async function executeRun(options) {
  const { registry, record, workflow, services, store, limits, logger, selection, cwd, workspaceId, runSubflow } = options
  const graph = buildGraph(workflow)
  const entry = workflow.entry && graph.nodes.has(workflow.entry) ? workflow.entry : workflow.nodes[0]?.id

  // 任务钩子解析（Task 4 / design §5）：options.tasks 优先（测试与直配路径），
  // 否则回落到 registry 持有的引用（index.js 装配形态——runs 路由只拿到
  // registry，tasks 随它直达此处）。缺省 null 时全部钩子静默跳过。
  const tasks = normalizeTasks(options.tasks) ?? registry?.tasks ?? null
  const taskSessionId = taskSessionOf(record)

  record.status = 'running'
  registry.emit(record.id, { type: 'run.start', data: { workflowId: workflow.id, workflowName: workflow.name, entry } })
  // 钩子①：run start → tasks.attachRun（顶层 run 才挂；子流程由 parentRunId 短路）。
  await attachTaskRun(tasks, taskSessionId, record.id, logger)

  const issues = validateWorkflow(workflow, { knownToolNames: options.knownToolNames ?? [], knownSkillNames: options.knownSkillNames ?? [] })
  const errors = issues.filter((issue) => issue.level === 'error')
  if (errors.length > 0) {
    logger(`run ${record.id}: workflow has ${errors.length} validation error(s); running anyway per plan (validation is not a gate)`)
    registry.emit(record.id, { type: 'log', data: { level: 'warn', message: `流程校验有 ${errors.length} 处错误，仍按用户意愿执行` } })
  }

  const initial = []
  if (entry) initial.push(entry)
  for (const node of workflow.nodes) {
    if (node.kind === 'inject.context' && (graph.inc.get(node.id) ?? []).length === 0 && node.id !== entry) initial.push(node.id)
  }

  const subflowRunner = runSubflow ?? (async (workflowId, inputMap, depth) => {
    const child = options.workflows?.get(workflowId)
    if (!child) throw new NodeError('NO_SUBFLOW', `找不到流程 ${workflowId}`)
    if (depth >= 3) throw new NodeError('SUBFLOW_DEPTH', '子流程嵌套超过 3 层')
    const childVars = {}
    for (const [key, value] of Object.entries(inputMap ?? {})) {
      if (typeof value !== 'string') continue
      const rendered = value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, path) => {
        const parsed = runExpr(path, { vars: record.vars, last: null, node: {} })
        return parsed.ok && parsed.value !== undefined && parsed.value !== null ? String(parsed.value) : ''
      })
      childVars[key] = rendered
    }
    const childRecord = createRunRecord({
      id: `run_${Math.random().toString(36).slice(2, 12)}`,
      workflowId: child.id,
      workflowName: child.name,
      workflowRevision: child.updatedAt,
      parentRunId: record.id,
      sessionId: record.sessionId,
      vars: childVars,
    })
    registry.add(childRecord)
    const result = await executeRun({
      ...options,
      record: childRecord,
      workflow: child,
      depth: depth + 1,
      runSubflow: subflowRunner,
    })
    return {
      runId: childRecord.id,
      status: result.status,
      text: summarizeOutputText(result),
    }
  })

  const runner = new GraphRunner({
    record,
    registry,
    workflow,
    graph,
    services,
    store,
    // Task 5（Task 4 评审 Issue 2）：errors 必须进 deps——此前 GraphRunner.errors
    // 恒 undefined，settleFailed/runChild 里的 this.errors?.record(...) 是 no-op，
    // 节点错误不进 error sink（/errors 面板与 diagnostics 看不到节点失败）。
    errors: options.errors,
    limits,
    logger,
    selection,
    cwd,
    workspaceId,
    agent: options.agent,
    tasks,
    allowed: new Set(workflow.nodes.filter((node) => !node.parentId).map((node) => node.id)),
    initial,
    depth: options.depth ?? 0,
    runSubflow: (workflowId, inputMap) => subflowRunner(workflowId, inputMap, (options.depth ?? 0) + 0),
  })

  let outcome = 'ok'
  try {
    outcome = await runner.run()
  } catch (error) {
    outcome = 'failed'
    record.status = 'failed'
    const envelope = toErrorEnvelope(error, { source: 'scheduler', runId: record.id, workflowId: workflow.id, sessionId: record.sessionId ?? undefined })
    record.error = { message: messageOf(error), code: 'RUNNER', json: envelope }
    registry.emit(record.id, { type: 'error', data: envelope })
    registry.emit(record.id, { type: 'log', data: { level: 'error', message: messageOf(error) } })
    void options.errors?.record(error, { id: envelope.id, source: 'scheduler', runId: record.id, workflowId: workflow.id })
  }

  record.endedAt = Date.now()
  if (record.status !== 'failed') {
    record.status = outcome === 'cancelled' || record.controller.signal.aborted ? 'cancelled' : 'succeeded'
  }
  record.cursor = []
  registry.clearCheckpoints(record.id)
  for (const slot of Object.values(record.nodes)) {
    if (slot.status === 'running' || slot.status === 'pending') {
      slot.status = record.status === 'cancelled' ? 'cancelled' : 'skipped'
      slot.endedAt = slot.endedAt ?? Date.now()
    }
  }
  registry.emit(record.id, {
    type: 'run.end',
    data: { status: record.status, error: record.error, ms: record.endedAt - record.startedAt },
  })
  // 钩子②：run end → tasks.onRunEnd（failed 立即 blocked / succeeded + confirmed
  // 自动 complete）。await 保证本函数返回前任务状态已落盘——调用方（路由/工具）
  // 紧接着读任务不会拿到旧相位。失败只留痕，不回滚 run 结果。
  await endTaskRun(tasks, taskSessionId, record.status, record, logger)
  return record
}

function summarizeOutputText(record) {
  let text = ''
  for (const slot of Object.values(record.nodes)) {
    if (slot.kind === 'io.output' && slot.output && typeof slot.output.text === 'string' && slot.output.text !== '') text = slot.output.text
  }
  return text
}

export { GraphRunner, summarize }
