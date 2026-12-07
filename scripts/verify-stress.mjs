// G7 压力基准（持久）：40 节点 / 70 边 / 4 泳道高渲染压力场景。
// 断言：① 全部边路由无穿模（采样）② 布局无节点重叠（矩形相交，允许泳道带内正常间隙）
// ③ 路由总耗时 < 1200ms（单次 Promise 同步测）④ edgePath 可提取（引擎签名未漂移）。
// 由 selfcheck 的 stress 段 spawnSync 调用；退出码 0 = 通过。
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/client/05-engine.js', import.meta.url), 'utf8').split('\n')

// ── 提取布局 + 路由引擎（edgePath + 网格 + 布局族）──
const gridStart = src.findIndex((l) => l.includes('const keyOf = (p) =>'))
const epStart = src.findIndex((l) => l.includes('function edgePath'))
if (gridStart < 0 || epStart < 0) { console.error('路由引擎提取失败'); process.exit(1) }
// edgePath 闭合（花括号配平）
let depth = 0
let epEnd = -1
for (let i = epStart; i < src.length; i += 1) {
  for (const ch of src[i]) {
    if (ch === '{') depth += 1
    else if (ch === '}') { depth -= 1; if (depth === 0 && i > epStart) { epEnd = i; break } }
  }
  if (epEnd >= 0) break
}
const engineCode = src.slice(gridStart, epEnd + 1).join('\n')

// 布局族：layoutWorkflow ~ resolveOverlaps 闭合
const layStart = src.findIndex((l) => l.includes('function layoutWorkflow'))
const layEnd = src.findIndex((l) => l.includes('function orderByLayer'))
if (layStart < 0 || layEnd < 0) { console.error('布局引擎提取失败'); process.exit(1) }
const layoutCode = src.slice(layStart, layEnd).join('\n')

const EDGE_SIDES = ['top', 'top-right', 'right', 'bottom-right', 'bottom', 'bottom-left', 'left', 'top-left']
const REACH = { top: 90, 'top-right': 64, right: 90, 'bottom-right': 64, bottom: 90, 'bottom-left': 64, left: 90, 'top-left': 64 }

const harness = new Function('EDGE_SIDES', 'REACH', `
  ${engineCode}
  ${layoutCode}
  return { edgePath, layoutWorkflow, autoLayout }
`)
const engine = harness(EDGE_SIDES, REACH)
if (typeof engine.edgePath !== 'function' || typeof engine.layoutWorkflow !== 'function') {
  console.error('引擎提取失败：edgePath/layoutWorkflow 不可用')
  process.exit(1)
}
// 布局族引用 NODE_WIDTH/NODE_HEIGHT（engine 顶层常量，提取范围外）——补注入
const engineFull = new Function('EDGE_SIDES', 'REACH', 'NODE_WIDTH', 'NODE_HEIGHT', `
  ${engineCode}
  ${layoutCode}
  return { edgePath, layoutWorkflow, autoLayout }
`)
const engine2 = engineFull(EDGE_SIDES, REACH, 220, 96)
Object.assign(engine, engine2)

// ── 构建 4 泳道 × 10 节点 = 40 节点、~70 边的工作流 ──
const LANES = 4
const PER_LANE = 10
const nodes = []
const edges = []
let nid = 0
for (let lane = 0; lane < LANES; lane += 1) {
  const laneStart = nid
  for (let i = 0; i < PER_LANE; i += 1) {
    nodes.push({
      id: `n${nid}`,
      kind: i % 3 === 0 ? 'agent.task' : i % 3 === 1 ? 'tool.call' : 'phase',
      title: `L${lane}-${i}`,
      pos: { x: 100 + (i % 5) * 260, y: 80 + lane * 420 + Math.floor(i / 5) * 160 },
      lane: String(lane),
      params: {},
    })
    nid += 1
  }
  // 泳道内链 + 跨层横线（制造穿模需求）
  for (let i = 1; i < PER_LANE; i += 1) {
    edges.push({ id: `e_${lane}_${i}`, from: `n${laneStart + i - 1}`, to: `n${laneStart + i}`, fromSide: 'right', toSide: 'left' })
  }
  for (let i = 0; i < 3; i += 1) {
    edges.push({ id: `e_${lane}_x${i}`, from: `n${laneStart + i * 2}`, to: `n${laneStart + 9 - i * 2}`, fromSide: 'bottom', toSide: 'top' })
  }
  // 跨泳道边（串行衔接）
  if (lane > 0) {
    const prevExit = (lane - 1) * PER_LANE + PER_LANE - 1
    edges.push({ id: `e_link${lane}`, from: `n${prevExit}`, to: `n${lane * PER_LANE}`, fromSide: 'right', toSide: 'left' })
  }
}
const workflow = { id: 'wf_stress', layout: 'chain', nodes, edges, turn: 1 }

// ── ① 布局（autoLayout 内部即 reAnchorEdges + resolveOverlaps）──
const t0 = performance.now()
let laid
try {
  laid = engine.autoLayout(workflow)
} catch (error) {
  console.error('布局引擎在压力场景抛错:', error.message)
  process.exit(1)
}
const layoutMs = performance.now() - t0
if (!laid || !Array.isArray(laid.nodes)) { console.error('布局产物异常'); process.exit(1) }

// ── ② 节点重叠检测（同矩形相交 = 压盖）──
const rects = laid.nodes.map((n) => ({ id: n.id, x: n.pos.x, y: n.pos.y, w: 220, h: 96 }))
let overlaps = 0
for (let i = 0; i < rects.length; i += 1) {
  for (let j = i + 1; j < rects.length; j += 1) {
    const a = rects[i]; const b = rects[j]
    if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) overlaps += 1
  }
}

// ── ③ 全边路由耗时 + 穿模检测 ──
const NODE_W = 220; const NODE_H = 96
const gridFactory = new Function(engineCode + '\nreturn createSpatialGrid')
const createSpatialGrid = gridFactory()
const grid = createSpatialGrid(320)
const byId = new Map(laid.nodes.map((n) => [n.id, n]))
for (const r of laid.nodes) grid.insert({ x: r.pos.x, y: r.pos.y, w: NODE_W, h: NODE_H }, { id: r.id, rect: { x: r.pos.x, y: r.pos.y, w: NODE_W, h: NODE_H } })

const t1 = performance.now()
let crossings = 0
let routed = 0
for (const edge of laid.edges) {
  const f = byId.get(edge.from); const t = byId.get(edge.to)
  if (!f || !t) continue
  const d = engine.edgePath(
    { x: f.pos.x, y: f.pos.y, w: NODE_W, h: NODE_H },
    { x: t.pos.x, y: t.pos.y, w: NODE_W, h: NODE_H },
    { ...edge, id: edge.id },
    grid,
  )
  routed += 1
  if (!d || !d.startsWith('M')) { crossings += 1; continue }
  // 采样：M/C/L 命令坐标点落进任一非端点节点矩形 = 穿模
  const nums = (d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
  for (let k = 0; k + 1 < nums.length; k += 2) {
    const px = nums[k]; const py = nums[k + 1]
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue
    for (const r of laid.nodes) {
      if (r.id === edge.from || r.id === edge.to) continue
      if (px > r.pos.x + 4 && px < r.pos.x + NODE_W - 4 && py > r.pos.y + 4 && py < r.pos.y + NODE_H - 4) {
        crossings += 1
        break
      }
    }
  }
}
const routeMs = performance.now() - t1

// ── 报告与判定 ──
const budgetMs = 1200
console.log(`stress: ${laid.nodes.length} 节点 / ${routed} 边已路由 / 布局 ${layoutMs.toFixed(0)}ms / 路由 ${routeMs.toFixed(0)}ms`)
console.log(`stress: 节点重叠 ${overlaps} 处 / 穿模 ${crossings} 处`)
const ok = overlaps === 0 && crossings === 0 && (layoutMs + routeMs) < budgetMs
console.log(ok ? 'stress PASS' : `stress FAIL（预算 ${budgetMs}ms）`)
process.exit(ok ? 0 : 1)