// 任务生命周期十例验证（Task 1 八例 + Task 2 case9 真实 Store 轨 + Task 3 case10
// plan.js 状态水源移交：经 plans.publish/settle 的 publish→settle 路径断言
// revision/roundsStarted 递增、awaiting 由 task.planRef.planStatus 承载；
// case11 预留给 Task 4 scheduler 钩子，避免撞车）：
// case1-10 是 createTaskManager 的契约测试。
// 内存 store stub（{ state: { tasks: [] }, mutate }）自足运行（case1-8）；case9 走
// 真实 Store（progress.md pre-flight：case5 保留 stub、case9 用真 Store，双轨）。
// store.mutate 是异步的（真实 Store 同语义），故所有任务操作统一 await。
// 退出码 0 = 10/10 通过；任一失败退出码 1。本脚本由 Task 5/9 接入门禁（Task 5 的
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
  // plan.js 与 task.js 共用一个 store stub（真实装配里也是同一个 Store）：
  // plans 读写 state.workflows，tasks 读写 state.tasks。
  // mutate 回传 fn 的返回值（与真实 Store.mutate 同语义）——plan.js 的 publish/
  // publishIntoLane 都消费这个返回值拿 saved workflow。
  function createPlanStubStore() {
    const store = {
      state: { tasks: [], workflows: [] },
      mutate: async (fn) => fn(store.state),
    }
    return store
  }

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

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length === 0 ? 0 : 1)
