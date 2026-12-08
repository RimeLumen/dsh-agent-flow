/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PREFS, Store, strList, clampPref } from './store.js'
import { createErrorSink } from './errors.js'
import { loadSkillBodiesWithinBudget, buildCatalog, catalogCacheFrom, loadSkillBody, scopeFor } from './catalog.js'
import {
  ESCAPE_TOOLS,
  attachSelectionLifecycle,
  buildSelectionText,
  ensureDefaultProfile,
  resolveEffective,
} from './selection.js'
import { RunRegistry } from './flow/scheduler.js'
import { createTaskManager } from './task.js'
// 404 根因修复（真机堆栈 ReferenceError: setupFlowTools is not defined at index.js:375）：
// 工具注册函数在 R6.1 迁入 flow-tools.js 时 import 丢失——apply 走到 tools inject 即抛错，
// 路由永不注册 → 全 API 404。补回 import。
import { setupFlowTools } from './flow-tools.js'
import { createEmptyWorkflow, normalizeWorkflow, clonePlain } from './flow/model.js'
import { createPlanManager, phasesToWorkflow } from './plan.js'
import { decomposePrompt } from './decompose.js'
import { topologyHash } from './experience.js'
import { composePrompt } from './compose.js'
import { registerRoutes } from './routes/index.js'

export const PLAN_FIRST_TEXT = [
  '【Agent Flow · 计划先行（本轮必做）】',
  '在开始本轮任何实际工作之前：',
  '1) 调用 flow_plan，用 steps 数组把本轮流程画到画布上：每步至少一个 title，可按需给 kind / prompt / detail / optional / substeps；',
  '1b) 有阶段的任务改用 phases：Phase1/2/3 + 各自的 subtasks，逻辑前置用 reliesOn（写别的步骤标题）表达——顺序边是虚线、依赖边是实线带箭头，两者可以同时存在；还可以给 mode（task/design）与 layout（chain/star/radial）；',
  '2) flow_plan 默认为自动确认模式：返回 status=confirmed 即可开始执行（未阻塞等待）——画布上的流程用户可随时手动调整，调整会进入下一轮流程；若配置为 manual 模式，返回里 status 说明用户的选择：confirmed 或 adjusted → 按画布上的流程开始执行（adjust 后以返回的 steps 为准）；skipped → 用户不想等待，直接开始；timeout → 按你画的流程继续，并在回复里说明未获确认；',
  '3) 用户可能直接在画布上改流程或连线，执行时以流程节点为准，不要照抄最初的草稿；',
  '4) 每轮只画一次；本轮流程发生实质变化时重新调用 flow_plan 更新画布。',
  '5) 用户确认计划后开始执行时：用 flow_progress 上报进度——优先传 flow_plan 返回的节点 id（省 token）：{ nodeId, status: "running" }，完成 "succeeded"，失败 "failed"；连续多个状态变化可合并为一次 items 批量上报。画布会实时点亮对应节点与连线。',
].join('\n')

export const name = 'agent-flow'

export const inject = []

export const VERSION = (() => {
  try {
    // 从 src/host/ 到仓库根是两级（此前写成一级 '../package.json'，
    // 会解析到不存在的 src/package.json，被 catch 吞掉 → VERSION 恒为 unknown）
    const url = new URL('../../package.json', import.meta.url)
    return JSON.parse(readFileSync(fileURLToPath(url), 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
})()

function normalizeConfig(config) {
  const input = config !== null && typeof config === 'object' ? config : {}
  const mode = ['index', 'preload', 'whitelist'].includes(input.mode) ? input.mode : DEFAULT_PREFS.mode
  return {
    mode,
    promptBudget: clampPref('promptBudget', input.promptBudget, DEFAULT_PREFS.promptBudget),
    lockoutGuard: input.lockoutGuard !== false,
    maxParallel: clampPref('maxParallel', input.maxParallel, DEFAULT_PREFS.maxParallel),
    nodeTimeoutMs: clampPref('nodeTimeoutMs', input.nodeTimeoutMs, DEFAULT_PREFS.nodeTimeoutMs),
    escapeTools: Array.isArray(input.escapeTools) ? strList(input.escapeTools) : [...ESCAPE_TOOLS],

    planFirst: input.planFirst !== false,

    // M11：兜底原为硬编码 120000——与 DEFAULT_PREFS.planTimeoutMs 重复真源
    // R6 确认模式（用户指令）：默认 auto——flow_plan 发布后立即确认不阻塞（避免用户忙时空等待）；
    // manual 保留旧行为（阻塞等待用户在画布确认/调整）。
    confirmMode: input.confirmMode === 'manual' ? 'manual' : 'auto',
  }
}

export async function apply(ctx, config) {
  const configDefaults = normalizeConfig(config)
  const log = (message) => {
    try {
      console.log(`[agent-flow] ${message}`)
    } catch {
    }
  }

  const store = new Store()
  // H2 竞态修复（审计）：apply 先 await store.load() 再注册任何事件监听——
  // 此前 void store.load() 与 ctx.on 并行，agent/created、inbox/inserted、
  // selection onCreated 都可能读到空 state（假阴性「还没有画布」）。
  // 就绪门此前只加在路由与工具 execute，事件侧裸奔。
  // H2 加固（真机全 API 404 诊断）：apply 是 async——await 之后的抛错会被 Cordis
  // 静默吞掉（无日志、路由永不注册、无从诊断）。store.load 自身有兜底，但包 try/catch
  // 显式记录，绝不静默杀死 apply 后半段（路由注册）。
  try {
    await store.load()
  } catch (error) {
    log(`state load failed (continuing with empty state): ${error instanceof Error ? error.message : String(error)}`)
  }

  // 任务管理装配（Task 4 / Task 3 评审 Issue 3 裁决；design §5 装配序逐字）：
  //   store.load() → tasks = createTaskManager({store, log})
  //   → await tasks.reloadFromStore()（重启降级：active → disarmed，run 帧已失）
  //   → plans = createPlanManager({store, tasks, errors, log})
  //   → RunRegistry 持 tasks 引用（scheduler.executeRun 两钩子都从它取）。
  // reloadFromStore 只在此处调用一次：重启降级是加载后的一次性动作，其后不轮询
  // （真重启会重建 apply；轮询要么空转要么与真实重启竞态）。
  // createTaskManager 失败不杀死 apply：tasks 置 null 后 plan.js 的 null 降级与
  // scheduler 的 null 短路同时兜底（双轨安全，路由/工具照常注册）。
  let tasks = null
  try {
    tasks = createTaskManager({ store, log })
  } catch (error) {
    log(`createTaskManager failed (task lifecycle degraded): ${error instanceof Error ? error.message : String(error)}`)
  }
  if (tasks) {
    try {
      const reload = await tasks.reloadFromStore()
      if (reload?.downgraded > 0) {
        log(`任务重启降级：${reload.downgraded} 个 active → disarmed（run 帧已失，不自动续跑）`)
      }
    } catch (error) {
      log(`reloadFromStore failed (continuing): ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const errors = createErrorSink({ dir: join(store.dir, 'errors') })

  const registry = new RunRegistry({ tasks })

  const plans = createPlanManager({ store, tasks, errors, log })

  const runtime = {}

  const toolRegistration = { flow_status: false, flow_plan: false }

  const effectiveFor = (sessionId) => {
    const state = store.state
    const eff = resolveEffective(state, { sessionId })
    if (state.prefsLocked !== true) {
      return {
        ...eff,
        mode: state.profiles.length === 0 ? configDefaults.mode : eff.mode,
        promptBudget: state.profiles.length === 0 ? configDefaults.promptBudget : eff.promptBudget,
        lockoutGuard: configDefaults.lockoutGuard && eff.lockoutGuard !== false,
      }
    }
    return { ...eff, lockoutGuard: configDefaults.lockoutGuard && eff.lockoutGuard !== false }
  }

  const textFor = async (eff) => {
    if (!eff) return ''
    const cache = store.catalogCache ?? {}

    const bodies = []
    if (eff.mode === 'preload' && Array.isArray(eff.skillPreload) && eff.skillPreload.length > 0) {
      // M10：预算循环移交共享 loadSkillBodiesWithinBudget
      const loaded = await loadSkillBodiesWithinBudget(ctx, eff.skillPreload, eff.promptBudget, {})
      bodies.push(...loaded.bodies)
    }
    return buildSelectionText(eff, cache, bodies)
  }

  const lifecycle = attachSelectionLifecycle(ctx, {
    getEffective: effectiveFor,
    getText: textFor,
    knownToolNames: () => store.catalogCache?.knownToolNames ?? [],
    escapeTools: configDefaults.escapeTools,
    logger: log,
  })

  let refreshTimer = null
  const scheduleRefresh = () => {
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refresh().catch((error) => log(`catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`))
    }, 1200)
  }
  const refresh = async (options = {}) => {
    const snapshot = await buildCatalog(ctx, { sessionId: options.sessionId, cwd: options.cwd, groups: store.state.groups })
    const defaultResult = ensureDefaultProfile(store.state, {
      officialToolNames: snapshot.officialToolNames,
      modelInvocableSkillNames: snapshot.modelInvocableSkillNames,
      allToolNames: snapshot.knownToolNames,
      allSkillNames: snapshot.knownSkillNames,
    })
    if (defaultResult.changed) {
      await store.flush()
      store.emit()
      log(`default profile ready (${defaultResult.profile.tools.allow.length} tools / ${defaultResult.profile.skills.index.length} skills, auto=${defaultResult.profile.auto === true})`)
    }
    store.catalogCache = catalogCacheFrom(snapshot)
    for (const warning of snapshot.warnings) log(`catalog: ${warning}`)
    for (const error of snapshot.errors) log(`catalog error: ${error}`)
    return snapshot
  }
  runtime.refreshCatalog = refresh

  ctx.on('tools/change', scheduleRefresh)
  ctx.on('skills/change', scheduleRefresh)

  const registerPlanFirst = (agent) => {
    if (!agent || !agent.ctx) return false
    if (configDefaults.planFirst === false) return false
    if (agent.session && agent.session.parentSession) return false
    try {
      agent.ctx.systemPrompt.section({ name: 'agent-flow/plan-first', order: 153, text: PLAN_FIRST_TEXT })
      log(`plan-first section registered for session ${agent.id}`)
      return true
    } catch (error) {
      log(`plan-first section was not registered: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  // 子代理画布继承（用户指令②）：子代理（session.parentSession 有值）创建时，
  // 复制父会话最新活动画布为子会话画布（origin='inherit'，lanes.main=父级快照）。
  // 子代理后续 flow_plan 的产出由 plan.js 的追加分支写进 sub 泳道，父级节点永保留。
  const inheritParentCanvas = (agent) => {
    try {
      const sessionId = agent?.id ?? ''
      const parentSessionId = agent?.session?.parentSession ?? null
      if (!sessionId || !parentSessionId) return
      if (store.state.workflows.some((item) => item.sessionId === sessionId && !item.archivedAt)) return
      const parent = [...store.state.workflows].reverse().find((item) => item.sessionId === parentSessionId && !item.archivedAt)
      if (!parent) return
      const makeId = () => `n_${Math.random().toString(36).slice(2, 8)}`
      const workflow = normalizeWorkflow({
        ...clonePlain(parent),
        id: `wf_${Math.random().toString(36).slice(2, 10)}`,
        sessionId,
        origin: 'inherit',
        inheritedFrom: parentSessionId,
        archivedAt: undefined,
        updatedAt: undefined,
      })
      const idMap = new Map()
      for (const node of workflow.nodes) {
        const nextId = makeId()
        idMap.set(node.id, nextId)
        node.id = nextId
      }
      workflow.entry = idMap.get(parent.entry) ?? workflow.nodes[0]?.id ?? ''
      for (const edge of workflow.edges) {
        edge.from = idMap.get(edge.from) ?? edge.from
        edge.to = idMap.get(edge.to) ?? edge.to
        edge.id = `e_${edge.from}_${edge.to}`
      }
      workflow.lanes = [{ id: 'main', label: '父级', nodeIds: workflow.nodes.map((node) => node.id) }]
      void store.mutate((state) => {
        if (!state.workflows.some((item) => item.sessionId === sessionId)) state.workflows.push(workflow)
      }).catch((error) => {
        log(`inherit canvas was not persisted: ${error instanceof Error ? error.message : String(error)}`)
      })
      log(`inherit canvas for subagent ${sessionId.slice(-6)} from ${parentSessionId.slice(-6)} (${workflow.nodes.length} nodes)`)
    } catch (error) {
      log(`inherit canvas failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  ctx.on('agent/created', (payload) => {
    registerPlanFirst(payload?.agent)
    inheritParentCanvas(payload?.agent)
  })

  // R4.2 会话结束清理：draftTurns 按 sessionId 累积（长驻宿主缓慢泄漏），agent 离开注册表时摘除
  ctx.on('agent/disposed', (payload) => {
    const sessionId = payload?.agent?.id ?? ''
    if (sessionId) draftTurns.delete(sessionId)
    if (sessionId) draftHashes.delete(sessionId)
  })

  // 插件自主拆解（Q1/Q4）：用户消息进入 inbox 时，插件自己把提示词拆成阶段+子任务，
  // 连好线（复用 phasesToWorkflow 的边生成），产出 'auto-draft' 草稿画布。
  // 已有的 agent-plan 画布优先——不覆盖 Agent 自己画的流程。
  const draftTurns = new Map()
  // R6 日志降噪：sessionId → 最近一次 auto-draft 的 topologyHash（同哈希不重复记日志）
  const draftHashes = new Map()
  ctx.on('agent/inbox/inserted', ({ agent, message } = {}) => {
    try {
      const sessionId = agent?.id ?? ''
      if (!sessionId) return
      // 防御式取文本：content 可能是字符串，也可能是内容块数组（DSH 实际为 ContentBlock[]）
      const content = message?.content
      const text = typeof content === 'string'
        ? content
        : (Array.isArray(content)
          ? content.filter((block) => block && (block.type === 'text' || typeof block.text === 'string'))
            .map((block) => String(block.text ?? '')).join(' ')
          : '')
      if (text.trim().length < 12) return
      // 同一条消息只拆一次
      const seen = draftTurns.get(sessionId)
      if (seen === message?.id) return
      // R6 失败熔断：auto-draft 对同一会话连续失败 2 次后停用（此前每条消息都重试并刷屏
      // 「Cannot read properties of undefined」——高占用根因之一）
      if (seen === 'failed') return
      draftTurns.set(sessionId, message?.id)
      // Agent 已发布计划则不打扰
      const existing = store.state.workflows.filter((item) => item.sessionId === sessionId && !item.archivedAt)
      if (existing.some((item) => item.origin === 'agent-plan')) return
      const toolNames = [...(store.catalogCache?.tools?.values() ?? [])].map((tool) => tool.name)
      const draft = decomposePrompt(text, { tools: toolNames })
      if (draft.isTrivial || draft.phases.length === 0) return
      const built = phasesToWorkflow({
        title: '草稿 · ' + draft.title,
        phases: draft.phases.map((phase) => ({
          title: phase.title,
          subtasks: phase.subtasks.map((sub) => ({ title: sub.title, kind: sub.kind, prompt: sub.title, tool: sub.tool })),
        })),
      }, { sessionId, origin: 'auto-draft' })
      const workflow = built.workflow
      // R6 内容级去重（真机日志刷屏治理）：同一会话若已存在拓扑相同的 auto-draft
      // （按标题的 topologyHash，而非消息 id——DSH 会话恢复/replay 会以新消息 id 重放
      // 同一内容，此前每条重放都触发 mutate + 落盘 + 日志），直接跳过。
      const draftHash = topologyHash(workflow)
      const stale = store.state.workflows.find((item) => item.sessionId === sessionId && item.origin === 'auto-draft' && !item.archivedAt)
      if (stale && topologyHash(stale) === draftHash) {
        draftTurns.set(sessionId, message?.id)
        return
      }
      void store.mutate((state) => {
        // 同会话已有草稿：替换（不堆积）
        const before = state.workflows.length
        state.workflows = state.workflows.filter((item) => !(item.sessionId === sessionId && item.origin === 'auto-draft'))
        state.workflows.push(workflow)
        return state.workflows.length - before
      }).catch(() => {})
      // R6 日志降噪：同一会话同一拓扑只记一次（内容哈希去重）
      if (draftHashes.get(sessionId) !== draftHash) {
        draftHashes.set(sessionId, draftHash)
        log('auto-draft canvas: ' + workflow.nodes.length + ' nodes, ' + workflow.edges.length + ' edges')
      }
    } catch (error) {
      // R6 失败熔断：标记会话停用 auto-draft（防每条消息重试刷屏 + 高占用）
      if (sessionId) draftTurns.set(sessionId, 'failed')
      log('auto-draft failed (disabled for this session): ' + (error instanceof Error ? error.message : String(error)))
    }
  })

  // 执行氛围（用户反馈②）：Agent 工作状态全局可见，画布据此点亮执行中。
  ctx.on('agent/status', (payload) => {
    try {
      const sessionId = payload?.agent?.id ?? ''
      if (!sessionId) return
      store.state.sessionBusy = { ...(store.state.sessionBusy ?? {}), [sessionId]: payload?.status === 'running' }
      store.emit()
    } catch (error) {
      // R6 审计修正：status 广播失败不再无痕吞掉（sessionBusy 驱动画布执行中态）
      log(`sessionBusy update failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  ctx.on('session/created', (session) => {
    let workflow = null
    try {
      const sessionId = typeof session?.id === 'string' ? session.id : ''
      if (sessionId === '') return
      const header = session?.header
      if (header?.origin === 'subagent' || header?.parentSession) return
      if (store.state.workflows.some((item) => item.sessionId === sessionId && !item.archivedAt)) return
      workflow = createEmptyWorkflow(`新对话 · ${sessionId.slice(-6)}`, { sessionId, origin: 'session' })
    } catch (error) {
      log(`session canvas was not created: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    void store.mutate((state) => {
      if (!state.workflows.some((item) => item.sessionId === workflow.sessionId)) state.workflows.push(workflow)
    }).catch((error) => {
      log(`session canvas was not persisted: ${error instanceof Error ? error.message : String(error)}`)
    })
  })
  ctx.effect(() => () => {
    lifecycle.disposeAll()
    if (refreshTimer) clearTimeout(refreshTimer)
  })

  ctx.inject(['webServer'], (injected) => {
    // 诊断（真机全 API 404 分诊）：打印 injected 的实际形态——注册失败 vs 回调未执行一屏可判
    log(`webServer inject fired; keys: ${Object.keys(injected ?? {}).join(',') || '(none)'}`)
    const routes = registerRoutes({
      ctx: injected,
      store,
      registry,
      errors,
      plans,
      toolRegistration,
      version: VERSION,
      logger: log,
      lifecycle,
      escapeTools: configDefaults.escapeTools,
      planFirst: configDefaults.planFirst,
      planTimeoutMs: () => (Number(store.state.prefs?.planTimeoutMs) > 0 ? Number(store.state.prefs.planTimeoutMs) : configDefaults.planTimeoutMs),
      buildCatalog: (options) => buildCatalog(injected, { ...options, groups: store.state.groups }),
      agentFor: (sessionId) => scopeFor(injected, sessionId),
    })
    log('routes mounted at /api/agent-flow')
    return () => {
      try {
        routes?.disposer?.()
      } catch {
      }
    }
  })

  ctx.inject(['tools'], (injected) => {
    const tools = injected.get('tools')
    if (!tools || typeof tools.register !== 'function') return undefined
    // R6.1 工具定义文件化：注册流程移入 flow-tools.js（setupFlowTools），deps 显式注入
    return setupFlowTools({ store, registry, plans, effectiveFor, configDefaults, log, toolRegistration, confirmMode: configDefaults.confirmMode }, (def) => tools.register(def))
  })

  // H2 注：store.load() 已在 apply 开头 await——此处只做加载后初始化
  // H2 注：store.load() 已在 apply 开头 await——此处只做加载后初始化。
  // 413 崩点修复：原 (async () => {...})() 火发不管 + 尾部 .catch 链——Cordis
  // Fiber._reload 复用 apply 时该迟到 Promise 链炸出 "(intermediate value).catch is
  // not a function"，且日志停在「工具已注册」造成路由 OK 的假象。改为显式 async
  // 初始化函数：同步路径零 await、异步路径自行兜底，apply 主体同步返回。
  const initialize = async () => {
    try {
      if (!store.state.prefsLocked) {
        store.state.prefs = {
          ...DEFAULT_PREFS,
          mode: configDefaults.mode,
          promptBudget: configDefaults.promptBudget,
          lockoutGuard: configDefaults.lockoutGuard,
          maxParallel: configDefaults.maxParallel,
          nodeTimeoutMs: configDefaults.nodeTimeoutMs,
        }
      }
      if (store.loadError) log(`state load error: ${store.loadError}`)
      for (const note of store.loadNotes) log(`state: ${note}`)
      log(`state loaded from ${store.file} (${store.state.profiles.length} profiles, ${store.state.workflows.length} workflows)`)
      // 启动并行（性能审计 S-A）：目录构建与逐会话恢复互不依赖，串行会让
      // 大目录场景的会话恢复被线性拖后。allSettled 保证互不影响，失败各自留痕。
      // registerPlanFirst 必须同步先行（计划协议注册先于恢复）。
      const agents = ctx.get('agents')
      const reapplyTasks = agents && typeof agents.list === 'function'
        ? agents.list().map((agent) => {
            registerPlanFirst(agent)
            return lifecycle.reapply(agent.id)
              .catch((error) => log(`reapply failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`))
          })
        : []
      await Promise.allSettled([
        refresh().catch((error) => log(`initial catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`)),
        ...reapplyTasks,
      ])
    } catch (error) {
      log(`state init failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  void initialize()
}
