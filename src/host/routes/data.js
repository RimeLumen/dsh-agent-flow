/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
import { DEFAULT_PREFS, clampPref } from '../store.js'
import { normalizeProfile } from '../selection.js'
import { BLOCK_DETAIL_MAX, BLOCK_KIND_MAX, DEFAULT_MAX_ROUNDS, HISTORY_WINDOW, TASK_PHASES } from '../task.js'
import { normalizeWorkflow } from '../flow/model.js'
import { queryParam, readString, writeJson } from './http.js'

/**
 * 导入快照规范化（Task 5）：每会话一条任务，字段有界；不合格条目返回 null
 * （调用方计入 skippedTasks）。id 不变量 t_<sessionId> 与 task.js createInner
 * 同口径——导入不沿用外来 id；history 取尾部 HISTORY_WINDOW 条（滑窗口径，回引 task.js 写路径同源常量）。
 */
function normalizeTaskSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
  if (sessionId === '') return null
  const blocked = raw.blocked && typeof raw.blocked === 'object' && !Array.isArray(raw.blocked)
    && typeof raw.blocked.kind === 'string' && raw.blocked.kind.trim() !== ''
    && typeof raw.blocked.detail === 'string' && raw.blocked.detail.trim() !== ''
    ? {
        // 导入钳制引用 task.js 单一真源（Task 9 C 组：原字面量 64/500 与写路径
        // BLOCK_KIND_MAX/BLOCK_DETAIL_MAX 两处硬编码，改值必漂移——现同源同界）。
        kind: raw.blocked.kind.trim().slice(0, BLOCK_KIND_MAX),
        detail: raw.blocked.detail.trim().slice(0, BLOCK_DETAIL_MAX),
        sinceRound: Number.isFinite(Number(raw.blocked.sinceRound)) ? Math.max(0, Math.floor(Number(raw.blocked.sinceRound))) : 0,
        rounds: Number.isFinite(Number(raw.blocked.rounds)) ? Math.max(0, Math.floor(Number(raw.blocked.rounds))) : 0,
      }
    : null
  const planRef = raw.planRef && typeof raw.planRef === 'object' && !Array.isArray(raw.planRef)
    ? {
        ...(typeof raw.planRef.planStatus === 'string' && raw.planRef.planStatus.trim() !== '' ? { planStatus: raw.planRef.planStatus.trim().slice(0, 32) } : {}),
        ...(Number.isFinite(Number(raw.planRef.turn)) ? { turn: Math.max(0, Math.floor(Number(raw.planRef.turn))) } : {}),
      }
    : null
  const runRef = raw.runRef && typeof raw.runRef === 'object' && !Array.isArray(raw.runRef)
    && typeof raw.runRef.runId === 'string' && raw.runRef.runId.trim() !== ''
    ? {
        runId: raw.runRef.runId.trim().slice(0, 64),
        status: typeof raw.runRef.status === 'string' && raw.runRef.status.trim() !== '' ? raw.runRef.status.trim().slice(0, 32) : 'unknown',
      }
    : null
  const history = Array.isArray(raw.history)
    ? raw.history
      .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
      // 导入滑窗回引 task.js 导出的 HISTORY_WINDOW（Task 9.5 WARN-1）：原 `.slice(-20)`
      // 是硬编码字面量，Task 9 C 组只授权收敛 block 钳制、未越界碰它——写路径滑窗
      // （task.js:158-159，经 store.js 持久化的同一条 history）改值时不回响导入侧，
      // 两侧静默漂移。现与 BLOCK_* 两钳制同口径：单一真源常量，值只在一处。
      .slice(-HISTORY_WINDOW)
      .map((entry) => ({
        revision: Number.isFinite(Number(entry.revision)) ? Math.max(0, Math.floor(Number(entry.revision))) : 0,
        at: typeof entry.at === 'string' ? entry.at.slice(0, 40) : '',
        action: typeof entry.action === 'string' ? entry.action.slice(0, 32) : '',
        from: typeof entry.from === 'string' ? entry.from.slice(0, 16) : '',
        to: typeof entry.to === 'string' ? entry.to.slice(0, 16) : '',
        ...(typeof entry.reason === 'string' && entry.reason.trim() !== '' ? { reason: entry.reason.trim().slice(0, 300) } : {}),
        ...(entry.nodeStatus && typeof entry.nodeStatus === 'object' && !Array.isArray(entry.nodeStatus)
          ? {
              nodeStatus: Object.fromEntries(
                Object.entries(entry.nodeStatus)
                  .filter(([key, value]) => typeof key === 'string' && key.trim() !== '' && typeof value === 'string' && value.trim() !== '')
                  .slice(0, 100)
                  .map(([key, value]) => [key.trim().slice(0, 64), value.trim().slice(0, 64)]),
              ),
            }
          : {}),
      }))
    : []
  return {
    id: `t_${sessionId}`,
    sessionId,
    objective: typeof raw.objective === 'string' ? raw.objective.slice(0, 500) : '',
    revision: Number.isFinite(Number(raw.revision)) ? Math.max(0, Math.floor(Number(raw.revision))) : 0,
    phase: TASK_PHASES.includes(raw.phase) ? raw.phase : 'armed',
    roundsStarted: Number.isFinite(Number(raw.roundsStarted)) ? Math.max(0, Math.floor(Number(raw.roundsStarted))) : 0,
    maxRounds: Number.isFinite(Number(raw.maxRounds)) && Number(raw.maxRounds) >= 1 ? Math.floor(Number(raw.maxRounds)) : DEFAULT_MAX_ROUNDS,
    blocked,
    activation: raw.activation === 'disarmed' ? 'disarmed' : 'armed',
    planRef,
    runRef,
    history,
  }
}

export function dataRoutes(deps) {
  const { store, registry, ctx, errors } = deps

  return [
    {
      method: 'GET',
      pattern: '/prefs',
      handler: async ({ res }) => {
        writeJson(res, 200, { prefs: { ...DEFAULT_PREFS, ...(store.state.prefs ?? {}) }, locked: store.state.prefsLocked === true })
      },
    },
    {
      method: 'PUT',
      pattern: '/prefs',
      handler: async ({ res, body }) => {
        const next = await store.mutate((state) => {
          const prefs = { ...DEFAULT_PREFS, ...(state.prefs ?? {}) }
          if (typeof body.mode === 'string' && ['index', 'preload', 'whitelist'].includes(body.mode)) prefs.mode = body.mode
          prefs.promptBudget = clampPref('promptBudget', body.promptBudget, prefs.promptBudget)
          if (typeof body.lockoutGuard === 'boolean') prefs.lockoutGuard = body.lockoutGuard
          prefs.maxParallel = clampPref('maxParallel', body.maxParallel, prefs.maxParallel)
          prefs.nodeTimeoutMs = clampPref('nodeTimeoutMs', body.nodeTimeoutMs, prefs.nodeTimeoutMs)
          if (typeof body.appendOutputToChat === 'boolean') prefs.appendOutputToChat = body.appendOutputToChat
          if (typeof body.highContrast === 'boolean') prefs.highContrast = body.highContrast
          prefs.planTimeoutMs = clampPref('planTimeoutMs', body.planTimeoutMs, prefs.planTimeoutMs)
          if (Number.isFinite(Number(body.canvasZoom))) prefs.canvasZoom = Math.max(0.35, Math.min(2.5, Number(body.canvasZoom)))
          if (typeof body.showDevPanels === 'boolean') prefs.showDevPanels = body.showDevPanels
          // R6 确认模式（用户指令）：画布滑条运行时切换 auto/manual
          if (typeof body.confirmMode === 'string' && ['auto', 'manual'].includes(body.confirmMode)) prefs.confirmMode = body.confirmMode
          state.prefs = prefs
          // M7 修复：锁语义改为显式——仅当 body.locked === true 时置锁；
          // 此前任何字段更新都永久置 prefsLocked 且无解锁路径（用户改一次
          // 画布设置就再也回不去配置默认值）。body.locked === false 可解锁。
          if (typeof body.locked === 'boolean') state.prefsLocked = body.locked
          return prefs
        })
        writeJson(res, 200, { ok: true, prefs: next })
      },
    },
    {
      method: 'GET',
      pattern: '/diagnostics',
      handler: async ({ res, url }) => {
        writeJson(res, 200, {
          version: deps.version ?? 'unknown',
          store: store.describe(),
          runs: registry.list().map((run) => ({ id: run.id, status: run.status, workflowId: run.workflowId, startedAt: run.startedAt })),
          services: {
            webServer: Boolean(ctx.get('webServer')),
            tools: Boolean(ctx.get('tools')),
            skills: Boolean(ctx.get('skills')),
            systemPrompt: Boolean(ctx.get('systemPrompt')),
            agents: Boolean(ctx.get('agents')),
            subagents: Boolean(ctx.get('subagents')),
            userQuestions: Boolean(ctx.get('userQuestions')),
            approval: Boolean(ctx.get('approval')),
          },
          limits: { ...DEFAULT_PREFS, ...(store.state.prefs ?? {}) },
          catalogCacheAt: store.catalogCache?.at ?? null,
          tools: deps.toolRegistration ?? null,
          plan: deps.plans ? deps.plans.describe(queryParam(url, 'sessionId') ?? '') : null,
          errors: await errors.stats(),
          sessionsWithSelection: deps.lifecycle ? deps.lifecycle.appliedSessions() : [],
          escapeTools: Array.isArray(deps.escapeTools) ? deps.escapeTools : [],
          sessionBusy: store.state.sessionBusy ?? {},
        })
      },
    },
    {
      method: 'GET',
      pattern: '/export',
      handler: async ({ res }) => {
        writeJson(res, 200, {
          exportedAt: new Date().toISOString(),
          schemaVersion: store.state.schemaVersion,
          profiles: store.state.profiles,
          workflows: store.state.workflows,
          groups: store.state.groups,
          // Task 5：任务快照随导出走（每会话一条 TaskView 真身）——持久化与迁移
          // 不再只靠 state.json，用户导出/导入可携带任务相位与轮次。
          tasks: store.state.tasks,
          prefs: store.state.prefs,
        })
      },
    },
    {
      method: 'POST',
      pattern: '/import',
      handler: async ({ res, body }) => {
        const payload = body.data && typeof body.data === 'object' ? body.data : body
        const mode = readString(body, 'mode') === 'replace' ? 'replace' : 'merge'
        const counts = await store.mutate((state) => {
          const profiles = Array.isArray(payload.profiles) ? payload.profiles : []
          const workflows = Array.isArray(payload.workflows) ? payload.workflows : []
          const taskSnapshots = Array.isArray(payload.tasks) ? payload.tasks : []
          let addedProfiles = 0
          let addedWorkflows = 0
          // L8：replace 清全部业务集合（原只清 profiles/workflows，groups/experiences 残留新旧混合数据）
          // Task 5：tasks 同清（每会话一条，replace 后按导入快照重建）。
          if (mode === 'replace') {
            state.profiles = []
            state.workflows = []
            state.groups = []
            state.experiences = []
            state.tasks = []
          }
          for (const raw of profiles) {
            try {
              const profile = normalizeProfile(raw, raw?.id)
              if (!state.profiles.some((item) => item.id === profile.id)) {
                state.profiles.push(profile)
                addedProfiles += 1
              }
            } catch {
            }
          }
          let skippedWorkflows = 0
          for (const raw of workflows) {
            try {
              const workflow = normalizeWorkflow(raw)
              if (workflow && !state.workflows.some((item) => item.id === workflow.id)) {
                state.workflows.push(workflow)
                addedWorkflows += 1
              }
            } catch {
              // L8：坏条目静默丢升级为计数（此前单个坏 workflow 中断整批导入）
              skippedWorkflows += 1
            }
          }
          // Task 5：任务导入——去重键是 sessionId（每会话一条，task.id = t_<sessionId>）；
          // 不合格条目（无 sessionId / 非对象）计数跳过，与 workflow 的宽容口径一致。
          let addedTasks = 0
          let skippedTasks = 0
          if (!Array.isArray(state.tasks)) state.tasks = []
          for (const raw of taskSnapshots) {
            try {
              const task = normalizeTaskSnapshot(raw)
              if (task && !state.tasks.some((item) => item && item.sessionId === task.sessionId)) {
                state.tasks.push(task)
                addedTasks += 1
              } else if (!task) {
                skippedTasks += 1
              }
            } catch {
              skippedTasks += 1
            }
          }
          return { addedProfiles, addedWorkflows, skippedWorkflows, addedTasks, skippedTasks }
        })
        writeJson(res, 200, { ok: true, ...counts })
      },
    },
  ]
}
