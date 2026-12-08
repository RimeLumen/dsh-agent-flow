/* @client-shard: 03-api */
    }

    const api = {
      catalog: (sessionId, cwd) => request('GET', `/catalog?sessionId=${encodeURIComponent(sessionId ?? '')}&cwd=${encodeURIComponent(cwd ?? '')}`),
      selection: () => request('GET', '/selection'),
      effective: (sessionId, workspaceId) => request('GET', `/selection/effective?sessionId=${encodeURIComponent(sessionId ?? '')}&workspaceId=${encodeURIComponent(workspaceId ?? '')}`),
      saveProfile: (profile, sessionId) => request('PUT', `/selection?sessionId=${encodeURIComponent(sessionId ?? '')}`, { profile }),
      deleteProfile: (id) => request('DELETE', `/selection/${encodeURIComponent(id)}`),
      regenerateDefault: () => request('POST', '/selection/default', {}),
      duplicateProfile: (id, name) => request('POST', `/selection/${encodeURIComponent(id)}/duplicate`, { name }),
      applyProfile: (id, sessionId, workspaceId) => request('POST', `/selection/${encodeURIComponent(id)}/apply`, { sessionId, workspaceId }),
      workflows: (archived) => request('GET', `/workflows${archived === 'only' ? '?archived=only' : archived === 'all' ? '?archived=all' : ''}`),
      workflow: (id) => request('GET', `/workflows/${encodeURIComponent(id)}`),
      createWorkflow: (name, from) => request('POST', '/workflows', { name, from }),
      saveWorkflow: (id, workflow) => request('PUT', `/workflows/${encodeURIComponent(id)}`, { workflow }),
      deleteWorkflow: (id) => request('DELETE', `/workflows/${encodeURIComponent(id)}`),
      batchWorkflows: (action, ids) => request('POST', '/workflows/batch', { action, ids }),
      mergeWorkflows: (ids, name) => request('POST', '/workflows/merge', { ids, name }),
      archiveWorkflow: (id) => request('POST', `/workflows/${encodeURIComponent(id)}/archive`),
      restoreWorkflow: (id) => request('POST', `/workflows/${encodeURIComponent(id)}/restore`),
      experiences: (workspaceId, cwd) => request('GET', `/experiences?workspaceId=${encodeURIComponent(workspaceId ?? '')}&cwd=${encodeURIComponent(cwd ?? '')}`),
      saveExperience: (payload) => request('POST', '/experiences', payload),
      adoptExperience: (id) => request('POST', `/experiences/${encodeURIComponent(id)}/adopt`),
      deleteExperience: (id) => request('DELETE', `/experiences/${encodeURIComponent(id)}`),
      mermaidExport: (id) => request('GET', `/workflows/${encodeURIComponent(id)}/mermaid`),
      mermaidImport: (mermaid, name) => request('POST', '/workflows/import-mermaid', { mermaid, name }),
      probeArchive: async () => {
        try {
          await request('GET', '/workflows/__probe__/archive')
          return true
        } catch (problem) {
          return !/没有这个接口/.test(String((problem && problem.message) || problem))
        }
      },
      validate: (id, sessionId) => request('POST', `/workflows/${encodeURIComponent(id)}/validate?sessionId=${encodeURIComponent(sessionId ?? '')}`),
      // 反向组合（批次 3）：画布 → 提示词
      compose: (id, goal) => request('POST', `/workflows/${encodeURIComponent(id)}/compose`, { goal }),
      startRun: (workflowId, sessionId, vars, workspaceId) => request('POST', '/runs', { workflowId, sessionId, vars, workspaceId }),
      run: (id, since) => request('GET', `/runs/${encodeURIComponent(id)}?since=${Number(since) || 0}`),
      runs: (sessionId) => request('GET', `/runs?sessionId=${encodeURIComponent(sessionId ?? '')}`),
      // Task 6：任务快照（Task 5 的 /task 路由；无任务会话回 { task: null }，不抛错）
      task: (sessionId) => request('GET', `/task?sessionId=${encodeURIComponent(sessionId ?? '')}`),
      control: (id, action, extra) => request('POST', `/runs/${encodeURIComponent(id)}/control`, { action, ...(extra ?? {}) }),
      prefs: () => request('GET', '/prefs'),
      savePrefs: (patch) => request('PUT', '/prefs', patch),
      diagnostics: () => request('GET', '/diagnostics'),
      exportData: () => request('GET', '/export'),
      importData: (data, mode) => request('POST', '/import', { data, mode }),
      errors: (limit) => request('GET', `/errors?limit=${Number(limit) || 50}`),
      clearErrors: () => request('POST', '/errors/clear'),
    }

    function sessionCwd(ctx, sessionId, props) {
      const fromProps = props?.session?.cwd
      if (typeof fromProps === 'string' && fromProps !== '') return fromProps
      try {
        const byId = ctx?.get?.('sessions')?.list?.getSnapshot?.()?.byId
        const cwd = sessionId ? byId?.[sessionId]?.cwd : undefined
        return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
      } catch {
        return undefined
      }
    }

    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        get: () => state,
        set: (patch) => {
          const next = typeof patch === 'function' ? patch(state) : { ...state, ...patch }
          if (next === state) return
          state = next
          for (const listener of [...listeners]) listener()
        },
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    function useStoreValue(store) {
      return useSyncExternalStore(store.subscribe, store.get, store.get)
    }

    // ── 任务状态单一真源（Task 6：task + run 合一，design §5）──
    // 此前 activeRun（runId/status/cursor）与 plan（usePlan 快照）是两个 store、
    // 同一现场两份真相；合一后客户端只剩 taskStore + uiState。
    // 字段来源：TaskView（GET /task，Task 5 路由）+ run 帧事件（applyFrame，本文件下方）。
    // Task 7 的画布头部阶段条 / 阻塞横幅 / 相位菜单只读本 store，不再自建轮询与镜像。
    function emptyTaskState() {
      return {
        phase: 'none',
        revision: 0,
        roundsStarted: 0,
        maxRounds: 0,
        blocked: null,
        objective: '',
        runId: null,
        planStatus: 'none',
        runStatus: 'idle',
        cursor: [],
        // run 帧事件的既有语义载体（applyFrame 的作用字段，一个都不能丢）
        nodes: {},
        logs: [],
        checkpoint: null,
        traversals: {},
        lastSeq: 0,
        // 兼容桥：06-shell CanvasTabTitle 与 08-canvas 的取消按钮仍读 run.status
        // （Task 7 迁移到 runStatus 后，连同 activeRun 别名一起删）
        status: 'idle',
      }
    }

    const taskStore = createStore(emptyTaskState())

    /** run 帧事件独占的活字段：轮询快照不碰它们，run 指针变了才整批作废。 */
    function resetRunFields() {
      return { runId: null, runStatus: 'idle', status: 'idle', cursor: [], nodes: {}, logs: [], checkpoint: null, traversals: {}, lastSeq: 0 }
    }

    /** TaskView → taskStore 字段（brief 字段表逐字映射；缺失值给安全缺省，不抛错）。 */
    function taskViewToState(view, prev) {
      if (!view) return emptyTaskState()
      const runStatus = typeof view.runRef?.status === 'string' ? view.runRef.status : 'idle'
      return {
        phase: typeof view.phase === 'string' ? view.phase : 'none',
        revision: Number(view.revision) || 0,
        roundsStarted: Number(view.roundsStarted) || 0,
        maxRounds: Number(view.maxRounds) || 0,
        blocked: view.blocked ?? null,
        // objective 缺省保留上一份：TaskView 恒带该字段，畸形/裁剪快照不应把
        // 已显示的目标文案清掉（其余字段各有安全缺省，无需保留）
        objective: typeof view.objective === 'string' ? view.objective : (prev?.objective ?? ''),
        runId: view.runRef?.runId ?? null,
        planStatus: view.planRef?.planStatus ?? 'none',
        runStatus,
        status: runStatus,
      }
    }

    const TASK_VIEW_FIELDS = ['phase', 'revision', 'roundsStarted', 'maxRounds', 'blocked', 'objective', 'runId', 'planStatus', 'runStatus']

    /** 稳态轮询去抖：TaskView 字段没变就不通知订阅者（否则每 4s 一次全量重渲染）。 */
    function taskViewKey(state) {
      return TASK_VIEW_FIELDS.map((field) => JSON.stringify(state[field] ?? null)).join('|')
    }

    function mergeTaskView(prev, view) {
      const mapped = taskViewToState(view, prev)
      // run 指针变了（新一轮 / 无 run）→ 旧 run 的活字段（cursor/nodes/logs/checkpoint）作废；
      // 顺序必须是 reset 在前、mapped 在后——否则 resetRunFields 的 runId:null 会把
      // 新一轮的 runRef.runId 也清掉（store 永远对不上 host 的 run 指针）。
      if (mapped.runId !== prev.runId) return { ...prev, ...resetRunFields(), ...mapped }
      return { ...prev, ...mapped }
    }

    /**
     * GET /task → taskStore（Task 5 路由契约）。
     * 先判 ok 再读 task：POST /task/:action 的业务拒绝是 HTTP 200 + { ok:false, error }，
     * 与成功同状态码——不判 ok 就会把拒绝当成功（Task 5 评审明确的客户端契约）。
     * GET 侧恒 { task: TaskView|null }，判型只为契约形状变化时不当成功读。
     */
    async function loadTask(sessionId) {
      const payload = await api.task(sessionId)
      if (payload?.ok === false) return taskStore.get()
      const view = payload?.task ?? null
      taskStore.set((prev) => {
        const merged = mergeTaskView(prev, view)
        return taskViewKey(merged) === taskViewKey(prev) ? prev : merged
      })
      return taskStore.get()
    }

    // Task 6 轮询中枢（usePlan 单例口径）：同 sessionId 只一条定时器；
    // store 自身即广播通道（useStoreValue 订阅），多组件共享不叠加流量。
    const taskHub = { sessions: new Map() } // sessionId -> { subscribers:Set, timer, failures }
    function useTask(sessionId) {
      const task = useStoreValue(taskStore)
      useEffect(() => {
        if (!sessionId) return undefined
        let entry = taskHub.sessions.get(sessionId)
        if (!entry) {
          entry = { subscribers: new Set(), timer: null, failures: 0 }
          taskHub.sessions.set(sessionId, entry)
          const schedule = (ms) => {
            if (entry.timer) clearTimeout(entry.timer)
            entry.timer = setTimeout(tick, ms)
          }
          const tick = async () => {
            let base = 4000
            try {
              await loadTask(sessionId)
              base = taskStore.get().planStatus === 'awaiting' ? 1500 : 4000
              entry.failures = 0
            } catch {
              entry.failures += 1
            }
            // 拉取期间全部订阅者可能已退场（条目被摘表）：那就别再排新 Timer——
            // 否则一条没人订阅的孤轮会永远转下去（planHub 同款隐患，这里显式防住）。
            if (taskHub.sessions.get(sessionId) !== entry) return
            schedule(pollDelay(base, entry.failures))
          }
          void tick()
        }
        const subscriber = {}
        entry.subscribers.add(subscriber)
        return () => {
          entry.subscribers.delete(subscriber)
          if (entry.subscribers.size === 0) {
            taskHub.sessions.delete(sessionId)
            if (entry.timer) clearTimeout(entry.timer)
          }
        }
      }, [sessionId])
      return task
    }

    function applyFrame(state, frame) {
      const next = { ...state, lastSeq: Math.max(state.lastSeq, frame.seq) }
      switch (frame.type) {
        case 'run.start':
          next.status = 'running'
          next.runStatus = 'running'
          next.nodes = Object.fromEntries(Object.entries(state.nodes).map(([id, slot]) => [id, { ...slot, status: 'pending', error: null, output: null }]))
          next.checkpoint = null
          break
        case 'node.enter': {
          const slot = state.nodes[frame.nodeId] ?? { nodeId: frame.nodeId }
          next.nodes = { ...state.nodes, [frame.nodeId]: { ...slot, status: 'running', startedAt: frame.ts, attempt: frame.data?.attempt ?? 1 } }
          next.cursor = state.cursor.includes(frame.nodeId) ? state.cursor : [...state.cursor, frame.nodeId]
          next.logs = pushLog(state.logs, frame.ts, 'info', `${frame.data?.title ?? frame.nodeId} 开始`)
          break
        }
        case 'node.exit': {
          const slot = state.nodes[frame.nodeId] ?? { nodeId: frame.nodeId }
          next.nodes = {
            ...state.nodes,
            [frame.nodeId]: {
              ...slot,
              status: frame.data?.status ?? 'succeeded',
              output: frame.data?.output ?? slot.output ?? null,
              error: frame.data?.error ?? null,
              branch: Array.isArray(frame.data?.ports) ? frame.data.ports.join(',') : slot.branch,
              endedAt: frame.ts,
            },
          }
          next.cursor = state.cursor.filter((id) => id !== frame.nodeId)
          if (frame.data?.error) next.logs = pushLog(state.logs, frame.ts, 'error', frame.data.error.message ?? '节点失败')
          break
        }
        case 'edge.traverse':
          next.traversals = { ...state.traversals, [frame.edgeId]: (state.traversals[frame.edgeId] ?? 0) + 1 }
          break
        case 'tool.call': {
          const slot = state.nodes[frame.nodeId] ?? { nodeId: frame.nodeId }
          const calls = [...(slot.toolCalls ?? []), { name: frame.data?.name ?? 'tool', status: 'running' }]
          next.nodes = { ...state.nodes, [frame.nodeId]: { ...slot, toolCalls: calls } }
          break
        }
        case 'tool.result': {
          const slot = state.nodes[frame.nodeId] ?? { nodeId: frame.nodeId }
          const calls = [...(slot.toolCalls ?? [])]
          for (let i = calls.length - 1; i >= 0; i -= 1) {
            if (calls[i].status === 'running') {
              calls[i] = { ...calls[i], status: frame.data?.isError ? 'error' : 'ok' }
              break
            }
          }
          next.nodes = { ...state.nodes, [frame.nodeId]: { ...slot, toolCalls: calls } }
          break
        }
        case 'checkpoint.ask':
          next.checkpoint = { nodeId: frame.nodeId, question: frame.data?.question ?? '', options: frame.data?.options ?? [] }
          break
        case 'checkpoint.answer':
          next.checkpoint = null
          break
        case 'log':
          next.logs = pushLog(state.logs, frame.ts, frame.data?.level ?? 'info', frame.data?.message ?? '')
          break
        case 'run.end': {
          next.status = frame.data?.status ?? 'succeeded'
          next.runStatus = next.status
          next.cursor = []
          next.checkpoint = null
          next.nodes = Object.fromEntries(Object.entries(state.nodes).map(([id, slot]) => [
            id,
            slot.status === 'pending' ? { ...slot, status: next.status === 'cancelled' ? 'cancelled' : 'skipped' } : slot,
          ]))
          break
        }
        default:
          break
      }
      return next
    }

    function pushLog(logs, ts, level, message) {
      const next = [...logs, { ts, level, message }]
      return next.length > 500 ? next.slice(next.length - 500) : next
    }

    // run 帧事件通道（Task 6：作用对象由组件内 useState 换成 taskStore——
    // 同一 run 的现场只有一份，CanvasTabTitle / 画布 / 头部阶段条共享同一真相）。
    // 事件源不变（api.run 快照 + SSE frame），只换喂入口。
    // 同 runId 多组件（侧栏 tab + 悬浮层 + 主 slot）共享一条流：否则每挂一份就
    // 多开一条 SSE，同帧被 applyFrame 两次（logs/toolCalls 重复）。
    const runStreamHub = { runs: new Map() } // runId -> { subscribers:Set, source }
    function useRunStream(runId) {
      const run = useStoreValue(taskStore)
      useEffect(() => {
        if (!runId) {
          taskStore.set((prev) => (prev.runId === null ? prev : { ...prev, ...resetRunFields() }))
          return undefined
        }
        let entry = runStreamHub.runs.get(runId)
        if (!entry) {
          entry = { subscribers: new Set(), source: null, closed: false }
          runStreamHub.runs.set(runId, entry)
          taskStore.set((prev) => ({ ...prev, ...resetRunFields(), runId }))
          const start = async () => {
            const snapshot = await api.run(runId, 0)
            // 拉取期间最后一个订阅者已退场：别再开流（否则成没人关的孤儿 SSE）
            if (entry.closed) return
            let acc = taskStore.get()
            acc = {
              ...acc,
              runId,
              runStatus: snapshot.run.status,
              status: snapshot.run.status,
              nodes: snapshot.run.nodes ?? {},
              cursor: snapshot.run.cursor ?? [],
            }
            for (const frame of snapshot.frames ?? []) acc = applyFrame(acc, frame)
            taskStore.set(acc)
            if (snapshot.run.status !== 'running') return
            entry.source = new EventSource(`${API}/runs/${encodeURIComponent(runId)}/stream?since=${acc.lastSeq}`)
            entry.source.addEventListener('frame', (event) => {
              try {
                const frame = JSON.parse(event.data)
                taskStore.set((prev) => applyFrame(prev, frame))
                if (frame.type === 'run.end' && entry.source) {
                  entry.source.close()
                }
              } catch {
              }
            })
            entry.source.addEventListener('error', () => {
            })
          }
          void start().catch((error) => {
            taskStore.set((prev) => ({ ...prev, runStatus: 'error', status: 'error', logs: pushLog(prev.logs, Date.now(), 'error', error.message) }))
          })
        }
        const subscriber = {}
        entry.subscribers.add(subscriber)
        return () => {
          entry.subscribers.delete(subscriber)
          if (entry.subscribers.size === 0) {
            entry.closed = true
            runStreamHub.runs.delete(runId)
            if (entry.source) entry.source.close()
          }
        }
      }, [runId])
      return run
