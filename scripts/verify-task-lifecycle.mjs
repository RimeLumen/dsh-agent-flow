// 任务生命周期十六例验证（Task 1 八例 + Task 2 case9 真实 Store 轨 + Task 3 case10
// plan.js 状态水源移交 + Task 4 case11 scheduler 两钩子（真实调度路径：run start
// attachRun / run end onRunEnd / 节点失败 noteNodeFailure / 子流程不挂钩）+ case12
// 五态覆盖补齐（adjusted/replaced 序列）+ /plan/skip 路由 await 守护
// （Task 3 评审 Issue 1/2 的收敛，均在本文件补断言）+ Task 5 case13 complete 前提
// 守卫反例（11a'）+ 子流程失败计数（W2）/ case14 /task 路由与 POST /runs phase
// 启动守卫 / case15 loopback 全栈冒烟 / case16 /export 与 /import 带 tasks；
// Task 5.5 评审必修并入 case14：expectedRevision 显式判型（null/'' 不带 CAS）、
// block kind≤64/detail≤500 钳制、POST /runs 409 文案五相位分流（+未知相位回落）：
// Task 9.5 并入 case16：导入侧 block kind≤64/detail≤500 与 history 尾部 HISTORY_WINDOW 条的行为同界证据（超长宽容截断，非拒绝）。
// case1-10 是 createTaskManager 的契约测试；case11/case13 走 scheduler.executeRun
// 真实路径；case14/case16 走 routes/*.js 的 handler 真实路径。
// 内存 store stub（{ state: { tasks: [] }, mutate }）自足运行（case1-8）；case9 走
// 真实 Store（progress.md pre-flight：case5 保留 stub、case9 用真 Store，双轨）。
// store.mutate 是异步的（真实 Store 同语义），故所有任务操作统一 await。
// 退出码 0 = 16/16 通过；任一失败退出码 1。本脚本由 Task 5/9 接入门禁（Task 9 的
// selfcheck task-lifecycle 守护段与 Task 9 的提交链引用它；自身不注册进 selfcheck）。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// TDD 红态：src/host/task.js 不存在时动态导入失败 → createTaskManager 不是函数，
// 汇总报「createTaskManager is not a function」后退出 1（与 brief Step 2 预期一致）。
let createTaskManager
try {
  ({ createTaskManager } = await import('../src/host/task.js'))
} catch (error) {
  console.error(`[red] 导入 src/host/task.js 失败：${error?.message ?? error}`)
}
if (typeof createTaskManager !== 'function') {
  console.error('FAIL createTaskManager is not a function')
  process.exit(1)
}

// case10 需要 plan.js 的 createPlanManager（Task 3 状态水源移交的被测对象）。
// 红态：plan.js 未注入 tasks 时 createPlanManager 存在但不返回 task 视图，
// case10 首条断言即红（与 brief Step 2 预期一致）。
let createPlanManager
try {
  ({ createPlanManager } = await import('../src/host/plan.js'))
} catch (error) {
  console.error(`[red] 导入 src/host/plan.js 失败：${error?.message ?? error}`)
}
if (typeof createPlanManager !== 'function') {
  console.error('FAIL createPlanManager is not a function')
  process.exit(1)
}

// 内存 store stub：state.tasks 是唯一真源；mutate 在草稿上同步执行（与 Store.mutate 同语义）。
function createStubStore() {
  const store = {
    state: { tasks: [] },
    mutate: async (fn) => { fn(store.state) },
  }
  return store
}

// plan/tasks 共用 stub（Task 3 case10 起启用，Task 4 case12 / Task 5 case14-15 复用）：
// plans 读写 state.workflows，tasks 读写 state.tasks——同真实装配（一个 Store）。mutate 回传
// fn 的返回值（与真实 Store.mutate 同语义）——plan.js 的 publish/publishIntoLane
// 都消费这个返回值拿 saved workflow。
function createPlanStubStore() {
  const store = {
    state: { tasks: [], workflows: [] },
    mutate: async (fn) => fn(store.state),
  }
  return store
}

// case11/case13 共用的调度执行面（Task 4 起；Task 5 case13 的 11a' 反例与 W2 复用）：
// 内存 stub store + 真实 RunRegistry/GraphRunner，RunRegistry 持 TaskManager 引用
// （= index.js 装配形态）。services 只回 null（phase 节点不消费；tool.call 走
// NO_TOOLS 失败路径）。红态：scheduler/model 导入失败时下面判空抛错，case 自然红。
let RunRegistry, createRunRecord, executeRun, normalizeWorkflow
try {
  const scheduler = await import('../src/host/flow/scheduler.js')
  RunRegistry = scheduler.RunRegistry
  createRunRecord = scheduler.createRunRecord
  executeRun = scheduler.executeRun
  normalizeWorkflow = (await import('../src/host/flow/model.js')).normalizeWorkflow
} catch (error) {
  console.error(`[red] 导入 scheduler/model 失败：${error?.message ?? error}`)
}
const schedulerServices = { get: () => null }
const makeWorkflow = (name, sessionId, nodes) => normalizeWorkflow({ name, sessionId, origin: 'agent-plan', nodes, edges: [], vars: {} })
const okNodes = [{ id: 'n_ok', kind: 'phase', title: '起点', pos: { x: 0, y: 0 }, params: {}, onError: 'fail' }]
const failNodes = [{ id: 'n_fail', kind: 'tool.call', title: '调用不存在的工具', pos: { x: 0, y: 0 }, params: { name: '不存在工具', argsTemplate: '{}' }, onError: 'fail' }]
const runOnce = async (registry, sessionId, nodes, recordId, parentRunId, errors = null) => {
  const workflow = makeWorkflow(`流程 ${recordId}`, sessionId, nodes)
  const record = createRunRecord({
    id: recordId, workflowId: workflow.id, workflowName: workflow.name, sessionId,
    ...(parentRunId ? { parentRunId } : {}),
  })
  registry.add(record)
  return executeRun({
    registry, record, workflow, services: schedulerServices,
    store: registry.state,
    errors,
    limits: { maxParallel: 1 },
    logger: () => {},
    selection: null,
  })
}
// 有界轮询（Task 5 case13/14）：任务钩子与 run 终态都异步入队——轮询取代固定 sleep，
// 超时即失败，绝不默认放行。
const waitUntil = async (predicate, label) => {
  for (let i = 0; i < 150; i += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`等待超时：${label}`)
}
// 路由 handler 冒烟（Task 5 case14/15 复用）：捕获 writeHead/end 的响应。
const captureRes = () => {
  const captured = { status: 0, body: '' }
  const res = {
    writeHead(status) { captured.status = status },
    end(payload) { captured.body = typeof payload === 'string' ? payload : String(payload ?? '') },
  }
  return { captured, res }
}
// 直接以 handler 方式调路由（与 case12 ③ 同形态）：patterns 上的 :param 由 params 传入。
const callRoute = async (routes, method, pattern, { params = {}, body = {}, url } = {}) => {
  const route = routes.find((item) => item.method === method && item.pattern === pattern)
  if (!route) throw new Error(`找不到路由 ${method} ${pattern}`)
  const { captured, res } = captureRes()
  const requestUrl = url ?? new URL(`http://127.0.0.1/api/agent-flow${pattern.replace(/:[^/]+/g, 'x')}`)
  await route.handler({ req: { method, url: requestUrl.pathname + requestUrl.search }, res, params, body, url: requestUrl })
  return { status: captured.status, payload: captured.body === '' ? null : JSON.parse(captured.body) }
}

const results = []
async function case_(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`PASS ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`FAIL ${name}: ${error?.message ?? error}`)
  }
}

// case1 happy path: create→publish(roundsStarted=1)→settleRound(confirmed)→attachRun→onRunEnd('succeeded')→phase==='complete'
// 修复轮 1 同批补面：armed 源相位的人工动作全拒（canTransition 单一真源）、active⇄paused
// 往返且 paused 再 pause 拒、complete 终态后迟到 settle/node-failure 拒且不覆写 planRef。
await case_('case1 happy path', async () => {
  const tasks = createTaskManager({ store: createStubStore(), log: () => {} })
  const created = await tasks.create('s1', { objective: '把注册流程改成两步' })
  assert.equal(created.ok, true)
  assert.equal(created.task.phase, 'armed')
  assert.equal(created.task.roundsStarted, 0)
  assert.equal(created.task.maxRounds, 50)
  // armed 源相位：pause/resume/block/complete 一律 PHASE_CONFLICT（block 带 detail，
  // 排除「无因拒」干扰——拒因只能是相位不合法）。
  for (const [name, call] of [
    ['pause', () => tasks.pause('s1')],
    ['resume', () => tasks.resume('s1')],
    ['block', () => tasks.block('s1', { kind: 'x', detail: '有因' })],
    ['complete', () => tasks.complete('s1')],
  ]) {
    const r = await call()
    assert.equal(r.ok, false, `armed 不允许 ${name}`)
    assert.equal(r.error, 'PHASE_CONFLICT', `${name} 应回 PHASE_CONFLICT，实际 ${r.error}`)
  }
  const first = await tasks.publish('s1', { objective: '把注册流程改成两步', steps: [{ title: '画流程图' }] })
  assert.equal(first.ok, true)
  assert.equal(first.task.roundsStarted, 1)
  assert.equal(first.task.phase, 'active')
  // active⇄paused 往返；paused 再 pause 拒（resume 才是唯一出口）。
  assert.equal((await tasks.pause('s1')).task.phase, 'paused')
  const rePause = await tasks.pause('s1')
  assert.equal(rePause.ok, false, 'paused 不允许再 pause')
  assert.equal(rePause.error, 'PHASE_CONFLICT')
  assert.equal((await tasks.resume('s1')).task.phase, 'active')
  const settled = await tasks.settleRound('s1', { outcome: 'confirmed' })
  assert.equal(settled.ok, true)
  assert.equal(settled.task.phase, 'active')
  assert.equal(settled.task.planRef.planStatus, 'confirmed')
  const attached = await tasks.attachRun('s1', 'run_1')
  assert.equal(attached.ok, true)
  assert.equal(attached.task.runRef.runId, 'run_1')
  const ended = await tasks.onRunEnd('s1', 'succeeded')
  assert.equal(ended.ok, true)
  assert.equal(ended.task.phase, 'complete')
  // complete 终态：block（complete→blocked 拒绝行为不变）与重复 complete 拒；
  // settleRound/noteNodeFailure 迟到也拒，且 revision/planRef 不被覆写。
  const blockAfterComplete = await tasks.block('s1', { kind: 'user-stop', detail: '事后人工停止' })
  assert.equal(blockAfterComplete.ok, false, 'complete 不允许 block')
  assert.equal(blockAfterComplete.error, 'PHASE_CONFLICT')
  const completeAgain = await tasks.complete('s1')
  assert.equal(completeAgain.ok, false)
  assert.equal(completeAgain.error, 'PHASE_CONFLICT')
  const revisionAtComplete = ended.task.revision
  const lateSettle = await tasks.settleRound('s1', { outcome: 'timeout' })
  assert.equal(lateSettle.ok, false, 'complete 后 settleRound 必须拒')
  assert.equal(lateSettle.error, 'PHASE_CONFLICT')
  const lateNode = await tasks.noteNodeFailure('s1', { nodeId: 'n1', code: 'TIMEOUT' })
  assert.equal(lateNode.ok, false, 'complete 后 noteNodeFailure 必须拒')
  assert.equal(lateNode.error, 'PHASE_CONFLICT')
  const afterTerminal = tasks.get('s1')
  assert.equal(afterTerminal.revision, revisionAtComplete, '终态拒绝不得 revision++')
  assert.equal(afterTerminal.planRef.planStatus, 'confirmed', '迟到 settle 不得覆写 planStatus')
})

// case2 CAS: publish(staleRevision) → { ok:false, revision: <current> } 且 task.revision 未变
await case_('case2 CAS', async () => {
  const tasks = createTaskManager({ store: createStubStore(), log: () => {} })
  await tasks.create('s2', { objective: '清理旧入口' })
  const first = await tasks.publish('s2', { objective: '清理旧入口' })
  assert.equal(first.ok, true)
  const current = first.task.revision
  assert.ok(current > 0, 'publish 后 revision 应已 > 0')
  const stale = await tasks.publish('s2', { objective: '清理旧入口' }, 0)
  assert.equal(stale.ok, false)
  assert.equal(stale.revision, current)
  assert.equal(tasks.get('s2').revision, current)
})

// case3 自动阻塞: 连续 5 次 settleRound({outcome:'timeout'})（第 4 次后断言仍 active）
// → 第 5 次后 phase==='blocked' 且 blocked.rounds>=5、kind==='await-timeout'、detail 非空
await case_('case3 自动阻塞', async () => {
  const tasks = createTaskManager({ store: createStubStore(), log: () => {} })
  await tasks.create('s3', { objective: '等待用户确认' })
  await tasks.publish('s3', { objective: '等待用户确认' })
  for (let i = 1; i <= 4; i += 1) {
    const r = await tasks.settleRound('s3', { outcome: 'timeout' })
    assert.equal(r.ok, true, `第 ${i} 次 timeout 应成功`)
    assert.equal(r.task.phase, 'active', `第 ${i} 次 timeout 后仍应 active`)
  }
  const fifth = await tasks.settleRound('s3', { outcome: 'timeout' })
  assert.equal(fifth.ok, true)
  assert.equal(fifth.task.phase, 'blocked')
  assert.ok(fifth.task.blocked.rounds >= 5, `blocked.rounds 应 >=5，实际 ${fifth.task.blocked.rounds}`)
  assert.equal(fifth.task.blocked.kind, 'await-timeout')
  assert.equal(typeof fifth.task.blocked.detail, 'string')
  assert.ok(fifth.task.blocked.detail !== '', 'detail 非空')
})

// case4 maxRounds: maxRounds=3 创建，第 3 轮 publish 后 phase==='blocked' 且 detail 含 '超过 3 轮'
await case_('case4 maxRounds', async () => {
  const tasks = createTaskManager({ store: createStubStore(), log: () => {} })
  const created = await tasks.create('s4', { objective: '三轮内画完', maxRounds: 3 })
  assert.equal(created.ok, true)
  assert.equal(created.task.maxRounds, 3)
  assert.equal((await tasks.publish('s4', { objective: '三轮内画完' })).task.roundsStarted, 1)
  assert.equal((await tasks.publish('s4', { objective: '三轮内画完' })).task.roundsStarted, 2)
  const third = await tasks.publish('s4', { objective: '三轮内画完' })
  assert.equal(third.ok, true)
  assert.equal(third.task.roundsStarted, 3)
  assert.equal(third.task.phase, 'blocked')
  assert.ok(third.task.blocked.detail.includes('超过 3 轮'), `detail 应含「超过 3 轮」，实际：${third.task.blocked.detail}`)
})

// case5 重启降级: 写盘→新建 TaskManager(reloadFromStore)→原 active 任务 phase==='disarmed'、activation==='disarmed'
// 修复轮 1 补断言：降级同步清理 runRef（修复前 status 仍是 'running'——渲染会把失帧
// run 显示成执行中）；disarmed 后迟到 settle 同样拒（终态守卫）。
await case_('case5 重启降级', async () => {
  const store = createStubStore()
  const tasks = createTaskManager({ store, log: () => {} })
  await tasks.create('s5', { objective: '重启后不得自动续跑' })
  await tasks.publish('s5', { objective: '重启后不得自动续跑' })
  assert.equal(tasks.get('s5').phase, 'active')
  // 先挂一条运行中的 run：重启后帧已失，runRef 必须跟着降级。
  await tasks.attachRun('s5', 'run_5')
  assert.equal(tasks.get('s5').runRef.status, 'running')
  // 写盘→重启：序列化再灌回新 store stub（模拟进程重启后从 state.json 读回）
  const persisted = JSON.parse(JSON.stringify(store.state))
  const store2 = { state: persisted, mutate: async (fn) => { fn(store2.state) } }
  const tasks2 = createTaskManager({ store: store2, log: () => {} })
  const reload = await tasks2.reloadFromStore()
  assert.equal(reload.downgraded, 1)
  const view = tasks2.get('s5')
  assert.equal(view.phase, 'disarmed')
  assert.equal(view.activation, 'disarmed')
  // runRef 降级语义：runId 留档（日志关联），status 置 'unknown'（帧已失、状态不可知），
  // 绝不留 'running' 制造假执行态。
  assert.equal(view.runRef.runId, 'run_5')
  assert.equal(view.runRef.status, 'unknown')
  // disarmed 终态：迟到 settle 拒（与 complete 同一条终态守卫）。
  const lateSettle = await tasks2.settleRound('s5', { outcome: 'confirmed' })
  assert.equal(lateSettle.ok, false)
  assert.equal(lateSettle.error, 'PHASE_CONFLICT')
})

// case6 block 无因必拒: block(sessionId, { kind:'x', detail:'' }) → ok:false；block(带 detail) → ok:true 且 blocked 四字段齐
await case_('case6 block 无因必拒', async () => {
  const tasks = createTaskManager({ store: createStubStore(), log: () => {} })
  await tasks.create('s6', { objective: '人工停止演示' })
  await tasks.publish('s6', { objective: '人工停止演示' })
  const rejected = await tasks.block('s6', { kind: 'x', detail: '' })
  assert.equal(rejected.ok, false)
  const blocked = await tasks.block('s6', { kind: 'user-stop', detail: '用户在画布点击停止' })
  assert.equal(blocked.ok, true)
  assert.equal(blocked.task.phase, 'blocked')
  for (const field of ['kind', 'detail', 'sinceRound', 'rounds']) {
    assert.ok(blocked.task.blocked[field] !== undefined, `blocked.${field} 必填`)
  }
})

// case7 run failed: attachRun→onRunEnd('failed') → phase==='blocked'、blocked.kind==='run-failed'、detail 含 'failed'
// 修复轮 1 放宽：armed 相位 run 失败也立即 blocked（用户看得见 blocked 横幅）；
// disarmed/complete 保持只记录（那两端没有进行中的 run 可失败）。
await case_('case7 run failed', async () => {
  const tasks = createTaskManager({ store: createStubStore(), log: () => {} })
  await tasks.create('s7', { objective: '执行中失败演示' })
  await tasks.publish('s7', { objective: '执行中失败演示' })
  await tasks.attachRun('s7', 'run_7')
  const ended = await tasks.onRunEnd('s7', 'failed')
  assert.equal(ended.ok, true)
  assert.equal(ended.task.phase, 'blocked')
  assert.equal(ended.task.blocked.kind, 'run-failed')
  assert.ok(ended.task.blocked.detail.includes('failed'), `detail 应含 failed，实际：${ended.task.blocked.detail}`)
  // armed：未经 publish 的任务 run 就失败，同样立即 blocked（四字段齐 + runRef 留档）。
  const armedTasks = createTaskManager({ store: createStubStore(), log: () => {} })
  await armedTasks.create('s7b', { objective: 'armed 期间失败演示' })
  assert.equal(armedTasks.get('s7b').phase, 'armed')
  await armedTasks.attachRun('s7b', 'run_7b')
  const armedEnd = await armedTasks.onRunEnd('s7b', 'failed', { nodeId: 'n2', code: 'E_UPSTREAM', message: '上游 502' })
  assert.equal(armedEnd.ok, true)
  assert.equal(armedEnd.task.phase, 'blocked')
  assert.equal(armedEnd.task.blocked.kind, 'run-failed')
  assert.ok(armedEnd.task.blocked.detail.includes('failed'), 'detail 应含 status 原文')
  assert.ok(armedEnd.task.blocked.detail.includes('n2'), 'detail 应含 nodeId')
  assert.ok(armedEnd.task.blocked.detail.includes('E_UPSTREAM'), 'detail 应含 code')
  for (const field of ['kind', 'detail', 'sinceRound', 'rounds']) {
    assert.ok(armedEnd.task.blocked[field] !== undefined, `blocked.${field} 必填`)
  }
  assert.equal(armedEnd.task.runRef.status, 'failed')
})

// case8 history 滑窗: 连续 25 次 publish（每次 revision+1）→ history.length===20 且
// history[0].revision===6（最早被删）、每条含 at/action/from/to
await case_('case8 history 滑窗', async () => {
  const tasks = createTaskManager({ store: createStubStore(), log: () => {} })
  await tasks.create('s8', { objective: '滑窗演示' })
  let previous = 0
  for (let i = 1; i <= 25; i += 1) {
    const r = await tasks.publish('s8', { objective: `滑窗演示 ${i}` })
    assert.equal(r.ok, true, `第 ${i} 次 publish 应成功`)
    assert.equal(r.task.revision, previous + 1, `第 ${i} 次 publish revision 应 +1`)
    previous = r.task.revision
  }
  const history = tasks.get('s8').history
  assert.equal(history.length, 20, `滑窗后应剩 20 条，实际 ${history.length}`)
  assert.equal(history[0].revision, 6, `最早留下的应是 revision 6，实际 ${history[0].revision}`)
  for (const entry of history) {
    assert.equal(typeof entry.at, 'string')
    assert.ok(entry.at !== '', 'at 非空')
    assert.equal(typeof entry.action, 'string')
    assert.ok(entry.action !== '', 'action 非空')
    assert.equal(typeof entry.from, 'string')
    assert.equal(typeof entry.to, 'string')
    // nodeStatus 摘要：每条 history 都带（本轮变化节点 nodeId→status 的有界快照）
    assert.ok(
      entry.nodeStatus !== null && typeof entry.nodeStatus === 'object' && !Array.isArray(entry.nodeStatus),
      `nodeStatus 应为 Record<string,string>，实际 ${JSON.stringify(entry.nodeStatus)}`,
    )
    for (const status of Object.values(entry.nodeStatus)) {
      assert.equal(typeof status, 'string', 'nodeStatus 值必须为 string')
    }
  }
  // 构造一次带 nodeStatus 变化的 settle：摘要必须落盘（Task 2 的 flow_progress 透传路）。
  const settled = await tasks.settleRound('s8', { outcome: 'confirmed', nodeStatus: { n_draft: 'done', n_review: 'running' } })
  assert.equal(settled.ok, true)
  const settleEntry = settled.task.history[settled.task.history.length - 1]
  assert.equal(settleEntry.action, 'settle')
  assert.deepEqual(settleEntry.nodeStatus, { n_draft: 'done', n_review: 'running' })
  // publish 同路：input.nodeStatus 透传落盘。
  const published = await tasks.publish('s8', { objective: '滑窗演示 N+1', nodeStatus: { n_review: 'done' } })
  assert.equal(published.ok, true)
  const publishEntry = published.task.history[published.task.history.length - 1]
  assert.equal(publishEntry.action, 'publish')
  assert.deepEqual(publishEntry.nodeStatus, { n_review: 'done' })
  // 有界净化：非 string 值/空 key/空值被剔除，只留 string→string。
  const dirty = await tasks.settleRound('s8', { outcome: 'adjusted', nodeStatus: { n1: 'done', bad: 42, '': 'x', n2: '' } })
  assert.equal(dirty.ok, true)
  const dirtyEntry = dirty.task.history[dirty.task.history.length - 1]
  assert.deepEqual(dirtyEntry.nodeStatus, { n1: 'done' })
  // 落盘通路：JSON 往返（序列化写盘 → 读回）后 nodeStatus 仍在。
  const persisted = JSON.parse(JSON.stringify({ history: published.task.history }))
  assert.deepEqual(persisted.history[persisted.history.length - 1].nodeStatus, { n_review: 'done' })
})

// case9 真实 Store 迁移 + taskMaxRounds pref（Task 2）：progress.md pre-flight 双轨的
// 真 Store 轨。new Store()+load() 后 state.tasks===[]、SCHEMA_VERSION 递增（红态：
// tasks 为 undefined）；旧 8 键 state.json（无 tasks）迁移后 8 键原值不动、tasks
// 补齐 []、prefs 仅增 taskMaxRounds=50；TaskManager 经真实 Store 落盘→重载，
// reloadFromStore 降级（active→disarmed、runRef.status='unknown'）——与 case5 的
// stub 轨互为对照；clampPref('taskMaxRounds', ...) 覆盖 [1,500] 钳制（默认 50）。
// 临时目录一律置于 OS tmpdir 并在 finally 清理（仓库内不落 scripts/tmp-*.mjs）。
await case_('case9 真实 Store 迁移 + taskMaxRounds pref', async () => {
  const { Store, SCHEMA_VERSION, DEFAULT_PREFS, clampPref } = await import('../src/host/store.js')
  // 9a 空目录首启：tasks 迁移初始化为 []；schemaVersion 递增（Task 2 落 v+1）
  const dirA = mkdtempSync(join(tmpdir(), 'agent-flow-case9a-'))
  try {
    const stateA = await new Store({ dir: dirA }).load()
    assert.ok(
      Array.isArray(stateA.tasks),
      `state.tasks 应为数组，实际 ${stateA.tasks === undefined ? 'undefined' : typeof stateA.tasks}`,
    )
    assert.equal(stateA.tasks.length, 0, '首启 tasks 应为 []')
    assert.equal(stateA.schemaVersion, SCHEMA_VERSION, 'state.schemaVersion 应等于 SCHEMA_VERSION')
    assert.ok(SCHEMA_VERSION >= 2, `SCHEMA_VERSION 应较 Task 1 前递增，实际 ${SCHEMA_VERSION}`)

    // 9b 旧 8 键 state.json（schemaVersion:1，无 tasks）向后兼容迁移：
    // workflows/profiles/groups/experiences/prefs/prefsLocked/schemaVersion/updatedAt 不动，
    // tasks 补齐 []，prefs 仅增 taskMaxRounds 默认值。
    const dirB = mkdtempSync(join(tmpdir(), 'agent-flow-case9b-'))
    try {
      const legacy = {
        schemaVersion: 1,
        profiles: [{ id: 'p1', name: '旧档案' }],
        workflows: [{ id: 'w1', name: '旧流', nodes: [], edges: [] }],
        groups: [{ id: 'g1', name: '旧组' }],
        experiences: [{ id: 'e1', title: '旧经验' }],
        prefs: {
          mode: 'whitelist',
          promptBudget: 4321,
          lockoutGuard: false,
          maxParallel: 5,
          nodeTimeoutMs: 1234,
          appendOutputToChat: true,
          planTimeoutMs: 9999,
          highContrast: true,
          canvasZoom: 1.5,
          showDevPanels: true,
        },
        prefsLocked: true,
        updatedAt: '2026-12-08T00:00:00.000Z',
      }
      writeFileSync(join(dirB, 'state.json'), JSON.stringify(legacy), 'utf8')
      const stateB = await new Store({ dir: dirB }).load()
      assert.ok(Array.isArray(stateB.tasks) && stateB.tasks.length === 0, '旧 state.json 无 tasks 字段应补齐 []')
      assert.equal(stateB.schemaVersion, SCHEMA_VERSION, '旧 state.json 应迁到当前 SCHEMA_VERSION')
      assert.deepEqual(stateB.profiles, legacy.profiles, '既有 profiles 应原样保留')
      assert.deepEqual(stateB.workflows, legacy.workflows, '既有 workflows 应原样保留')
      assert.deepEqual(stateB.groups, legacy.groups, '既有 groups 应原样保留')
      assert.deepEqual(stateB.experiences, legacy.experiences, '既有 experiences 应原样保留')
      assert.equal(stateB.prefsLocked, true, '既有 prefsLocked 应原样保留')
      assert.equal(stateB.updatedAt, legacy.updatedAt, '既有 updatedAt 应原样保留')
      for (const [key, value] of Object.entries(legacy.prefs)) {
        assert.equal(stateB.prefs[key], value, `既有 prefs.${key} 旧值应保留`)
      }
      assert.equal(DEFAULT_PREFS.taskMaxRounds, 50, 'DEFAULT_PREFS.taskMaxRounds 应为 50')
      assert.equal(stateB.prefs.taskMaxRounds, 50, '旧 prefs 应补 taskMaxRounds 默认 50')

      // 9c clampPref 覆盖 taskMaxRounds：范围 [1,500]
      assert.equal(clampPref('taskMaxRounds', 0, 50), 1, '低于下限应钳到 1')
      assert.equal(clampPref('taskMaxRounds', -7, 50), 1, '负值应钳到 1')
      assert.equal(clampPref('taskMaxRounds', 501, 50), 500, '高于上限应钳到 500')
      assert.equal(clampPref('taskMaxRounds', 99999, 50), 500, '远超上限应钳到 500')
      assert.equal(clampPref('taskMaxRounds', 37.9, 50), 37, '合法值应 floor 原样通过')
      assert.equal(clampPref('taskMaxRounds', '250', 50), 250, '数字字符串应可解析并钳制')
      assert.equal(clampPref('taskMaxRounds', 'abc', 50), 50, '非数值应回退默认')
      assert.equal(clampPref('taskMaxRounds', undefined, 50), 50, '缺省应回退默认')

      // 9d 真实 Store 跑 TaskManager：mutate 落盘→flush→新 Store 重载→降级
      // （case5 stub 轨的真实对照：tasks 数组随 state.json 往返且被迁移保留）
      const dirD = mkdtempSync(join(tmpdir(), 'agent-flow-case9d-'))
      try {
        const storeD = new Store({ dir: dirD })
        await storeD.load()
        const tasksD = createTaskManager({ store: storeD, log: () => {} })
        await tasksD.create('s9d', { objective: '真实 Store 落盘往返' })
        await tasksD.publish('s9d', { objective: '真实 Store 落盘往返' })
        await tasksD.attachRun('s9d', 'run_9d')
        await storeD.flush()
        const storeE = new Store({ dir: dirD })
        await storeE.load()
        assert.equal(storeE.state.tasks.length, 1, '重载后 tasks 应仍在')
        assert.equal(storeE.state.tasks[0]?.objective, '真实 Store 落盘往返', '既有 tasks 应被迁移保留')
        assert.equal(storeE.state.tasks[0]?.sessionId, 's9d', '既有 tasks 的 sessionId 应保留')
        const tasksE = createTaskManager({ store: storeE, log: () => {} })
        const reload = await tasksE.reloadFromStore()
        assert.equal(reload.downgraded, 1, '真 Store 重载后 active→disarmed 应降级 1 条')
        const view = tasksE.get('s9d')
        assert.equal(view.phase, 'disarmed', '重载降级后 phase 应为 disarmed')
        assert.equal(view.runRef.status, 'unknown', '降级同步清理 runRef（不留假执行态）')
      } finally {
        rmSync(dirD, { recursive: true, force: true })
      }
    } finally {
      rmSync(dirB, { recursive: true, force: true })
    }
  } finally {
    rmSync(dirA, { recursive: true, force: true })
  }
})

// case10 plan.js 状态水源移交（Task 3）：经 plans.publish/settle 的路径断言
// ① publish 无任务则 create（否则续轮）并返回 task: TaskView——revision 递增、
//    roundsStarted 递增、phase active；
// ② awaiting 状态由 task.planRef.planStatus 承载：confirm → 'confirmed'（等待方
//    解等待时已能读到新状态——先落任务状态、后解 waiter，顺序不可反）；
// ③ awaiting 超时落 settleRound({outcome:'timeout'}) 计数（planStatus='timeout'，
//    单次超时不自动阻塞）；
// ④ publishIntoLane（inherit 画布 sub 泳道）同样落任务状态；
// ⑤ 未注入 tasks 的旧装配行为不变（task 为 null）；
// ⑥ 任务侧拒绝（blocked 后 publish 被 TaskManager 拒）不破坏画布发布、不消耗轮次；
// ⑦ skip 路径（/plan/skip 路由消费）解出 settle 结果而非 Promise，任务侧落 skipped。
await case_('case10 plan.js 状态水源移交', async () => {
  // ① 无任务则 create：publish 前不预建任务；maxRounds 走 prefs（缺省钳到 50）。
  const store = createPlanStubStore()
  const tasks = createTaskManager({ store, log: () => {} })
  const plans = createPlanManager({ store, tasks, log: () => {} })
  const first = await plans.publish('s10', { title: '接线验证', steps: [{ title: '第一步' }, { title: '第二步' }] })
  assert.ok(first.task, 'publish 应返回 task: TaskView')
  assert.equal(first.task.phase, 'active', 'publish 后任务应 active')
  assert.equal(first.task.roundsStarted, 1, '首轮 roundsStarted 应为 1')
  assert.equal(first.task.revision, 1, '首轮 revision 应为 1')
  assert.equal(first.task.planRef.turn, 1, 'planRef.turn 应记轮次')
  assert.equal(first.task.maxRounds, 50, 'prefs 缺省时 maxRounds 应钳到 50')
  assert.equal(first.plan.status, 'awaiting', '画布侧仍是 awaiting（工作区语义保留）')
  assert.equal(store.state.workflows.length, 1, '工作流应落盘')
  assert.equal(store.state.tasks.length, 1, '任务应随 publish 顺带创建')

  // ①a maxRounds 经 prefs.taskMaxRounds 钳制（Task 2 遗留①：50 双真源在
  // Task 3 收敛——plan.js 是 pref→maxRounds 的唯一接线点；[1,500] 钳制口径）。
  const prefStore = createPlanStubStore()
  prefStore.state.prefs = { taskMaxRounds: 7 }
  const prefTasks = createTaskManager({ store: prefStore, log: () => {} })
  const prefPlans = createPlanManager({ store: prefStore, tasks: prefTasks, log: () => {} })
  const prefFirst = await prefPlans.publish('s10p', { title: 'pref 接线', steps: [{ title: '步骤' }] })
  assert.equal(prefFirst.task.maxRounds, 7, 'prefs.taskMaxRounds=7 应灌进任务 maxRounds')
  const clampStore = createPlanStubStore()
  clampStore.state.prefs = { taskMaxRounds: 99999 }
  const clampTasks = createTaskManager({ store: clampStore, log: () => {} })
  const clampPlans = createPlanManager({ store: clampStore, tasks: clampTasks, log: () => {} })
  const clampFirst = await clampPlans.publish('s10clamp', { title: '钳制', steps: [{ title: '步骤' }] })
  assert.equal(clampFirst.task.maxRounds, 500, '超上限的 taskMaxRounds 应钳到 500')

  // ①b 续轮：同会话第二轮 revision/roundsStarted 递增（不重复 create）。
  const second = await plans.publish('s10', { title: '接线验证·第二轮', steps: [{ title: '第一步' }] })
  assert.equal(second.task.roundsStarted, 2, '第二轮 roundsStarted 应为 2')
  assert.equal(second.task.revision, 2, '第二轮 revision 应为 2')
  assert.equal(second.task.phase, 'active')
  assert.equal(store.state.tasks.length, 1, '续轮不得重复创建任务')

  // ② confirm 路径：waiter 先挂起，confirm 解等待——解等待时任务状态已落
  // （顺序反了会让等待方读到旧 planStatus）。
  const waiter = plans.waitFor('s10', 5000).then((result) => ({ result, view: tasks.get('s10') }))
  await plans.confirm('s10')
  const { result: confirmed, view: viewAtRelease } = await waiter
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(viewAtRelease.planRef.planStatus, 'confirmed', '等待方解等待时应读到新 planStatus（先落后解）')
  assert.equal(viewAtRelease.revision, 3, 'confirm 应计一次 revision')
  assert.equal(tasks.get('s10').planRef.planStatus, 'confirmed')

  // ③ awaiting 超时：settleRound({outcome:'timeout'}) 计数（planStatus 承载，
  // 单次超时不自动阻塞——自动阻塞阈值 5 轮，见 case3）。
  const timeoutResult = await plans.waitFor('s10', 30)
  assert.equal(timeoutResult.status, 'timeout')
  const afterTimeout = tasks.get('s10')
  assert.equal(afterTimeout.planRef.planStatus, 'timeout', 'awaiting 超时应落 outcome=timeout')
  assert.equal(afterTimeout.phase, 'active', '单次超时不得自动阻塞')
  assert.equal(afterTimeout.revision, 4, 'timeout settle 应计一次 revision')

  // ④ publishIntoLane：inherit 画布（sub 泳道追加）同样落任务状态。
  const laneStore = createPlanStubStore()
  laneStore.state.workflows.push({
    id: 'wf_inherit',
    sessionId: 's10l',
    origin: 'inherit',
    archivedAt: null,
    name: '父级画布',
    mode: 'task',
    layout: 'chain',
    nodes: [{ id: 'n_main', kind: 'agent.task', title: '父步骤', pos: { x: 0, y: 0 }, params: {}, onError: 'fail' }],
    edges: [],
    lanes: [{ id: 'main', label: '父级', nodeIds: ['n_main'] }],
    turn: 3,
  })
  const laneTasks = createTaskManager({ store: laneStore, log: () => {} })
  const lanePlans = createPlanManager({ store: laneStore, tasks: laneTasks, log: () => {} })
  const lane = await lanePlans.publish('s10l', { title: '泳道轮', steps: [{ title: '子步骤' }] })
  assert.ok(lane.task, 'publishIntoLane 也应返回 task: TaskView')
  assert.equal(lane.task.roundsStarted, 1)
  assert.equal(lane.task.phase, 'active')
  const inherit = laneStore.state.workflows.find((item) => item.id === 'wf_inherit')
  assert.ok(inherit.lanes.some((item) => item.id === 'sub'), 'sub 泳道应已追加')
  assert.ok(inherit.nodes.some((node) => node.id !== 'n_main'), '父级节点之外应追加本轮节点')

  // ⑤ 旧装配（未注入 tasks）行为不变：publish 正常返回，task 为 null。
  const bareStore = createPlanStubStore()
  const barePlans = createPlanManager({ store: bareStore, log: () => {} })
  const bare = await barePlans.publish('s10bare', { title: '无 tasks 注入', steps: [{ title: '步骤' }] })
  assert.equal(bare.task, null, '未注入 tasks 时 task 应为 null')
  assert.equal(bare.plan.status, 'awaiting', '未注入 tasks 时画布侧行为不变')
  const bareSettled = await barePlans.confirm('s10bare')
  assert.equal(bareSettled.status, 'confirmed', '未注入 tasks 时 confirm 仍照常')

  // ⑥ 任务侧拒绝不破坏画布语义：blocked 后 tasks.publish 被拒（PHASE_CONFLICT），
  // 画布照发、轮次不消耗、任务保持 blocked。
  const blockedStore = createPlanStubStore()
  const blockedTasks = createTaskManager({ store: blockedStore, log: () => {} })
  const blockedPlans = createPlanManager({ store: blockedStore, tasks: blockedTasks, log: () => {} })
  await blockedTasks.create('s10c', { objective: '阻塞后仍要发布' })
  await blockedTasks.publish('s10c', { objective: '阻塞后仍要发布' })
  const blocked = await blockedTasks.block('s10c', { kind: 'user-stop', detail: '用户手动停止' })
  assert.equal(blocked.ok, true)
  const afterBlock = await blockedPlans.publish('s10c', { title: '阻塞后的本轮', steps: [{ title: '继续试试' }] })
  assert.equal(afterBlock.plan.status, 'awaiting', '任务侧拒绝不得阻断画布发布')
  assert.equal(afterBlock.task, null, '被拒的 publish 无 task 视图')
  const blockedView = blockedTasks.get('s10c')
  assert.equal(blockedView.phase, 'blocked')
  assert.equal(blockedView.roundsStarted, 1, '被拒的 publish 不得消耗轮次')

  // ⑦ skip 路径（/plan/skip 路由消费）：settle 现为 async，返回值必须是
  // 解出来的 settle 结果而非 Promise；任务侧落 planStatus='skipped'。
  const skipStore = createPlanStubStore()
  const skipTasks = createTaskManager({ store: skipStore, log: () => {} })
  const skipPlans = createPlanManager({ store: skipStore, tasks: skipTasks, log: () => {} })
  await skipPlans.publish('s10s', { title: '跳过演示', steps: [{ title: '步骤' }] })
  const skipped = await skipPlans.skip('s10s', '用户选择跳过')
  assert.equal(typeof skipped, 'object', 'skip 应解出 settle 结果对象（不是 Promise）')
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipPlans.describe('s10s').status, 'skipped', '画布侧状态应已置 skipped')
  assert.equal(skipTasks.get('s10s').planRef.planStatus, 'skipped', '任务侧应落 planStatus=skipped')
})

// case11 scheduler 两钩子 + run-failed 阻塞（Task 4，brief Step 1）：
// 走 executeRun 真实调度路径（内存 stub store + 真实 RunRegistry/GraphRunner），
// RunRegistry 持 TaskManager 引用（= index.js 装配形态）：
// 11a 成功路径：run start attachRun（runRef.runId 落 run id）+ run end
//     onRunEnd('succeeded')（plan confirmed → 自动 complete）；
// 11b 失败路径：节点硬失败（settleFailed）→ noteNodeFailure 进历史；run end
//     onRunEnd('failed') → 立即 blocked（kind='run-failed'，detail 含 nodeId/code）；
// 11c 子流程 run（parentRunId 非空）不挂钩：runRef 不被覆盖、phase 不动；
// 11d 旧装配（RunRegistry 不持 tasks）：运行照常，降级路径不崩。
await case_('case11 scheduler 两钩子 + run-failed 阻塞', async () => {
  if (typeof executeRun !== 'function' || typeof RunRegistry !== 'function') {
    throw new Error('scheduler.js 未导出 executeRun / RunRegistry')
  }
  // 执行面（okNodes/failNodes/runOnce）用模块级共享定义（Task 5 case13 同源复用）。

  // 11a 成功路径：attachRun 落 runId（onRunEnd 只补 status，证明 run start 钩子生效），
  // succeeded + plan confirmed → 自动 complete；history 含 attach-run / run-ended。
  const store = createStubStore()
  const tasks = createTaskManager({ store, log: () => {} })
  const registry = new RunRegistry({ tasks })
  registry.state = store.state
  await tasks.create('s11', { objective: '跑通两钩子' })
  await tasks.publish('s11', { objective: '跑通两钩子' })
  await tasks.settleRound('s11', { outcome: 'confirmed' })
  assert.equal(tasks.get('s11').planRef.planStatus, 'confirmed')
  const succeeded = await runOnce(registry, 's11', okNodes, 'run_11a')
  assert.equal(succeeded.status, 'succeeded')
  const view = tasks.get('s11')
  assert.equal(view.runRef.runId, succeeded.id, 'run start 应 attachRun 落 runId')
  assert.equal(view.runRef.status, 'succeeded', 'run end 应落 status=succeeded')
  assert.equal(view.phase, 'complete', 'plan confirmed + run succeeded 应自动 complete')
  const actions11a = view.history.map((entry) => entry.action)
  assert.ok(actions11a.includes('attach-run'), `history 应含 attach-run，实际 ${actions11a.join(',')}`)
  assert.ok(actions11a.includes('run-ended'), `history 应含 run-ended，实际 ${actions11a.join(',')}`)

  // 11b 失败路径：节点硬失败 → noteNodeFailure（history 含 node-failure，计数器 +1）；
  // run end failed → 立即 blocked（kind='run-failed'，detail 含 nodeId 与 code）。
  const failStore = createStubStore()
  const failTasks = createTaskManager({ store: failStore, log: () => {} })
  const failRegistry = new RunRegistry({ tasks: failTasks })
  failRegistry.state = failStore.state
  await failTasks.create('s11b', { objective: '失败即阻塞' })
  await failTasks.publish('s11b', { objective: '失败即阻塞' })
  const failedRun = await runOnce(failRegistry, 's11b', failNodes, 'run_11b')
  assert.equal(failedRun.status, 'failed')
  assert.equal(failedRun.error?.code, 'NO_TOOLS')
  const failView = failTasks.get('s11b')
  assert.equal(failView.phase, 'blocked', 'run failed 应立即 blocked')
  assert.equal(failView.blocked.kind, 'run-failed')
  assert.ok(failView.blocked.detail.includes('n_fail'), `detail 应含失败节点，实际：${failView.blocked.detail}`)
  assert.ok(failView.blocked.detail.includes('NO_TOOLS'), `detail 应含错误码，实际：${failView.blocked.detail}`)
  assert.equal(failView.runRef.status, 'failed')
  const actions11b = failView.history.map((entry) => entry.action)
  assert.ok(actions11b.includes('node-failure'), `history 应含 node-failure，实际 ${actions11b.join(',')}`)
  // 顺序：node-failure 先落、run-ended 后落（同一写队列，先失败上报后 run 结束）。
  assert.ok(
    actions11b.indexOf('node-failure') < actions11b.indexOf('run-ended'),
    `node-failure 应早于 run-ended，实际 ${actions11b.join(',')}`,
  )

  // 11c 子流程 run 不挂钩：parentRunId 非空的 record 不得 attachRun / onRunEnd
  // （runRef 只描述顶层 run——否则子流程会把父级 runRef 覆盖成子 run）。
  const subStore = createStubStore()
  const subTasks = createTaskManager({ store: subStore, log: () => {} })
  const subRegistry = new RunRegistry({ tasks: subTasks })
  subRegistry.state = subStore.state
  await subTasks.create('s11c', { objective: '子流程不覆盖 runRef' })
  await subTasks.publish('s11c', { objective: '子流程不覆盖 runRef' })
  const subRun = await runOnce(subRegistry, 's11c', okNodes, 'run_11c_sub', 'run_parent')
  assert.equal(subRun.status, 'succeeded')
  const subView = subTasks.get('s11c')
  assert.equal(subView.runRef, null, '子流程 run 不得 attachRun')
  assert.equal(subView.phase, 'active', '子流程 run end 不得改任务 phase')

  // 11d 旧装配（未持 tasks）：运行照常——降级路径不动（双轨安全）。
  const bareStore = createStubStore()
  const bareRegistry = new RunRegistry()
  bareRegistry.state = bareStore.state
  const bareRun = await runOnce(bareRegistry, 's11d', okNodes, 'run_11d')
  assert.equal(bareRun.status, 'succeeded')
})

// case12 五态覆盖补齐（Task 3 评审 Issue 2）+ /plan/skip 路由 await 守护（Issue 1）：
// ① adjusted：confirm(workflowInput) 落 planStatus='adjusted'；
// ② replaced：waiter 挂起时再 publish → 旧轮落 'replaced' 并解等待方，新轮续轮；
//    断言 planStatus 序列（publish 不产 planStatus → adjusted → replaced）；
// ③ 路由级：直接以 handler 方式调 POST /plan/skip（真实 routes/plan.js），
//    断言响应体里 result 是解出的 settle 结果（status='skipped'）——少了 await
//    时 result 序列化成 Promise（{}），本断言即红（Issue 1 零守护的补面）。
await case_('case12 五态覆盖补齐 + /plan/skip 路由 await 守护', async () => {
  const { planRoutes } = await import('../src/host/routes/plan.js')
  if (typeof planRoutes !== 'function') throw new Error('routes/plan.js 未导出 planRoutes')

  const store = createPlanStubStore()
  const tasks = createTaskManager({ store, log: () => {} })
  const plans = createPlanManager({ store, tasks, log: () => {} })

  // 第一轮 publish：planStatus 尚未产生（只有 turn）。
  const round1 = await plans.publish('s12', { title: '第一轮', steps: [{ title: '步骤一' }, { title: '步骤二' }] })
  assert.equal(round1.task.roundsStarted, 1)
  assert.equal(round1.task.planRef.turn, 1)
  assert.equal(round1.task.planRef.planStatus, undefined, 'publish 本身不产 planStatus')

  // ① adjusted：confirm 带 workflowInput（用户调整过画布）→ settle(ADJUSTED)。
  const adjusted = await plans.confirm('s12', { name: '调整后的计划', nodes: [], edges: [], vars: {} })
  assert.equal(adjusted.status, 'adjusted')
  assert.equal(tasks.get('s12').planRef.planStatus, 'adjusted', 'confirm(workflowInput) 应落 adjusted')

  // ② replaced：挂起一个 waiter 后再 publish——旧轮结论 replaced，新轮续轮。
  const waiter = plans.waitFor('s12', 5000)
  const round2 = await plans.publish('s12', { title: '第二轮', steps: [{ title: '步骤三' }] })
  assert.equal(round2.task.roundsStarted, 2, 'replaced 后再 publish 应续轮')
  const replacedResult = await waiter
  assert.equal(replacedResult.status, 'replaced', '挂起的 waiter 应被 replaced 解出')
  const view = tasks.get('s12')
  assert.equal(view.planRef.planStatus, 'replaced', '被替换轮应落 planStatus=replaced')
  assert.equal(view.planRef.turn, 2, 'planStatus=replaced 之后 publish 续轮（turn=2）')
  // 序列留痕：settle(adjusted) 与 settle(replaced) 各计一次 revision。
  // reason 口径：confirm 调整路径无 extra → reason=outcome='adjusted'；publish 的
  // REPLACED 分支带用户理由（'被本轮的新计划替换'）——轮次结论以 planStatus 为准。
  const settleActions = view.history.filter((entry) => entry.action === 'settle')
  assert.equal(settleActions.length, 2, `应有两轮 settle，实际 ${settleActions.length}`)
  assert.equal(settleActions[0].reason, 'adjusted')
  assert.ok(settleActions[1].reason.includes('替换'), `replaced 轮应带替换理由，实际：${settleActions[1].reason}`)

  // ③ 路由级 skip await 守护（Task 3 评审 Issue 1）：走真实 planRoutes handler。
  const routeStore = createPlanStubStore()
  const routeTasks = createTaskManager({ store: routeStore, log: () => {} })
  const routePlans = createPlanManager({ store: routeStore, tasks: routeTasks, log: () => {} })
  await routePlans.publish('s12r', { title: '跳过演示', steps: [{ title: '步骤' }] })
  const routes = planRoutes({ store: routeStore, plans: routePlans, planFirst: true, planTimeoutMs: () => 1000, logger: () => {} })
  const skipRoute = routes.find((route) => route.method === 'POST' && route.pattern === '/plan/skip')
  assert.ok(skipRoute, '应找到 POST /plan/skip 路由')
  const captured = { status: 0, body: '' }
  const res = {
    writeHead(status) { captured.status = status },
    end(payload) { captured.body = typeof payload === 'string' ? payload : String(payload ?? '') },
  }
  await skipRoute.handler({ res, body: { sessionId: 's12r', reason: '用户选择跳过' } })
  assert.equal(captured.status, 200)
  const payload = JSON.parse(captured.body)
  // 少了 await 时此处 result 是 Promise → JSON 序列化成 {}（Issue 1 的失效形态）。
  assert.equal(payload.result?.status, 'skipped', `响应体 result 应是解出的 settle 结果，实际 ${JSON.stringify(payload.result)}`)
  assert.equal(payload.plan?.status, 'skipped')
  assert.equal(routeTasks.get('s12r').planRef.planStatus, 'skipped', '路由 skip 也应落任务侧 skipped')
})

// case13 Task 4 移交①②③：complete 前提守卫反例（11a'）+ 子流程失败计数（W2）
// + GraphRunner errors 传参守护。
// 11a'① planStatus 非 confirmed 的任务 run succeeded → phase 仍 active 且
//        runRef.status='succeeded'。删 onRunEnd 的 planStatus 前提 → 误 complete（红）。
// 11a'② plan 已 confirmed 但被用户 block 的任务 run succeeded → 不 complete
//        （phase/blocked 原样，仅 runRef 留痕）。删 onRunEnd 的 phase 前提 → 误
//        complete（红）；删整个 if 同样红。
// W2     子流程（parentRunId 非空）的节点硬失败仍计入 noteNodeFailure 计数器：
//        同节点同错误码第 5 次 → 自动 blocked（kind='node-error'）。把 noteNodeFailure
//        也按「仅顶层」门禁（与 attach/onRunEnd 同口径）→ 计数恒 0，本断言红。
// ③      节点硬失败必须记入 error sink（GraphRunner deps 的 errors 传参）——
//        删 executeRun 里 GraphRunner 的 errors 传参 → record 零调用，本断言红。
await case_('case13 complete 前提守卫反例 + 子流程失败计数', async () => {
  if (typeof executeRun !== 'function' || typeof RunRegistry !== 'function') {
    throw new Error('scheduler.js 未导出 executeRun / RunRegistry')
  }

  // 11a'① planStatus='adjusted'（用户调整过画布、未最终确认）→ run succeeded 不 complete。
  {
    const store = createStubStore()
    const tasks = createTaskManager({ store, log: () => {} })
    const registry = new RunRegistry({ tasks })
    registry.state = store.state
    await tasks.create('s13a', { objective: '未确认不完成' })
    await tasks.publish('s13a', { objective: '未确认不完成' })
    await tasks.settleRound('s13a', { outcome: 'adjusted' })
    assert.equal(tasks.get('s13a').planRef.planStatus, 'adjusted')
    const run = await runOnce(registry, 's13a', okNodes, 'run_13a')
    assert.equal(run.status, 'succeeded')
    const view = tasks.get('s13a')
    assert.equal(view.phase, 'active', 'planStatus 非 confirmed 时 run succeeded 不得自动 complete')
    assert.equal(view.runRef.status, 'succeeded', 'runRef 仍应落 status=succeeded')
  }

  // 11a'② blocked 任务 run succeeded → 不 complete，原阻塞原因不被覆写。
  // 序列取「plan 已 confirmed → 用户 block」：planStatus 前提此时为真，唯有相位
  // 前提能挡住迟到的 run succeeded——删相位前提（M8 形态）本断言即红。
  {
    const store = createStubStore()
    const tasks = createTaskManager({ store, log: () => {} })
    const registry = new RunRegistry({ tasks })
    registry.state = store.state
    await tasks.create('s13b', { objective: '阻塞不发车' })
    await tasks.publish('s13b', { objective: '阻塞不发车' })
    await tasks.settleRound('s13b', { outcome: 'confirmed' })
    assert.equal(tasks.get('s13b').planRef.planStatus, 'confirmed')
    const blocked = await tasks.block('s13b', { kind: 'user-stop', detail: '用户手动停止' })
    assert.equal(blocked.ok, true)
    const blockedRun = await runOnce(registry, 's13b', okNodes, 'run_13b')
    assert.equal(blockedRun.status, 'succeeded')
    const view = tasks.get('s13b')
    assert.equal(view.phase, 'blocked', 'blocked 任务 run succeeded 不得 complete')
    assert.equal(view.blocked.kind, 'user-stop', '原阻塞原因不得被 run 结果覆写')
    assert.equal(view.runRef.status, 'succeeded', 'runRef 仍记留痕')
  }

  // W2 子流程失败计数：parentRunId 非空的 record 不挂钩（runRef 保持 null），
  // 但其节点硬失败照样计入 node:<nodeId>:<code> 计数器（同写队列、相位守卫生效）。
  {
    const store = createStubStore()
    const tasks = createTaskManager({ store, log: () => {} })
    const registry = new RunRegistry({ tasks })
    registry.state = store.state
    await tasks.create('s13c', { objective: '子流程失败也计数' })
    await tasks.publish('s13c', { objective: '子流程失败也计数' })
    for (let i = 1; i <= 4; i += 1) {
      const subRun = await runOnce(registry, 's13c', failNodes, `run_13c_${i}`, 'run_parent')
      assert.equal(subRun.status, 'failed')
      await waitUntil(
        () => tasks.get('s13c').history.filter((entry) => entry.action === 'node-failure').length >= i,
        `子流程第 ${i} 次失败计数落盘`,
      )
      assert.equal(tasks.get('s13c').phase, 'active', `第 ${i} 次子流程失败（不足 5 次）不得自动阻塞`)
    }
    const fifth = await runOnce(registry, 's13c', failNodes, 'run_13c_5', 'run_parent')
    assert.equal(fifth.status, 'failed')
    await waitUntil(() => tasks.get('s13c').phase === 'blocked', '同节点同码第 5 次子流程失败自动阻塞')
    const view = tasks.get('s13c')
    assert.equal(view.blocked.kind, 'node-error', '子流程失败应喂 node-error 自动阻塞')
    assert.ok(view.blocked.detail.includes('n_fail'), `detail 应含失败节点，实际：${view.blocked.detail}`)
    assert.ok(view.blocked.detail.includes('NO_TOOLS'), `detail 应含错误码，实际：${view.blocked.detail}`)
    assert.equal(view.runRef, null, '子流程 run 不得 attachRun（runRef 保持 null）')
    const nodeFailures = view.history.filter((entry) => entry.action === 'node-failure')
    assert.equal(nodeFailures.length, 5, `子流程失败应计入 5 次，实际 ${nodeFailures.length}`)
  }

  // GraphRunner deps 补传 errors（Task 4 移交③的一行修复的守护）：节点硬失败必须进
  // error sink。删 executeRun 里 GraphRunner 的 errors 传参 → this.errors 恒
  // undefined、record 零调用（Task 4 预存问题的失效形态），本断言即红。
  {
    const store = createStubStore()
    const tasks = createTaskManager({ store, log: () => {} })
    const registry = new RunRegistry({ tasks })
    registry.state = store.state
    await tasks.create('s13d', { objective: '错误进 sink' })
    await tasks.publish('s13d', { objective: '错误进 sink' })
    const recorded = []
    const errorSink = { record: (error, context) => { recorded.push({ message: error?.message ?? String(error), nodeId: context?.nodeId, source: context?.source }) } }
    const failedRun = await runOnce(registry, 's13d', failNodes, 'run_13d', null, errorSink)
    assert.equal(failedRun.status, 'failed')
    assert.ok(recorded.length >= 1, '节点失败应记入 error sink（GraphRunner.errors 已传）')
    assert.ok(recorded.some((item) => item.nodeId === 'n_fail'), `sink 记录应含失败节点，实际 ${JSON.stringify(recorded)}`)
    assert.equal(recorded[0].source, 'node')
  }
})

// case14 /task 路由 + POST /runs phase 启动守卫（Task 5 主体 + Task 4 评审疑虑②裁决）：
// 路由走真实 taskRoutes/runsRoutes handler；tasks 经 registry.tasks 供给（= index.js
// 装配形态，Task 5 控制器裁决的取法）。
// 守卫语义：仅 active 允许发起 run；blocked/complete/disarmed/armed/paused 一律 409；
// 无任务会话与 tasks 缺失放行（守卫只管已存在任务的相位，不新增发起门槛）。
await case_('case14 /task 路由 + POST /runs phase 启动守卫', async () => {
  const { taskRoutes, TASK_ACTIONS } = await import('../src/host/routes/task.js')
  const { runsRoutes } = await import('../src/host/routes/runs.js')
  if (typeof taskRoutes !== 'function') throw new Error('routes/task.js 未导出 taskRoutes')
  if (typeof runsRoutes !== 'function') throw new Error('routes/runs.js 未导出 runsRoutes')
  assert.deepEqual([...TASK_ACTIONS], ['pause', 'resume', 'block', 'complete', 'clear'], 'action 白名单应恰为五值')

  const store = createPlanStubStore()
  const tasks = createTaskManager({ store, log: () => {} })
  const registry = new RunRegistry({ tasks })
  registry.state = store.state
  store.state.workflows.push({ id: 'wf_g', name: '守卫流程', updatedAt: '', nodes: [], edges: [], vars: {} })
  const routes = [
    ...taskRoutes({ store, registry, log: () => {} }),
    ...runsRoutes({ store, registry, ctx: { get: () => null }, errors: { record: () => {} }, log: () => {}, effectiveFor: () => ({}) }),
  ]
  const postRun = (sessionId) => callRoute(routes, 'POST', '/runs', { body: { workflowId: 'wf_g', sessionId } })
  const postTask = (action, body) => callRoute(routes, 'POST', '/task/:action', { params: { action }, body })
  const getTask = (sessionId) => callRoute(routes, 'GET', '/task', { url: new URL(`http://127.0.0.1/api/agent-flow/task?sessionId=${sessionId}`) })
  const runTerminal = async (runId) => {
    const record = registry.get(runId)
    if (!record) throw new Error(`找不到 run ${runId}`)
    await waitUntil(() => record.status !== 'queued' && record.status !== 'running', `run ${runId} 到达终态`)
    return record
  }

  // ── s14_run：active → paused → active → run → blocked → disarmed → active → complete ──
  await tasks.create('s14_run', { objective: '守卫与动作路由' })
  await tasks.publish('s14_run', { objective: '守卫与动作路由' })

  const active = await getTask('s14_run')
  assert.equal(active.status, 200)
  assert.equal(active.payload.task.phase, 'active', 'GET /task 应回 active 快照')
  assert.equal(active.payload.task.objective, '守卫与动作路由')

  // 合法相位也要过 CAS：active 上 pause 带过期 revision → REVISION_CONFLICT 并回传当前值
  const current0 = tasks.get('s14_run').revision
  assert.ok(current0 > 0, 'revision 应已 > 0')
  const stalePause = await postTask('pause', { sessionId: 's14_run', expectedRevision: 0 })
  assert.equal(stalePause.payload.ok, false)
  assert.equal(stalePause.payload.error, 'REVISION_CONFLICT')
  assert.equal(stalePause.payload.revision, current0, '冲突应回传当前 revision')
  assert.equal(tasks.get('s14_run').phase, 'active', 'CAS 失败不得改相位')
  assert.equal((await postTask('pause', { sessionId: 's14_run' })).payload.task.phase, 'paused')

  // paused → 409（创建前拒绝，不落 run 记录）
  const runsBeforePaused = registry.list().length
  const pausedReject = await postRun('s14_run')
  assert.equal(pausedReject.status, 409, `paused 会话发起 run 应 409，实际 ${pausedReject.status}`)
  assert.equal(pausedReject.payload.code, 'CONFLICT')
  assert.ok(pausedReject.payload.error.includes('resume'), `paused 文案应含 resume，实际：${pausedReject.payload.error}`)
  assert.equal(registry.list().length, runsBeforePaused, '被拒的 run 不得创建记录')

  // resume 也要过 CAS：paused 上带过期 revision → REVISION_CONFLICT；当期值 → active
  const staleResume = await postTask('resume', { sessionId: 's14_run', expectedRevision: 0 })
  assert.equal(staleResume.payload.ok, false)
  assert.equal(staleResume.payload.error, 'REVISION_CONFLICT')
  assert.equal(tasks.get('s14_run').phase, 'paused', 'CAS 失败不得改相位')
  const current1 = tasks.get('s14_run').revision
  assert.equal((await postTask('resume', { sessionId: 's14_run', expectedRevision: current1 })).payload.task.phase, 'active')

  // active → 放行并落 runRef（run start attachRun）
  const allowed = await postRun('s14_run')
  assert.equal(allowed.status, 200, `active 会话发起 run 应 200，实际 ${allowed.status}`)
  assert.ok(allowed.payload.runId, '应回 runId')
  const allowedRecord = await runTerminal(allowed.payload.runId)
  assert.equal(allowedRecord.status, 'succeeded')
  // record.status='succeeded' 先于 executeRun 尾部的 await onRunEnd 落盘——等任务侧
  // runRef 更新后再读状态，否则 CAS 基准可能已过期（测试竞态，非实现缺陷）。
  await waitUntil(() => tasks.get('s14_run').runRef?.status === 'succeeded', 'onRunEnd 落盘')
  const view = tasks.get('s14_run')
  assert.equal(view.runRef.runId, allowedRecord.id, 'run start 应 attachRun 落 runId')
  assert.equal(view.phase, 'active', 'planStatus 未 confirmed → run succeeded 不自动 complete')

  // blocked：block 正常 / block 无 detail 拒（BLOCK_REASON_REQUIRED）/ blocked 上 pause 与 complete 拒
  const blockedOk = await postTask('block', { sessionId: 's14_run', kind: 'user-stop', detail: '用户在画布点击停止' })
  assert.equal(blockedOk.payload.ok, true)
  assert.equal(blockedOk.payload.task.phase, 'blocked')
  const noDetail = await postTask('block', { sessionId: 's14_run', detail: '' })
  assert.equal(noDetail.payload.ok, false, '空 detail 必须拒')
  assert.equal(noDetail.payload.error, 'BLOCK_REASON_REQUIRED')
  const blockedPause = await postTask('pause', { sessionId: 's14_run' })
  assert.equal(blockedPause.payload.ok, false)
  assert.equal(blockedPause.payload.error, 'PHASE_CONFLICT')
  const blockedComplete = await postTask('complete', { sessionId: 's14_run' })
  assert.equal(blockedComplete.payload.error, 'PHASE_CONFLICT')
  const blockedReject = await postRun('s14_run')
  assert.equal(blockedReject.status, 409, `blocked 会话发起 run 应 409，实际 ${blockedReject.status}`)
  assert.ok(blockedReject.payload.error.includes('解除阻塞'), `blocked 文案应含「解除阻塞」指引，实际：${blockedReject.payload.error}`)

  // clear → disarmed（留档不删）；disarmed 上发起 run 同样 409
  const cleared = await postTask('clear', { sessionId: 's14_run' })
  assert.equal(cleared.payload.ok, true)
  assert.equal(cleared.payload.task.phase, 'disarmed')
  assert.equal(cleared.payload.task.activation, 'disarmed')
  const disarmedReject = await postRun('s14_run')
  assert.equal(disarmedReject.status, 409, `disarmed 会话发起 run 应 409，实际 ${disarmedReject.status}`)
  assert.ok(disarmedReject.payload.error.includes('publish'), `disarmed 文案应含 publish 指引，实际：${disarmedReject.payload.error}`)

  // disarmed 重新武装（publish → active）后 complete → PLAN_NOT_CONFIRMED
  const reArmed = await tasks.publish('s14_run', { objective: '守卫与动作路由' })
  assert.equal(reArmed.task.phase, 'active', 'disarmed 应可经 publish 重新武装')
  const completeTooEarly = await postTask('complete', { sessionId: 's14_run' })
  assert.equal(completeTooEarly.payload.ok, false)
  assert.equal(completeTooEarly.payload.error, 'PLAN_NOT_CONFIRMED')

  // confirmed + run succeeded → complete；此后 complete 上发起 run → 409
  await tasks.settleRound('s14_run', { outcome: 'confirmed' })
  await tasks.attachRun('s14_run', 'run_14_manual')
  const ended = await tasks.onRunEnd('s14_run', 'succeeded')
  assert.equal(ended.task.phase, 'complete')
  const completeReject = await postRun('s14_run')
  assert.equal(completeReject.status, 409, `complete 会话发起 run 应 409，实际 ${completeReject.status}`)
  assert.ok(completeReject.payload.error.includes('已完成'), `complete 文案应含「已完成」，实际：${completeReject.payload.error}`)
  assert.equal((await getTask('s14_run')).payload.task.phase, 'complete')

  // armed 相位（仅 create 未 publish）→ 409，文案指引「先 publish」
  await tasks.create('s14_armed', { objective: '只创建未发布' })
  const armedReject = await postRun('s14_armed')
  assert.equal(armedReject.status, 409, `armed 会话发起 run 应 409，实际 ${armedReject.status}`)
  assert.ok(armedReject.payload.error.includes('publish'), `armed 文案应含 publish 指引，实际：${armedReject.payload.error}`)

  // 未知动作 400 / 空 sessionId 400
  const unknownAction = await callRoute(routes, 'POST', '/task/:action', { params: { action: 'explode' }, body: { sessionId: 's14_run' } })
  assert.equal(unknownAction.status, 400)
  const emptySession = await postTask('pause', { sessionId: '' })
  assert.equal(emptySession.status, 400, '空 sessionId 应 400')

  // 无任务会话：守卫放行（不新增发起门槛），run 照常跑完
  const free = await postRun('s14_free')
  assert.equal(free.status, 200, '无任务会话应放行')
  assert.equal((await runTerminal(free.payload.runId)).status, 'succeeded')

  // 未知会话 GET /task → { task: null }
  const none = await getTask('nobody')
  assert.equal(none.status, 200)
  assert.equal(none.payload.task, null)

  // ── Task 5.5 评审必修①：expectedRevision 显式判型（null/'' = 不带 CAS）──
  // 旧 coercion（Number.isFinite(Number(raw))）把 null/'' coerce 成 0，revision>0
  // 的任务上会回伪 REVISION_CONFLICT——客户端以 expectedRevision:null 表意即中招。
  // 判型后：仅 number/非空 string 参与 CAS，null/''/boolean/对象/缺省一律宽松路径。
  const s14noc = 's14_nocas'
  await tasks.create(s14noc, { objective: 'CAS 宽松路径' })
  await tasks.publish(s14noc, { objective: 'CAS 宽松路径' })
  assert.ok(tasks.get(s14noc).revision > 0, '前置：revision 应已 > 0')
  const casNull = await postTask('pause', { sessionId: s14noc, expectedRevision: null })
  assert.notEqual(casNull.payload.error, 'REVISION_CONFLICT', 'expectedRevision:null 不得触发 CAS')
  assert.equal(casNull.payload.ok, true, 'expectedRevision:null 应走宽松路径成功')
  assert.equal(casNull.payload.task.phase, 'paused')
  const casEmpty = await postTask('resume', { sessionId: s14noc, expectedRevision: '' })
  assert.notEqual(casEmpty.payload.error, 'REVISION_CONFLICT', 'expectedRevision:\'\' 不得触发 CAS')
  assert.equal(casEmpty.payload.ok, true, 'expectedRevision:\'\' 应走宽松路径成功')
  assert.equal(casEmpty.payload.task.phase, 'active')
  // 对照组：number 0 仍走严格 CAS（revision>0 → 真冲突），证「null≠0」不是靠一律放行
  const casZero = await postTask('pause', { sessionId: s14noc, expectedRevision: 0 })
  assert.equal(casZero.payload.error, 'REVISION_CONFLICT', 'expectedRevision:0 应仍走严格 CAS')
  assert.equal(casZero.payload.revision, tasks.get(s14noc).revision, '冲突应回传当前 revision')

  // ── Task 5.5 评审必修②：block kind/detail 有界钳制（与 routes/data.js 导入同口径）──
  // 写路径曾无上限（评审实测 15 万字符落盘）；TaskManager.block 按 kind≤64/detail≤500
  // 截断（单一真源：路由、Task 8 工具面、自动升级都经此）。
  const longKind = 'k'.repeat(80)
  const longDetail = '阻'.repeat(600)
  const clamped = await postTask('block', { sessionId: s14noc, kind: longKind, detail: longDetail })
  assert.equal(clamped.payload.ok, true, '超长 kind/detail 应被钳制接受而非拒绝')
  const clampedView = tasks.get(s14noc)
  assert.equal(clampedView.blocked.kind.length, 64, `kind 应钳到 64，实际 ${clampedView.blocked.kind.length}`)
  assert.equal(clampedView.blocked.detail.length, 500, `detail 应钳到 500，实际 ${clampedView.blocked.detail.length}`)
  assert.ok(clampedView.blocked.detail.startsWith('阻'), '钳制应保留前缀（截断而非丢弃）')
  // 空 detail 仍拒（钳制不放松「不允许无因阻塞」硬规则）
  const clampEmptyDetail = await postTask('block', { sessionId: s14noc, kind: 'x', detail: '   ' })
  assert.equal(clampEmptyDetail.payload.ok, false)
  assert.equal(clampEmptyDetail.payload.error, 'BLOCK_REASON_REQUIRED')

  // 未知相位回落：非五相位值的任务（直写 store 模拟脏数据）409 且文案只报相位不编造操作
  store.state.tasks.push({ id: 't_s14_weird', sessionId: 's14_weird', objective: '脏相位', revision: 0, phase: 'weird', roundsStarted: 0, maxRounds: 5, blocked: null, activation: 'armed', planRef: null, runRef: null, history: [] })
  const weirdReject = await postRun('s14_weird')
  assert.equal(weirdReject.status, 409, '非 active 相位仍应 409')
  assert.ok(weirdReject.payload.error.includes('phase=weird'), `未知相位文案应报相位，实际：${weirdReject.payload.error}`)
})

// case15 loopback 全栈冒烟（Task 5 brief Step 4）：经 registerRoutes 的真实 handler
//（loopback 守卫 + compilePattern + 就绪门 + 路由表）打 GET /plan、GET /task 与
// POST /task/block——证明新挂载没有破坏旧路由，且守卫默认继承。
await case_('case15 loopback 全栈冒烟（/plan 与 /task 200）', async () => {
  const { registerRoutes } = await import('../src/host/routes/index.js')
  if (typeof registerRoutes !== 'function') throw new Error('routes/index.js 未导出 registerRoutes')

  const store = createPlanStubStore()
  const tasks = createTaskManager({ store, log: () => {} })
  const registry = new RunRegistry({ tasks })
  registry.state = store.state
  const errors = { record: () => {}, stats: async () => ({}), list: async () => [], clear: async () => {} }
  const plans = createPlanManager({ store, tasks, errors, log: () => {} })
  let mounted = null
  const ctx = { webServer: { register: (entry) => { mounted = entry; return () => {} } } }
  registerRoutes({
    ctx,
    store: { ...store, ready: async () => {} },
    registry,
    errors,
    plans,
    planFirst: true,
    planTimeoutMs: () => 1000,
    logger: () => {},
  })
  assert.ok(mounted, 'registerRoutes 应注册 webServer 处理器')
  const invoke = async (method, path, body) => {
    const { captured, res } = captureRes()
    const req = {
      method,
      url: path,
      headers: { host: '127.0.0.1:3080' },
      socket: { remoteAddress: '127.0.0.1' },
    }
    if (body !== undefined) {
      const payload = Buffer.from(JSON.stringify(body), 'utf8')
      req[Symbol.asyncIterator] = async function* () { yield payload }
    }
    await mounted.handler(req, res)
    return { status: captured.status, payload: captured.body === '' ? null : JSON.parse(captured.body) }
  }

  // 非 loopback → 403（守卫默认继承，新挂载不旁路）
  const { captured, res } = captureRes()
  await mounted.handler({ method: 'GET', url: '/api/agent-flow/plan', headers: { host: '127.0.0.1:3080' }, socket: { remoteAddress: '10.1.2.3' } }, res)
  assert.equal(captured.status, 403, '非回环请求应 403')

  // 旧 /plan 仍 200（Task 5 挂载不破坏既有路由）
  const planRes = await invoke('GET', '/api/agent-flow/plan?sessionId=smoke')
  assert.equal(planRes.status, 200, `GET /plan 应 200，实际 ${planRes.status}`)
  assert.ok(planRes.payload.plan, '响应体应含 plan')

  // /task 全栈：创建并 publish 后 GET 200；POST /task/block 200 且 phase=blocked
  await tasks.create('smoke', { objective: '冒烟' })
  await tasks.publish('smoke', { objective: '冒烟' })
  const taskRes = await invoke('GET', '/api/agent-flow/task?sessionId=smoke')
  assert.equal(taskRes.status, 200, `GET /task 应 200，实际 ${taskRes.status}`)
  assert.equal(taskRes.payload.task.phase, 'active')
  const blockRes = await invoke('POST', '/api/agent-flow/task/block', { sessionId: 'smoke', kind: 'user-stop', detail: '冒烟阻塞' })
  assert.equal(blockRes.status, 200, `POST /task/block 应 200，实际 ${blockRes.status}`)
  assert.equal(blockRes.payload.ok, true)
  assert.equal(blockRes.payload.task.phase, 'blocked')
})

// case16 /export 与 /import 带 tasks（Task 5 brief「导出含 tasks」）：
// round-trip——导出快照含任务真身；merge 按 sessionId 去重导入、坏条目计数跳过；
// replace 先清后建（与 profiles/workflows 同口径）。
await case_('case16 /export 与 /import 带 tasks', async () => {
  const { dataRoutes } = await import('../src/host/routes/data.js')
  if (typeof dataRoutes !== 'function') throw new Error('routes/data.js 未导出 dataRoutes')

  const store = createPlanStubStore()
  const tasks = createTaskManager({ store, log: () => {} })
  await tasks.create('s16', { objective: '导出导入往返' })
  await tasks.publish('s16', { objective: '导出导入往返' })
  await tasks.settleRound('s16', { outcome: 'confirmed' })
  await tasks.attachRun('s16', 'run_16')
  await tasks.onRunEnd('s16', 'succeeded')
  assert.equal(tasks.get('s16').phase, 'complete')

  const routes = dataRoutes({ store, registry: new RunRegistry({ tasks }), ctx: { get: () => null }, errors: { record: () => {} }, log: () => {} })
  const exported = await callRoute(routes, 'GET', '/export')
  assert.equal(exported.status, 200)
  assert.ok(Array.isArray(exported.payload.tasks), '导出应含 tasks 数组')
  assert.equal(exported.payload.tasks.length, 1, '应导出 1 条任务')
  assert.equal(exported.payload.tasks[0].phase, 'complete')
  assert.equal(exported.payload.tasks[0].objective, '导出导入往返')

  // merge：干净快照导入成功；sessionId 去重（同会话第二条不重复）；坏条目计数跳过
  const target = createPlanStubStore()
  const targetRoutes = dataRoutes({ store: target, registry: new RunRegistry(), ctx: { get: () => null }, errors: { record: () => {} }, log: () => {} })
  const imported = await callRoute(targetRoutes, 'POST', '/import', {
    body: {
      mode: 'merge',
      data: {
        profiles: [],
        workflows: [],
        tasks: [
          exported.payload.tasks[0],
          { ...exported.payload.tasks[0], revision: 99 },
          { objective: '没有 sessionId 的坏条目' },
          'not-an-object',
        ],
      },
    },
  })
  assert.equal(imported.status, 200)
  assert.equal(imported.payload.addedTasks, 1, `应新增 1 条任务，实际 ${imported.payload.addedTasks}`)
  assert.equal(imported.payload.skippedTasks, 2, `应跳过 2 条坏条目，实际 ${imported.payload.skippedTasks}`)
  assert.equal(target.state.tasks.length, 1)
  assert.equal(target.state.tasks[0].phase, 'complete', '导入快照的相位应保留')
  assert.equal(target.state.tasks[0].id, 't_s16', 'id 不变量 t_<sessionId>')
  // 导入的任务可被 TaskManager 直接接管（相位机继续可用，不靠重建）
  const importedTasks = createTaskManager({ store: target, log: () => {} })
  assert.equal(importedTasks.get('s16').phase, 'complete')
  assert.equal(importedTasks.get('s16').runRef.runId, 'run_16')
  // Task 9.5 Nit-6 / WARN-1：导入侧钳制从「源码回引」升级「行为同界」——超长 kind/
  // detail 与 25 条 history 喂进真实 /import handler，断言落盘值就是 task.js 单一真源
  // 的钳制值。此前 19g E-7 只比 data.js 源码形状（引用/字面量），行为口径空白：改
  // BLOCK_*_MAX / HISTORY_WINDOW 常量或删导入侧回引，本条随之红（截断值变/回退），
  // 比任何文本匹配都硬。宽容口径照旧：超长是截断导入，不是拒绝。
  const { BLOCK_KIND_MAX, BLOCK_DETAIL_MAX, HISTORY_WINDOW } = await import('../src/host/task.js')
  const clampStore = createPlanStubStore()
  const clampRoutes = dataRoutes({ store: clampStore, registry: new RunRegistry(), ctx: { get: () => null }, errors: { record: () => {} }, log: () => {} })
  const clampImported = await callRoute(clampRoutes, 'POST', '/import', {
    body: {
      mode: 'merge',
      data: {
        tasks: [{
          sessionId: 's16clamp',
          objective: '钳制同界',
          revision: 3,
          phase: 'blocked',
          blocked: { kind: 'k'.repeat(80), detail: 'd'.repeat(600), sinceRound: 2, rounds: 1 },
          history: Array.from({ length: 25 }, (_, i) => ({ revision: i + 1, at: '2026-12-09T00:00:00.000Z', action: 'settleRound', from: 'active', to: 'active' })),
        }],
      },
    },
  })
  assert.equal(clampImported.status, 200)
  assert.equal(clampImported.payload.addedTasks, 1, `超长快照应被宽容导入（截断而非拒绝），实际 ${clampImported.payload.addedTasks}`)
  const clamped = clampStore.state.tasks[0]
  assert.equal(clamped.blocked.kind.length, BLOCK_KIND_MAX, `导入 kind 应钳到 ${BLOCK_KIND_MAX}，实际 ${clamped.blocked.kind.length}`)
  assert.equal(clamped.blocked.detail.length, BLOCK_DETAIL_MAX, `导入 detail 应钳到 ${BLOCK_DETAIL_MAX}，实际 ${clamped.blocked.detail.length}`)
  // history 尾部保留（滑窗取尾不取头）：期望带窗 min(25, HISTORY_WINDOW)——常量合法
  // 变更不误红，但删/漂移导入侧 HISTORY_WINDOW 引用（如回退硬编码 20）即红：带窗数与
  // task.js 写路径不一致，两侧 history 口径静默分叉正是 WARN-1 要堵的形态。
  const expectWindow = Math.min(25, HISTORY_WINDOW)
  assert.equal(clamped.history.length, expectWindow, `导入 history 应留尾部 ${expectWindow} 条，实际 ${clamped.history.length}`)
  assert.equal(clamped.history[clamped.history.length - 1].revision, 25, '保留的应是窗口内最新一条（revision 25）')
  assert.equal(clamped.history[0].revision, 25 - expectWindow + 1, '最旧一条恰好在窗口左沿（头部入窗的错误取法会红）')
  assert.equal(clamped.phase, 'blocked', '超长 blocked 不应改变相位（截断而非拒绝）')

  // replace：先清后建——旧任务被清掉，导入快照重建
  const stale = createPlanStubStore()
  const staleTasks = createTaskManager({ store: stale, log: () => {} })
  await staleTasks.create('s16old', { objective: '将被替换' })
  await staleTasks.publish('s16old', { objective: '将被替换' })
  assert.equal(stale.state.tasks.length, 1)
  const staleRoutes = dataRoutes({ store: stale, registry: new RunRegistry(), ctx: { get: () => null }, errors: { record: () => {} }, log: () => {} })
  const replaced = await callRoute(staleRoutes, 'POST', '/import', { body: { mode: 'replace', data: { tasks: [exported.payload.tasks[0]] } } })
  assert.equal(replaced.status, 200)
  assert.equal(replaced.payload.addedTasks, 1)
  assert.equal(stale.state.tasks.length, 1, 'replace 后应只剩导入的 1 条')
  assert.equal(stale.state.tasks[0].sessionId, 's16')
})

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length === 0 ? 0 : 1)
