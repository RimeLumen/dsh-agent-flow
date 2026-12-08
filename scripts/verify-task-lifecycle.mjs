// 任务生命周期八例验证（任务管理重构 Task 1；修复轮 1 扩充断言，仍保持八例编号不
// 新增 case——Task 2/3/4 已预留 case9/10/11，避免撞车）：createTaskManager 的契约测试。
// 内存 store stub（{ state: { tasks: [] }, mutate }）自足运行；真实 Store 的用例由
// Task 2 另轨（progress.md pre-flight：case5 保留 stub、case9 用真 Store，双轨）。
// store.mutate 是异步的（真实 Store 同语义），故所有任务操作统一 await。
// 退出码 0 = 8/8 通过；任一失败退出码 1。本脚本由 Task 5/9 接入门禁（Task 5 的
// selfcheck task-lifecycle 守护段与 Task 9 的提交链引用它；自身不注册进 selfcheck）。
import assert from 'node:assert/strict'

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

// 内存 store stub：state.tasks 是唯一真源；mutate 在草稿上同步执行（与 Store.mutate 同语义）。
function createStubStore() {
  const store = {
    state: { tasks: [] },
    mutate: async (fn) => { fn(store.state) },
  }
  return store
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

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length === 0 ? 0 : 1)
