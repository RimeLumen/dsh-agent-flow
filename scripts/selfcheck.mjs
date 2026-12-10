#!/usr/bin/env node
/*! dsh-agent-flow | Copyright (c) 2026 RimeLumen | MIT License */
/**
 * 自检脚本（自动化任务 A3）。
 *
 * 为什么需要它：本项目此前多次出现「代码看起来对、实际从未生效」的静默缺陷
 * （正交路由读错字段、空间网格字段错位、store 未解构被 try/catch 吞掉）。
 * 只做代码审查抓不到这类问题——必须对**真实模块**跑端到端断言。
 *
 * 用法：node scripts/selfcheck.mjs
 * 退出码：0 = 全部通过；1 = 有失败项。
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const hostDir = join(root, 'src', 'host')

const model = await import(new URL('file://' + join(hostDir, 'flow', 'model.js').replace(/\\/g, '/')))
const decomposer = await import(new URL('file://' + join(hostDir, 'decompose.js').replace(/\\/g, '/')))
const plan = await import(new URL('file://' + join(hostDir, 'plan.js').replace(/\\/g, '/')))
const compose = await import(new URL('file://' + join(hostDir, 'compose.js').replace(/\\/g, '/')))
const experience = await import(new URL('file://' + join(hostDir, 'experience.js').replace(/\\/g, '/')))
const textfit = await import(new URL('file://' + join(hostDir, 'flow', 'textfit.js').replace(/\\/g, '/')))
const merger = await import(new URL('file://' + join(hostDir, 'flow', 'merge.js').replace(/\\/g, '/')))
// Task 7 画布渲染守护：host 侧合法迁移矩阵（TASK_TRANSITIONS）——客户端徽章菜单持副本，
// 跨侧一致性核对必须拿到 host 真源（详见 19d 节注释）
const taskManager = await import(new URL('file://' + join(hostDir, 'task.js').replace(/\\/g, '/')))

let passed = 0
let failed = 0
const results = []
function check(section, label, ok, extra) {
  if (ok) { passed += 1 } else { failed += 1 }
  results.push({ section, label, ok, extra })
  if (!ok) console.log(`  FAIL  [${section}] ${label}${extra ? ' — ' + extra : ''}`)
}
// 从单文件/拼接产物里按括号计数抽「声明 + 初始化体」（Task 9.5 提为模块级：
// runtime-smoke 与 task-lifecycle 两段共用）：先定位 marker，再从其后第一个 { 或 [
// （初始化体开口）起只数这一种括号到归零。数组常量（TASK_ACTION_MATRIX = [）与
// 对象/函数体走同一条路；抽取失败抛错，由调用方转成红（不静默跳过）。
function extractDecl(src, marker) {
  const at = src.indexOf(marker)
  if (at < 0) throw new Error('抽取失败：找不到声明 ' + marker)
  const openAt = src.slice(at).search(/[{[]/)
  if (openAt < 0) throw new Error('抽取失败：' + marker + ' 无初始化体')
  const opener = src[at + openAt]
  const closer = opener === '{' ? '}' : ']'
  let depth = 0
  for (let i = at + openAt; i < src.length; i++) {
    if (src[i] === opener) depth += 1
    else if (src[i] === closer) {
      depth -= 1
      if (depth === 0) return src.slice(at, i + 1)
    }
  }
  throw new Error('抽取失败：' + marker + ' 括号不闭合')
}

// ── 1. 提示词 → 画布（拆解 + 自动连线 + 主干）──
{
  const section = 'decompose'
  const text = '请按三步完成重构。阶段一：先阅读现有的路由模块，找出手写解析的位置。阶段二：然后把解析逻辑替换为共享函数，同时补上单元测试。阶段三：最后更新文档并跑一遍全量校验。'
  const draft = decomposer.decomposePrompt(text, { tools: [{ name: 'grep' }] })
  check(section, '多阶段提示词不判为 trivial', draft.isTrivial === false)
  check(section, '识别出多个阶段', draft.phases.length >= 2, draft.phases.length + ' 个')

  const built = plan.phasesToWorkflow({
    title: '草稿 · ' + draft.title,
    phases: draft.phases.map((p) => ({
      title: p.title,
      subtasks: p.subtasks.map((s) => ({ title: s.title, kind: s.kind, prompt: s.title, tool: s.tool })),
    })),
  }, { sessionId: 'selfcheck', origin: 'auto-draft' })
  const wf = built.workflow
  check(section, '生成节点', wf.nodes.length > 0, wf.nodes.length + ' 个')
  check(section, '自动连好线', wf.edges.length > 0, wf.edges.length + ' 条')
  check(section, '边数 = 节点数 - 1（顺序主干）', wf.edges.length === wf.nodes.length - 1)
  check(section, 'origin 可被 context 覆盖', wf.origin === 'auto-draft', wf.origin)
  check(section, '生成 mainPath 主干', Array.isArray(wf.mainPath) && wf.mainPath.length === wf.nodes.length)
  check(section, '边都引用存在的节点', wf.edges.every((e) => wf.nodes.some((n) => n.id === e.from) && wf.nodes.some((n) => n.id === e.to)))
  check(section, '阶段词只作标题不再整句重复', !draft.phases.some((p) => p.subtasks.length > 0 && p.subtasks[0].title === p.title))
  check(section, '过短提示词不产草稿', decomposer.decomposePrompt('看看这个', {}).isTrivial === true)
}

// ── 1b. 工具节点端到端（防「工具名丢失」回归）──
{
  const section = 'decompose'
  const draft = decomposer.decomposePrompt('先 grep 全部调用点，然后总结。', { tools: [{ name: 'grep' }] })
  const built = plan.phasesToWorkflow({
    title: '工具链路',
    phases: draft.phases.map((p) => ({
      title: p.title,
      subtasks: p.subtasks.map((s) => ({ title: s.title, kind: s.kind, prompt: s.title, tool: s.tool })),
    })),
  }, { sessionId: 'selfcheck', origin: 'auto-draft' })
  const toolNodes = built.workflow.nodes.filter((n) => n.kind === 'tool.call')
  check(section, '工具词落成 tool.call 节点', toolNodes.length >= 1, toolNodes.length + ' 个')
  check(section, 'tool.call 节点带上了工具名', toolNodes.every((n) => typeof n.params?.name === 'string' && n.params.name !== ''),
    toolNodes.map((n) => n.params?.name).join(','))
  check(section, 'tool.call 的 argsTemplate 是合法 JSON 串', toolNodes.every((n) => {
    try { JSON.parse(n.params?.argsTemplate ?? '{}'); return true } catch { return false }
  }))
  // 空 phases 必须显式报错，而不是静默产出空图
  let threw = false
  try { plan.phasesToWorkflow({ phases: [] }, {}) } catch { threw = true }
  check(section, '空 phases 显式抛错（不静默产空图）', threw)
}

// ── 2. 画布 → 提示词（反向组合往返）──
{
  const section = 'compose'
  const text = '先分析日志找出超时的接口，然后基于上述结论优化查询，最后压测验证。'
  const draft = decomposer.decomposePrompt(text, { tools: [] })
  const built = plan.phasesToWorkflow({
    title: '往返',
    phases: draft.phases.map((p) => ({ title: p.title, subtasks: p.subtasks.map((s) => ({ title: s.title, kind: s.kind, prompt: s.title })) })),
  }, { sessionId: 'selfcheck', origin: 'auto-draft' })
  const out = compose.composePrompt(built.workflow, { goal: '降低超时' })
  check(section, '往返产出非空提示词', out.text.length > 0, out.text.length + ' 字')
  check(section, '含阶段小标题', out.text.includes('## 阶段'))
  check(section, '含步骤列表', out.text.includes('- '))
  check(section, '往返保留关键步骤', out.text.includes('分析日志'))
  check(section, '空图给警告而非崩溃', compose.composePrompt(model.normalizeWorkflow({ name: 'x', nodes: [], edges: [], vars: {} })).warnings.length > 0)
  check(section, '统计与画布一致', out.stats.nodes === built.workflow.nodes.filter((n) => n.kind !== 'phase').length)

  // 工具节点必须在提示词里以「调用工具 X」出现——否则 Agent 看不到该用哪个工具
  const toolDraft = decomposer.decomposePrompt('先 grep 全部调用点，然后总结。', { tools: [{ name: 'grep' }] })
  const toolBuilt = plan.phasesToWorkflow({
    title: '工具往返',
    phases: toolDraft.phases.map((p) => ({ title: p.title, subtasks: p.subtasks.map((s) => ({ title: s.title, kind: s.kind, prompt: s.title, tool: s.tool })) })),
  }, { sessionId: 'selfcheck', origin: 'auto-draft' })
  const toolOut = compose.composePrompt(toolBuilt.workflow)
  check(section, '提示词里出现「调用工具 grep」', toolOut.text.includes('调用工具 grep'), toolOut.text.split('\n').filter((l) => l.includes('工具')).join(' / '))
}

// ── 3. 布局校验门禁 ──
{
  const section = 'validator'
  const wf = model.normalizeWorkflow({
    name: 'gate', entry: 'a',
    nodes: [
      { id: 'a', kind: 'agent.task', title: '正常标题', pos: { x: 0, y: 0 }, params: { prompt: 'p' } },
      { id: 'b', kind: 'agent.task', title: '这是一个非常非常非常长的标题需要被门禁拦下来因为收缩到最小字号也放不下', pos: { x: 0, y: 0 }, params: { prompt: 'p' } },
      { id: 'c', kind: 'agent.task', title: '孤立', pos: { x: 900, y: 0 }, params: { prompt: 'p' } },
      { id: 'd', kind: 'agent.task', title: '负坐标', pos: { x: -50, y: -20 }, params: { prompt: 'p' } },
    ],
    edges: [{ id: 'e1', from: 'a', to: 'b' }, { id: 'e2', from: 'b', to: 'd' }], vars: {},
  })
  const codes = new Set(model.validateWorkflow(wf).map((i) => i.code))
  check(section, '文本溢出门禁', codes.has('layout-gate'))
  check(section, '重叠检测', codes.has('node-overlap'))
  check(section, '越界检测', codes.has('node-out-of-bounds'))
  check(section, '孤立节点检测', codes.has('node-isolated'))
  check(section, '正常图无 error 级文本问题', !model.validateWorkflow(model.normalizeWorkflow({
    name: 'ok', entry: 'a',
    nodes: [{ id: 'a', kind: 'agent.task', title: '短标题', pos: { x: 0, y: 0 }, params: { prompt: 'p' } },
      { id: 'b', kind: 'agent.task', title: '另一个短标题', pos: { x: 300, y: 0 }, params: { prompt: 'p' } }],
    edges: [{ id: 'e', from: 'a', to: 'b' }], vars: {},
  })).some((i) => i.code === 'layout-gate'))
}

// ── 4. 文本适配（与客户端同口径）──
{
  const section = 'textfit'
  check(section, '全角字符计 2 单位', textfit.textUnits('连线') === 4, String(textfit.textUnits('连线')))
  check(section, '半角字符计 1 单位', textfit.textUnits('ab') === 2)
  check(section, '短标题在下限之上', textfit.minimumNodeTextWidth('连线修复') <= textfit.TITLE_AVAILABLE_WIDTH)
  check(section, '长标题超出可用宽度（会被门禁拦）', textfit.minimumNodeTextWidth('这是一个非常非常非常长的标题需要被门禁拦下来因为收缩到最小字号也放不下') > textfit.TITLE_AVAILABLE_WIDTH)
  check(section, '字号收缩不低于下限', textfit.fittedFontSize('这是一个很长的标题需要收缩很多字号才能放下啊啊啊啊啊', 176, 12.5, 9) >= 9)
}

// ── 5. 正交路由引擎（从 client.js 提取真实实现）──
{
  const section = 'routing'
  const src = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const lines = src.split(/\r?\n/)
  const startLine = lines.findIndex((l) => l.includes('const keyOf = '))
  const polyLine = lines.findIndex((l) => l.includes('function polylineToPath('))
  let endLine = -1
  for (let i = polyLine + 1; i < lines.length; i += 1) if (lines[i].trim() === '}') { endLine = i; break }
  if (startLine < 0 || polyLine < 0 || endLine < 0) {
    check(section, '路由引擎可从 client.js 提取', false)
  } else {
    const code = lines.slice(startLine, endLine + 1).join('\n')
    const fn = new Function(code + '\nreturn { segmentHitsRect, createSpatialGrid, orthogonalRoute }')
    const { segmentHitsRect, createSpatialGrid, orthogonalRoute } = fn()
    const fromRect = { x: 0, y: 0, w: 220, h: 96 }
    const toRect = { x: 500, y: 0, w: 220, h: 96 }
    const blocker = { x: 250, y: -20, w: 160, h: 140 }
    const a = { x: 110, y: 48 }, b = { x: 610, y: 48 }
    const bbox = { minX: 110, maxX: 610, minY: 48, maxY: 48 }

    const g1 = createSpatialGrid(160)
    g1.insert(fromRect, { id: 'A', rect: fromRect })
    g1.insert(toRect, { id: 'B', rect: toRect })
    check(section, '空旷图判无阻挡（走快路径）', g1.query(bbox).some((it) => it.id !== 'A' && it.id !== 'B' && segmentHitsRect(a, b, it.rect, 0)) === false)

    const g2 = createSpatialGrid(160)
    g2.insert(fromRect, { id: 'A', rect: fromRect })
    g2.insert(toRect, { id: 'B', rect: toRect })
    g2.insert(blocker, { id: 'C', rect: blocker })
    check(section, '被挡边精确前筛找到阻挡者', g2.query(bbox).some((it) => it.id !== 'A' && it.id !== 'B' && segmentHitsRect(a, b, it.rect, 0)) === true)
    check(section, '网格 all() 条目数正确', g2.all().length === 3)

    const full = g2.all().filter((it) => it.id !== 'A' && it.id !== 'B').map((it) => it.rect)
    const route = orthogonalRoute(fromRect, toRect, 'right', 'left', full, { clearance: 10 })
    check(section, '被挡边产出绕行折线', Array.isArray(route) && route.length >= 3)
    let crosses = false
    if (route) for (let i = 1; i < route.length; i += 1) if (segmentHitsRect(route[i - 1], route[i], blocker, 0)) crosses = true
    check(section, '绕行不穿障碍', crosses === false)
    check(section, '垂直方向路由可用', Array.isArray(orthogonalRoute({ x: 0, y: 0, w: 220, h: 96 }, { x: 40, y: 400, w: 220, h: 96 }, 'bottom', 'top', [], { clear: 10, clearance: 10 })))
  }
}
// ── 5b. 锚点吸附（核心逻辑：连线必须绑锚点，矩形不是吸附目标）──
{
  const section = 'anchor'
  const src = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const lines = src.split(/\r?\n/)
  const grab = (marker) => lines.findIndex((l) => l.includes(marker))
  const edgeStart = grab('const EDGE_SIDES = [')
  const anchorStart = grab('function anchorPoint(rect, side) {')
  const snapStart = grab('function nearestAnchor(rect, point, radius) {')
  // 用**精确行**取三段真实源码（用 includes 会命中更深缩进的同名结尾，把块截断）
  const takeBlock = (startLine, closeLine) => {
    for (let i = startLine + 1; i < lines.length; i += 1) {
      if (lines[i] === closeLine) return lines.slice(startLine, i + 1).join('\n')
    }
    return ''
  }
  const edgeBlock = takeBlock(edgeStart, '    ]')
  const anchorBlock = takeBlock(anchorStart, '    }')
  const snapBlock = takeBlock(snapStart, '    }')
  if (!edgeBlock || !anchorBlock || !snapBlock) {
    check(section, '可从 client.js 提取锚点逻辑', false)
  } else {
    const fn = new Function(`${edgeBlock}\n${anchorBlock}\n${snapBlock}\nreturn { EDGE_SIDES, anchorPoint, nearestAnchor }`)
    const { EDGE_SIDES, anchorPoint, nearestAnchor } = fn()
    const rect = { x: 0, y: 0, w: 220, h: 96 }
    const R = 16
    check(section, '锚点集为 8 个', EDGE_SIDES.length === 8, String(EDGE_SIDES.length))

    const right = anchorPoint(rect, 'right')
    check(section, '正落在 right 锚点上 → 命中 right', nearestAnchor(rect, right, R)?.side === 'right')
    const corner = anchorPoint(rect, 'top-right')
    check(section, '正落在 top-right 锚点上 → 命中 top-right', nearestAnchor(rect, corner, R)?.side === 'top-right')

    // 关键断言：矩形内部（远离任何锚点）不是吸附目标
    check(section, '矩形中心不吸附（矩形不是吸附目标）', nearestAnchor(rect, { x: 110, y: 48 }, R) === null)
    check(section, '矩形面中部（锚点之间）不吸附', nearestAnchor(rect, { x: 88, y: 0 }, R) === null, '顶边 40% 处距最近锚点 > 16px')
    check(section, '矩形外远处不吸附', nearestAnchor(rect, { x: 400, y: 300 }, R) === null)

    // 半径边界：刚出半径即不命中
    check(section, '半径外 1px 不命中', nearestAnchor(rect, { x: right.x + R + 1, y: right.y }, R) === null)
    check(section, '半径内 1px 命中', nearestAnchor(rect, { x: right.x + R - 1, y: right.y }, R)?.side === 'right')

    // 源码层面确认旧的矩形判定已移除
    check(section, '旧的 nearEdge 矩形起线判定已移除', !src.includes('nearEdge'))
    check(section, '旧的 nearestSide 已移除（被 nearestAnchor 取代）', !src.includes('function nearestSide'))
    check(section, '落点使用锚点距离判定', src.includes('nearestAnchor(rectOfNode(node), point, ANCHOR_SNAP_PX'))
    check(section, 'completeConnection 接收显式锚点', src.includes('completeConnection(best.nodeId, point, best.side)'))
  }
}

// ── 5c. 声明一致性（客户端与宿主各有一份，必须同步）──
// 浏览器半是单文件、无构建步骤，无法 import 宿主模块，因此几何/文本/端口常量必然各存一份。
// 成熟度要求不是「消灭重复」，而是**让漂移立刻被发现**——这一节就是那条防线。
{
  const section = 'declaration'
  const clientSrc = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const hostModel = readFileSync(join(root, 'src', 'host', 'flow', 'model.js'), 'utf8')

  const clientNum = (name) => {
    const m = clientSrc.match(new RegExp('const ' + name + ' = (\\d+)'))
    return m ? Number(m[1]) : null
  }
  const hostNum = (name) => {
    const m = hostModel.match(new RegExp('export const ' + name + ' = (\\d+)'))
    return m ? Number(m[1]) : null
  }

  check(section, 'NODE_WIDTH 两边一致', clientNum('NODE_WIDTH') === textfit.NODE_WIDTH,
    clientNum('NODE_WIDTH') + ' vs ' + textfit.NODE_WIDTH)
  check(section, 'NODE_HEIGHT 两边一致', clientNum('NODE_HEIGHT') === textfit.NODE_HEIGHT,
    clientNum('NODE_HEIGHT') + ' vs ' + textfit.NODE_HEIGHT)

  const clientTextFit = clientSrc.match(/const TEXT_FIT = \{ widthFactor: ([\d.]+), horizontalPadding: (\d+) \}/)
  check(section, 'TEXT_FIT 两边一致', Boolean(clientTextFit)
    && Number(clientTextFit[1]) === textfit.TEXT_FIT.widthFactor
    && Number(clientTextFit[2]) === textfit.TEXT_FIT.horizontalPadding,
    clientTextFit ? clientTextFit[1] + '/' + clientTextFit[2] + ' vs ' + textfit.TEXT_FIT.widthFactor + '/' + textfit.TEXT_FIT.horizontalPadding : '客户端未找到')

  check(section, '标题最小字号两边一致', clientSrc.includes(', 12.5, 9)') === (textfit.MIN_TITLE_FONT === 9),
    'MIN_TITLE_FONT=' + textfit.MIN_TITLE_FONT)
  check(section, 'TITLE_AVAILABLE_WIDTH = NODE_WIDTH - 44', textfit.TITLE_AVAILABLE_WIDTH === textfit.NODE_WIDTH - 44,
    String(textfit.TITLE_AVAILABLE_WIDTH))

  // 端口集：客户端数组 与 宿主 Object.freeze([...]) 必须逐项同序
  const sidesFrom = (text) => {
    const m = text.match(/EDGE_SIDES = (?:Object\.freeze\()?\[([\s\S]*?)\]/)
    return m ? [...m[1].matchAll(/'([a-z0-9-]+)'/g)].map((x) => x[1]) : []
  }
  const clientSides = sidesFrom(clientSrc)
  const hostSides = sidesFrom(hostModel)
  check(section, '端口集两边一致且同序', clientSides.length > 0 && clientSides.join(',') === hostSides.join(','),
    clientSides.length + ' vs ' + hostSides.length)
  check(section, '端口集为 8 项（四正 + 四角）', clientSides.length === 8, String(clientSides.length))
  check(section, '端口集含四角锚点', ['top-left', 'top-right', 'bottom-left', 'bottom-right'].every((s) => clientSides.includes(s)))
  check(section, '象限锚点已移除', !['top-q1', 'right-q1', 'bottom-q1', 'left-q1'].some((s) => clientSides.includes(s)))
}

// ── 5d. 接线完整性（声明了就必须真的接上）──
// 本项目多次出现「代码写了但从未接上」的静默缺陷，所以接线必须被断言，而不是靠读代码相信。
{
  const section = 'wiring'
  const hostIndex = readFileSync(join(root, 'src', 'host', 'index.js'), 'utf8')
  const clientSrc = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const routeText = readFileSync(join(root, 'src', 'host', 'routes', 'index.js'), 'utf8')
  const routeFiles = ['plan', 'workflow', 'runs', 'data', 'task', 'errors', 'experience', 'selection']
    .map((n) => readFileSync(join(root, 'src', 'host', 'routes', n + '.js'), 'utf8')).join('\n')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

  // R6.1 后工具定义在 flow-tools.js（index.js 只留注册循环）
  const flowTools = readFileSync(join(root, 'src', 'host', 'flow-tools.js'), 'utf8')
  for (const tool of ['flow_plan', 'flow_progress', 'flow_compose', 'flow_status', 'flow_task']) {
    check(section, `工具 ${tool} 已注册`, flowTools.includes(`name: '${tool}'`) && hostIndex.includes('setupFlowTools'))
  }
  check(section, '收件箱监听已接上（插件自主拆解）', hostIndex.includes("ctx.on('agent/inbox/inserted'"))
  check(section, '拆解器被真正调用', hostIndex.includes('decomposePrompt('))
  check(section, '拆解产物经布局编译（含自动连线）', hostIndex.includes('phasesToWorkflow('))
  check(section, '反向组合被真正调用', hostIndex.includes('composePrompt('))
  check(section, '自动入库被真正调用', routeFiles.includes('autoCaptureExperience('))
  check(section, '就绪门被真正等待', routeText.includes('store.ready()'))
  check(section, '路由 /workflows/:id/compose 存在', routeFiles.includes("'/workflows/:id/compose'"))
  check(section, '批量流程路由存在', routeFiles.includes("'/workflows/batch'"))
  // R8.3 修复死断言：此前三个谓词完全相同且几乎恒真，从未真正校验三种操作
  check(section, '批量路由支持归档', routeFiles.includes("'archive'"))
  check(section, '批量路由支持复原', routeFiles.includes("'restore'"))
  check(section, '批量路由支持删除', routeFiles.includes("'delete'"))
  check(section, 'FlowManager 独立组件存在', clientSrc.includes('function FlowManager(props)'))
  check(section, '停靠栏挂载 FlowManager', clientSrc.includes('h(FlowManager,'))
  check(section, '批量操作已接线', clientSrc.includes('batchWorkflows'))
  check(section, '回收站视图存在', clientSrc.includes('recycleTitle'))
  check(section, '旧 flowRows 内联列表已删除', !clientSrc.includes('const flowRows'))
  check(section, '路由 /plan/confirm 存在', routeFiles.includes("'/plan/confirm'"))

  // Task 5 位移守的 task-routes 段（Task 9 落地，Deviation 裁决的扫描面）：routes/task.js
  // 纳入 routeFiles 后，/task 的两条路由与白名单在此有守护。契约的深守护在
  // verify-task-lifecycle case14（真实路由 handler 全序列），本节守住「路由面真的
  // 在扫描集里」+ 两个单点锚（声明五值 / 空 detail 行为级拒绝，非纯文本）。
  check(section, 'task 路由 pattern 存在（GET /task + POST /task/:action）',
    routeFiles.includes("pattern: '/task'") && routeFiles.includes("pattern: '/task/:action'"))
  check(section, 'TASK_ACTIONS 五值白名单（pause/resume/block/complete/clear，Object.freeze）',
    routeFiles.includes("TASK_ACTIONS = Object.freeze(['pause', 'resume', 'block', 'complete', 'clear'])"))
  // 行为级锚：走真实 routes/task.js handler + 真 TaskManager（内存 stub store），
  // 空 detail 的 block 必须被拒（HTTP 200 + ok:false + BLOCK_REASON_REQUIRED）——
  // 纯文本断言证明不了「空 detail 真的被拒」，这正是静默缺陷形态。
  const wiringTaskMod = await import(new URL('file://' + join(hostDir, 'routes', 'task.js').replace(/\\/g, '/')))
  const wiringStore = { state: { tasks: [] }, mutate: async (fn) => fn(wiringStore.state) }
  const wiringTasks = taskManager.createTaskManager({ store: wiringStore, log: () => {} })
  await wiringTasks.create('sess-wiring', { objective: '接线扫描' })
  await wiringTasks.publish('sess-wiring', { objective: '接线扫描' })
  const blockRoute = wiringTaskMod.taskRoutes({ store: wiringStore, registry: { tasks: wiringTasks } })
    .find((item) => item.method === 'POST' && item.pattern === '/task/:action')
  const wiringCaptured = { status: 0, body: '' }
  await blockRoute.handler({
    res: {
      writeHead(status) { wiringCaptured.status = status },
      end(payload) { wiringCaptured.body = typeof payload === 'string' ? payload : String(payload ?? '') },
    },
    params: { action: 'block' },
    body: { sessionId: 'sess-wiring', kind: 'user-stop', detail: '' },
  })
  const wiringReply = wiringCaptured.body === '' ? null : JSON.parse(wiringCaptured.body)
  check(section, 'block 空 detail 行为级拒绝（HTTP 200 + ok:false + BLOCK_REASON_REQUIRED）',
    wiringCaptured.status === 200 && wiringReply?.ok === false && wiringReply?.error === 'BLOCK_REASON_REQUIRED',
    `status=${wiringCaptured.status} ${wiringCaptured.body.slice(0, 120)}`)

  // 「方法 + 路径」不得重复（同一路径配不同方法是正当 REST；同方法同路径才会让后者永不匹配）
  const pairs = [...routeFiles.matchAll(/method:\s*'([A-Z]+)',\s*\n\s*pattern:\s*'([^']+)'/g)].map((m) => m[1] + ' ' + m[2])
  const dupes = pairs.filter((p, i) => pairs.indexOf(p) !== i)
  check(section, '「方法 + 路径」无重复', dupes.length === 0, dupes.join(', ') || '共 ' + pairs.length + ' 条')
  check(section, '路由数量在合理区间', pairs.length >= 30 && pairs.length <= 60, String(pairs.length) + ' 条')

  check(section, 'package.json 声明了浏览器半', pkg.dsh?.client?.platform === 'web')
  check(section, '浏览器半入口文件存在', existsSync(join(root, 'src', 'client.js')))
  check(section, '宿主入口文件存在', existsSync(join(root, 'src', 'host', 'index.js')))
  check(section, '零运行时依赖', Object.keys(pkg.dependencies ?? {}).length === 0)
}

// ── 5e. 架构边界（分层不被打破）──
{
  const section = 'architecture'
  const hostFiles = ['index.js', 'store.js', 'catalog.js', 'plan.js', 'compose.js', 'decompose.js', 'experience.js', 'errors.js', 'mermaid.js', 'selection.js']
    .map((n) => join(root, 'src', 'host', n))
  const flowFiles = ['model.js', 'scheduler.js', 'expr.js', 'handlers.js', 'textfit.js']
    .map((n) => join(root, 'src', 'host', 'flow', n))

  // 宿主不得依赖浏览器半
  check(section, '宿主不导入浏览器半', hostFiles.concat(flowFiles).every((f) => !readFileSync(f, 'utf8').includes("client.js")))
  // 底层模型层不得反向依赖路由/入口
  const modelText = readFileSync(join(root, 'src', 'host', 'flow', 'model.js'), 'utf8')
  check(section, '模型层不依赖路由层', !modelText.includes("routes/"))
  check(section, '模型层不依赖入口层', !modelText.includes("'../index.js'"))
  // 无循环导入（同层模块互不 import）
  const planText = readFileSync(join(root, 'src', 'host', 'plan.js'), 'utf8')
  check(section, 'plan 不反向依赖 compose', !planText.includes("compose.js"))
  const composeText = readFileSync(join(root, 'src', 'host', 'compose.js'), 'utf8')
  check(section, 'compose 不反向依赖 plan', !composeText.includes("plan.js"))
}

// ── 5f. 壳（界面外壳：图层、主题、交互入口必须齐备且合规）──
{
  const section = 'shell'
  const clientSrc = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const need = [
    ['画布根层', "className: 'daf-canvas-root'"],
    ['悬浮工具条', "className: 'daf-toolbar'"],
    ['右缘功能栏', "className: 'daf-side-rail'"],
    ['流程停靠栏', 'daf-flow-dock'],
    ['开发者面板独立组件', 'function DevLayer(props)'],
    ['开发者面板挂载点', 'h(DevLayer,'],
    ['节点搜索框', "className: 'daf-search'"],
    ['大纲面板', "className: 'daf-outline'"],
    ['导览条', "className: 'daf-tour'"],
    ['缩略图视口框', 'daf-thumb-viewrect'],
    ['阶段容器框', 'daf-phase-frame'],
    ['执行氛围胶囊', 'daf-busy-pill'],
    ['动效总开关', 'setMotionOff'],
    ['CSS 动效治理', '[data-motion="off"]'],
  ]
  for (const [label, marker] of need) check(section, label + ' 存在', clientSrc.includes(marker))

  // 主题合规：不得出现硬编码颜色（必须走主题变量）
  // R6 设计系统：token 定义层（--daf-* 自有视觉变量）允许定义基色常量；使用处必须引用 token
  const whiteHits = clientSrc.split('\n').filter((l) => /#fff/i.test(l) && !l.includes('--daf-'))
  check(section, '硬编码白色只出现在导出底色常量与 token 定义', whiteHits.length === 1 && whiteHits[0].includes('EXPORT_BACKGROUND'),
    whiteHits.length + ' 处: ' + whiteHits.map((l) => l.trim().slice(0, 60)).join(' | ').slice(0, 200))
  // 阴影与遮罩天然是黑色 alpha：允许出现在主题 token 的定义行（--daf-*），不允许散落在使用处
  const blackHits = clientSrc.split('\n').filter((l) => /rgba\(\s*0\s*,\s*0\s*,\s*0/.test(l))
  check(section, '黑色 rgba 只出现在主题 token 定义', blackHits.every((l) => /--daf-/.test(l)), blackHits.length + ' 处')
  check(section, '深色主题有响应', clientSrc.includes('prefers-color-scheme: dark'))
  check(section, '减少动效有响应', clientSrc.includes('prefers-reduced-motion'))
  check(section, '主题变量有派生层', clientSrc.includes('.daf-scope{') || clientSrc.includes('.daf-scope {'))

  // 导出能力齐备
  for (const [label, marker] of [['Mermaid 导出', 'api.mermaidExport'], ['SVG 导出', 'buildFlowSvg'], ['PNG 4× 导出', 'exportPng'], ['提示词组合', 'composeToPrompt']]) {
    check(section, label + ' 已接线', clientSrc.includes(marker))
  }

  // 图层顺序：阶段框必须在节点之下（渲染数组中早于 nodesView）
  // Task 10：nodesView 之后同数组还挂了 paused 画布遮罩（09-entry 的兄弟节点），
  // 匹配串由 'nodesView)))' 收紧为 'nodesView)'（渲染数组里的 nodesView 站位；
  // 注释中的同名文字提及不会被误配——indexOf 取首个出现即代码位）。
  const frameAt = clientSrc.indexOf('phaseFramesView,')
  const nodesAt = clientSrc.indexOf('nodesView)')
  check(section, '阶段框渲染在节点之下', frameAt > 0 && nodesAt > frameAt, 'frame@' + frameAt + ' nodes@' + nodesAt)
}

// ── 5g. 布局引擎（四种布局共享同一结构：从属跟随 + 执行顺序 + 孤岛后置）──
{
  const section = 'layout'
  const src = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const lines = src.split(/\r?\n/)
  const s = lines.findIndex((l) => l.includes('function layoutPositions('))
  let e = -1
  for (let i = s + 1; i >= 0 && i < lines.length; i += 1) if (/^    function /.test(lines[i])) { e = i - 1; break }
  if (s < 0 || e < 0) {
    check(section, '可从 client.js 提取布局引擎', false)
  } else {
    const code = ['const NODE_WIDTH = 220', 'const NODE_HEIGHT = 96', ...lines.slice(s, e + 1)].join('\n')
    const layoutPositions = new Function(code + '\nreturn layoutPositions')()
    const wf = {
      name: 't', entry: 'a', mainPath: ['a', 'b', 'c'],
      nodes: [
        { id: 'p1', kind: 'phase', title: '阶段1', pos: { x: 0, y: 0 }, params: { order: 0 } },
        { id: 'a', kind: 'agent.task', title: 'A', pos: { x: 0, y: 100 }, phaseId: 'p1' },
        { id: 'p2', kind: 'phase', title: '阶段2', pos: { x: 300, y: 0 }, params: { order: 1 } },
        { id: 'b', kind: 'agent.task', title: 'B', pos: { x: 300, y: 100 }, phaseId: 'p2' },
        { id: 'c', kind: 'agent.task', title: 'C', pos: { x: 300, y: 200 }, phaseId: 'p2' },
        { id: 'z', kind: 'agent.task', title: '孤岛', pos: { x: 900, y: 0 } },
      ],
      edges: [
        { id: 'e1', from: 'p1', to: 'a' }, { id: 'e2', from: 'a', to: 'p2' },
        { id: 'e3', from: 'p2', to: 'b' }, { id: 'e4', from: 'b', to: 'c' },
      ], vars: {},
    }
    for (const layout of ['chain', 'tb', 'star', 'radial']) {
      const pos = layoutPositions(wf, layout)
      check(section, layout + ': 全部节点有坐标', pos.size === wf.nodes.length, pos.size + '/' + wf.nodes.length)
    }
    const chain = layoutPositions(wf, 'chain')
    check(section, 'chain: 子节点跟随父容器', Math.abs(chain.get('a').x - (chain.get('p1').x + 120)) < 1)
    check(section, 'chain: 主干从左到右', chain.get('p2').x > chain.get('p1').x)
    check(section, 'chain: 孤岛在主干之后', chain.get('z').x > chain.get('p2').x)
    const uniq = new Set([...chain.values()].map((p) => p.x + ',' + p.y))
    check(section, 'chain: 无完全重叠坐标', uniq.size === wf.nodes.length)
    const tb = layoutPositions(wf, 'tb')
    check(section, 'tb: 主干从上到下', tb.get('p2').y > tb.get('p1').y)
    check(section, 'tb: 孤岛在最后行', tb.get('z').y > tb.get('p2').y)
    const star = layoutPositions(wf, 'star')
    check(section, 'star: hub 子节点离开中心', Math.hypot(star.get('a').x - star.get('p1').x, star.get('a').y - star.get('p1').y) > 100)
  }
  const hostModel = readFileSync(join(root, 'src', 'host', 'flow', 'model.js'), 'utf8')
  check(section, '宿主 FLOW_LAYOUTS 含四种布局', ['chain', 'tb', 'star', 'radial'].every((l) => hostModel.includes("'" + l + "'")))
}

// ── 6. 经验库防噪 ──
{
  const section = 'experience'
  let seq = 0
  const makeFlow = (name, extra = 0, sessionId = 's1') => {
    seq += 1
    const a = `n_${seq}a`, b = `n_${seq}b`
    return model.normalizeWorkflow({
      name, sessionId, turn: seq, origin: 'agent-plan', entry: a,
      nodes: [
        { id: a, kind: 'agent.task', title: '读代码', pos: { x: 0, y: 0 }, params: { prompt: 'p' } },
        { id: b, kind: 'agent.task', title: '改代码', pos: { x: 300, y: 0 }, params: { prompt: 'p' } },
        ...Array.from({ length: extra }, (_, i) => ({ id: `n_${seq}x${i}`, kind: 'agent.task', title: `额外${i}`, pos: { x: 600, y: i * 120 }, params: { prompt: 'p' } })),
      ],
      edges: [{ id: `e_${seq}`, from: a, to: b }, ...Array.from({ length: extra }, (_, i) => ({ id: `ex_${seq}_${i}`, from: b, to: `n_${seq}x${i}` }))],
      vars: {},
    })
  }
  const f1 = makeFlow('任务A'), f2 = makeFlow('任务A')
  check(section, '拓扑指纹按结构而非随机 id', experience.topologyHash(f1) === experience.topologyHash(f2))
  check(section, '结构不同则指纹不同', experience.topologyHash(f1) !== experience.topologyHash(makeFlow('任务A', 1)))

  const state = { experiences: [] }
  for (let i = 1; i <= 6; i += 1) {
    const flow = makeFlow('任务A')
    flow.turn = i
    experience.autoCaptureExperience(state, flow, {})
  }
  check(section, '同任务多轮迭代只留 1 条（覆盖而非新增）', state.experiences.length === 1, state.experiences.length + ' 条')
  check(section, '记录来源轮次', state.experiences[0].turn === 6)
  check(section, '重复入库判 duplicate', experience.autoCaptureExperience(state, makeFlow('任务A'), {}).reason === 'duplicate')
  check(section, '空图不入库', experience.autoCaptureExperience(state, model.normalizeWorkflow({ name: 'x', nodes: [], edges: [], vars: {} }), {}).reason === 'empty')

  const big = { experiences: [] }
  for (let i = 0; i < 40; i += 1) experience.autoCaptureExperience(big, makeFlow('批量' + i, i % 3, 'sess' + i), {})
  check(section, '跨任务受全局上限约束', big.experiences.length <= experience.EXPERIENCE_LIMIT, big.experiences.length + ' / ' + experience.EXPERIENCE_LIMIT)
}

// ── 13. 手动合并 + 子代理泳道（用户指令①②）──
{
  const section = 'merge-lane'
  const sourceA = { id: 'wf_a', name: '流程A', nodes: [
    { id: 'a1', kind: 'agent.task', title: '任务1', pos: { x: 0, y: 0 } },
    { id: 'a2', kind: 'tool.call', title: '任务2', pos: { x: 1, y: 1 } },
  ], edges: [{ id: 'e1', from: 'a1', to: 'a2' }] }
  const sourceB = { id: 'wf_b', name: '流程B', nodes: [
    { id: 'b1', kind: 'phase', title: '容器', pos: { x: 0, y: 0 } },
    { id: 'b2', kind: 'agent.task', title: '子步', phaseId: 'b1', pos: { x: 1, y: 1 } },
  ], edges: [] }
  const merged = merger.mergeWorkflows([sourceA, sourceB], { name: '合并测试' })
  check(section, '两个流程合并成功', Boolean(merged.workflow), merged.error)
  check(section, '源容器节点被扁平化（不嵌套）', merged.workflow?.nodes.every((n) => n.kind !== 'phase' || merged.workflow.phases.some((p) => p.id === n.id)))
  check(section, '合并产物无重复边', merged.workflow ? new Set(merged.workflow.edges.map((e) => e.from + '>' + e.to)).size === merged.workflow.edges.length : false)
  check(section, '合并产物 origin=merge', merged.workflow?.origin === 'merge')
  check(section, '单流程拒绝合并', merger.mergeWorkflows([sourceA], {}).workflow === null)
  const mergeRoute = readFileSync(join(hostDir, 'routes', 'workflow.js'), 'utf8')
  check(section, '合并产物置顶（unshift）', mergeRoute.includes('state.workflows.unshift(workflow)'))
  check(section, '合并后源画布进回收站', mergeRoute.includes('item.archivedAt = item.archivedAt ?? now'))
  check(section, '运行中的源画布不归档', mergeRoute.includes('if (!activeRun(item.id)) item.archivedAt'))
  const lanesWf = model.normalizeWorkflow({
    name: '带泳道', nodes: [], edges: [], vars: {},
    inheritedFrom: 'sess-parent',
    lanes: [{ id: 'main', label: '父级', nodeIds: ['n1'] }, { id: 'sub', label: '子代理', nodeIds: [] }],
  })
  check(section, 'lanes 元数据可持久化', Array.isArray(lanesWf.lanes) && lanesWf.lanes.length === 2)
  check(section, 'inheritedFrom 可持久化', lanesWf.inheritedFrom === 'sess-parent')
  const lanesHost = readFileSync(join(hostDir, 'index.js'), 'utf8')
  const lanesPlan = readFileSync(join(hostDir, 'plan.js'), 'utf8')
  const lanesClient = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8')
  const lanesEntry = readFileSync(join(root, 'src', 'client', '09-entry.js'), 'utf8')
  check(section, '子代理继承监听存在', lanesHost.includes('inheritParentCanvas') && lanesHost.includes('parentSession'))
  check(section, 'flow_plan 泳道追加分支存在', lanesPlan.includes('publishIntoLane') && lanesPlan.includes("id: 'sub'"))
  check(section, '泳道背景带渲染存在', lanesClient.includes('laneBandsView') && lanesEntry.includes('laneBandsView'))
  check(section, 'main 泳道不画背景带', lanesClient.includes("if (lane.id === 'main') continue"))
  check(section, 'needsLayout 宿主透传', lanesWf.needsLayout === undefined && model.normalizeWorkflow({ name: 'x', nodes: [], edges: [], vars: {}, needsLayout: true }).needsLayout === true)
  check(section, '泳道追加打 needsLayout', lanesPlan.includes('live.needsLayout = true'))
  check(section, '泳道版 merge 不置 needsLayout（条带即布局，防 chain 重排打乱分区）', !readFileSync(join(hostDir, 'flow', 'merge.js'), 'utf8').includes('needsLayout: true'))
  check(section, '客户端 adoptWorkflow 消费标记', lanesClient.includes('adoptWorkflow') && lanesClient.includes('needsLayout === true'))
  const dragCtx = lanesClient
  check(section, '连线拖拽用内层缩放面坐标（滚动补偿）', !dragCtx.includes('surfaceRef.current.getBoundingClientRect()') && (dragCtx.match(/surfaceInnerRef\.current/g) ?? []).length >= 3)
  // step4 后断言锚点移到引擎 cachedEdgePath（CanvasTab 只剩薄包装）
  check(section, 'cachedEdgePath 不再自递归（调 edgePath 实算）', readFileSync(join(root, 'src', 'client', '05-engine.js'), 'utf8').includes('const d = edgePath(fromRect, toRect, edge, oA, oB)'))
  // 交互重构（P0/P1）：预览=提交、僵死 customPath 移除、缓存接入、Delete 键、半径统一、手势互斥、换锚高亮、容器跟随、死表清理
  const engineSrc = readFileSync(join(root, 'src', 'client', '05-engine.js'), 'utf8')
  const dictSrc = readFileSync(join(root, 'src', 'client', '02-dict.js'), 'utf8')
  check(section, '新建连线松手采用吸附面（预览=提交）', dragCtx.includes('completeConnection(node.id, pointerPos, previewSnap?.nodeId === node.id ? previewSnap.side : null)'))
  check(section, '松手建线不再写 customPath', dragCtx.includes('customPath: undefined,') && !dragCtx.includes('controlOf'))
  check(section, '路由缓存接入主渲染', dragCtx.includes('edgeDCached(fromRect, toRect, edge, obstacleGrid,'))
  check(section, 'Delete 键删除选中边', dragCtx.includes("event.key === 'Delete'") && dictSrc.includes('删除这条连线'))
  check(section, '抓取半径统一屏幕感知', (dragCtx.match(/32 \/ \(zoom \|\| 1\)/g) ?? []).length >= 2)
  check(section, '节点与边拖拽只响应左键', (dragCtx.match(/if \(event\.button !== 0\) return/g) ?? []).length >= 2)
  check(section, '换锚拖拽接入锚点高亮', dragCtx.includes('pointerSnapTarget.nodeId === node.id && pointerSnapTarget.side === side'))
  check(section, '组容器拖动带未钉住子节点', dragCtx.includes("childIds?.has(item.id) && item.pos?.pinned !== true"))
  check(section, 'anchorStyle 死位置表已清理', !engineSrc.includes("'top-q1'") && engineSrc.includes("8 锚点（EDGE_SIDES 同源）"))
  // 大角度绕行（用户指令）：预览与提交 1:1（真实 rect + 障碍网格）；质检回退前复查直线穿模
  check(section, '换锚预览用真实节点矩形与障碍网格', dragCtx.includes('return rectOfNode(node)') && dragCtx.includes('edgePath(sourceRect, target, { fromSide: anchorSide, toSide: pointerSnapTarget?.side }, obstacleGrid, 0, 0)'))
  check(section, '质检回退前复查直线穿模', engineSrc.includes('const stillBlocked = full.some((rect) => segmentHitsRect(a, b, rect, 0))'))
  // flow_progress Token 优化（用户指令）：nodeId 锚定 + items 批量 + 返回极短化
  const indexSrc = readFileSync(join(hostDir, 'index.js'), 'utf8')
  const flowToolsSrc = readFileSync(join(hostDir, 'flow-tools.js'), 'utf8')
  check(section, 'flow_plan 返回带节点 id', flowToolsSrc.includes('- [${step.id}] ${step.title}'))
  // L9 后断言改为行为口径：nodeId 精确命中仍为首选（Map 索引版）
  check(section, 'flow_progress 支持 nodeId 优先', flowToolsSrc.includes('titleIndex.byId.get(nodeId)'))
  check(section, 'flow_progress 支持批量 items', flowToolsSrc.includes('args.items.slice(0, 20)'))
  check(section, '进度返回文本极短化', flowToolsSrc.includes("entries.length > 1 ? `ok ${okList.length}/${entries.length}` : 'ok'") && flowToolsSrc.includes("return { text: parts.join('；') || 'no-op' }"))
  check(section, '注入文本引导 nodeId 与批量', indexSrc.includes('优先传 flow_plan 返回的节点 id') && indexSrc.includes('items 批量上报'))
}

// ── 14. R1 P0 修复防回归 ──
{
  const section = 'r1-p0'
  const idx = readFileSync(join(hostDir, 'index.js'), 'utf8')
  const sto = readFileSync(join(hostDir, 'store.js'), 'utf8')
  const canvas = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8')
  const planRoute = readFileSync(join(hostDir, 'routes', 'plan.js'), 'utf8')
  // M2 后断言改为模式口径（import 行已含 clonePlain——不再绑死精确字符串）
  check(section, 'normalizeWorkflow 已导入（子代理继承复活）', /import \{[^}]*normalizeWorkflow[^}]*\} from '\.\/flow\/model\.js'/.test(idx))
  check(section, 'exit 钩子无 require（ESM 兼容）', !/= require\(/.test(sto) && sto.includes("import { mkdirSync, renameSync, writeFileSync } from 'node:fs'"))
  const r1Tools = readFileSync(join(hostDir, 'flow-tools.js'), 'utf8')
  check(section, '四工具统一 disposers 回收', (r1Tools.match(/disposers\.push\(dispose/g) ?? []).length >= 4 && r1Tools.includes('return disposeAll'))
  check(section, 'SVG 导出转义实体恢复', canvas.includes("replace(/&/g, '&amp;')") && canvas.includes("replace(/</g, '&lt;')"))
  check(section, '轮询 userOverride 防拽回', canvas.includes('canvasOverrideRef.current && sessionFlow') && canvas.includes('canvasOverrideRef.current ='))
  check(section, '自动入库走 mutate 落盘', planRoute.includes('await store.mutate((state) => {') && planRoute.includes('autoCaptureExperience(state, active, {})'))
}

// ── 15. R8 shards 管线守门（此前对「单文件↔分片」唯一纪律零断言）──
{
  const section = 'shards-gate'
  const { spawnSync } = await import('node:child_process')
  const run = spawnSync(process.execPath, [join(root, 'scripts', 'client-shards.mjs'), 'check'], { encoding: 'utf8', cwd: root })
  check(section, '分片等价性 check 退出码 0', run.status === 0, (run.stderr ?? '').slice(0, 120))
  check(section, 'check 无写副作用（纯内存拼接）', !readFileSync(join(root, 'scripts', 'client-shards.mjs'), 'utf8').match(/function check\(\) \{\s*\n\s*build\(\)/))
  check(section, '归一化对称（split/check 共用 LF 口径）', (() => {

  // R6 碰撞箱（用户指令）：24 障碍大图被挡边必须产出不穿模路径（独立提取脚本）
  {
    const run = spawnSync(process.execPath, [join(root, 'scripts', 'verify-collision.mjs')], { encoding: 'utf8', cwd: root })
    check(section, 'engine 提取锚点 keyOf(p) 存在（外层点键，勿当重复删除——与网格内 keyOf(x,y) 不同作用域）', readFileSync(join(root, 'src', 'client', '05-engine.js'), 'utf8').includes('const keyOf = (p) =>'))
  check(section, '大图被挡边不穿模（走廊折线/外推曲线）', run.status === 0, ((run.stdout ?? '') + (run.stderr ?? '')).slice(0, 120))
  }    const src = readFileSync(join(root, 'scripts', 'client-shards.mjs'), 'utf8')
    return src.includes("text.replace(/\\r\\n/g, '\\n')") && src.includes("split") === false ? false : src.includes("replace(/\\r\\n/g, '\\n')")
  })())
}

// ── 16. 连线交互重构防回归（二轮真机 TDZ ×2 的教训：惰性视图依赖声明顺序）──
{
  const section = 'edge-interact'
  const canvasLines = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8').split('\n')
  const lineOf = (needle) => canvasLines.findIndex((l) => l.includes(needle))
  const svLine = lineOf('const selectedEdgeView = (() => {')
  check(section, 'selectedEdgeView 存在', svLine > 0)
  for (const dep of ['const nodesById = useMemo', 'const rectOfNode = (node)', 'const selectedEdge = selectedEdgeId', 'const edgesView = safeView(', 'const safeView = (name, build)', 'const mutate = useCallback', 'const undo = useCallback']) {
    const di = lineOf(dep)
    check(section, `依赖先于声明：${dep.slice(6, 30)}`, di >= 0 && di < svLine, `decl@${di} vs use@${svLine}`)
  }
  // statusRank/laneRank 的消费方是 nodesView（分层排序），与 selectedEdgeView 不同链
  const nvLine = lineOf('const nodesView = ')
  for (const dep of ['const statusRank = (id)', 'const laneRank = useMemo']) {
    const di = lineOf(dep)
    check(section, `分层排序依赖先于声明：${dep.slice(6, 30)}`, di >= 0 && di < nvLine, `decl@${di} vs nodesView@${nvLine}`)
  }
  check(section, '选中边端点手柄存在', canvasLines.some((l) => l.includes("className: 'daf-edge-handle'")))
  check(section, '命中层 800ms 防误触窗口', canvasLines.filter((l) => l.includes('suppressEdgeClickRef.current < 800')).length >= 2)
  check(section, '单击/拖拽按位移区分', canvasLines.some((l) => l.includes('Math.hypot(event.clientX - edgeDrag.sx')))
}

// ── 17. 轮询与日志治理（G1/G2 去重断言，用户指令）──
{
  const section = 'log-gov'
  const idx = readFileSync(join(hostDir, 'index.js'), 'utf8')
  check(section, 'G1 auto-draft 内容级去重（topologyHash）', idx.includes('topologyHash(workflow)') && idx.includes('topologyHash(stale) === draftHash'))
  check(section, 'G2 日志降噪哈希表', idx.includes('const draftHashes = new Map()') && idx.includes("draftHashes.get(sessionId) !== draftHash"))
  check(section, 'draftHashes 会话清理（防泄漏）', idx.includes('draftHashes.delete(sessionId)'))
  // G1 行为验证：相同拓扑的第二个画布必须被判为相同
  const hashA = experience.topologyHash({ nodes: [{ id: 'x1', kind: 'agent.task', title: 'A' }, { id: 'x2', kind: 'tool.call', title: 'B' }], edges: [{ from: 'x1', to: 'x2' }] })
  const hashB = experience.topologyHash({ nodes: [{ id: 'y1', kind: 'agent.task', title: 'A' }, { id: 'y2', kind: 'tool.call', title: 'B' }], edges: [{ from: 'y1', to: 'y2' }] })
  check(section, 'topologyHash 按标题与 ID 无关（重放同一内容 = 同哈希）', hashA !== '' && hashA === hashB)
}

// ── 18. #301 断环防回归（用户指令：LOOP#301 定位后的修复守护）──
{
  const section = 'loop-guard'
  const canvas = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8')
  check(section, '轮询 deps 不含 updatedAt（断热情重启）', !/\}, \[current\?\.id, current\?\.updatedAt, dirty, run\.status, sessionId\]\)/.test(canvas))
  check(section, '轮询 deps 为 [current?.id, dirty, run.runStatus, sessionId]', canvas.includes('}, [current?.id, dirty, run.runStatus, sessionId])'))
  // effect deps 白名单扫描：任何 effect deps 不得含「对象 identity 型」的 updatedAt
  const badDeps = canvas.split(String.fromCharCode(10)).filter((l) => /\}, \[/.test(l) && l.includes('updatedAt'))
  check(section, '无 effect deps 引用 updatedAt', badDeps.length === 0, badDeps.length + ' 处')
}

// ── 19. 父级风暴隔离断言（#301 根治：memo 边界按 sessionId）──
{
  const section = 'storm-guard'
  const entry = readFileSync(join(root, 'src', 'client', '09-entry.js'), 'utf8')
  const shell = readFileSync(join(root, 'src', 'client', '06-shell.js'), 'utf8')
  const dictShard = readFileSync(join(root, 'src', 'client', '02-dict.js'), 'utf8')
  const canvasShard = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8')
  const NL_CHAR = String.fromCharCode(10)
  const allShards = ['01-shim','02-dict','03-api','04-css','05-engine','06-shell','07-panels','08-canvas','09-entry']
    .map((f) => readFileSync(join(root, 'src', 'client', f + '.js'), 'utf8')).join(NL_CHAR)
  const badDeps = allShards.split(NL_CHAR).filter((l) => /\}, \[/.test(l) && /updatedAt/.test(l))
  check(section, 'CanvasTabSlot memo 边界', entry.includes('const CanvasTabSlot = memo(CanvasTab, (prev, next) => prev.sessionId === next.sessionId)'))
  check(section, 'InjectorBarSlot memo 边界', entry.includes('const InjectorBarSlot = memo(InjectorBar, (prev, next) => prev.sessionId === next.sessionId)'))
  check(section, 'sidebar 用法已切 Slot', entry.includes('h(CanvasTabSlot, { ctx, sessionId: slotProps'))
  check(section, '注入器用法已切 Slot', entry.includes('h(InjectorBarSlot, {'))
  check(section, 'CanvasTabTitle memo 边界', /const CanvasTabTitleMemo = memo\(CanvasTabTitle, \(prev, next\) => langOf\(prev\.ctx\) === langOf\(next\.ctx\)\)/.test(shell))
  check(section, '标题用法已切 Memo', entry.includes('h(CanvasTabTitleMemo,'))
  check(section, 'main slot 已切 Slot', entry.includes('h(CanvasTabSlot, { ctx })))))'))
  check(section, '悬浮层内层已切 Slot', shell.includes('h(CanvasTabSlot, { ctx, sessionId: ui.sessionId })'))
  check(section, '全库无裸 h(CanvasTab, 渲染', !/[^k]h\(CanvasTab, \{/.test(entry) && !/[^k]h\(CanvasTab, \{/.test(shell))
  check(section, 'SafeRender resetKey 自愈', shell.includes('prevProps.resetKey !== this.props.resetKey && this.state.error') && shell.includes('autoLeft: 2'))
  check(section, 'SafeRender resetKey 全覆盖', (entry.match(/SafeRender, \{ resetKey/g) || []).length >= 5)
  check(section, 'HeaderButton 已包边界', entry.includes("resetKey: 'header:'"))
  check(section, 'SettingsSection 已包边界', entry.includes("resetKey: 'settings'"))
  check(section, 'request AbortController 超时（B1）', dictShard.includes('AbortController') && dictShard.includes('REQUEST_TIMEOUT_MS = 15000'))
  check(section, 'request 超时抛显式错', dictShard.includes('请求超时（'))
  check(section, 'parseResponse 解析失败显式化（B4）', dictShard.includes('async function parseResponse'))
  check(section, '404 旧宿主路由语义保留', dictShard.includes('staleRoute'))
  // Task 7 拆桥后：镜像 effect 直读 taskStore，runStatus 为唯一 run 指针字段
  check(section, 'run 指针内容比较（B2：仅 runId/runStatus/cursor 变化才 set）',
    canvasShard.includes('same.runId !== runId') && canvasShard.includes('same.runStatus !== run.runStatus'))
  check(section, '全库无 deps 引用裸 updatedAt', badDeps.length === 0, badDeps.length + ' 处')
}


// ── 19a. 渲染期 setState 根治守护（真机 LOOP#301：合并后流程点「自动整理」→ React #301）──
// 背景（本轮定位，探针实跑复现）：#301 的放大机制是 safeView 的 catch 在【渲染期】
// 同步 setError——React 渲染期 setState 无收敛条件时立即重渲染本组件，数据没变 →
// 视图同样 throw → 同样上报，25 轮后抛 "Too many re-renders"（react.dev #301）。
// 触发侧是 edgesView 置顶排序对 edgeList 的 null 项（P2 视口裁剪/悬空边）取 .key。
// 双断言各自咬住一侧：① catch 内 setError 必须迟于调度原语（渲染期零 setState），
// 且用【提取的真实 safeView 代码】实跑证伪（文本游戏骗不过去）；② edgesView 的
// .key 访问必须被 null 守卫覆盖（filter(Boolean) / item && item.key 二者皆认）。
{
  const section = 'render-setstate-guard'
  const canvas = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8')

  // ① catch 块提取：safeView 整体（extractDecl 括号配平）→ 再取 catch 子块
  const safeViewBlock = extractDecl(canvas, 'const safeView = (name, build) => {')
  const catchAt = safeViewBlock.indexOf('} catch (')
  const catchBodyOpen = safeViewBlock.indexOf('{', catchAt)
  let catchDepth = 0
  let catchEnd = -1
  for (let i = catchBodyOpen; i < safeViewBlock.length; i += 1) {
    if (safeViewBlock[i] === '{') catchDepth += 1
    else if (safeViewBlock[i] === '}') {
      catchDepth -= 1
      if (catchDepth === 0) { catchEnd = i; break }
    }
  }
  const catchBody = catchAt >= 0 && catchEnd > catchBodyOpen ? safeViewBlock.slice(catchBodyOpen, catchEnd) : ''
  check(section, 'safeView catch 块可提取（守卫自身没被重构掉）', catchBody !== '', catchBody === '' ? '抽取失败' : '')
  // 迟于调度：setError( 的下标必须大于调度原语（queueMicrotask / Promise.then / setTimeout）的下标——
  // 同步回退（HEAD 形态：setError( 直接出现在 catch 顶层）即 deferAt<0 或顺序颠倒 → 转红
  const deferAt = catchBody.search(/(queueMicrotask|Promise\.resolve\(\)\.then|setTimeout)\s*\(/)
  const setErrorAt = catchBody.indexOf('setError(')
  check(section, '#301 根治①：catch 内 setError 迟于调度原语（渲染期零同步 setState）',
    deferAt >= 0 && setErrorAt > deferAt, `defer@${deferAt} setError@${setErrorAt}`)
  // ② edgesView 的 .key 访问必须被 null 守卫覆盖（filter(Boolean) 与 item && item.key 皆认）
  const edgesBlock = extractDecl(canvas, 'const edgesView = safeView(')
  const keyAccesses = [...edgesBlock.matchAll(/\.key/g)].length
  const nullGuard = /\.filter\(Boolean\)/.test(edgesBlock) || /item && item\.key/.test(edgesBlock)
  check(section, '#301 根治②：edgesView 的 .key 访问有 null 守卫（P2 裁剪 null 项不再抛错）',
    nullGuard && keyAccesses >= 2, `key 访问 ${keyAccesses} 处，守卫=${nullGuard}`)
  // ③ 实跑证伪：提取真实 safeView 源码执行——同步期（渲染中）setError 必须为 0 次，
  // 微任务冲刷后恰好 1 次（降级上报功能不回退）。文本断言可被「写得像但没接」骗过，
  // 这段直接跑代码：同步回退即 syncCalls=1 → 红；删调度即 totalCalls=0 → 红。
  let syncCalls = 0
  let totalCalls = 0
  try {
    let inRender = true
    const setError = () => { totalCalls += 1; if (inRender) syncCalls += 1 }
    const safeViewFn = new Function('setError', safeViewBlock + String.fromCharCode(10) + 'return safeView')(setError)
    const degraded = safeViewFn('edges', () => { throw new TypeError("Cannot read properties of null (reading 'key')") })
    inRender = false
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    check(section, '#301 根治③（实跑）：视图抛错时 catch 返回 null 且渲染期零 setState',
      degraded === null && syncCalls === 0, `返回=${degraded === null ? 'null' : String(degraded)} 渲染期 setError=${syncCalls}`)
    check(section, '#301 根治③（实跑）：降级上报经微任务送达（恰好 1 次）',
      totalCalls === 1, `冲刷后 setError=${totalCalls}`)
  } catch (problem) {
    check(section, '#301 根治③（实跑）：safeView 提取代码可执行', false, String(problem?.message ?? problem))
  }
  // ④ 触发侧契约保留：edgeList 仍允许返回 null（P2 视口裁剪语义），守卫因此必须长期在岗
  check(section, 'P2 裁剪语义保留（edgeList 仍产出 null 项，守卫不可退场）',
    canvas.includes('if (!edgePinned && !inViewEdge(edge)) return null'), '')
}

// ── 19b. 高并发压力基准（40 节点/51 边/4 泳道：布局无重叠+路由无穿模+耗时预算）──
{
  const section = 'stress'
  const { spawnSync } = await import('node:child_process')
  const run = spawnSync(process.execPath, [join(root, 'scripts', 'verify-stress.mjs')], { encoding: 'utf8', cwd: root })
  check(section, '压力场景布局无重叠/路由无穿模/耗时 <1200ms', run.status === 0 && /stress PASS/.test(run.stdout || ''), (run.stdout || '').trim().split(String.fromCharCode(10)).slice(-1)[0] || '')
}

// ── 19c. 客户端 taskStore 合一（Task 6：activeRun/plan 双 store 并入 taskStore）──
// 背景：此前 activeRun（runId/status/cursor）与 plan（usePlan 快照）是两个 store、
// 同一现场两份真相；设计 §5 要求合一后只剩 taskStore + uiState。
// 断言同时守住 Task 5 的客户端契约（先判 ok 再读 task）与「事件源不变、只换作用 store」。
// 必须排在 20 门禁元断言之前（REQUIRED_SECTIONS 只可见先执行的段）。
{
  const section = 'client-task-merge'
  const apiShard = readFileSync(join(root, 'src', 'client', '03-api.js'), 'utf8')
  const panelsShard = readFileSync(join(root, 'src', 'client', '07-panels.js'), 'utf8')
  const shell = readFileSync(join(root, 'src', 'client', '06-shell.js'), 'utf8')
  const clientSrc = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const storeCount = (panelsShard.match(/createStore\(/g) ?? []).length
  const TASK_FIELDS = ['phase', 'revision', 'roundsStarted', 'maxRounds', 'blocked', 'objective', 'runId', 'planStatus', 'runStatus', 'cursor']
  check(section, '07-panels 无 createStore({ runId 残留（activeRun 已删）', !panelsShard.includes('createStore({ runId'))
  check(section, '07-panels 只剩一个 store（uiState）', storeCount === 1, storeCount + ' 个')
  check(section, 'taskStore 单一真源存在（03-api 创建，其余分片只引用）', apiShard.includes('const taskStore = createStore('))
  check(section, 'loadTask 先判 ok 再读 task（Task 5 拒绝契约）',
    apiShard.includes('payload?.ok === false') && apiShard.includes('payload?.task'))
  check(section, 'run 帧事件作用对象为 taskStore（applyFrame 经 taskStore.set）',
    apiShard.includes('taskStore.set((prev) => applyFrame(prev, frame))'))
  check(section, 'plan 状态行改读 taskStore.planStatus',
    panelsShard.includes('task.planStatus === ') && !panelsShard.includes("plan.status === 'awaiting'"))
  check(section, 'uiState 保留（合一后仅剩 taskStore + uiState）', panelsShard.includes('const uiState = createStore({ overlayOpen'))
  check(section, '订阅复用 useStoreValue（未造新订阅机制）',
    apiShard.includes('function useTask(sessionId)') && apiShard.includes('useStoreValue(taskStore)'))
  check(section, 'taskStore 字段表十字段齐全',
    TASK_FIELDS.every((field) => apiShard.includes(field + ':')),
    TASK_FIELDS.join('/'))
  check(section, 'run 帧语义载体未丢（cursor/checkpoint/logs）',
    clientSrc.includes('next.checkpoint = null') && clientSrc.includes('pushLog(state.logs'))
  // ── Task 7 拆兼容桥（控制器裁决列首项）──
  // 背景：Task 6 用 07-panels 的 `const activeRun = taskStore` 别名 + taskStore.status
  // 兼容字段把「06-shell/08-canvas 仍按名引用」当临时桥；Task 7 把两处引用迁到
  // taskStore/runStatus 后，桥必须真的拆掉——否则「单一真源」只是别名游戏。
  check(section, '兼容桥已拆：client 无 activeRun 别名（07-panels 已删）',
    !clientSrc.includes('const activeRun = taskStore'))
  check(section, '06-shell 直读 taskStore + runStatus（CanvasTabTitle 状态色）',
    shell.includes('useStoreValue(taskStore)') && shell.includes("run.runStatus === 'running'"))
  // 三处历史双写点逐一判缺席（节点 slot / toolCalls 的 status 是 run 帧既有语义，
  // 不在清理范围，故不搞「全文无 status」这种一刀切断言）
  check(section, 'taskStore 无 status 兼容字段（双写点全清）',
    !apiShard.includes("status: 'idle'") && !apiShard.includes('status: runStatus')
    && !apiShard.includes('status: snapshot.run.status') && !apiShard.includes(".status = 'error'"))
  // Task 7.5 收紧正则：原写法 `[^.\w]run\.status(?![.\w])` 咬不到可选链 `run?.status`
  // （子串里没有裸 `run\.status`）——05-engine.js:165/:168 两处漏迁的读取方因此全绿漏防，
  // 真机表现是「无 run 且 nodeStatus 稀疏表无条目」时全画布节点淡影+虚边框
  // （04-css 的 .daf-node[data-status="pending"]）。两种写法都要咬住：run.status 与 run?.status。
  // 前缀 (?<![.\w]) 沿用原口径：继续放行 host 真源读取 `snapshot.run.status`（03-api 拉快照，
  // 那不是 taskStore 字段），只咬「taskStore 快照 run 上的 .status」。
  check(section, 'run 指针唯一字段 runStatus（三处读取方全迁移，含可选链 run?.status）',
    clientSrc.includes('run.runStatus === ') && !/(?<![.\w])run\??\.status(?![\w.])/.test(clientSrc))
  // ── 关键语义咬合（Task 6.5 门禁补丁）──
  // 背景：以上 11 条全是「文本在/不在」，抓不到顺序与行为语义。Task 6 评审变异实测：
  // M2b 删去抖三元、M3 spread 顺序回退、M4 删 hub 共享——三者全绿漏防（M3 正是
  // harness 抓到的 runId:null 覆写真 bug）。以下 3 条把这三处语义钉住。
  // ① spread 顺序：resetRunFields 必须铺在 mapped 之前。反了就是用 reset 的
  // runId:null 覆写新一轮 runRef.runId（store 的 run 指针永远对不上 host）。
  const mergeBody = (() => {
    const s = apiShard.indexOf('function mergeTaskView(')
    const e = apiShard.indexOf('\n    }', s)
    return s >= 0 && e > s ? apiShard.slice(s, e) : ''
  })()
  const resetAt = mergeBody.indexOf('...resetRunFields()')
  const mappedAt = mergeBody.indexOf('...mapped')
  check(section, 'mergeTaskView spread 顺序：resetRunFields 在 mapped 前',
    resetAt >= 0 && mappedAt > resetAt, `reset@${resetAt} mapped@${mappedAt}`)
  // ② 去抖三元：稳态 TaskView 字段没变就返回 prev（不通知订阅者）。删了它每 4s
  // 一次全量重渲染，#301 风暴防护少一环（评审变异 M2b）。
  check(section, 'loadTask 去抖三元（字段没变不通知订阅者）',
    apiShard.includes('return taskViewKey(merged) === taskViewKey(prev) ? prev : merged'))
  // ③ hub 共享：同 runId 多组件共用一条 SSE。删了共享每挂一份多开一条流，
  // 同帧被 applyFrame 两次（logs/toolCalls 重复，评审变异 M4）。
  check(section, 'useRunStream 按 runId 共享单条流（hub get + entry.closed 关流标志）',
    apiShard.includes('let entry = runStreamHub.runs.get(runId)') && apiShard.includes('entry.closed') && apiShard.includes('closed: false'))
}

// ── 19d. Task 7 画布渲染守护（design §6：阶段条 / 横幅 / 轮次 / 徽章菜单）──
// 背景：本项目的高发缺陷形态是「代码看起来对、实际从未生效」（见文件头注释）——
// 渲染逻辑尤其如此（对了字段名、错了读取方）。本节把 design §6 与 Task 7 brief 的
// 每条要求钉成可执行断言，并做本仓库第一次「客户端矩阵 ↔ host 矩阵」跨侧核对：
// host 不导出合法迁移矩阵给 client，客户端持副本（徽章菜单合法性），副本漂移的
// 后果是「显示非法迁移」或「漏掉合法迁移」——单侧断言抓不到，必须两边对齐比。
{
  const section = 'render-task'
  const canvas = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8')
  const dictSrc = readFileSync(join(root, 'src', 'client', '02-dict.js'), 'utf8')
  const zhBlock = dictSrc.slice(dictSrc.indexOf('zh: {'), dictSrc.indexOf('en: {'))
  const enBlock = dictSrc.slice(dictSrc.indexOf('en: {'))
  const dictHas = (block, key) => new RegExp('^\\s+' + key + ':', 'm').test(block)
  const MANUAL_ACTIONS = ['pause', 'resume', 'block', 'complete', 'clear']
  const PHASES = ['armed', 'active', 'paused', 'blocked', 'complete', 'disarmed']

  // ① 头部阶段条：phase → 徽章七值齐全（Task 6 评审：none 空值态必须覆盖）
  check(section, 'phase→徽章七值齐全（六相位 + none 空值态）',
    PHASES.every((phase) => new RegExp('^\\s+' + phase + ": 'var\\(--dsw", 'm').test(canvas))
    && new RegExp("^\\s+none: 'var\\(--dsw", 'm').test(canvas))
  const PHASE_LABEL_KEYS = ['taskPhaseArmed', 'taskPhaseActive', 'taskPhasePaused', 'taskPhaseBlocked', 'taskPhaseComplete', 'taskPhaseDisarmed', 'taskPhaseNone']
  check(section, 'phase 标签词条 ×7 双语齐全',
    PHASE_LABEL_KEYS.every((key) => dictHas(zhBlock, key) && dictHas(enBlock, key)),
    PHASE_LABEL_KEYS.join('/'))
  check(section, '头部阶段条三要素（徽章 · 第 N/M 轮 · objective 截断）',
    canvas.includes('taskRoundText') && canvas.includes('textOverflow: \'ellipsis\'') && canvas.includes('daf-task-phase'))

  // ② blocked 红色原因横幅：四字段全展示 + 解除（二次确认 + 先判 ok）
  check(section, 'blocked 横幅展示 {kind, detail, sinceRound, rounds} 四字段',
    canvas.includes('taskBlockKindLabel(task.blocked)') && canvas.includes('task.blocked?.detail')
    && canvas.includes('task.blocked?.sinceRound') && canvas.includes('task.blocked?.rounds'))
  check(section, 'blocked 横幅带「解除」按钮（POST /task/clear）', canvas.includes("void runTaskAction('clear')"))
  check(section, '解除走二次确认', canvas.includes('window.confirm(t.taskBlockedClearConfirm)'))
  check(section, '任务动作先判 payload.ok 再判成功（Task 5 拒绝契约）',
    canvas.includes('payload?.ok === false') && canvas.includes('expectedRevision: Number(task.revision) || 0'))
  const BLOCK_KIND_KEYS = ['taskKindRunFailed', 'taskKindAwaitTimeout', 'taskKindNodeError', 'taskKindMaxRounds', 'taskKindUserStop', 'taskKindOther']
  check(section, 'blocked kind 标签 ×6 双语齐全',
    BLOCK_KIND_KEYS.every((key) => dictHas(zhBlock, key) && dictHas(enBlock, key)), BLOCK_KIND_KEYS.join('/'))

  // ③ complete 总结 / paused 冻结 / disarmed 灰化
  check(section, 'complete 绿色总结条（objective 全句 + 轮次统计）',
    canvas.includes("'data-phase': 'complete'") && canvas.includes('taskCompleteTitle'))
  check(section, 'paused 冻结渲染（已暂停角标 + 冻结提示）',
    canvas.includes("'data-phase': 'paused'") && canvas.includes('t.taskPausedBadge') && canvas.includes('t.taskPausedFreeze'))
  // Task 10（终审 F1）：paused 画布级整幅遮罩（design §6「画布半透明遮罩 + 已暂停角标」
  // ——Task 7 交付态只有头部条带半透明，画布本身无覆盖）。遮罩渲染挂在 09-entry 分片的
  // daf-surface-wrap 内（daf-surface 之后，兄弟节点）：不随 zoom 缩放（挂 wrap 不挂
  // surface）、不被滚动卷走（:has 冻结 wrap 滚动）、不挡画布外必要交互（z-12 低于
  // toolbar/side-rail 的 z-20，resume 按钮在遮罩内可点）。判据含遮罩自身条件
  // taskPhase === 'paused'：整块删掉红（V1），条件改恒 false 也红（V3）。
  const entry = readFileSync(join(root, 'src', 'client', '09-entry.js'), 'utf8')
  const cssShard = readFileSync(join(root, 'src', 'client', '04-css.js'), 'utf8')
  const maskInEntry = entry.includes("className: 'daf-paused-mask'")
  const maskInCss = cssShard.includes('.daf-paused-mask {')
  const maskOk = maskInEntry
    && entry.includes("'data-phase': 'paused'")
    && entry.includes('t.taskPausedBadge') && entry.includes('t.taskPausedNote')
    && entry.includes('t.taskActionResume') && entry.includes("void runTaskAction('resume')")
    && entry.includes("taskPhase === 'paused'")
    && maskInCss && cssShard.includes('--dsw-alias-state-warn-primary')
    // Task 10 re-review Nit（z 序无守护硬化）：本断言此前只钉「样式表存在」，不碰
    // z-index 与滚动冻结——V5 实测把 .daf-paused-mask 的 z-index 12→20（与 toolbar/
    // side-rail 同级的 z-20）遮照旧全绿。z-12 < z-20 是「画布外必要交互不被挡」的
    // 承重设计，必须钉死；同理钉 :has 滚动冻结（删掉后遮罩仍在位，但 wrap 滚动可把
    // 遮罩卷出可视区外——行为退化却无人红灯）。等价重构（换 z 值写法/换选择器）会
    // 误红：改代码时同步这两枚文本钉，不得删断言了事（A-7 同款纪律）。
    && cssShard.includes('z-index: 12') && cssShard.includes(':has(')
  check(section, 'paused 画布级遮罩存在（条件+层级+滚动冻结钉）',
    maskOk, `entry=${maskInEntry} css=${maskInCss} z12=${cssShard.includes('z-index: 12')} has=${cssShard.includes(':has(')}`)
  check(section, 'disarmed 徽章灰化附「已解除」', canvas.includes('`· ${t.taskPhaseDisarmed}`'))

  // ④ 轮次可视化（sub 泳道口径，不得全表扫描）
  check(section, '轮次圆点挂在 sub 泳道节点（design §6 口径）',
    canvas.includes("lane.id !== 'sub'") && canvas.includes('taskRoundDotIds.has(node.id)') && canvas.includes('daf-node-round-dot'))
  check(section, '轮次圆点只读 lanes 元数据（无全表扫描）',
    canvas.includes('const lanes = Array.isArray(current?.lanes) ? current.lanes : []'))
  // 声明顺序：nodesView 是渲染期内联求值的 IIFE（非惰性），taskRoundDotIds 必须在它
  // 之前初始化——后声明就是 TDZ ReferenceError（node --check 抓不到的事故类）。
  const dotLine = canvas.split(String.fromCharCode(10)).findIndex((l) => l.includes('const taskRoundDotIds'))
  const nodesLine = canvas.split(String.fromCharCode(10)).findIndex((l) => l.includes('const nodesView = '))
  check(section, '声明顺序：taskRoundDotIds 先于 nodesView（防 TDZ）',
    dotLine > 0 && nodesLine > 0 && dotLine < nodesLine, `dots@${dotLine} vs nodesView@${nodesLine}`)
  check(section, '轮次文案双语（taskRoundNew）', dictHas(zhBlock, 'taskRoundNew') && dictHas(enBlock, 'taskRoundNew'))

  // ⑤ 徽章菜单：合法性矩阵函数 + none 空列表 + 与 host TASK_TRANSITIONS 逐行一致
  check(section, '菜单合法矩阵函数存在（taskActionsFor）', canvas.includes('const taskActionsFor = (phase)'))
  check(section, 'none 相位不列任何动作（无任务可操作）', canvas.includes("if (phase === 'none') return []"))
  // 矩阵消费断言（Task 7.5）：TASK_ACTION_MATRIX 不是死常量——taskActionsFor 必须真的读它。
  // 只断言「const 存在」抓不到改名/漂移：常量改名后消费方读的是未定义变量，静态文本仍在、
  // 运行期才 ReferenceError。这里按花括号计数抽出 taskActionsFor 函数体，要求体内出现该
  // 常量名（与 §19e 运行时冒烟的「无死行」断言互为 textual/行为双保险）。
  const actionsForBody = (() => {
    const at = canvas.indexOf('const taskActionsFor = (phase) =>')
    if (at < 0) return ''
    let depth = 0
    for (let i = canvas.indexOf('{', at); i >= 0 && i < canvas.length; i++) {
      if (canvas[i] === '{') depth += 1
      else if (canvas[i] === '}') {
        depth -= 1
        if (depth === 0) return canvas.slice(at, i + 1)
      }
    }
    return ''
  })()
  check(section, 'TASK_ACTION_MATRIX 被 taskActionsFor 消费（防死常量漂移）',
    canvas.includes('const TASK_ACTION_MATRIX = [') && actionsForBody.includes('TASK_ACTION_MATRIX'),
    actionsForBody.length > 0 ? actionsForBody.split(String.fromCharCode(10))[0].trim() : 'taskActionsFor 函数体未抽出')
  const clientRows = [...canvas.matchAll(/\{\s*action: '(\w+)',\s*from: \[([^\]]*)\],?\s*\}/g)]
    .map((m) => ({ action: m[1], from: m[2].split(',').map((s) => s.trim().replace(/'/g, '')).filter((s) => s !== '') }))
  const clientMatrix = new Map(clientRows.map((row) => [
    row.action,
    new Set(row.from[0] === '*' ? [...PHASES] : row.from),
  ]))
  const hostMatrix = new Map()
  for (const row of taskManager.TASK_TRANSITIONS) {
    if (!MANUAL_ACTIONS.includes(row.trigger)) continue
    const froms = row.from === '*' ? [...PHASES] : [row.from]
    if (!hostMatrix.has(row.trigger)) hostMatrix.set(row.trigger, new Set())
    for (const from of froms) hostMatrix.get(row.trigger).add(from)
  }
  check(section, '客户端矩阵五行 = host 显式动作五行（pause/resume/block/complete/clear）',
    clientMatrix.size === 5 && hostMatrix.size === 5
    && MANUAL_ACTIONS.every((action) => clientMatrix.has(action) && hostMatrix.has(action)),
    `client ${clientMatrix.size} 行 / host ${hostMatrix.size} 行`)
  const drift = MANUAL_ACTIONS.filter((action) => {
    const client = clientMatrix.get(action)
    const host = hostMatrix.get(action)
    if (!client || !host || client.size !== host.size) return true
    return [...client].some((phase) => !host.has(phase))
  })
  check(section, '矩阵逐行一致（每动作的来源相位集合 = host TASK_TRANSITIONS）', drift.length === 0,
    drift.length ? '漂移: ' + drift.join(',') : '')
  // 菜单项 = 矩阵动作的标签（漏一个标签，菜单就出现空文案）
  const ACTION_KEYS = ['taskActionPause', 'taskActionResume', 'taskActionBlock', 'taskActionComplete', 'taskActionClear']
  check(section, '操作按钮 ×5 双语词条齐全',
    ACTION_KEYS.every((key) => dictHas(zhBlock, key) && dictHas(enBlock, key)), ACTION_KEYS.join('/'))

  // ⑥ run 按钮相位禁用（Task 5 评审建议；与 host POST /runs phase 守卫同口径）
  check(section, 'run 按钮相位禁用（active/none 才可点，五态禁用 + 相位 title）',
    canvas.includes("const taskRunAllowed = taskPhase === 'active' || taskPhase === 'none'")
    && canvas.includes('disabled: busy || !current || !taskRunAllowed') && canvas.includes('title: taskRunHint'))
  // design §6：revision 只进开发者面板（DevLayer 的运行面板），不进画布主界面
  const panels = readFileSync(join(root, 'src', 'client', '07-panels.js'), 'utf8')
  check(section, 'revision 只进开发者面板（运行面板徽章，主界面不显示）',
    panels.includes('rev ${Number(run.revision) || 0}') && !canvas.includes('rev ${Number(task.revision)'))
  const RUN_HINT_KEYS = ['taskRunHintArmed', 'taskRunHintPaused', 'taskRunHintBlocked', 'taskRunHintComplete', 'taskRunHintDisarmed']
  check(section, 'run 禁用提示 ×5 双语词条齐全',
    RUN_HINT_KEYS.every((key) => dictHas(zhBlock, key) && dictHas(enBlock, key)), RUN_HINT_KEYS.join('/'))

  // ⑦ 新词条双语对称（静态引用 + 动态标签键两条线都查）
  const taskRefs = [...new Set([...canvas.matchAll(/\bt\.(task[A-Za-z0-9]*)/g)].map((m) => m[1]))]
  const dynamicRefs = [...new Set([...canvas.matchAll(/'(task(?:Action|Phase)[A-Za-z0-9]*)'/g)].map((m) => m[1]))]
  const allRefs = [...new Set([...taskRefs, ...dynamicRefs])]
  check(section, 'Task 7 新词条双语对称（zh/en 同键同在场）',
    allRefs.length >= 40 && allRefs.every((key) => dictHas(zhBlock, key) && dictHas(enBlock, key)),
    allRefs.length + ' 键')

  // ⑧ 不变量：⑥⑦ 已验收渲染原样（节点/边/泳道/缩略图/巡航/锚点/大纲）
  for (const marker of ['laneBandsView', 'phaseFramesView', 'outlineRows', 'tourGo', 'daf-node-head', 'daf-anchor', 'edgeDCached(fromRect, toRect, edge, obstacleGrid,']) {
    check(section, `既有渲染未动：${marker.slice(0, 26)}`, canvas.includes(marker))
  }
}

// ── 19e. 运行时冒烟（Task 7.5 评审 WARN 核心建议：把「临时拼脚本跑一遍」固化成门禁段）──
// 背景：Task 7 的运行时冒烟是评审时现场拼脚本、跑完即删，仓内不留证据——下一个人改坏矩阵或
// 回落链时，全是文本断言的 render-task 段照样全绿。本次评审的 Issue 1 正是这么漏过去的：
// selfcheck 281/0，而默认态节点在真机上淡影+虚边框。本节把同一手法固化成可执行段——从
// **拼接产物 src/client.js** 按括号计数抽出真实定义块（不是手写复刻：复刻会随源码漂移而
// 静默失效），new Function 装配后对行为下断言。
// 约束：不依赖网络、不快照外部文件、selfcheck 单进程可重复跑；抽取/装配失败时**每一条**
// 行为断言都要红并报「缺哪一块」，不搞「装配失败就整段跳过」——那也是静默失效形态。
{
  const section = 'runtime-smoke'
  const built = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  // 抽「声明 + 初始化体」用模块级 extractDecl（runtime-smoke / task-lifecycle 共用：
  // Task 9.5 Low-2 起 19g 也从拼接产物抽真函数实跑，不再复制一份抽取器）。
  // 依赖最小集：taskPhaseMeta → TASK_PHASE_TONE/TASK_PHASE_LABEL_KEY/t；
  // taskActionsFor → TASK_ACTION_MATRIX/TASK_ACTION_LABEL_KEY/t；
  // emptyTaskState/nodeStatusOf/edgeStateOf/taskBlockKindLabel 零外部依赖（纯函数）。
  const DECLS = [
    ['emptyTaskState', 'function emptyTaskState()'],
    ['nodeStatusOf', 'function nodeStatusOf('],
    ['edgeStateOf', 'function edgeStateOf('],
    ['TASK_PHASE_TONE', 'const TASK_PHASE_TONE ='],
    ['TASK_PHASE_LABEL_KEY', 'const TASK_PHASE_LABEL_KEY ='],
    ['taskPhaseMeta', 'const taskPhaseMeta ='],
    ['TASK_ACTION_MATRIX', 'const TASK_ACTION_MATRIX ='],
    ['TASK_ACTION_LABEL_KEY', 'const TASK_ACTION_LABEL_KEY ='],
    ['taskActionsFor', 'const taskActionsFor ='],
    ['taskBlockKindLabel', 'const taskBlockKindLabel ='],
  ]
  let api = null
  let smokeError = ''
  try {
    const parts = DECLS.map(([, marker]) => extractDecl(built, marker))
    // t 桩取真实词条（抽取产物里的 DICT.zh）：标签断言查的是真文案，不是键名回显
    const DICT = new Function(extractDecl(built, 'const DICT =') + '; return DICT')()
    api = new Function('t', parts.join(String.fromCharCode(10)) + String.fromCharCode(10)
      + 'return { ' + DECLS.map(([name]) => name).join(', ') + ' }')(DICT.zh)
  } catch (problem) {
    smokeError = String(problem?.message ?? problem)
  }
  check(section, '十定义块抽取 + new Function 装配执行无异常', api !== null,
    smokeError || DECLS.map(([name]) => name).join(' '))
  const PHASES = ['armed', 'active', 'paused', 'blocked', 'complete', 'disarmed', 'none']
  const EDGE = { id: 'e1', from: 'n1', to: 'n2' }
  // 与 host TASK_TRANSITIONS 真矩阵逐相位实算对照（集合相等；'*' 行对全部相位生效）。
  // 触发词白名单与 render-task 段同口径（host 表里还有 create/publish 自动迁移，不进菜单）。
  const hostActions = (phase) => {
    if (phase === 'none') return []
    const set = new Set()
    for (const row of taskManager.TASK_TRANSITIONS) {
      if (!['pause', 'resume', 'block', 'complete', 'clear'].includes(row.trigger)) continue
      if (row.from === '*' || row.from === phase) set.add(row.trigger)
    }
    return [...set].sort()
  }
  const KINDS = ['run-failed', 'await-timeout', 'node-error', 'max-rounds', 'user-stop']
  // 每条断言返回 [是否通过, 实际值]；装配失败时用同一机制逐条红（不跳过）。
  const BEHAVIOR = [
    ["taskPhaseMeta('blocked').tone = 错误红（design §6 逐字：--dsw-alias-state-error-primary）", (a) => {
      const tone = a.taskPhaseMeta('blocked').tone
      return [tone === 'var(--dsw-alias-state-error-primary)', tone]
    }],
    ['七相位全覆盖（六相位 + none；phase 自反且 tone/label 非空）', (a) => {
      const meta = (phase) => a.taskPhaseMeta(phase)
      return [PHASES.every((p) => meta(p).phase === p && meta(p).tone.length > 0 && meta(p).label.length > 0),
        PHASES.map((p) => p + '=' + meta(p).tone).join(' ')]
    }],
    ['未知相位回落 none（中性色 + 「无任务」文案）', (a) => {
      const meta = a.taskPhaseMeta('bogus-phase')
      return [meta.phase === 'none' && meta.tone === 'var(--dsw-alias-border-l1)' && meta.label.length > 0,
        JSON.stringify(meta)]
    }],
    ["taskActionsFor('blocked') === ['clear']（host 矩阵：blocked 只能 clear）", (a) => {
      const list = a.taskActionsFor('blocked').map((row) => row.action)
      return [JSON.stringify(list) === JSON.stringify(['clear']), JSON.stringify(list)]
    }],
    ['七相位菜单 = host TASK_TRANSITIONS 实算（none 为空列表）', (a) => {
      const actions = (phase) => a.taskActionsFor(phase).map((row) => row.action)
      const drift = PHASES.filter((p) => JSON.stringify([...actions(p)].sort()) !== JSON.stringify(hostActions(p)))
      return [drift.length === 0, drift.length
        ? '漂移: ' + drift.map((p) => p + ' 实际[' + actions(p).join(',') + '] 期望[' + hostActions(p).join(',') + ']').join(' | ')
        : PHASES.map((p) => p + '[' + actions(p).join(',') + ']').join(' ')]
    }],
    ['菜单项 label 全部非空（漏一个标签，菜单就出现空文案）', (a) => [
      PHASES.every((p) => a.taskActionsFor(p).every((row) => typeof row.label === 'string' && row.label.length > 0)),
      PHASES.map((p) => p + ':' + a.taskActionsFor(p).map((row) => row.label).join('/')).join(' '),
    ]],
    ['TASK_ACTION_MATRIX 无死行（5 行动作全部被某相位菜单消费）', (a) => {
      const consumed = new Set(PHASES.flatMap((p) => a.taskActionsFor(p).map((row) => row.action)))
      return [a.TASK_ACTION_MATRIX.length === 5 && a.TASK_ACTION_MATRIX.every((row) => consumed.has(row.action)),
        a.TASK_ACTION_MATRIX.map((row) => row.action + (consumed.has(row.action) ? '' : '(死)')).join(' ')]
    }],
    ['nodeStatusOf 默认态回落 idle（emptyTaskState：手画新画布 / 两轮之间）', (a) => {
      const got = a.nodeStatusOf({}, a.emptyTaskState(), 'n1')
      return [got === 'idle', got]
    }],
    ['nodeStatusOf Issue 1 行为锚：runStatus 缺失也回落 idle（不是 pending）', (a) => {
      const got = a.nodeStatusOf({}, { runStatus: undefined }, 'n1')
      return [got === 'idle', got]
    }],
    ['nodeStatusOf 跑批中未 enter 节点回落 pending（未轮到=既定虚边框语义）', (a) => {
      const got = a.nodeStatusOf({}, { runStatus: 'running' }, 'n1')
      return [got === 'pending', got]
    }],
    ['nodeStatusOf 优先级：稀疏表 > run.nodes > runStatus 末级回落', (a) => {
      const sparse = a.nodeStatusOf({ n1: 'succeeded' }, a.emptyTaskState(), 'n1')
      const slot = a.nodeStatusOf({}, { runStatus: 'running', nodes: { n1: { status: 'failed' } } }, 'n1')
      return [sparse === 'succeeded' && slot === 'failed', '稀疏表=' + sparse + ' run.nodes=' + slot]
    }],
    ['edgeStateOf 默认态 idle（空表 + emptyTaskState / runStatus 缺失两种读法）', (a) => {
      const one = a.edgeStateOf({}, a.emptyTaskState(), EDGE)
      const two = a.edgeStateOf({}, { runStatus: undefined }, EDGE)
      return [one === 'idle' && two === 'idle', one + ' / ' + two]
    }],
    ['taskBlockKindLabel 六值标签非空（未知 kind 回落原文、空 kind 回落其他）', (a) => {
      const known = KINDS.map((kind) => a.taskBlockKindLabel({ kind }))
      const unknown = a.taskBlockKindLabel({ kind: 'weird-kind' })
      const empty = a.taskBlockKindLabel({})
      return [known.every((label) => label.length > 0) && unknown === 'weird-kind' && empty.length > 0,
        known.join('/') + ' | 未知=' + unknown + ' 空=' + empty]
    }],
  ]
  for (const [label, probe] of BEHAVIOR) {
    let ok = false
    let extra = ''
    try {
      if (api === null) throw new Error(smokeError || '装配失败')
      const [passed, detail] = probe(api)
      ok = passed
      extra = detail
    } catch (problem) {
      ok = false
      extra = String(problem?.message ?? problem)
    }
    check(section, label, ok, extra)
  }
}
// ── 19f. Task 8 工具面（design §7：flow_status 增量快照 / flow_plan CAS 预条件 / flow_task 五动作）──
// 背景：Task 8 把任务生命周期接到模型面。文本断言只能证明「字符串在文件里」，
// 证明不了「调 flow_task 真的暂停了任务、传错 revision 真的被拒、任务侧拒绝真的
// 上浮」——本节用真实模块（setupFlowTools + createTaskManager）装配一次工具面，
// 对行为下断言：plans 桩按 plan.js publishTaskRound 的口径把画布发布委托给同一个
// TaskManager，因此「任务侧拒绝是否上浮」与生产同构。装配失败时每条断言逐条红并
// 报「缺什么」，不搞「装配失败就整段跳过」（那也是静默失效形态）。
{
  const section = 'tool-task'
  const flowToolsSrc = readFileSync(join(root, 'src', 'host', 'flow-tools.js'), 'utf8')
  const taskRouteSrc = readFileSync(join(root, 'src', 'host', 'routes', 'task.js'), 'utf8')
  const flowToolsMod = await import(new URL('file://' + join(hostDir, 'flow-tools.js').replace(/\\/g, '/')))
  const taskRouteMod = await import(new URL('file://' + join(hostDir, 'routes', 'task.js').replace(/\\/g, '/')))

  // ── 装配：store 桩 + 真 TaskManager + registry.tasks（index.js 生产形态）──
  const store = {
    state: { workflows: [], tasks: [], prefs: {} },
    ready: async () => {},
    mutate: async (fn) => fn(store.state),
  }
  let world = null
  let smokeError = ''
  try {
    const tasksMgr = taskManager.createTaskManager({ store, log: () => {} })
    const plansCalls = []
    const plans = {
      // 与 plan.js publishTaskRound 同构：画布发布后把轮次落进同一个 TaskManager
      // （无任务则 create），任务侧拒绝原样回 null——工具面上浮逻辑靠它才被测到。
      publish: async (sessionId, input = {}) => {
        plansCalls.push(sessionId)
        const title = typeof input?.title === 'string' && input.title.trim() !== '' ? input.title.trim() : '本轮流程'
        const round = await tasksMgr.publish(sessionId, { objective: title, maxRounds: 50 })
        return {
          plan: { steps: [], phases: [], warnings: [] },
          workflow: { id: `wf_${sessionId}`, name: title, nodes: [] },
          task: round.task ?? null,
        }
      },
      confirm: async () => {},
      skip: async () => {},
      waitFor: async () => ({ status: 'confirmed' }),
      read: () => null,
    }
    const registered = new Map()
    const toolRegistration = {}
    flowToolsMod.setupFlowTools({
      store,
      registry: { tasks: tasksMgr, list: () => [] },
      plans,
      effectiveFor: () => ({ mode: 'preload', profileName: '冒烟', source: 'selfcheck', skillPreload: [], skillIndex: [], toolAllow: null }),
      configDefaults: { planTimeoutMs: 120000 },
      log: () => {},
      toolRegistration,
      confirmMode: 'auto',
    }, (def) => { registered.set(def.name, def); return () => registered.delete(def.name) })
    world = { registered, plansCalls, toolRegistration, tasksMgr }
  } catch (problem) {
    smokeError = String(problem?.message ?? problem)
  }
  const run = async (name, args, sessionId) => {
    const def = world.registered.get(name)
    if (!def) throw new Error(`工具 ${name} 未注册`)
    return def.execute(args, { agent: { id: sessionId } })
  }
  const probe = async (label, fn) => {
    let ok = false
    let extra = ''
    try {
      if (world === null) throw new Error(smokeError || '工具面装配失败')
      const [passed, detail] = await fn()
      ok = passed
      extra = detail
    } catch (problem) {
      ok = false
      extra = String(problem?.message ?? problem)
    }
    check(section, label, ok, extra)
  }

  await probe('五工具注册（flow_status/flow_plan/flow_progress/flow_compose/flow_task）', async () => {
    const names = [...world.registered.keys()].sort()
    const want = ['flow_compose', 'flow_plan', 'flow_progress', 'flow_status', 'flow_task']
    return [JSON.stringify(names) === JSON.stringify(want), names.join(',') || '(空)']
  })
  await probe('flow_task 注册即置 toolRegistration.flow_task', async () => [
    world.toolRegistration.flow_task === true, String(world.toolRegistration.flow_task)
  ])
  // 括号错位回归守护（Task 8 实施中实测抓到）：flow_plan 的 properties 曾提前闭合，
  // mode/layout/phases 掉到 parameters 根上，被 additionalProperties:false 一律拒之门外
  // （宿主 dispatch 前校验 parameters）——声明了却永远传不进去的静默缺陷。这里钉住
  // 「每个工具的 parameters 根只剩 schema 关键词」，防再犯。
  await probe('parameters 根无错位字段（五工具根键只剩 type/properties/required/additionalProperties）', async () => {
    const allowed = new Set(['type', 'properties', 'required', 'additionalProperties'])
    const drift = []
    for (const [name, def] of world.registered) {
      const extra = Object.keys(def.parameters ?? {}).filter((k) => !allowed.has(k))
      if (extra.length > 0) drift.push(`${name}:[${extra.join(',')}]`)
    }
    return [drift.length === 0, drift.join(' ') || '五工具均合规']
  })
  await probe('flow_plan 七参数齐备（title/summary/steps/mode/layout/expectedRevision/phases）', async () => {
    const props = Object.keys(world.registered.get('flow_plan').parameters.properties)
    const want = ['title', 'summary', 'steps', 'mode', 'layout', 'expectedRevision', 'phases']
    return [want.every((k) => props.includes(k)) && props.length === want.length, props.join(',')]
  })

  await probe('flow_status 无任务给哨兵（phase=none，数值/目标/阻塞全 null）', async () => {
    const got = await run('flow_status', {}, 'sess-empty')
    return [got.phase === 'none' && got.revision === null && got.roundsStarted === null
      && got.maxRounds === null && got.blocked === null && got.objective === null
      && String(got.text).includes('phase=none'),
      `phase=${got.phase} revision=${got.revision} objective=${got.objective}`]
  })
  await probe('flow_status 任务在役时摘录六字段（phase/revision/轮次/上限/阻塞/目标）', async () => {
    await world.tasksMgr.publish('sess-status', { objective: '目标甲', maxRounds: 50 })
    const got = await run('flow_status', {}, 'sess-status')
    return [got.phase === 'active' && got.revision === 1 && got.roundsStarted === 1 && got.maxRounds === 50
      && got.blocked === null && got.objective === '目标甲' && String(got.text).includes('phase=active'),
      JSON.stringify({ phase: got.phase, revision: got.revision, roundsStarted: got.roundsStarted, maxRounds: got.maxRounds, objective: got.objective })]
  })
  await probe('flow_status blocked 时摘录阻塞四元组并在文本留痕', async () => {
    const blocked = await run('flow_task', { action: 'block', kind: 'user-stop', detail: '等用户给凭据' }, 'sess-status')
    const got = await run('flow_status', {}, 'sess-status')
    return [blocked.ok === true && got.phase === 'blocked' && got.blocked?.kind === 'user-stop'
      && got.blocked?.detail === '等用户给凭据' && String(got.text).includes('阻塞'),
      `blocked.ok=${blocked.ok} phase=${got.phase} kind=${got.blocked?.kind}`]
  })

  await probe('flow_plan 参数带 expectedRevision（number；description 说明 CAS/并发/回传）', async () => {
    const p = world.registered.get('flow_plan').parameters.properties.expectedRevision
    const d = String(p?.description ?? '')
    return [Boolean(p) && p.type === 'number' && /revision/i.test(d)
      && /last-write-wins|concurren/i.test(d) && /revision-conflict/i.test(d),
      JSON.stringify(p ?? null).slice(0, 200)]
  })
  await probe('flow_plan CAS 不符：不发布画布 + 回 REVISION_CONFLICT 与当前 revision', async () => {
    const before = world.plansCalls.length
    const got = await run('flow_plan', { title: '不该发布的计划', steps: [{ title: 'x' }], expectedRevision: 7 }, 'sess-empty')
    return [got.status === 'revision-conflict' && got.revision === 0 && world.plansCalls.length === before
      && String(got.text).includes('REVISION_CONFLICT'),
      `status=${got.status} revision=${got.revision} 发布调用=${world.plansCalls.length - before}`]
  })
  await probe('flow_plan 不带 expectedRevision：向后兼容 last-write-wins 正常发布', async () => {
    const got = await run('flow_plan', { title: '正常计划', steps: [{ title: '步一' }] }, 'sess-plan')
    return [got.status === 'confirmed' && got.revision === 1 && got.task?.phase === 'active',
      `status=${got.status} revision=${got.revision} phase=${got.task?.phase}`]
  })
  await probe('flow_plan CAS 相符：严格预条件放行并 revision+1（轮次+1）', async () => {
    const got = await run('flow_plan', { title: '第二轮', steps: [{ title: '步一' }], expectedRevision: 1 }, 'sess-plan')
    return [got.status === 'confirmed' && got.revision === 2 && got.task?.roundsStarted === 2,
      `status=${got.status} revision=${got.revision} rounds=${got.task?.roundsStarted}`]
  })
  await probe('flow_plan CAS 过期：拒发布 + 回传最新 revision 供重试', async () => {
    const before = world.plansCalls.length
    const got = await run('flow_plan', { title: '过期计划', steps: [{ title: '步一' }], expectedRevision: 1 }, 'sess-plan')
    return [got.status === 'revision-conflict' && got.revision === 2 && world.plansCalls.length === before,
      `status=${got.status} revision=${got.revision} 发布调用=${world.plansCalls.length - before}`]
  })
  await probe('flow_plan 任务侧拒绝上浮（Task 3 疑虑③）：画布照发，文本带 PHASE_CONFLICT 与当前相位', async () => {
    await run('flow_task', { action: 'block', kind: 'user-stop', detail: '阻塞后还来发布' }, 'sess-plan')
    const before = world.plansCalls.length
    const got = await run('flow_plan', { title: '阻塞后的计划', steps: [{ title: '步一' }] }, 'sess-plan')
    return [got.status === 'confirmed' && String(got.text).includes('PHASE_CONFLICT')
      && String(got.text).includes('blocked') && world.plansCalls.length === before + 1 && got.revision === 3,
      `status=${got.status} revision=${got.revision} 发布调用=${world.plansCalls.length - before} text=${String(got.text).slice(0, 90)}`]
  })

  await probe('flow_task description：五动作 + 先判 ok 契约 + 六错误码 + complete 终局出口', async () => {
    const desc = String(world.registered.get('flow_task').description)
    const codes = ['REVISION_CONFLICT', 'PHASE_CONFLICT', 'BLOCK_REASON_REQUIRED', 'PLAN_NOT_CONFIRMED', 'RUN_NOT_SUCCEEDED', 'NO_TASK']
    const hasActions = ['pause', 'resume', 'block', 'complete', 'clear'].every((a) => desc.includes(a))
    const hasContract = /check\s+ok|ok\s+first/i.test(desc)
    const hasCodes = codes.every((c) => desc.includes(c))
    const hasExit = /clear/i.test(desc) && /no\s+complete.{0,12}active|terminal/i.test(desc)
    return [hasActions && hasContract && hasCodes && hasExit,
      `actions=${hasActions} contract=${hasContract} codes=${hasCodes} exit=${hasExit}`]
  })
  await probe('flow_task action 即 TaskManager（与路由 TASK_ACTIONS 同源五值）', async () => {
    const p = world.registered.get('flow_task').parameters.properties.action
    const same = JSON.stringify(p.enum) === JSON.stringify([...taskRouteMod.TASK_ACTIONS])
      && JSON.stringify([...taskRouteMod.TASK_ACTIONS]) === JSON.stringify(['pause', 'resume', 'block', 'complete', 'clear'])
    return [same && taskRouteSrc.includes('TASK_ACTIONS = Object.freeze'), JSON.stringify(p.enum)]
  })
  await probe('flow_task 未知动作 → VALIDATION（不落盘、不动任务）', async () => {
    const got = await run('flow_task', { action: 'nope' }, 'sess-empty')
    return [got.ok === false && got.error === 'VALIDATION' && got.task === undefined,
      `ok=${got.ok} error=${got.error}`]
  })
  await probe('flow_task 无任务会话 → NO_TASK', async () => {
    const got = await run('flow_task', { action: 'pause' }, 'sess-empty')
    return [got.ok === false && got.error === 'NO_TASK' && /NO_TASK|不可用/.test(String(got.text)),
      `ok=${got.ok} error=${got.error}`]
  })
  await probe('flow_task expectedRevision=null 明确不带 CAS（宽松路径，不 coerce 成 0/1 造伪冲突）', async () => {
    await world.tasksMgr.publish('sess-nullcas', { objective: '宽松', maxRounds: 50 })
    const got = await run('flow_task', { action: 'pause', expectedRevision: null }, 'sess-nullcas')
    return [got.ok === true && got.task?.phase === 'paused' && got.task?.revision === 2,
      `ok=${got.ok} error=${got.error ?? '-'} phase=${got.task?.phase} revision=${got.task?.revision}`]
  })
  await probe('flow_task 过期 expectedRevision → REVISION_CONFLICT 且回传当前 revision', async () => {
    const got = await run('flow_task', { action: 'pause', expectedRevision: 99 }, 'sess-status')
    return [got.ok === false && got.error === 'REVISION_CONFLICT' && got.revision === 2
      && String(got.text).includes('REVISION_CONFLICT'),
      `ok=${got.ok} error=${got.error} revision=${got.revision}`]
  })
  await probe('flow_task blocked 会话 resume/complete → PHASE_CONFLICT（相位矩阵单一真源）', async () => {
    const resume = await run('flow_task', { action: 'resume' }, 'sess-status')
    const complete = await run('flow_task', { action: 'complete' }, 'sess-status')
    return [resume.ok === false && resume.error === 'PHASE_CONFLICT'
      && complete.ok === false && complete.error === 'PHASE_CONFLICT',
      `resume=${resume.error} complete=${complete.error}`]
  })
  await probe('flow_task block 缺 detail → BLOCK_REASON_REQUIRED（不允许无因阻塞）', async () => {
    const got = await run('flow_task', { action: 'block' }, 'sess-status')
    return [got.ok === false && got.error === 'BLOCK_REASON_REQUIRED', `ok=${got.ok} error=${got.error}`]
  })
  await probe('flow_task pause→resume→clear 往返（ok 真时 task 是动作后视图，history 留痕）', async () => {
    await world.tasksMgr.publish('sess-ops', { objective: '往返', maxRounds: 50 })
    const paused = await run('flow_task', { action: 'pause', expectedRevision: 1 }, 'sess-ops')
    const resumed = await run('flow_task', { action: 'resume', expectedRevision: 2 }, 'sess-ops')
    const cleared = await run('flow_task', { action: 'clear' }, 'sess-ops')
    const last = cleared.task?.history?.[cleared.task.history.length - 1]
    return [paused.ok === true && paused.task.phase === 'paused'
      && resumed.ok === true && resumed.task.phase === 'active'
      && cleared.ok === true && cleared.task.phase === 'disarmed' && cleared.task.activation === 'disarmed'
      && last?.action === 'clear' && last.from === 'active',
      `paused=${paused.task?.phase} resumed=${resumed.task?.phase} cleared=${cleared.task?.phase} last=${last?.action}/${last?.from}`]
  })
  await probe('flow_task complete 双前提：未确认 → PLAN_NOT_CONFIRMED；确认未跑成 → RUN_NOT_SUCCEEDED', async () => {
    await world.tasksMgr.publish('sess-complete', { objective: '收尾', maxRounds: 50 })
    const noPlan = await run('flow_task', { action: 'complete' }, 'sess-complete')
    await world.tasksMgr.settleRound('sess-complete', { outcome: 'confirmed' })
    await world.tasksMgr.attachRun('sess-complete', 'run-1')
    const noRun = await run('flow_task', { action: 'complete' }, 'sess-complete')
    return [noPlan.ok === false && noPlan.error === 'PLAN_NOT_CONFIRMED'
      && noRun.ok === false && noRun.error === 'RUN_NOT_SUCCEEDED',
      `noPlan=${noPlan.error} noRun=${noRun.error}`]
  })
  await probe('complete 后唯一出口是 clear（Task 5 疑虑②裁决：无 complete→active 行）', async () => {
    await world.tasksMgr.onRunEnd('sess-complete', 'succeeded')
    const again = await run('flow_task', { action: 'complete' }, 'sess-complete')
    const cleared = await run('flow_task', { action: 'clear' }, 'sess-complete')
    const afterClear = await run('flow_task', { action: 'complete' }, 'sess-complete')
    return [again.error === 'PHASE_CONFLICT' && again.ok === false
      && cleared.ok === true && cleared.task.phase === 'disarmed'
      && afterClear.ok === false && afterClear.error === 'PHASE_CONFLICT',
      `again=${again.error} cleared=${cleared.task?.phase} afterClear=${afterClear.error}`]
  })
  await probe('clear→disarmed 后 flow_plan 重新武装续跑（「重新开始」的既有出口）', async () => {
    const got = await run('flow_plan', { title: '重新开始', steps: [{ title: '步一' }] }, 'sess-complete')
    return [got.status === 'confirmed' && got.task?.phase === 'active'
      && String(got.text).indexOf('PHASE_CONFLICT') < 0,
      `status=${got.status} phase=${got.task?.phase} revision=${got.revision}`]
  })

  // 源码形状断言（Task 8 评审 I-6，Task 9 落地注释）：下面两条咬的是源码字面形状，
  // 等价重构（把 casRevision 提成共享辅助函数、改六字段的拼接/抽取写法）会让它们
  // 误红——重构 flow-tools.js 时同步更新匹配串，不要直接删断言了事（删了就等于
  // 放弃「不 coerce 非参与值」「六字段真的进响应体」这两条防回归线）。
  await probe('CAS 判型与 routes/task.js 同口径（typeof 门禁在先，不裸 Number() coerce 非参与值）', async () => {
    const gate = flowToolsSrc.includes("typeof raw === 'number' || typeof raw === 'string'")
      && flowToolsSrc.includes("String(raw).trim() !== ''")
    const sameAsRoute = taskRouteSrc.includes("typeof raw === 'number' || typeof raw === 'string'")
    return [gate && sameAsRoute, `工具面门禁=${gate} 路由同源=${sameAsRoute}`]
  })
  // 同上（Task 9 评审 I-6 落地）：六字段写入形状断言，等价重构会误红——重构时同步更新。
  await probe('flow_status 六摘录字段写进响应体（增量追加，既有文本行不动）', async () => {
    const fields = ['phase', 'revision', 'roundsStarted', 'maxRounds', 'blocked', 'objective']
      .every((f) => flowToolsSrc.includes(`${f}: taskView?.${f} ??`))
    return [fields && flowToolsSrc.includes("?? 'none'"), `六字段=${fields} 哨兵=${flowToolsSrc.includes("?? 'none'")}`]
  })
  await probe('flow_status description 补 phase 六值语义与 revision/CAS 用途', async () => {
    const desc = String(world.registered.get('flow_status').description)
    const phases = ['armed', 'active', 'paused', 'blocked', 'complete', 'disarmed'].every((p) => desc.includes(p))
    const cas = /revision/i.test(desc) && /cas|expectedRevision/i.test(desc)
    return [phases && cas, `六相位=${phases} CAS 指引=${cas}`]
  })
  await probe('flow_plan description 说明 expectedRevision 并发防重入与 clear 出口', async () => {
    const desc = String(world.registered.get('flow_plan').description)
    return [/last-write-wins|concurren/i.test(desc) && /expectedRevision/i.test(desc) && /clear/i.test(desc),
      desc.slice(0, 120)]
  })
}

// ── 19g. Task 9 任务生命周期跨段一致性（总断言：四处同源 + 三条行为锚）──
// 背景：Task 1-8 把同一批契约散落在四段守护里——19d 比客户端矩阵行、19f 比工具
// action 枚举、verify-task-lifecycle case14 走路由白名单、data.js 曾持自己的钳制
// 字面量。单侧各绿、彼此漂移正是本仓库高发的静默形态（见文件头注释）。本节以
// task.js 导入的真源实算为基准，把「host 矩阵 / 客户端矩阵 / 路由白名单 / 工具
// action」四处串成一条总断言，并补三条此前无行为锚的契约：矩阵 vs 真实
// accept/reject 行为、revision 严格 +1、history 窗口与导入侧钳制同界。
// 必须排在 20 门禁元断言之前（REQUIRED_SECTIONS 只可见先执行的段）。
{
  const section = 'task-lifecycle'
  const taskSrc = readFileSync(join(root, 'src', 'host', 'task.js'), 'utf8')
  const dataSrc = readFileSync(join(root, 'src', 'host', 'routes', 'data.js'), 'utf8')
  const flowToolsSrc = readFileSync(join(root, 'src', 'host', 'flow-tools.js'), 'utf8')
  const canvas = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8')
  // 拼接产物（= 出货的 src/client.js；shards-gate 段已证分片拼接与它等价）——E-10 从
  // 这里抽 taskViewToState 真函数实跑（Task 9.5 Low-2：子串存在性零观测力）。
  const clientProduct = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const taskRouteMod = await import(new URL('file://' + join(hostDir, 'routes', 'task.js').replace(/\\/g, '/')))
  const PHASES = [...taskManager.TASK_PHASES]
  const MANUAL = ['pause', 'resume', 'block', 'complete', 'clear']
  // 每次新实例配新 stub store（写队列与 counters 按实例隔离，复用会串现场）。
  const newMgr = () => {
    const state = { tasks: [] }
    return taskManager.createTaskManager({ store: { state, mutate: async (fn) => fn(state) }, log: () => {} })
  }

  // ── ① 单一真源：TASK_TRANSITIONS 全文只定义一次（task.js）；客户端副本只能是
  // 派生的 TASK_ACTION_MATRIX，不得出现第二份 transitions 定义 ──
  const matrixDefs = [
    ['src/host/task.js', taskSrc],
    ['src/host/routes/task.js', readFileSync(join(root, 'src', 'host', 'routes', 'task.js'), 'utf8')],
    ['src/host/flow-tools.js', flowToolsSrc],
    ['src/host/plan.js', readFileSync(join(root, 'src', 'host', 'plan.js'), 'utf8')],
    ['src/client.js', readFileSync(join(root, 'src', 'client.js'), 'utf8')],
    ['src/client/08-canvas.js', canvas],
  ].filter(([, src]) => src.includes('TASK_TRANSITIONS = Object.freeze(')).map(([name]) => name)
  check(section, 'TASK_TRANSITIONS 唯一定处（仅 task.js；客户端持派生副本 TASK_ACTION_MATRIX）',
    matrixDefs.length === 1 && matrixDefs[0] === 'src/host/task.js', matrixDefs.join(',') || '无定义')

  // ── ② 四处同源总断言：host 实算矩阵 = 客户端矩阵 = 路由白名单 = 工具 action ──
  // host 真源实算（不经任何副本）：trigger 展开成 from 相位集合，'*' 对六相位全生效。
  const hostSets = new Map(MANUAL.map((action) => [action, new Set()]))
  for (const row of taskManager.TASK_TRANSITIONS) {
    if (!hostSets.has(row.trigger)) continue
    for (const from of (row.from === '*' ? PHASES : [row.from])) hostSets.get(row.trigger).add(from)
  }
  // 客户端矩阵抽取（Task 9.5 Nit-4）：正则锁的是**源码形状**（单行对象字面量 + 单行
  // from 数组）——把它挪成多行、加注释或换键序都会误红。等价重构时同步更新本正则，
  // 不得删断言了事（A-7 同款纪律）。行数断言（clientRows.length === 5，见下方判据）
  // 防同 action 重复行：Map 按 action 键后者遮盖前者，只比集合相等照不过重复行漂移。
  const clientRows = [...canvas.matchAll(/\{\s*action: '(\w+)',\s*from: \[([^\]]*)\],?\s*\}/g)]
  const clientSets = new Map(clientRows
    .map((m) => {
      const froms = m[2].split(',').map((s) => s.trim().replace(/'/g, '')).filter((s) => s !== '')
      // 'from[0] === "*"' 行（clear）对六相位全生效——与 render-task 段同口径展开。
      return [m[1], new Set(froms[0] === '*' ? PHASES : froms)]
    }))
  const sameSet = (a, b) => Boolean(a) && Boolean(b) && a.size === b.size && [...a].every((p) => b.has(p))
  const clientDrift = MANUAL.filter((action) => !sameSet(clientSets.get(action), hostSets.get(action)))
  check(section, '客户端矩阵 = host TASK_TRANSITIONS 实算（五动作逐集合，徽章菜单同源）',
    clientDrift.length === 0 && clientSets.size === 5 && clientRows.length === clientSets.size,
    clientDrift.length ? '漂移: ' + clientDrift.join(',') : MANUAL.map((a) => a + '[' + [...hostSets.get(a)].join(',') + ']').join(' '))
  const routeSame = JSON.stringify([...taskRouteMod.TASK_ACTIONS]) === JSON.stringify(MANUAL)
  const toolSame = flowToolsSrc.includes("import { TASK_ACTIONS } from './routes/task.js'")
    && /enum: TASK_ACTIONS/.test(flowToolsSrc)
  check(section, '路由白名单 = 工具 action enum = 五值（flow_task 引用同一常量，无内联第二份）',
    routeSame && toolSame,
    `路由=${JSON.stringify([...taskRouteMod.TASK_ACTIONS])} 工具同常量=${toolSame}`)

  // ── ③ 行为锚：canTransition（状态机唯一合法性入口）与矩阵实算逐格一致（30 格） ──
  const ACTION_TO = { pause: 'paused', resume: 'active', block: 'blocked', complete: 'complete', clear: 'disarmed' }
  const behaviorDrift = []
  // 格数见证（Task 9.5 Low-1）：原判据只有 behaviorDrift.length === 0——把整段双循环
  // 注掉仍 340/0 全绿（空数组天然「无漂移」），标签却写「30 格全对齐」，是装饰断言的
  // 典型形态。循环内累加 cells，判据追加 cells === PHASES.length * MANUAL.length
  // （当前 6×5=30），把「30 格」变成可执行口径：循环少跑一圈即红。
  let cells = 0
  for (const phase of PHASES) {
    for (const action of MANUAL) {
      cells += 1
      const expected = hostSets.get(action).has(phase)
      const actual = taskManager.canTransition(phase, ACTION_TO[action], action)
      if (expected !== actual) behaviorDrift.push(`${phase}->${action} 实算=${expected} 实际=${actual}`)
    }
  }
  check(section, 'canTransition 逐格 = 矩阵实算（30 格全对齐，状态机不持内联判断）',
    behaviorDrift.length === 0 && cells === PHASES.length * MANUAL.length,
    behaviorDrift.join(' | ') || `${cells}/${PHASES.length * MANUAL.length} 格一致`)

  // ── ④ 行为锚：revision 严格 +1（受理）／被拒不动盘（相位、CAS、无因阻塞） ──
  const mgr = newMgr()
  const rev0 = mgr.get('s-tl')?.revision ?? -1
  const seq = [
    await mgr.create('s-tl', { objective: '跨段一致性' }),
    await mgr.publish('s-tl', { objective: '跨段一致性' }),  // 0 → 1
    await mgr.pause('s-tl'),                                // 1 → 2
    await mgr.resume('s-tl'),                               // 2 → 3
    await mgr.block('s-tl', { kind: 'user-stop', detail: '排障锚点' }), // 3 → 4
    await mgr.clear('s-tl'),                                // 4 → 5
    await mgr.publish('s-tl', { objective: '跨段一致性·续' }), // 5 → 6
  ]
  const rejectPhase = await mgr.pause('s-tl', 0)      // active 上 pause 合法但 CAS 必失（双重拒绝）
  const rejectNoReason = await mgr.block('s-tl', { kind: 'user-stop', detail: '' }) // 无因阻塞 → 拒
  await mgr.clear('s-tl')                              // 6 → 7
  const rejectTerminal = await mgr.pause('s-tl')       // disarmed 上 pause → PHASE_CONFLICT
  const accepted = seq.filter((r) => r.ok === true).map((r) => r.task?.revision)
  // 受理序列 7 步：create=0 / publish=1 / pause=2 / resume=3 / block=4 / clear=5 / 再 publish=6。
  const monotonic = rev0 === -1
    && accepted.length === 7
    && accepted.every((rev, i) => i === 0 || rev === accepted[i - 1] + 1)
    && accepted[0] === 0 && accepted[6] === 6
  const rejectsStable = rejectPhase.ok === false && rejectNoReason.ok === false && rejectTerminal.ok === false
    && [rejectPhase, rejectNoReason, rejectTerminal].every((r) => r.revision === undefined || r.revision === 6)
    && mgr.get('s-tl').revision === 7
    && mgr.get('s-tl').phase === 'disarmed'
  check(section, 'revision 单调：受理严格 +1（create/publish/pause/resume/block/clear/publish = 0..6）',
    monotonic, accepted.join(',') || '(无受理)')
  check(section, 'revision 稳定性：被拒（相位/CAS/无因）不动盘、不回退',
    rejectsStable,
    `cas=${rejectPhase.error} noReason=${rejectNoReason.error} terminal=${rejectTerminal.error} 当前 revision=${mgr.get('s-tl').revision}`)

  // ── ⑤ history 窗口 20 + 导入侧同界：滑窗口数与 block 钳制都引用单一真源 ──
  const mgr2 = newMgr()
  await mgr2.create('s-tl2', { objective: '滑窗' })
  await mgr2.publish('s-tl2', { objective: '滑窗' })
  for (let i = 0; i < 24; i += 1) await mgr2.settleRound('s-tl2', { outcome: 'skipped' })
  const hist = mgr2.get('s-tl2').history
  const windowMatches = taskManager.HISTORY_WINDOW === 20
  // 导入滑窗（Task 9.5 WARN-1 + Nit-5）：data.js 原持 `.slice(-20)` 字面量，本段用
  // 全文第一处 `/\.slice\(-(\d+)\)/` 数字匹配见证——若将来在 normalizeTaskSnapshot
  // 之前新增一处巧合的 `.slice(-20)`，第一处抽取值会把漂移的真值盖住（假绿）。现
  // data.js 改为回引 HISTORY_WINDOW（与 task.js:158-159 写路径、store.js 持久化的
  // 同一条 history 同界），数字字面量与「挑错处」问题一并消解；见证同步改判**引用
  // 形状且限定在导入 history 规范化函数体内**——函数体收口用 marker + 其後首个
  // 行首 `}`（normalizeTaskSnapshot 内无行首右花括号，收口即函数尾）。函数被等价
  // 重构（改名/拆出）时本断言会误红——重构时同步更新 marker，勿删断言了事（A-7 同款）。
  const snapAt = dataSrc.indexOf('function normalizeTaskSnapshot(')
  const snapEnd = snapAt < 0 ? -1 : dataSrc.indexOf('\n}', snapAt)
  const dataWindowRef = snapAt >= 0 && snapEnd > snapAt
    && dataSrc.slice(snapAt, snapEnd).includes('.slice(-HISTORY_WINDOW)')
  const dataSameWindow = dataWindowRef
  const clampsSame = dataSrc.includes('kind: raw.blocked.kind.trim().slice(0, BLOCK_KIND_MAX)')
    && dataSrc.includes('detail: raw.blocked.detail.trim().slice(0, BLOCK_DETAIL_MAX)')
    && taskManager.BLOCK_KIND_MAX === 64 && taskManager.BLOCK_DETAIL_MAX === 500
  check(section, 'history 滑窗口 20：25 次 mutate 后恰留 20 条（最旧出窗，revision 6..25）',
    windowMatches && hist.length === 20 && hist[0].revision === 6 && hist[hist.length - 1].revision === 25,
    ` HISTORY_WINDOW=${taskManager.HISTORY_WINDOW} 实留=${hist.length} 首条 revision=${hist[0]?.revision} 末条=${hist[hist.length - 1]?.revision}`)
  check(section, '导入侧同界：data.js 回引 HISTORY_WINDOW（函数体内 slice(-HISTORY_WINDOW)）、block 钳制引用 BLOCK_KIND_MAX/BLOCK_DETAIL_MAX',
    dataSameWindow && clampsSame,
    `导入滑窗引用=${dataWindowRef} 钳制同源=${clampsSame}`)

  // ── ⑥ stores 合一：state.tasks 提及点只剩三方（owner TaskManager / 持久化 store.js /
  // 导入 data.js） ──
  // Task 9.5 Nit-3：原标签「写点」不实——本断言是 includes('state.tasks') 子串**提及**
  // 扫描，注释里提一句也算数。扫描形状有意不改：真正的写点判定要解析赋值/AST 形状，
  // brittle 且会把合法读（get/filter）误判。本断言的诚实口径是**粗粒度漂移警报**：
  // 第四方文件开始碰 state.tasks 即红（哪怕只是注释提及），配 case9 真 Store 轨 +
  // 架构评审担「无第二写入方」的证明，不假装一条 includes 能证明写归属。
  const walkJs = (dir) => readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? walkJs(join(dir, entry.name)) : [join(dir, entry.name)]))
    .filter((file) => file.endsWith('.js'))
  const touching = walkJs(join(root, 'src', 'host'))
    .filter((file) => readFileSync(file, 'utf8').includes('state.tasks'))
    .map((file) => file.slice(root.length + 1).replace(/\\/g, '/'))
  check(section, 'state.tasks 提及点三方且仅三方（TaskManager 唯一 owner 候选；第四方触碰即红）',
    touching.length === 3 && touching.includes('src/host/task.js')
      && touching.includes('src/host/store.js') && touching.includes('src/host/routes/data.js'),
    touching.sort().join(','))

  // ── ⑦ phase 渲染映射 + 工具字段跨段一致：相位键 = host 六相位 + none；六摘录字段 ∈ 真源视图与 taskStore ──
  const toneBlock = (() => {
    const at = canvas.indexOf('const TASK_PHASE_TONE = {')
    if (at < 0) return ''
    const end = canvas.indexOf('}', at)
    return at >= 0 && end > at ? canvas.slice(at, end) : ''
  })()
  const toneKeys = [...toneBlock.matchAll(/^\s+([a-z]+):/gm)].map((m) => m[1])
  const phaseKeysSame = toneKeys.length === 7
    && JSON.stringify([...toneKeys].sort()) === JSON.stringify([...PHASES, 'none'].sort())
  const liveView = mgr.get('s-tl')
  const EXCERPT = ['phase', 'revision', 'roundsStarted', 'maxRounds', 'blocked', 'objective']
  const fieldsInView = EXCERPT.every((field) => field in liveView)
  // Low-2 重写（Task 9.5）：原文 `EXCERPT.every((field) => apiShard.includes(field + ':'))`
  // 是子串存在性——03-api.js 注释里写一个 'phase:' 也算过，对本分支零贡献（评审实测
  // M19：把该式改 true 仍全绿）。改为行为口径：从拼接产物抽真函数 taskViewToState
  // 实跑（复用 runtime-smoke 的 extractDecl），把上一段取到的 host 真源 TaskView
  // （mgr.get('s-tl')）喂进去，断言六键全部落进 state 且逐字回显视图值（删任一映射行
  // →缺键/值不符即红）；另抽 TASK_VIEW_FIELDS 键表，断言六摘录字段都在去抖键表内
  // （漏进键表→轮询去抖漏刷新，也是真缺陷）。抽取/装配失败不跳过、直接红。
  let mapTaskView = null
  let viewFieldsTable = null
  let mapError = ''
  try {
    const parts = [
      extractDecl(clientProduct, 'function emptyTaskState('),
      extractDecl(clientProduct, 'function taskViewToState('),
    ]
    mapTaskView = new Function(parts.join(String.fromCharCode(10)) + String.fromCharCode(10) + 'return taskViewToState')()
    viewFieldsTable = new Function(extractDecl(clientProduct, 'const TASK_VIEW_FIELDS =') + '; return TASK_VIEW_FIELDS')()
  } catch (problem) {
    mapError = String(problem?.message ?? problem)
  }
  const mappedState = mapTaskView ? mapTaskView(liveView, {}) : null
  const fieldsInStore = mapTaskView !== null && Array.isArray(viewFieldsTable) && mappedState !== null
    && EXCERPT.every((field) => viewFieldsTable.includes(field))
    && EXCERPT.every((field) => field in mappedState)
    && EXCERPT.every((field) => JSON.stringify(mappedState[field] ?? null) === JSON.stringify(liveView[field] ?? null))
  check(section, 'phase 渲染键 = host TASK_PHASES + none（TASK_PHASE_TONE 七键同源）',
    phaseKeysSame, toneKeys.join(',') || 'TASK_PHASE_TONE 未找到')
  check(section, 'flow_status 六摘录字段 ∈ 真源 TaskView 且 taskViewToState 真映射落进 taskStore 键态（工具面与存储不漂移）',
    fieldsInView && fieldsInStore,
    `视图内=${fieldsInView} 映射实跑=${mapTaskView !== null} 键表=${viewFieldsTable ? viewFieldsTable.length + ' 项' : '抽取失败'} ${mapError}`)
}

// ── 20. 门禁元断言（防整节被静默吞掉/漏执行）──
{
  const section = 'meta-guard'
  const REQUIRED_SECTIONS = ['shards-gate', 'routing', 'anchor', 'edge-interact', 'layout', 'merge-lane', 'log-gov', 'loop-guard', 'storm-guard', 'render-setstate-guard', 'client-task-merge', 'render-task', 'runtime-smoke', 'tool-task', 'task-lifecycle']
  const seen = new Set(results.map((r) => r.section))
  const missing = REQUIRED_SECTIONS.filter((name) => !seen.has(name))
  check(section, '必需 section 全部执行（routing 曾被吞进 4.6KB 注释静默失效）', missing.length === 0, missing.length ? '缺失: ' + missing.join(',') : '')
  const NL_CHAR = String.fromCharCode(10)
  const longLines = readFileSync(join(root, 'scripts', 'selfcheck.mjs'), 'utf8')
    .split(NL_CHAR)
    .map((l, i) => [i + 1, l])
    .filter(([, l]) => l.trim().startsWith('//') && l.length > 2000)
  check(section, '无超长注释行（>2000 字符，节被吞的特征）', longLines.length === 0, longLines.length + ' 行')
}

// ── 21. DICT 完整性（H4 缺键致 UI 显示 undefined 的防复归）──
{
  const section = 'i18n-guard'
  const dictSrc = readFileSync(join(root, 'src', 'client', '02-dict.js'), 'utf8')
  const zhBlock = dictSrc.slice(dictSrc.indexOf('zh: {'), dictSrc.indexOf('en: {'))
  const enBlock = dictSrc.slice(dictSrc.indexOf('en: {'))
  const zhKeys = new Set([...zhBlock.matchAll(/^\s+([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]))
  const enKeys = new Set([...enBlock.matchAll(/^\s+([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]))
  // 收集全部 shard 的 t.* 引用（排除动态 layout_* 与 DICT 自身定义文件）
  const shards = ['03-api', '05-engine', '06-shell', '07-panels', '08-canvas', '09-entry']
    .map((f) => readFileSync(join(root, 'src', 'client', f + '.js'), 'utf8')).join(String.fromCharCode(10))
  const refs = [...shards.matchAll(/t\.([A-Za-z][A-Za-z0-9]*)/g)].map((m) => m[1])
  const missingZh = [...new Set(refs)].filter((k) => !zhKeys.has(k) && !k.startsWith('layout_'))
  check(section, 'DICT.zh 覆盖全部 t.* 引用', missingZh.length === 0, missingZh.length ? '缺: ' + missingZh.join(',') : refs.length + ' refs')
  // 双语对称
  const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k))
  check(section, 'DICT 双语 key 对称', onlyZh.length === 0, onlyZh.length ? '仅 zh: ' + onlyZh.join(',') : zhKeys.size + ' keys')
}

// ── 22. 拆分专项 step3 语义守护（nodeStatusOf/edgeStateOf 行为锚点）──
{
  const section = 'split-geo'
  const engine = readFileSync(join(root, 'src', 'client', '05-engine.js'), 'utf8')
  check(section, 'nodeStatusOf 三段回退链在引擎', engine.includes('function nodeStatusOf(nodeStatusMap, run, id)') && engine.includes("run?.nodes?.[id]?.status"))
  check(section, 'edgeStateOf 在引擎且内部复用 nodeStatusOf', engine.includes('function edgeStateOf(nodeStatusMap, run, edge)') && engine.includes('nodeStatusOf(nodeStatusMap, run, edge.from)'))
  const canvas = readFileSync(join(root, 'src', 'client', '08-canvas.js'), 'utf8')
  check(section, 'CanvasTab 侧只剩薄包装（无内联状态机）', canvas.includes('const statusOf = (id) => nodeStatusOf(nodeStatusMap, run, id)') && canvas.includes('const edgeState = (edge) => edgeStateOf(nodeStatusMap, run, edge)'))
  check(section, 'CanvasTab 无残留内联 ?? run.nodes 三段链', !/const statusOf = \(id\) => nodeStatusMap\[id\]/.test(canvas))
}

// ── 23. 作用域守护（真机 topLevelNodes is not defined 事故的防线）──
// 背景：拆分 step2 脚本把新函数插在 function 声明行之后，导致 laneRankOf/childrenByParentOf
// 变空壳、后续 13 个函数全被嵌进嵌套作用域。node --check 合法（括号平衡）故全绿，
// 真机调用即 ReferenceError。静态语法抓不到作用域错误——用花括号深度审计显式守护。
{
  const section = 'scope-guard'
  const SPLIT_FNS = ['clampZoom', 'computeContentBounds', 'laneRankOf', 'topLevelNodes', 'childrenByParentOf', 'nodeStatusOf', 'edgeStateOf', 'routeKeyOf', 'cachedEdgePath', 'measureEdgeMids', 'mergeEdgeMids', 'thumbLayout', 'thumbSpanStyle']
  // Task 6.5 门禁补丁：第二名单 = Task 6 新增的 03-api 顶层声明。03-api 分片在
  // factory 内多一层包装，与 createStore/useStoreValue/applyFrame/pushLog 同在
  // depth 2（Task 6 报告 §2.4 作用域自查实测口径）。taskHub/runStreamHub 是
  // const 对象声明而非 function 声明，匹配口径对第二名单同时认两种声明行。
  // Task 7.5 补：08-canvas 的 Task 7 渲染声明（taskPhaseMeta / taskActionsFor /
  // runTaskAction / submitTaskBlock / taskBlockKindLabel / TASK_ACTION_MATRIX /
  // TASK_PHASE_TONE / TASK_PHASE_LABEL_KEY / TASK_ACTION_LABEL_KEY）同在 depth 2
  // （Task 7 渲染代码位于 CanvasTab 组件体内，实测深度 2），并入同一名单同口径守护——
  // 拆分脚本把任一声明包进块语句（step2 事故形态）即 depth 3，本条转红。
  const TASK6_FNS = ['emptyTaskState', 'taskViewToState', 'taskViewKey', 'mergeTaskView', 'loadTask', 'taskHub', 'useTask', 'runStreamHub', 'useRunStream',
    'TASK_PHASE_TONE', 'TASK_PHASE_LABEL_KEY', 'taskPhaseMeta', 'TASK_ACTION_MATRIX', 'TASK_ACTION_LABEL_KEY', 'taskActionsFor', 'taskBlockKindLabel', 'runTaskAction', 'submitTaskBlock']
  const built = readFileSync(join(root, 'src', 'client.js'), 'utf8')
  const lines = built.split(String.fromCharCode(10))
  let depth = 0
  const depths = {}
  for (const line of lines) {
    for (const name of SPLIT_FNS) {
      if (!(name in depths) && line.includes("function " + name + "(")) depths[name] = depth
    }
    for (const name of TASK6_FNS) {
      if (!(name in depths) && (line.includes("function " + name + "(") || line.includes("const " + name + " = "))) depths[name] = depth
    }
    for (const ch of line) {
      if (ch === "{") depth += 1
      else if (ch === "}") depth -= 1
    }
  }
  const missing = SPLIT_FNS.filter((name) => !(name in depths))
  const uniq = [...new Set(SPLIT_FNS.map((name) => depths[name]).filter((d) => d !== undefined))]
  const task6Missing = TASK6_FNS.filter((name) => !(name in depths))
  const task6Uniq = [...new Set(TASK6_FNS.map((name) => depths[name]).filter((d) => d !== undefined))]
  check(section, '拆分函数全部存在', missing.length === 0, missing.length ? '缺: ' + missing.join(',') : SPLIT_FNS.length + ' 个')
  check(section, '拆分函数全部同层（无嵌套错位）', uniq.length === 1 && uniq[0] === 1, '深度集合 [' + uniq.join(',') + ']（期望 [1]）')
  // 第二名单：存在性 + 同层。深度必须全等于 2——等于 1 说明分片被提到
  // 工厂外层（边界表漂移），三层说明整段被包进块语句（嵌套声明事故类）
  check(section, 'Task 6+7 顶层声明全部存在（03-api 9 项 + 08-canvas 9 项）', task6Missing.length === 0,
    task6Missing.length ? '缺: ' + task6Missing.join(',') : TASK6_FNS.length + ' 个')
  check(section, 'Task 6+7 顶层声明全部同层（depth 2，不得 depth 1 也不得三层）',
    task6Uniq.length === 1 && task6Uniq[0] === 2, '深度集合 [' + task6Uniq.join(',') + ']（期望 [2]）')
  // 空壳防护：function 声明行的下一行不能紧接另一个 function 声明（step2 事故特征）
  const src = readFileSync(join(root, 'src', 'client', '05-engine.js'), 'utf8').split(String.fromCharCode(10))
  const hollow = src.filter((l, i) => /^\s+function \w+\(.*\) \{\s*$/.test(l) && /^\s+function \w+\(/.test(src[i + 1] ?? ""))
  check(section, '无空壳 function 声明（声明行紧邻下一声明）', hollow.length === 0, hollow.length + ' 处')
}

// ── 23b. hook 顺序守护（真机 React #310：hook 落在 if (!current) 早退之后 → 渲染间 hook 数变化）──
{
  const section = "hook-order-guard"
  const canvasLines = readFileSync(join(root, "src", "client", "08-canvas.js"), "utf8").split(String.fromCharCode(10))
  const fnStart = canvasLines.findIndex((l) => l.includes("function CanvasTab("))
  if (fnStart < 0) {
    check(section, "CanvasTab 函数存在", false, "未找到 function CanvasTab(")
  } else {
    const earlyIdx = canvasLines.findIndex((l, i) => i > fnStart && l.trim() === "if (!current) {")
    const hookRe = /use(State|Ref|Effect|Memo|Callback|SyncExternalStore|Reducer)\(/
    const hookLines = []
    for (let i = fnStart; i < canvasLines.length; i += 1) {
      if (hookRe.test(canvasLines[i])) hookLines.push(i)
    }
    check(section, "CanvasTab 存在早退点", earlyIdx >= 0, "未找到 if (!current) {")
    const after = hookLines.filter((n) => n > earlyIdx)
    const lastHook = hookLines.length ? hookLines[hookLines.length - 1] + 1 : 0
    check(section, "无 hook 落在早退点之后（React #310 防线）", after.length === 0, after.length ? "hook 行: " + after.map((n) => n + 1).join(",") : "末 hook 行 " + lastHook + " < 早退 " + (earlyIdx + 1))
  }
}

// ── 汇总 ──
const bySection = new Map()
for (const r of results) {
  if (!bySection.has(r.section)) bySection.set(r.section, { pass: 0, fail: 0 })
  const bucket = bySection.get(r.section)
  if (r.ok) bucket.pass += 1; else bucket.fail += 1
}
console.log('')
for (const [name, bucket] of bySection) {
  const mark = bucket.fail === 0 ? 'OK  ' : 'FAIL'
  console.log(`  ${mark}  ${name.padEnd(12)} ${bucket.pass}/${bucket.pass + bucket.fail}`)
}
console.log('')
console.log(`${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
