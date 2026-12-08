/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

// 任务管理重构 Task 2：v1→v2 的唯一变更是新增 tasks 数组（Task 1 的 TaskManager
// 持久化真源，每会话一条）。迁移只做「补齐+过滤」，旧 8 键业务数据一律原样保留。
export const SCHEMA_VERSION = 2

export const DEFAULT_PREFS = Object.freeze({
  mode: 'index',
  promptBudget: 12000,
  lockoutGuard: true,
  maxParallel: 3,
  nodeTimeoutMs: 600000,
  appendOutputToChat: false,

  planTimeoutMs: 120000,

  // 任务管理（Task 2）：单任务最大轮次上限（task.js 的 maxRounds 缺省值；
  // design §11 关键决策：默认 50，合法区间 [1, 500]）
  taskMaxRounds: 50,

  highContrast: false,

  canvasZoom: 1,

  showDevPanels: false,
})

// M11：数值钳制单一真源——index.js normalizeConfig 与 routes/data.js PUT /prefs
// 此前各有一份 max/min/floor 复制，范围漂移即双口径。
const PREF_RANGES = Object.freeze({
  promptBudget: [1000, 200000],
  maxParallel: [1, 8],
  nodeTimeoutMs: [1000, 3600000],
  planTimeoutMs: [5000, 3600000],
  taskMaxRounds: [1, 500],
})

export function clampPref(key, raw, fallback) {
  const range = PREF_RANGES[key]
  const value = Number(raw)
  if (!Number.isFinite(value)) return fallback
  return Math.max(range[0], Math.min(range[1], Math.floor(value)))
}
export function resolveDataDir(env = process.env) {
  const base = env.DSH_PROFILE_DIR || env.DSH_HOME || join(homedir(), '.dsh')
  return join(base, 'agent-flow')
}

function emptyState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    profiles: [],
    workflows: [],
    groups: [],

    // 任务管理重构 Task 2：TaskManager 的持久化真源（store.state.tasks，每会话
    // 一条）。空态与旧 state.json 迁移都从这里初始化；load 时除 ENOENT 外均不触碰。
    tasks: [],

    experiences: [],
    prefs: { ...DEFAULT_PREFS },

    prefsLocked: false,
    updatedAt: null,
  }
}

function strList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function migrate(raw) {
  const state = emptyState()
  const notes = []
  if (raw === null || typeof raw !== 'object') {
    notes.push('state file did not contain an object; started from an empty state')
    return { state, notes }
  }
  const version = Number(raw.schemaVersion)
  if (Number.isFinite(version) && version > SCHEMA_VERSION) {
    notes.push(`state schemaVersion ${version} is newer than supported ${SCHEMA_VERSION}; read what is understood`)
  } else if (Number.isFinite(version) && version < SCHEMA_VERSION) {
    notes.push(`state schemaVersion ${version} migrated to ${SCHEMA_VERSION}`)
  }
  if (Array.isArray(raw.profiles)) {
    state.profiles = raw.profiles.filter((p) => p !== null && typeof p === 'object' && typeof p.id === 'string')
  }
  if (Array.isArray(raw.experiences)) {
    state.experiences = raw.experiences.filter((e) => e !== null && typeof e === 'object' && typeof e.id === 'string')
  }
  if (Array.isArray(raw.workflows)) {
    state.workflows = raw.workflows.filter((w) => w !== null && typeof w === 'object' && typeof w.id === 'string')
  }
  if (Array.isArray(raw.groups)) {
    state.groups = raw.groups.filter((g) => g !== null && typeof g === 'object' && typeof g.id === 'string')
  }
  // v2 迁移：旧 state.json 无 tasks 字段 → 保持 emptyState 的 [] 补齐；
  // 已有 tasks（v2 自己写的盘）→ 过滤保留健全条目。过滤口径与 task.js 的
  // findTask（按 sessionId 定位）对齐：缺 id/sessionId 的条目取不出也写不回，
  // 属于坏数据，丢弃比留着一个永远匹配不上的幽灵任务安全。
  if (Array.isArray(raw.tasks)) {
    state.tasks = raw.tasks.filter((t) => t !== null && typeof t === 'object' && typeof t.id === 'string' && typeof t.sessionId === 'string')
  }
  if (raw.prefs !== null && typeof raw.prefs === 'object') {
    for (const [key, fallback] of Object.entries(DEFAULT_PREFS)) {
      const value = raw.prefs[key]
      state.prefs[key] = typeof value === typeof fallback ? value : fallback
    }
  }
  state.prefsLocked = raw.prefsLocked === true
  state.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null
  return { state, notes }
}

export class Store {

  constructor(options = {}) {
    this.dir = options.dir || resolveDataDir()
    this.file = join(this.dir, 'state.json')
    this.state = emptyState()

    this.loadError = null

    this.lastWriteError = null

    this.loadNotes = []
    this.loaded = false

    this._queue = Promise.resolve()
    // 写盘防抖（性能审计 P-B）：执行期 flow_progress 每步上报都会 mutate，
    // 逐次全量写盘是执行期 I/O 写放大的直接来源。300ms 窗口内的多次 mutate
    // 合并为一次落盘；原子写保证窗口内崩溃也不会损坏已有文件。
    this._flushTimer = null
    this._exitHookInstalled = false
    // 就绪门（批次 6）：apply() 里 store.load() 不 await，而路由是并行挂载的，
    // 首个请求可能读到还没加载完的 state。让路由显式等待这个 promise。
    this._readyDeferred = null
    this._resolveReady = null


    this.catalogCache = null
  }

  async load() {
    try {
      const text = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(text)
      const { state, notes } = migrate(parsed)
      this.state = state
      this.loadNotes = notes
      this.loadError = null
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined
      if (code === 'ENOENT') {
        this.loadError = null
        this.loadNotes = ['no state file yet; started from an empty state']
      } else {
        this.loadError = error instanceof Error ? error.message : String(error)
      }
    }
    this.loaded = true
    if (this._resolveReady) {
      this._resolveReady(true)
      this._resolveReady = null
    }
    return this.state
  }

  flush() {
    // 显式落盘：立即语义；若有挂起的防抖写，先清定时器避免重复。
    if (this._flushTimer) {
      clearTimeout(this._flushTimer)
      this._flushTimer = null
    }
    // 紧凑序列化：pretty-print 的缩进让每次写盘体积与耗时 +~30%（state 是机器态，
    // 人读性由 /diagnostics 端点与本文件头注释承担）。
    // R6 审计修正：sessionBusy 是瞬态运行时数据（agent/status 高频写入、重启即失效），
    // 此前被整体序列化进 state.json 且 migrate 不还原——持久化前剔除。
    const { sessionBusy, ...persistState } = this.state
    const payload = JSON.stringify(persistState)
    const dir = this.dir
    const file = this.file
    const write = this._queue.then(async () => {
      await mkdir(dir, { recursive: true })
      // 原子写：先写临时文件再 rename，进程崩溃不会把 state.json 截断成半截（丢全量数据）。
      const tmp = `${file}.tmp`
      await writeFile(tmp, payload, 'utf8')
      const { rename } = await import('node:fs/promises')
      await rename(tmp, file)
    })
    this._queue = write.catch((error) => {
      this.lastWriteError = error instanceof Error ? error.message : String(error)
    })
    return write
  }

  /** 返回一个在 state 加载完成后 resolve 的 promise（幂等）。 */
  ready() {
    if (this.loaded) return Promise.resolve(true)
    if (!this._readyDeferred) {
      this._readyDeferred = new Promise((resolve) => { this._resolveReady = resolve })
    }
    return this._readyDeferred
  }

  async mutate(fn) {
    const result = fn(this.state)
    this.state.updatedAt = new Date().toISOString()
    this.scheduleFlush()
    return result
  }

  /**
   * 防抖落盘（性能审计 P-B）：300ms 窗口合并；显式 flush() 仍是立即语义。
   * 进程退出前有同步保底（exit 钩子），窗口内崩溃最多丢最后一次 mutate。
   */
  scheduleFlush() {
    if (this._flushTimer) return
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null
      void this.flush().catch(() => {})
    }, 300)
    if (!this._exitHookInstalled) {
      this._exitHookInstalled = true
      process.once('exit', () => {
        if (this._flushTimer === null) return
        clearTimeout(this._flushTimer)
        this._flushTimer = null
        // 同步保底：exit 回调里只能同步 I/O；原子写（tmp+renameSync）防半截文件。
        // 修复：此前在函数体内 require('node:fs')——ESM（type:module）下 require 未定义，
        // ReferenceError 被 catch 吞掉，保底写盘从未生效。改为顶部静态导入。
        try {
          mkdirSync(this.dir, { recursive: true })
          const tmp = this.file + '.tmp'
          writeFileSync(tmp, JSON.stringify((({ sessionBusy, ...rest }) => rest)(this.state)), 'utf8')
          renameSync(tmp, this.file)
        } catch {
        }
      })
    }
  }


  describe() {
    return {
      dir: this.dir,
      file: this.file,
      loaded: this.loaded,
      loadError: this.loadError,
      lastWriteError: this.lastWriteError,
      loadNotes: [...this.loadNotes],
      profiles: this.state.profiles.length,
      workflows: this.state.workflows.length,
      groups: this.state.groups.length,
      prefs: { ...this.state.prefs },
    }
  }
}

export { strList, migrate, emptyState }
