/* @client-shard: 08-canvas */
                  : null,
                h('div', { className: 'daf-col-head' }, h('span', null, t.logs)),
                h('div', { className: 'daf-log' },
                  (run.logs ?? []).slice(-80).map((line, index) => h('div', {
                    key: `${line.ts}-${index}`,
                    className: 'daf-log-line',
                    'data-level': line.level,
                  }, `${new Date(line.ts).toLocaleTimeString('zh-CN')} ${line.message}`))))
      ]
    }


    function CanvasTab(props) {
      const { ctx, sessionId } = props
      const t = dictFor(ctx)
      const [flows, setFlows] = useState([])
      const [current, setCurrent] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [selectedId, setSelectedId] = useState(null)
      const [issues, setIssues] = useState([])
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => setNotice(null), 3000)
        return () => clearTimeout(timer)
      }, [notice])
      const [busy, setBusy] = useState(false)
      const [zoom, setZoom] = useState(1)
      const [compact, setCompact] = useState(false)
      const [runId, setRunId] = useState(null)
      const [paused, setPaused] = useState(false)
      const [connecting, setConnecting] = useState(null)
      const [pointerPos, setPointerPos] = useState(null)
      const [flowMenu, setFlowMenu] = useState(null)
      const [showArchived, setShowArchived] = useState(false)
      const showArchivedRef = useRef(false)
      showArchivedRef.current = showArchived
      const [flowDock, setFlowDock] = useState(false)
      const [moreOpen, setMoreOpen] = useState(false)
      // P0 节点搜索：稳定 ID 搜索，不改 IR/几何。
      const [searchQuery, setSearchQuery] = useState('')
      const [searchIndex, setSearchIndex] = useState(0)
      const searchInputRef = useRef(null)
      // P1 缩略图视口框：直接改 DOM，不触发重渲染。
      const thumbViewRef = useRef(null)
      // P3 动效预算：一个读者开关 + 一个运动预算。
      // 初始值跟随系统偏好，用户可在「更多」菜单里覆盖。
      const [motionOff, setMotionOff] = useState(() => {
        try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch { return false }
      })
      // P3 大纲 + 树折叠：阶段可折叠，点击定位。
      const [outlineOpen, setOutlineOpen] = useState(false)
      const [collapsedPhases, setCollapsedPhases] = useState(() => new Set())
      // P3 导览：按顺序把相机依次送到每个节点。
      const [tourIndex, setTourIndex] = useState(-1)
      // 导览一站 = 一个阶段（含其子任务）；无阶段时按主干顺序逐节点。
      const tourStops = useMemo(() => {
        const nodes = current?.nodes ?? []
        const phases = nodes.filter((node) => node.kind === 'phase')
        if (phases.length > 0) {
          return phases.map((phase) => ({
            id: phase.id,
            title: phase.title,
            members: [phase.id, ...nodes.filter((node) => node.phaseId === phase.id).map((node) => node.id)],
          }))
        }
        const main = Array.isArray(current?.mainPath) && current.mainPath.length > 0
          ? current.mainPath
          : nodes.map((node) => node.id)
        return main.map((id) => ({ id, title: nodes.find((node) => node.id === id)?.title ?? id, members: [id] }))
      }, [current])

      // 把视口框到给定节点集合（导览的一站 / 阶段）
      const frameNodes = useCallback((ids) => {
        const el = surfaceRef.current
        const nodes = (current?.nodes ?? []).filter((node) => ids.includes(node.id))
        if (!el || nodes.length === 0) return
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        for (const node of nodes) {
          const rect = rectOfNode(node)
          minX = Math.min(minX, rect.x); minY = Math.min(minY, rect.y)
          maxX = Math.max(maxX, rect.x + rect.w); maxY = Math.max(maxY, rect.y + rect.h)
        }
        const PAD = 56
        const next = clampZoom(Math.min(
          (el.clientWidth - 24) / Math.max(1, maxX - minX + PAD * 2),
          (el.clientHeight - 24) / Math.max(1, maxY - minY + PAD * 2),
          1.6,
        ))
        setZoom(next)
        requestAnimationFrame(() => {
          el.scrollTo({
            left: Math.max(0, (minX - PAD) * next),
            top: Math.max(0, (minY - PAD) * next),
            behavior: 'smooth',
          })
        })
      }, [current])
      const [selectedEdgeId, setSelectedEdgeId] = useState(null)
      const [edgeMenu, setEdgeMenu] = useState(null)
      // 连线拖动：按住连线的一端拖到新锚点，松手更新该端的 fromSide/toSide。
      const [edgeDrag, setEdgeDrag] = useState(null)
      const [mermaidOpen, setMermaidOpen] = useState(false)
      const [mermaidText, setMermaidText] = useState('')
      // 反向组合：组合出的提示词与弹窗开关
      const [composeOpen, setComposeOpen] = useState(false)
      const [composeText, setComposeText] = useState('')
      const [composeWarnings, setComposeWarnings] = useState([])
      // Task 7 任务渲染态：徽章菜单开关 + block 原因输入（都不进 store——纯 UI 态）
      const [taskMenuOpen, setTaskMenuOpen] = useState(false)
      const [taskBlockOpen, setTaskBlockOpen] = useState(false)
      const [taskBlockDraft, setTaskBlockDraft] = useState('')

      // 反向组合：把当前画布交给宿主序列化成提示词，再展示出来。
      const composeToPrompt = async () => {
        if (!current) return
        try {
          const result = await api.compose(current.id)
          setComposeText(result?.text ?? '')
          setComposeWarnings(Array.isArray(result?.warnings) ? result.warnings : [])
          setComposeOpen(true)
        } catch (problem) {
          setError(problem.message)
        }
      }

      const copyMermaid = async () => {
        if (!current) return
        try {
          const result = await api.mermaidExport(current.id)
          await navigator.clipboard.writeText(result?.mermaid ?? '')
          setNotice(t.mermaidCopied)
        } catch (problem) {
          setError(problem.message)
        }
      }

      const importMermaid = async () => {
        if (mermaidText.trim() === '') return
        setBusy(true)
        try {
          const result = await api.mermaidImport(mermaidText)
          await loadFlows(true)
          adoptWorkflow(result.workflow)
          setSelectedId(result.workflow.nodes?.[0]?.id ?? null)
          setDirty(false)
          const skipped = (result.issues ?? []).length
          setNotice(skipped > 0 ? `${t.mermaidImported}（${skipped} 行跳过）` : t.mermaidImported)
          setMermaidOpen(false)
        } catch (problem) {
          setError(problem.message)
        } finally {
          setBusy(false)
        }
      }
      const [highContrast, setHighContrast] = useState(false)
      // 执行氛围（用户反馈②）：本会话 Agent 是否工作中。
      const [sessionBusy, setSessionBusy] = useState(false)
      const [showDevPanels, setShowDevPanels] = useState(false)
      // R6 确认模式（用户指令）：画布滑条状态（auto 默认——发布即确认；manual 阻塞等待）
      const [confirmModeUi, setConfirmModeUi] = useState('auto')
      // P6 主题切换（用户指令）：三档——跟随宿主（undefined）/亮（light）/暗（dark）
      const [themeOverride, setThemeOverride] = useState(undefined)
      const themeAttr = themeOverride !== undefined ? themeOverride : undefined
      // U2 框选多选（用户指令）：Alt+左键空白拖动 → 矩形相交节点进入多选集；
      // 多选集内节点可整体拖拽（复用容器拖拽的 childIds 通道），Esc/点单节点退出。
      const [selectionBox, setSelectionBox] = useState(null)
      const [multiSelectIds, setMultiSelectIds] = useState(() => new Set())
      const plan = usePlan(sessionId)
      // Task 7：任务相位单一真源（与 07-panels 注入器共用 taskStore，轮询中枢同源；
      // 头部阶段条 / 阻塞横幅 / 相位菜单只读本 store，不再自建轮询与镜像）。
      const task = useTask(sessionId)
      // taskPhase 与轮次圆点集合必须声明在 nodesView 之前——nodesView 是渲染期内联
      // 求值的 IIFE（非惰性），后声明就是 TDZ ReferenceError（同 edge-interact 守护的
      // 「惰性视图依赖声明顺序」事故类；node --check 抓不到）。
      const taskPhase = typeof task.phase === 'string' ? task.phase : 'none'
      // 轮次可视化（design §6）：publish 新追加的 sub 泳道节点带「本轮新计划」小圆点。
      // 口径说明（brief 许可二选一，取后者 + 泳道元数据约束）：
      // 宿主 taskView.history 不带节点清单，且普通 publish 每轮重建整张画布（无「追加」
      // 概念），因此不可用 roundsStarted 差推「本轮新增」；而 publishIntoLane 每轮
      // 替换 sub 泳道内容——「sub 泳道节点」恰是「publish 新追加的那一批」。
      // 无全表扫描：只遍历 lanes 元数据（≤4 条泳道 × 500 个 id 的有界数组）。
      const taskRoundDotIds = useMemo(() => {
        if (taskPhase === 'none' || taskPhase === 'disarmed') return new Set()
        const lanes = Array.isArray(current?.lanes) ? current.lanes : []
        const ids = new Set()
        for (const lane of lanes) {
          if (!lane || lane.id !== 'sub' || !Array.isArray(lane.nodeIds)) continue
          for (const id of lane.nodeIds) ids.add(id)
        }
        return ids
      }, [current?.lanes, taskPhase])
      const surfaceRef = useRef(null)
      const surfaceInnerRef = useRef(null)
      const lastConnectRef = useRef(0)
      const suppressEdgeClickRef = useRef(0)
      const sessionIdRef = useRef(sessionId)
      sessionIdRef.current = sessionId
      const [scrollFix, setScrollFix] = useState(null)
      const dragRef = useRef(null)
      const run = useRunStream(runId)

      useEffect(() => {
        // D3 内容比较：仅当 runId/runStatus/cursor 内容变化才 set——此前每次 effect 运行都传新对象，
        // useSyncExternalStore 订阅者（CanvasTabTitle 等）被无条件强制重渲染（memo 挡不住 store 驱动），
        // 父级风暴期叠加 store 通知即构成 #301 的第二条通道。
        // Task 7 拆桥：activeRun 别名已删，本 effect 直接读写的就是 taskStore 单一真源
        // （run 指针三字段与 useRunStream 同源，比较永不相差 → set 不触发，守护语义不变）。
        const cursorKey = (run.cursor ?? []).join(',')
        const same = taskStore.get()
        if (same.runId !== runId || same.runStatus !== run.runStatus || (same.cursor ?? []).join(',') !== cursorKey) {
          taskStore.set({ runId, runStatus: run.runStatus, cursor: run.cursor })
        }
      }, [runId, run.runStatus, run.cursor])

      useEffect(() => {
        let closed = false
        void api.prefs().then((result) => {
          if (closed) return
          setHighContrast(result?.prefs?.highContrast === true)
          void loadDiagnostics().then((diag) => {
            setSessionBusy(diag?.sessionBusy?.[sessionId ?? ''] === true)
          }).catch(() => {})
          setShowDevPanels(result?.prefs?.showDevPanels === true)
          if (result?.prefs?.confirmMode === 'manual' || result?.prefs?.confirmMode === 'auto') setConfirmModeUi(result.prefs.confirmMode)
          const savedZoom = Number(result?.prefs?.canvasZoom)
          if (Number.isFinite(savedZoom) && savedZoom > 0) setZoom(Math.min(2.5, Math.max(0.35, savedZoom)))
        }).catch(() => {})
        return () => {
          closed = true
        }
      }, [])

      useEffect(() => {
        const timer = setTimeout(() => {
          void api.savePrefs({ canvasZoom: zoom }).catch(() => {})
        }, 700)
        return () => clearTimeout(timer)
      }, [zoom])

      const toggleDevPanels = () => {
        setShowDevPanels((value) => {
          void api.savePrefs({ showDevPanels: !value }).catch(() => {})
          return !value
        })
      }

      const toggleContrast = async () => {
        const next = !highContrast
        setHighContrast(next)
        try {
          await api.savePrefs({ highContrast: next })
        } catch (problem) {
          setError(problem.message)
        }
      }

      const resolvePlanNow = async (action, withWorkflow) => {
        try {
          const workflow = withWorkflow && current && current.id === plan.workflowId ? current : undefined
          await resolvePlan(action, sessionId, workflow)
          setNotice(action === 'confirm' ? t.planConfirm : t.planSkip)
          setTimeout(() => setNotice(null), 1500)
        } catch (problem) {
          setError(problem.message)
        }
      }

      const loadPlanWorkflow = async () => {
        if (!plan.workflowId) return
        try {
          const full = await api.workflow(plan.workflowId)
          adoptWorkflow(full.workflow)
          setSelectedId(full.workflow.nodes?.[0]?.id ?? null)
          setDirty(false)
        } catch (problem) {
          setError(problem.message)
        }
      }


      let boundsCache = { key: null, value: null }
      // Round4：计算委托引擎 computeContentBounds，此处只保留每渲染缓存外壳
      const contentBounds = () => {
        const nodes = current?.nodes ?? []
        if (boundsCache.key === nodes) return boundsCache.value
        const value = computeContentBounds(nodes)
        boundsCache = { key: nodes, value }
        return value
      }

      const fitToContent = useCallback(() => {
        const el = surfaceRef.current
        if (!el) return
        const bounds = contentBounds()
        const next = clampZoom(Math.min((el.clientWidth - 16) / bounds.w, (el.clientHeight - 16) / bounds.h, 1.6))
        setZoom(next)
        requestAnimationFrame(() => {
          el.scrollTo({ left: bounds.x * next, top: bounds.y * next, behavior: 'smooth' })
        })
      }, [current])

      // P0：搜索匹配（标题或类型，大小写不敏感；顺序稳定 = 节点数组顺序）
      const searchMatches = useMemo(() => {
        const q = searchQuery.trim().toLowerCase()
        if (q === '') return []
        return (current?.nodes ?? []).filter((node) => String(node.title).toLowerCase().includes(q)
          || String(node.kind).toLowerCase().includes(q))
      }, [current, searchQuery])
      const searchHitIds = useMemo(() => new Set(searchMatches.map((node) => node.id)), [searchMatches])

      // P0：命中后把节点滚到视口中央（视口坐标 = 内容坐标 * zoom）
      const focusNode = useCallback((nodeId) => {
        if (!nodeId) return
        setSelectedId(nodeId)
        const el = surfaceRef.current
        const node = (current?.nodes ?? []).find((item) => item.id === nodeId)
        if (!el || !node) return
        const left = (node.pos.x + NODE_WIDTH / 2) * zoom - el.clientWidth / 2
        const top = (node.pos.y + NODE_HEIGHT / 2) * zoom - el.clientHeight / 2
        el.scrollTo({ left: Math.max(0, left), top: Math.max(0, top), behavior: 'smooth' })
      }, [current, zoom])

      // 相机状态机：idle / panning / zooming / dragging。
      // 转移带守卫——拖节点时不平移、平移时不缩放抢占，避免多套手势互相打架。
      const [cameraState, setCameraState] = useState('idle')
      const cameraStateRef = useRef('idle')
      cameraStateRef.current = cameraState
      const cameraSeqRef = useRef(0)
      // 动画结束信号（onDone）：供导览等需要串接多段相机的功能使用
      const [zoomSettled, setZoomSettled] = useState(0)
      const zoomSettleTimer = useRef(0)
      const [spaceHeld, setSpaceHeld] = useState(false)
      const spaceHeldRef = useRef(false)
      spaceHeldRef.current = spaceHeld
      const beginCamera = useCallback((next) => {
        const now = cameraStateRef.current
        if (next === 'panning' && (now === 'dragging' || now === 'zooming')) return false
        if (next === 'dragging' && now === 'panning') return false
        if (next === 'zooming' && now === 'dragging') return false
        cameraSeqRef.current += 1
        setCameraState(next)
        return true
      }, [])
      const endCamera = useCallback((expect) => {
        if (expect && cameraStateRef.current !== expect) return
        setCameraState('idle')
      }, [])

      // 拖节点期间禁止平移：复用已有的连线拖拽状态作为 dragging 信号
      useEffect(() => {
        if (connecting) beginCamera('dragging')
        else endCamera('dragging')
      }, [connecting, beginCamera, endCamera])

      // 平移手势：空格 + 左键拖拽，或中键拖拽
      useEffect(() => {
        const el = surfaceRef.current
        if (!el) return undefined
        let panning = null
        const onDown = (event) => {
          const middle = event.button === 1
          const withSpace = spaceHeldRef.current && event.button === 0
          if (!middle && !withSpace) return
          if (!beginCamera('panning')) return
          event.preventDefault()
          panning = { x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop }
          try { el.setPointerCapture(event.pointerId) } catch { /* 指针捕获失败不影响平移 */ }
        }
        const onMove = (event) => {
          if (!panning) return
          el.scrollLeft = panning.left - (event.clientX - panning.x)
          el.scrollTop = panning.top - (event.clientY - panning.y)
        }
        const onUp = () => { if (panning) { panning = null; endCamera('panning') } }
        el.addEventListener('pointerdown', onDown)
        el.addEventListener('pointermove', onMove)
        el.addEventListener('pointerup', onUp)
        el.addEventListener('pointercancel', onUp)
        return () => {
          el.removeEventListener('pointerdown', onDown)
          el.removeEventListener('pointermove', onMove)
          el.removeEventListener('pointerup', onUp)
          el.removeEventListener('pointercancel', onUp)
        }
      }, [current, beginCamera, endCamera])

      // 空格键：按住进入可平移状态（松手恢复）
      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.code !== 'Space' || event.repeat) return
          const target = event.target
          const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
          if (typing) return
          event.preventDefault()
          setSpaceHeld(true)
        }
        const onKeyUp = (event) => { if (event.code === 'Space') setSpaceHeld(false) }
        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('keyup', onKeyUp)
        return () => {
          window.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('keyup', onKeyUp)
        }
      }, [])

      // P1 相机事务：所有缩放都围绕锚点补偿滚动，
      // smooth=true 时用浏览器平滑滚动（滚轮用瞬时，避免与连续手势打架）。
      const cameraZoom = useCallback((nextRaw, options) => {
        const el = surfaceRef.current
        const next = clampZoom(Number(nextRaw))
        if (!Number.isFinite(next)) return
        // 状态机准入：拖节点时不允许缩放；缩放可抢占上一段缩放。
        if (!beginCamera('zooming')) return
        window.clearTimeout(zoomSettleTimer.current)
        zoomSettleTimer.current = window.setTimeout(() => {
          endCamera('zooming')
          setZoomSettled((value) => value + 1)
        }, 240)
        setZoom((prev) => {
          if (next === prev) return prev
          const cx = options?.anchor?.x ?? (el ? el.clientWidth / 2 : 0)
          const cy = options?.anchor?.y ?? (el ? el.clientHeight / 2 : 0)
          if (el) setScrollFix({ prev, next, cx, cy, left: el.scrollLeft, top: el.scrollTop, smooth: options?.smooth === true })
          return next
        })
      }, [beginCamera, endCamera])

      // P0：Ctrl/Cmd+F 聚焦搜索框，Esc 清空（R7.3 输入框守卫：焦点在可编辑元素内时不劫持）
      const inEditable = (target) => {
        const tag = target?.tagName
        return tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable === true
      }
      useEffect(() => {
        const onKey = (event) => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
            if (inEditable(event.target)) return
            event.preventDefault()
            searchInputRef.current?.focus()
            return
          }
          if (event.key === 'Escape' && String(searchQuery).length > 0) {
            setSearchQuery('')
            setSearchIndex(0)
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [searchQuery])

      useEffect(() => {
        const el = surfaceRef.current
        if (!el) return undefined
        const onWheel = (event) => {
          if (!(event.ctrlKey || event.metaKey)) return
          event.preventDefault()
          const rect = el.getBoundingClientRect()
          const cx = event.clientX - rect.left
          const cy = event.clientY - rect.top
          setZoom((prev) => {
            const next = clampZoom(prev * (event.deltaY < 0 ? 1.12 : 0.89))
            if (next !== prev) setScrollFix({ prev, next, cx, cy, left: el.scrollLeft, top: el.scrollTop })
            return next
          })
        }
        el.addEventListener('wheel', onWheel, { passive: false })
        return () => el.removeEventListener('wheel', onWheel)
      }, [current])

      // P1 视口框重绘：滚动/缩放时直接写 style，避免整棵画布重渲染。
      useEffect(() => {
        const el = surfaceRef.current
        const view = thumbViewRef.current
        if (!el || !view) return undefined
        let raf = 0
        const paint = () => {
          const bounds = contentBounds()
          // R6 渲染稳定性：surface 尺寸随内容动态扩展（默认 2400×1600 起，节点超出时跟随
          // contentBounds——此前固定尺寸导致全屏/大图时连线被裁剪丢失）
          const surfaceEl = surfaceInnerRef.current
          if (surfaceEl) {
            const w = Math.max(2400, Math.ceil((bounds.x + bounds.w + 200) * zoom))
            const h = Math.max(1600, Math.ceil((bounds.y + bounds.h + 200) * zoom))
            if (surfaceEl.style.width !== w + 'px') surfaceEl.style.width = w + 'px'
            if (surfaceEl.style.height !== h + 'px') surfaceEl.style.height = h + 'px'
          }
          const scale = Math.min(124 / bounds.w, 84 / bounds.h)
          // 滚动量是缩放后坐标 → 除以 zoom 回到内容坐标
          view.style.left = (4 + (el.scrollLeft / zoom - bounds.x) * scale) + 'px'
          view.style.top = (4 + (el.scrollTop / zoom - bounds.y) * scale) + 'px'
          view.style.width = Math.max(6, (el.clientWidth / zoom) * scale) + 'px'
          view.style.height = Math.max(4, (el.clientHeight / zoom) * scale) + 'px'
        }
        paint()
        const onScroll = () => { if (!raf) raf = requestAnimationFrame(paint) }
        el.addEventListener('scroll', onScroll, { passive: true })
        return () => {
          el.removeEventListener('scroll', onScroll)
          if (raf) cancelAnimationFrame(raf)
        }
      }, [current, zoom])

      useEffect(() => {
        const el = surfaceRef.current
        if (!el || !scrollFix) return
        const scale = scrollFix.next / scrollFix.prev
        const left = (scrollFix.left + scrollFix.cx) * scale - scrollFix.cx
        const top = (scrollFix.top + scrollFix.cy) * scale - scrollFix.cy
        // 边界约束：不滚出内容区（浏览器自身会夹住上限，这里补下限与平滑）。
        const nextLeft = Math.max(0, left)
        const nextTop = Math.max(0, top)
        if (scrollFix.smooth === true) {
          el.scrollTo({ left: nextLeft, top: nextTop, behavior: 'smooth' })
        } else {
          el.scrollLeft = nextLeft
          el.scrollTop = nextTop
        }
        setScrollFix(null)
      }, [scrollFix])

      const keyHandlerRef = useRef(null)
      const onKey = (event) => {
          if (event.key === 'Escape' && connecting) {
            setConnecting(null)
            setPointerPos(null)
            return
          }
          // H5：Esc 退出多选（注释承诺「Esc/点单节点退出」，此前未实现——陈旧多选让单节点拖拽带着整份集合位移）
          if (event.key === 'Escape' && multiSelectIds && multiSelectIds.size > 0) {
            setMultiSelectIds(new Set())
          }
          // R6 取消选中：Esc 先退连线、再退选中边
          if (event.key === 'Escape' && selectedEdgeId) {
            setSelectedEdgeId(null)
            return
          }
          // R6 Ctrl/Cmd+Z 回撤上一步（R7.3 的可编辑元素守卫在 onKey 入口已生效）
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !event.shiftKey) {
            event.preventDefault()
            undo()
            return
          }
          // R7.3 焦点在可编辑元素内时不劫持任何画布快捷键（浏览器缩放/搜索等归浏览器）
          if (inEditable(event.target)) return
          // Delete/Backspace 删除选中的边（此前唯一删除入口是右键菜单）；输入框内不拦截
          const keyTag = event.target?.tagName
          if ((event.key === 'Delete' || event.key === 'Backspace') && keyTag !== 'INPUT' && keyTag !== 'TEXTAREA') {
            // U3（用户指令）：Delete 删除选中对象——边优先，其次节点（级联清理出边/入边，
            // 子节点提升为顶层并保留）。经 mutate 自动入回撤栈。
            if (selectedEdgeId) {
              event.preventDefault()
              mutate((wf) => {
                wf.edges = wf.edges.filter((item) => item.id !== selectedEdgeId)
                return wf
              })
              setSelectedEdgeId(null)
              return
            }
            if (selectedId) {
              const node = (current?.nodes ?? []).find((item) => item.id === selectedId)
              if (node) {
                event.preventDefault()
                mutate((wf) => {
                  const childIds = new Set(wf.nodes.filter((item) => item.parentId === selectedId || item.phaseId === selectedId).map((item) => item.id))
                  // 子节点提升：解除归属，位置原样（避免内容丢失）
                  wf.nodes = wf.nodes
                    .filter((item) => item.id !== selectedId)
                    .map((item) => (childIds.has(item.id)
                      ? { ...item, parentId: undefined, phaseId: undefined }
                      : item))
                  wf.edges = wf.edges.filter((edge) => edge.from !== selectedId && edge.to !== selectedId)
                  if (wf.entry === selectedId) wf.entry = wf.nodes[0]?.id ?? ''
                  return wf
                })
                setSelectedId(null)
                return
              }
            }
          }
          if (!(event.ctrlKey || event.metaKey)) return
          if (event.key === '0') {
            event.preventDefault()
            fitToContent()
          } else if (event.key === '=' || event.key === '+') {
            event.preventDefault()
            cameraZoom(zoom * 1.15, { smooth: true })
          } else if (event.key === '-') {
            event.preventDefault()
            cameraZoom(zoom / 1.15, { smooth: true })
          } else if (event.key === '1') {
            event.preventDefault()
            fitToContent()
          } else if (event.key === '2') {
            event.preventDefault()
            const main = Array.isArray(current?.mainPath) ? current.mainPath : []
            if (main.length > 0) frameNodes(main)
          } else if (event.key === '3') {
            event.preventDefault()
            const stop = tourStops[tourIndex >= 0 ? tourIndex : 0]
            if (stop) frameNodes(stop.members)
          }
        }
      keyHandlerRef.current = onKey
      // M6：监听只挂一次——onKey 每渲染新建（闭包捕获最新 state），
      // 经 ref 转发；此前 deps 含 zoom/current/connecting 等，缩放/拖拽即重绑。
      useEffect(() => {
        const wrap = (event) => keyHandlerRef.current?.(event)
        window.addEventListener('keydown', wrap)
        return () => window.removeEventListener('keydown', wrap)
      }, [])
      // R6.5' 说明：主快捷键 effect 仍随依赖重建，但拖拽期的高频来源是 current——
      // 已由 R2.1 消除（拖拽不再每 move 改 current），此处保留依赖以维持语义正确性。

      useEffect(() => {
        if (!flowMenu) return undefined
        const close = () => setFlowMenu(null)
        window.addEventListener('mousedown', close)
        return () => window.removeEventListener('mousedown', close)
      }, [flowMenu])

      useEffect(() => {
        if (!moreOpen) return undefined
        const close = (event) => {
          const target = event.target
          if (target?.closest?.('.daf-more-menu') || target?.closest?.('[data-more-toggle]')) return
          setMoreOpen(false)
        }
        window.addEventListener('mousedown', close)
        return () => window.removeEventListener('mousedown', close)
      }, [moreOpen])

      // 流程管理的关闭交互由 RightDrawer 自带（遮罩点击 / Esc），无需额外的外部点击监听
      // ——旧监听豁免的是已删除的 .daf-flow-dock 类，会让抽屉内部点击也触发关闭（打开即关）。

      useEffect(() => {
        if (!edgeMenu) return undefined
        const close = () => setEdgeMenu(null)
        window.addEventListener('mousedown', close)
        return () => window.removeEventListener('mousedown', close)
      }, [edgeMenu])

      const listParam = () => (showArchivedRef.current ? 'all' : undefined)

      const archiveFlowById = async (flow) => {
        try {
          await api.archiveWorkflow(flow.id)
          if (current?.id === flow.id) await loadFlows(true)
          else await loadFlows(listParam())
        } catch (problem) {
          setError(problem.message)
        }
      }

      const restoreFlowById = async (flow) => {
        try {
          await api.restoreWorkflow(flow.id)
          await loadFlows(listParam())
        } catch (problem) {
          setError(problem.message)
        }
      }

      // 批量操作（一次请求）：完成后刷新列表；当前画布被删则清空选中
      const batchOperation = async (action, ids) => {
        try {
          await api.batchWorkflows(action, ids)
          if (action === 'delete' && current && ids.includes(current.id)) {
            setCurrent(null)
            setSelectedId(null)
          }
          setNotice(`${t.batchDone}: ${ids.length}`)
          const list = await api.workflows(showArchivedRef.current ? 'all' : undefined)
          setFlows(list)
        } catch (problem) {
          setError(problem.message)
        }
      }

      const duplicateFlow = async (flow) => {
        try {
          await api.createWorkflow(`${flow.name} ${t.duplicate}`, flow.id)
          await loadFlows(true)
        } catch (problem) {
          setError(problem.message)
        }
      }

      // needsLayout 消费：宿主不做布局（布局只在客户端），泳道追加/合并产物会带
      // needsLayout 标记；加载到标记画布时自动整理一次并清除标记。
      // 同一 updatedAt 只布局一次——避免轮询反复重排，用户拖动位置被重置。
      const laidOutRef = useRef(new Map())
      const adoptWorkflow = (wf) => {
        if (!wf) return
        if (wf.needsLayout === true && laidOutRef.current.get(wf.id) !== wf.updatedAt) {
          laidOutRef.current.set(wf.id, wf.updatedAt)
          setCurrent({ ...autoLayout(wf), needsLayout: false })
          return
        }
        setCurrent(wf)
      }

      // 手动合并（用户指令①）：把选中的 ≥2 个流程串成一张新画布；源画布保留。
      const mergeFlows = async (ids) => {
        if (!Array.isArray(ids) || ids.length < 2) {
          setNotice(t.mergeNeedTwo)
          return
        }
        try {
          const result = await api.mergeWorkflows(ids)
          await loadFlows(true)
          if (result?.workflow) {
            adoptWorkflow(result.workflow)
            setSelectedId(result.workflow.id)
          }
          setNotice(t.mergeDone)
        } catch (problem) {
          setError(problem.message)
        }
      }

      // R6 #301 断环（真机 LOOP#301 定位：changed: updatedAt）：轮询 deps 不含 updatedAt——
      // adopt 回来的 updatedAt 每次不同会使 effect 热情重启并立即再 tick（17ms 一次 → 59 渲染/秒）。
      // updatedAt 比较留在 tick 内部（target 分支），只影响采纳判断、不触发重启。
      useEffect(() => {
        let closed = false
        const tick = async () => {
          try {
            const list = await api.workflows(showArchivedRef.current ? 'all' : undefined)
            if (closed) return
            const items = list.workflows ?? []
            failures = 0
            const signature = flowsSignature(items)
            setFlows((prev) => (flowsSignature(prev) === signature ? prev : items))
            if (dirty || run.runStatus !== 'idle') return
            const sessionFlow = sessionId ? items.find((item) => item.sessionId === sessionId && !item.archivedAt) : undefined
            const mine = items.find((item) => item.id === current?.id)
            // userOverride 时跳过 sessionFlow 拽回分支；当前画布的服务端更新仍跟随
            const target = !canvasOverrideRef.current && sessionFlow && sessionFlow.id !== current?.id
              ? sessionFlow
              : mine && current && mine.updatedAt && mine.updatedAt !== current.updatedAt
                ? mine
                : null
            if (!target) return
            const full = await api.workflow(target.id)
            if (closed) return
            adoptWorkflow(full.workflow)
            setSelectedId(full.workflow.nodes?.[0]?.id ?? null)
            setDirty(false)
          } catch {
            failures += 1
          }
        }
        let failures = 0
        let timer = null
        const loop = async () => {
          await tick()
          if (!closed) timer = setTimeout(loop, pollDelay(4000, failures))
        }
        void loop()
        return () => {
          closed = true
          if (timer) clearTimeout(timer)
        }
      }, [current?.id, dirty, run.runStatus, sessionId])

      const lastPlanWorkflowRef = useRef(null)
      useEffect(() => {
        if (plan.status !== 'awaiting' || !plan.workflowId) return
        if (lastPlanWorkflowRef.current === plan.workflowId) return
        if (dirty) return
        lastPlanWorkflowRef.current = plan.workflowId
        void loadPlanWorkflow()
      }, [plan.status, plan.workflowId, dirty])

      const loadFlows = useCallback(async (keepCurrent) => {
        try {
          const list = await api.workflows(showArchivedRef.current ? 'all' : undefined)
          const items = list.workflows ?? []
          setFlows(items)
          if (!keepCurrent && items.length > 0) {
            const active = sessionIdRef.current
            const preferred = (active ? items.find((item) => item.sessionId === active && !item.archivedAt) : undefined) ?? items[0]
            const full = await api.workflow(preferred.id)
            adoptWorkflow(full.workflow)
            setSelectedId(full.workflow.nodes?.[0]?.id ?? null)
            setDirty(false)
            setIssues([])
            setError(null)
          }
        } catch (problem) {
          setError(problem.message)
        }
      }, [])

      useEffect(() => {
        void loadFlows(false)
      }, [loadFlows])

      // 用户主动切换画布标记：pickFlow 打开非本会话画布后，轮询不再强制拽回 session 画布
      // （修复：此前最迟 4s 被 adopt 回 session 画布并重置选择）。切回本会话画布时复位。
      const canvasOverrideRef = useRef(false)
      const pickFlow = async (id) => {
        if (dirty && !window.confirm(t.confirmDiscard)) return
        try {
          const full = await api.workflow(id)
          canvasOverrideRef.current = Boolean(sessionIdRef.current) && full.workflow.sessionId !== sessionIdRef.current
          adoptWorkflow(full.workflow)
          setSelectedId(full.workflow.nodes?.[0]?.id ?? null)
          setDirty(false)
          setIssues([])
          setError(null)
          setRunId(null)
        } catch (problem) {
          setError(problem.message)
        }
      }

      // R6 回撤栈：mutate 前捕获变更前画布（上限 50），undo 弹出恢复（redo 对称）。
      // 仅覆盖 mutate 通道（拖拽 DOM 直写在 pointerup 结算时也走 mutate ✓）。
      const undoStackRef = useRef([])
      const redoStackRef = useRef([])
      const [undoTick, setUndoTick] = useState(0)
      // R6 兜底策略（132 节点多泳道崩溃视频）：视图级安全包装——单个视图渲染抛错时
      // 降级为空数组 + 错误提示条，不再让一个视图的异常拖垮整个画布（此前白屏→灰屏→内容丢失）。
      const safeView = (name, build) => {
        try {
          return build()
        } catch (error) {
          // #301 根治（真机 LOOP#301：合并后流程点「自动整理」→ Minified React error #301：
          // 渲染期同步 setState 是 React #301 的直接机制）。渲染期调 setState 时 React
          // 不等事件/effect、立即重渲染本组件；若每轮渲染都排下更新（无收敛条件——
          // 如此处：数据没变 → 视图同样 throw → 同样上报），25 轮后抛
          // "Too many re-renders"。降级上报因此移出渲染期（微任务）：setState 发生在
          // 渲染之外，同值上报由 React eager bailout 收敛，渲染期排更新数归零。
          queueMicrotask(() => setError(`${name} 渲染失败已降级：${error instanceof Error ? error.message : String(error)}`.slice(0, 120)))
          return null
        }
      }


      const mutate = useCallback((mutator) => {
        setCurrent((prev) => {
          if (!prev) return prev
          undoStackRef.current.push(clone(prev))
          if (undoStackRef.current.length > 50) undoStackRef.current.shift()
          redoStackRef.current.length = 0
          const next = mutator(clone(prev))
          return next
        })
        setDirty(true)
        setUndoTick((tick) => tick + 1)
      }, [])
      const canUndo = undoStackRef.current.length > 0
      const undo = useCallback(() => {
        const prev = undoStackRef.current.pop()
        if (!prev) return
        setCurrent((cur) => {
          if (cur) redoStackRef.current.push(clone(cur))
          return prev
        })
        setDirty(true)
        setUndoTick((tick) => tick + 1)
      }, [undoTick])

      const applyLayout = (value) => {
        mutate((wf) => layoutWorkflow(wf, value))
        setNotice(`${t.layout}: ${t[`layout_${value}`] ?? value}`)
      }

      const pinnedCount = (current?.nodes ?? []).filter((node) => node.pos?.pinned === true).length

      const nextLayoutName = () => {
        const order = ['chain', 'tb', 'star', 'radial']
        const now = current?.layout ?? 'chain'
        return order[(order.indexOf(now) + 1) % order.length]
      }

      const relayoutPlan = async () => {
        if (!current || (plan.workflowId && current.id !== plan.workflowId)) await loadPlanWorkflow()
        applyLayout(nextLayoutName())
      }

      const lastSnapshotRef = useRef(null)
      const [diff, setDiff] = useState(null)
      useEffect(() => {
        if (!current) return undefined
        const snapshot = {
          turn: current.turn ?? 0,
          nodes: new Map(current.nodes.map((node) => [node.id, { x: node.pos?.x ?? 0, y: node.pos?.y ?? 0, title: node.title }])),
        }
        const previous = lastSnapshotRef.current
        lastSnapshotRef.current = snapshot
        if (!previous || previous.turn === snapshot.turn) return undefined
        setCurrent((prev) => (prev && prev.turn === snapshot.turn ? layoutWorkflow(prev, prev.layout ?? 'chain') : prev))
        const added = new Set()
        const moved = new Set()
        const removed = []
        for (const [id, node] of snapshot.nodes) {
          const before = previous.nodes.get(id)
          if (!before) {
            added.add(id)
            continue
          }
          if (Math.abs(before.x - node.x) > 8 || Math.abs(before.y - node.y) > 8) moved.add(id)
        }
        for (const [id, node] of previous.nodes) {
          if (!snapshot.nodes.has(id)) removed.push({ id, title: node.title, x: node.x, y: node.y })
        }
        if (added.size === 0 && moved.size === 0 && removed.length === 0) return undefined
        setDiff({ added, moved, removed, turn: snapshot.turn })
        const timer = setTimeout(() => setDiff(null), 6000)
        return () => clearTimeout(timer)
      }, [current?.id, current?.turn])

      const createFlow = async () => {
        setBusy(true)
        try {
          const created = await api.createWorkflow()
          await loadFlows(true)
          setCurrent(created.workflow)
          setSelectedId(created.workflow.nodes?.[0]?.id ?? null)
          setDirty(false)
          setIssues([])
        } catch (problem) {
          setError(problem.message)
        } finally {
          setBusy(false)
        }
      }

      const saveFlow = async () => {
        if (!current) return
        setBusy(true)
        try {
          await api.saveWorkflow(current.id, current)
          setDirty(false)
          setNotice(t.saved)
          setTimeout(() => setNotice(null), 1800)
          await loadFlows(true)
        } catch (problem) {
          setError(problem.message)
        } finally {
          setBusy(false)
        }
      }

      const archiveCurrent = async () => {
        if (!current) return
        try {
          await api.archiveWorkflow(current.id)
          await loadFlows(true)
        } catch (problem) {
          setError(problem.message)
        }
      }

      const deleteCurrent = () => {
        if (!current) return
        if (current.archivedAt) {
          setPurgePendingId(current.id)
          setFlowDock(true)
          return
        }
        void (async () => {
          try {
            await api.archiveWorkflow(current.id)
            setNotice(t.archivedNotice)
            await loadFlows(listParam())
          } catch (problem) {
            setError(problem.message)
          }
        })()
      }

      const [purgePendingId, setPurgePendingId] = useState(null)
      const flowsRef = useRef(flows)
      flowsRef.current = flows

      const requestPurge = (flow) => {
        setPurgePendingId(flow.id)
      }

      const purgeFlowNow = async (flow) => {
        try {
          await api.deleteWorkflow(flow.id)
          if (current?.id === flow.id) {
            setCurrent(null)
            setSelectedId(null)
            setRunId(null)
          }
          await loadFlows(listParam())
        } catch (problem) {
          setError(problem.message)
        }
      }

      useEffect(() => {
        if (!purgePendingId) return undefined
        const timer = setTimeout(() => {
          const flow = (flowsRef.current ?? []).find((item) => item.id === purgePendingId)
          setPurgePendingId(null)
          if (flow) void purgeFlowNow(flow)
        }, 3000)
        return () => clearTimeout(timer)
      }, [purgePendingId])


      const activeFlowCount = flows.filter((item) => !item.archivedAt).length

      const sideAbbr = (side) => String(side)
        .replace('top-right', 'TR').replace('top-left', 'TL')
        .replace('bottom-right', 'BR').replace('bottom-left', 'BL')
        .replace('top', 'T').replace('bottom', 'B').replace('right', 'R').replace('left', 'L')
      const selectedEdge = selectedEdgeId ? (current?.edges ?? []).find((item) => item.id === selectedEdgeId) : null

      const edgeMenuView = edgeMenu
        ? h('div', { className: 'daf-flow-menu', style: { position: 'fixed', left: edgeMenu.x, top: edgeMenu.y, zIndex: 60 } },
            h(Btn, { onClick: () => { setSelectedEdgeId(edgeMenu.id); setEdgeMenu(null) } }, t.edgeAnchors),
            h(Btn, { onClick: () => { mutate((wf) => { const target = wf.edges.find((item) => item.id === edgeMenu.id); if (target) delete target.customPath; return wf }); setEdgeMenu(null) } }, t.edgeStraight),
            h(Btn, { onClick: () => { mutate((wf) => { const target = wf.edges.find((item) => item.id === edgeMenu.id); if (target) target.color = ((Number.isFinite(Number(target.color)) ? Number(target.color) : -1) + 1) % EDGE_PALETTE_SIZE; return wf }); setEdgeMenu(null) } }, t.edgeColor),
            h(Btn, { variant: 'danger', onClick: () => { mutate((wf) => { wf.edges = wf.edges.filter((item) => item.id !== edgeMenu.id); return wf }); setEdgeMenu(null) } }, t.deleteEdge))
        : null

      const [experiences, setExperiences] = useState([])
      const loadExperiences = async () => {
        try {
          const result = await api.experiences(props.workspaceId, sessionCwd(ctx, sessionId, props))
          setExperiences(result?.experiences ?? [])
        } catch {
          setExperiences([])
        }
      }
      useEffect(() => {
        if (plan.status !== 'awaiting') {
          setExperiences([])
          return undefined
        }
        void loadExperiences()
        return undefined
      }, [plan.status])

      const saveExperience = async () => {
        if (!current) return
        setBusy(true)
        try {
          await api.saveExperience({
            workspaceId: props.workspaceId,
            cwd: sessionCwd(ctx, sessionId, props),
            title: current.name,
            workflowJson: current,
            turn: plan.turn,
          })
          setNotice(t.experienceSaved)
          await loadExperiences()
        } catch (problem) {
          setError(problem.message)
        } finally {
          setBusy(false)
        }
      }

      const adoptExperience = async (experience) => {
        setBusy(true)
        try {
          await api.adoptExperience(experience.id)
          if (plan.workflowId && experience.workflowJson) {
            await api.saveWorkflow(plan.workflowId, {
              ...experience.workflowJson,
              id: plan.workflowId,
              sessionId: sessionIdRef.current,
              turn: plan.turn,
            })
          }
          setNotice(`${t.experienceAdopted}: ${experience.title}`)
          await loadPlanWorkflow()
          await loadExperiences()
        } catch (problem) {
          setError(problem.message)
        } finally {
          setBusy(false)
        }
      }

      const experienceCards = (plan.status === 'awaiting' && experiences.length > 0)
        ? h('div', { className: 'daf-exp-cards' },
            h('div', { className: 'daf-muted' }, t.experienceLead),
            experiences.slice(0, 6).map((experience) => h('button', {
              key: experience.id,
              type: 'button',
              className: 'daf-exp-card',
              title: `${t.experienceAdopted} · ${t.turnLabel} ${experience.turn ?? 0}`,
              onClick: () => void adoptExperience(experience),
            },
              h('span', { className: 'daf-exp-card-title' }, experience.title),
              h('span', { className: 'daf-muted' }, `×${experience.adoptions ?? 0}`))))
        : null

      // P2：SVG 文本 + 尺寸（纯函数，供 SVG / PNG 两种导出复用）
      const buildFlowSvg = () => {
        if (!current) return null
        const PAD = 40
        const W = 220, H = 96
        let bx = Infinity, by = Infinity, br = 0, bb = 0
        for (const n of current.nodes) {
          bx = Math.min(bx, n.pos.x); by = Math.min(by, n.pos.y)
          br = Math.max(br, n.pos.x + W); bb = Math.max(bb, n.pos.y + H)
        }
        const w = br - bx + PAD * 2, h = bb - by + PAD * 2
        const ox = PAD - bx, oy = PAD - by
        // 修复：此前三个 replace 均为自替换（转义实体在历史搬运中丢失），标题含 &/< 的节点导出 SVG/PNG 损坏
        const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        let svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">'
        svg += '<rect width="100%" height="100%" fill="' + EXPORT_BACKGROUND + '"/>'
        svg += '<defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#666"/></marker></defs>'
        for (const e of current.edges) {
          const from = current.nodes.find((n) => n.id === e.from)
          const to = current.nodes.find((n) => n.id === e.to)
          if (!from || !to) continue
          const x1 = ox + from.pos.x + W / 2, y1 = oy + from.pos.y + H / 2
          const x2 = ox + to.pos.x + W / 2, y2 = oy + to.pos.y + H / 2
          svg += '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="#999" stroke-width="1.5" marker-end="url(#arrow)"/>'
        }
        for (const n of current.nodes) {
          const nx = ox + n.pos.x, ny = oy + n.pos.y
          svg += '<rect x="' + nx + '" y="' + ny + '" width="' + W + '" height="' + H + '" rx="8" fill="#f8f9fa" stroke="#ccc"/>'
          svg += '<text x="' + (nx + 10) + '" y="' + (ny + 20) + '" font-size="12" fill="#333">' + esc(n.title) + '</text>'
          svg += '<text x="' + (nx + 10) + '" y="' + (ny + 36) + '" font-size="10" fill="#999">' + esc(n.kind) + '</text>'
        }
        svg += '</svg>'
        return { svg, w, h }
      }

      const downloadBlob = (blob, name) => {
        const link = document.createElement('a')
        link.href = URL.createObjectURL(blob)
        link.download = name
        link.click()
        URL.revokeObjectURL(link.href)
      }

      const exportSvg = () => {
        const built = buildFlowSvg()
        if (!built) return
        downloadBlob(new Blob([built.svg], { type: 'image/svg+xml' }), (current?.name || 'flow') + '.svg')
        setNotice(t.exportSvg + ' ✓')
      }

      // P2 4× 栅格导出（吸收该机制的无依赖技巧：把 SVG 的 width/height 放大 4 倍，
      // 浏览器按该分辨率原生栅格化矢量，drawImage 再画到 Canvas——不需要任何第三方库。）
      const exportPng = async () => {
        const built = buildFlowSvg()
        if (!built) return
        const SCALE = 4
        const head = '<svg xmlns="http://www.w3.org/2000/svg" width="' + built.w + '" height="' + built.h + '"'
        const sharp = built.svg.replace(head,
          '<svg xmlns="http://www.w3.org/2000/svg" width="' + (built.w * SCALE) + '" height="' + (built.h * SCALE) + '"')
        const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sharp)
        try {
          const image = new Image()
          await new Promise((resolve, reject) => {
            image.onload = resolve
            image.onerror = reject
            image.src = url
          })
          const canvas = document.createElement('canvas')
          canvas.width = Math.round(built.w * SCALE)
          canvas.height = Math.round(built.h * SCALE)
          const context = canvas.getContext('2d')
          context.fillStyle = EXPORT_BACKGROUND
          context.fillRect(0, 0, canvas.width, canvas.height)
          context.drawImage(image, 0, 0, canvas.width, canvas.height)
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
          if (!blob) return
          downloadBlob(blob, (current?.name || 'flow') + '.png')
          setNotice(t.exportPng + ' ✓')
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        }
      }

      // 流程管理：贴屏右侧、与画布等高的抽屉（与 Mermaid 导入一致的交互与动效）。
      const flowDockView = flowDock
        ? h(RightDrawer, { title: t.flowDock, onClose: () => setFlowDock(false) },
            h(FlowManager, {
              flows, current, sessionId, t, h, Icon, Btn,
              pickFlow, duplicateFlow, restoreFlowById, archiveFlowById, requestPurge,
              flowMenu, setFlowMenu, purgePendingId, setPurgePendingId,
              showArchived, setShowArchived, batchOperation, mergeFlows,
            }))
        : null

      const moreMenu = h('div', { className: 'daf-flow-menu daf-more-menu' },
        h(Btn, { onClick: () => { setMoreOpen(false); void validate() }, disabled: busy || !current }, h(Icon, { name: 'check', size: 12 }), t.validate),
        h(Btn, { onClick: () => { setMoreOpen(false); if (current) mutate((wf) => autoLayout(wf)) }, disabled: !current, title: t.layoutPinned }, h(Icon, { name: 'refresh', size: 12 }), t.autoLayout),
        h('div', { className: 'daf-more-group', role: 'group', 'aria-label': t.layout },
          ['chain', 'tb', 'star', 'radial'].map((value) => h('button', {
            key: value,
            type: 'button',
            // R2 二轮审计：原对象 className/title 写了两遍（前一组被后一组覆盖的死属性）——删前组
            className: `daf-layout-btn daf-tip${(current?.layout ?? 'chain') === value ? ' is-on' : ''}`,
            'data-tip': `${t.layout}: ${t[`layout_${value}`] ?? value}`,
            disabled: !current,
            onClick: () => applyLayout(value),
          }, t[`layout_${value}`] ?? value))),
        h(Btn, { onClick: () => { setMoreOpen(false); void copyMermaid() }, disabled: !current }, t.mermaidCopy),
        h(Btn, { onClick: () => void exportSvg(), disabled: !current, title: t.exportSvg }, t.exportSvg),
        h(Btn, { onClick: () => void exportPng(), disabled: !current, title: t.exportPng }, t.exportPng),
        h(Btn, { onClick: () => void composeToPrompt(), disabled: !current, title: t.composeHint }, t.compose),
        h(Btn, {
          onClick: () => setMotionOff((value) => !value),
          title: t.motionHint,
          'aria-pressed': String(motionOff),
          className: motionOff ? 'daf-btn-dev is-on' : 'daf-btn-dev',
        }, t.motion + ' · ' + (motionOff ? t.off : t.on)),
        h(Btn, { onClick: () => setOutlineOpen((value) => !value), 'aria-pressed': String(outlineOpen), title: t.outline }, t.outline),
        h(Btn, { onClick: () => tourGo(tourIndex >= 0 ? -1 : 0), disabled: !current, 'aria-pressed': String(tourIndex >= 0), title: t.tourHint }, t.tour),
        h(Btn, { onClick: () => { setMoreOpen(false); setMermaidText(''); setMermaidOpen(true) } }, t.mermaidImport),
        h(Btn, { onClick: () => setCompact((value) => !value) }, `${t.compact}: ${compact ? t.on : t.off}`),
        h(Btn, { onClick: toggleContrast }, `${t.contrast}: ${highContrast ? t.on : t.off}`),
        // P6 主题切换（用户指令）：三档——跟随宿主（auto）/亮（light）/暗（dark）
        h('div', { className: 'daf-more-group', role: 'group', 'aria-label': 'Theme' },
          ['auto', 'light', 'dark'].map((mode) => h('button', {
            key: mode,
            type: 'button',
            className: `daf-layout-btn daf-tip${(themeOverride ?? 'auto') === mode ? ' is-on' : ''}`,
            'data-tip': mode === 'auto' ? 'Follow host theme' : mode === 'light' ? 'Light theme' : 'Dark theme',
            onClick: () => setThemeOverride(mode === 'auto' ? undefined : mode),
          }, mode === 'auto' ? 'Auto' : mode === 'light' ? '☀ Light' : '🌙 Dark'))))

      const validate = async () => {
        if (!current) return
        setBusy(true)
        try {
          if (dirty) await api.saveWorkflow(current.id, current)
          const result = await api.validate(current.id, sessionId)
          // 路由探针与宿主校验合并：宿主查结构/端口，客户端查实际路径质量。
          const merged = [...(result.issues ?? []), ...probeRoutes()]
          setIssues(merged)
          if (!showDevPanels) {
            const errs = merged.filter((issue) => issue.level === 'error').length
            const warns = merged.length - errs
            // finalize 门禁：0 错误 = 可运行
            setNotice(errs === 0 ? `✓ ${t.validate} · ${t.validateRunnable}（${warns} W）` : `${t.validate}: ${errs} E / ${warns} W`)
          }
          setDirty(false)
        } catch (problem) {
          setError(problem.message)
        } finally {
          setBusy(false)
        }
      }

      const startRun = async () => {
        if (!current) return
        setBusy(true)
        try {
          if (dirty) await api.saveWorkflow(current.id, current)
          const result = await api.startRun(current.id, sessionId, current.vars ?? {}, props.workspaceId)
          setRunId(result.runId)
          setPaused(false)
          setDirty(false)
        } catch (problem) {
          setError(problem.message)
        } finally {
          setBusy(false)
        }
      }

      const control = async (action, extra) => {
        if (!runId) return
        try {
          await api.control(runId, action, extra)
          if (action === 'pause') setPaused(true)
          if (action === 'resume' || action === 'cancel') setPaused(false)
        } catch (problem) {
          setError(problem.message)
        }
      }

      // R2.1 拖拽 DOM 直写：move 期间只写被拖节点（及容器子节点）的 transform，
      // 不做 setCurrent——此前每 move 全量 setState 会重建 obstacleGrid/lane Map 并把
      // routeCache 整体作废（O(E×路由)/move）。pointerup 一次 mutate 结算最终位置。
      const nodeElsRef = useRef(new Map())
      useEffect(() => {
        const onMove = (event) => {
          const drag = dragRef.current
          if (!drag) return
          const dx = (event.clientX - drag.px) / drag.zoom
          const dy = (event.clientY - drag.py) / drag.zoom
          drag.mx = Math.max(0, Math.round(drag.x + dx))
          drag.my = Math.max(0, Math.round(drag.y + dy))
          drag.mdx = dx
          drag.mdy = dy
          const el = nodeElsRef.current.get(drag.id)
          if (el) el.style.transform = `translate3d(${drag.mx}px, ${drag.my}px, 0)`
          for (const childId of drag.childIds ?? []) {
            const child = drag.childStart.get(childId)
            const childEl = nodeElsRef.current.get(childId)
            if (child && childEl) childEl.style.transform = `translate3d(${Math.max(0, Math.round(child.x + dx))}px, ${Math.max(0, Math.round(child.y + dy))}px, 0)`
          }
          if (!drag.dirtySet) {
            drag.dirtySet = true
            setDirty(true)
          }
        }
        const onUp = () => {
          const drag = dragRef.current
          dragRef.current = null
          suppressEdgeClickRef.current = Date.now()
          if (!drag || drag.mx === undefined) return
          setCurrent((prev) => {
            if (!prev) return prev
            const node = prev.nodes.find((item) => item.id === drag.id)
            if (!node) return prev
            return { ...prev, nodes: prev.nodes.map((item) => {
              if (item.id === drag.id) return { ...item, pos: { ...item.pos, x: drag.mx, y: drag.my, pinned: true } }
              if (drag.childIds?.has(item.id) && item.pos?.pinned !== true) {
                const start = drag.childStart.get(item.id)
                return { ...item, pos: { ...item.pos, x: Math.max(0, Math.round(start.x + drag.mdx)), y: Math.max(0, Math.round(start.y + drag.mdy)) } }
              }
              return item
            }) }
          })
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        return () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
        }
      }, [])

      const nodesById = useMemo(() => {
        const map = new Map()
        for (const node of current?.nodes ?? []) map.set(node.id, node)
        return map
      }, [current])


      const selected = selectedId ? nodesById.get(selectedId) : null

      const nodeStatusMap = current?.nodeStatus ?? {}
      // 主干：两端都在主干上的边是脊椎，视觉加粗；其余为支线。
      const mainPathSet = useMemo(
        () => new Set(Array.isArray(current?.mainPath) ? current.mainPath : []),
        [current?.mainPath],
      )
      // Round4 step3：状态判定委托引擎纯函数（nodeStatusMap/run 显式入参）
      const statusOf = (id) => nodeStatusOf(nodeStatusMap, run, id)
      const edgeState = (edge) => edgeStateOf(nodeStatusMap, run, edge)

      const steps = useMemo(() => topLevelNodes(current), [current])
      const checkpoint = run.checkpoint

      // R2.2 预聚合：parentId→children 一次 O(N) 建 Map，rectOfNode/childrenOf 查表 O(1)
      //（此前 childCountOf 每次 filter 全节点，被 allRects/nodesView 逐节点调用 → 每渲染 O(N²)）
      // Round4 step2：聚合计算委托引擎 childrenByParentOf（R2.2 语义原样保留：y 排序 + O(1) 查表）
      const childrenByParent = useMemo(() => childrenByParentOf(current?.nodes), [current])
      const childCountOf = (id) => childrenByParent.get(id)?.length ?? 0
      const rectOfNode = (node) => rectOf(node, childCountOf(node.id))
      const childrenOf = (id) => childrenByParent.get(id) ?? []

      const completeConnection = (targetId, pointer, targetSide = null) => {
        if (!connecting || connecting.nodeId === targetId) return
        lastConnectRef.current = Date.now()
        const source = nodesById.get(connecting.nodeId)
        const target = nodesById.get(targetId)
        if (!source || !target) return
        if (target.kind === 'group.steps' && !source.parentId) {
          mutate((wf) => {
            wf.nodes = wf.nodes.map((item) => (item.id === source.id ? { ...item, parentId: target.id } : item))
            return wf
          })
          setConnecting(null)
          setPointerPos(null)
          return
        }
        const fromRect = rectOfNode(source)
        const toRect = rectOfNode(target)
        const dx = (toRect.x + toRect.w / 2) - (fromRect.x + fromRect.w / 2)
        const dy = (toRect.y + toRect.h / 2) - (fromRect.y + fromRect.h / 2)
        let baseFrom
        let baseTo
        if (Math.abs(dx) >= Math.abs(dy)) {
          baseFrom = dx >= 0 ? 'right' : 'left'
          baseTo = dx >= 0 ? 'left' : 'right'
        } else {
          baseFrom = dy >= 0 ? 'bottom' : 'top'
          baseTo = dy >= 0 ? 'top' : 'bottom'
        }
        const grabbed = connecting.side && EDGE_SIDES.includes(connecting.side) ? connecting.side : null
        const fromSide = grabbed && FACE_OF(grabbed) === FACE_OF(baseFrom) ? grabbed : baseFrom
        // 落点锚点由吸附结果显式给出；没有给出时（内部调用）退回按方向选面。
        const toSide = targetSide && EDGE_SIDES.includes(targetSide) ? targetSide : baseTo
        const fromPort = connecting.port ?? 'out'
        mutate((wf) => {
          const exists = wf.edges.some((edge) => edge.from === connecting.nodeId && edge.fromPort === fromPort && edge.to === targetId)
          if (!exists) {
            const used = new Set(wf.edges.map((edge) => Number(edge.color)).filter((value) => Number.isFinite(value)))
            let color = 0
            while (used.has(color) && color < EDGE_PALETTE_SIZE - 1) color += 1
            wf.edges.push({
              id: `e_${connecting.nodeId}_${targetId}_${Math.random().toString(36).slice(2, 6)}`,
              from: connecting.nodeId,
              fromPort,
              to: targetId,
              fromSide,
              toSide,
              color,
              // 不再写 customPath（绝对坐标控制点在节点移动后僵死不重算）——
              // 曲线一律走 edgePath 实时路由；自定义造型未来用「拖中点」实现。
              customPath: undefined,
            })
          }
          return wf
        })
        setConnecting(null)
        setPointerPos(null)
      }

      const addChild = (parentId) => {
        const parent = nodesById.get(parentId)
        if (!parent) return
        const siblings = childrenOf(parentId)
        const id = `n_${Math.random().toString(36).slice(2, 8)}`
        mutate((wf) => {
          wf.nodes.push({
            id,
            kind: 'agent.task',
            title: `${parent.title} · ${String.fromCharCode(97 + Math.min(25, siblings.length))}`,
            pos: { x: parent.pos.x + NODE_WIDTH + 70, y: parent.pos.y + siblings.length * 108 },
            params: { target: 'session', prompt: '', waitForIdle: false },
            onError: 'fail',
            parentId,
          })
          return wf
        })
        setSelectedId(id)
      }

      const autoColors = useMemo(() => {
        const used = new Set((current?.edges ?? []).map((item) => Number(item.color)).filter((value) => Number.isFinite(value)))
        const map = new Map()
        for (const edge of current?.edges ?? []) {
          if (Number.isFinite(Number(edge.color))) continue
          let color = 0
          while (used.has(color) && color < EDGE_PALETTE_SIZE - 1) color += 1
          used.add(color)
          map.set(edge.id, color)
        }
        return map
      }, [current])
      const fromLaneSeen = new Map()
      const toLaneSeen = new Map()
      const fromLaneTotal = new Map()
      const toLaneTotal = new Map()
      for (const edge of current?.edges ?? []) {
        const fk = `${edge.from}|${edge.fromSide ?? 'right'}`
        const tk = `${edge.to}|${edge.toSide ?? 'left'}`
        fromLaneTotal.set(fk, (fromLaneTotal.get(fk) ?? 0) + 1)
        toLaneTotal.set(tk, (toLaneTotal.get(tk) ?? 0) + 1)
      }
      const flowsSignature = (items) => (items ?? [])
        .map((item) => `${item.id}:${item.updatedAt ?? ''}:${item.nodes ?? 0}:${item.archivedAt ?? ''}:${item.turn ?? 0}`)
        .join('|')

      // H2 性能修复：allRects/obstacleGrid 提为 useMemo——此前每次渲染重建
      // （拖拽/轮询 adopt 每帧 O(N) 重建网格，30+ 节点卡顿的直接来源）
      const allRects = useMemo(
        () => (current?.nodes ?? []).map((node) => ({ id: node.id, rect: rectOfNode(node) })),
        [current],
      )
      const obstacleGrid = useMemo(() => {
        const grid = createSpatialGrid(160)
        for (const item of allRects) grid.insert(item.rect, item)
        return grid
      }, [allRects])
      // 路由结果缓存（key=edge.id，current 换代即弃）：节点多时每渲染重跑几百次
      // Dijkstra 是连线高频卡顿/闪烁的直接来源；命中直接复用 d，节点挪动后
      // mutate 产生新 current，缓存自然失效重算。
      // 连线拖动：move 时把被拖端吸附到最近锚点（仅视觉预览，pointerup 才提交 mutate）。
      const [pointerSnapTarget, setPointerSnapTarget] = useState(null)
      useEffect(() => {
        if (!edgeDrag) return undefined
        const onMove = (event) => {
          const el = surfaceInnerRef.current
          if (!el) return
          const rect = el.getBoundingClientRect()
          const canvasPoint = {
            x: (event.clientX - rect.left) / zoom,
            y: (event.clientY - rect.top) / zoom,
          }
          setPointerPos(canvasPoint)
          // 预览吸附目标：靠近节点（抓取半径 24 屏幕px，除 zoom 换算逻辑距离，缩放下手感一致）
          const grabRadius = 32 / (zoom || 1)
          const dragEdge = (current?.edges ?? []).find((item) => item.id === edgeDrag.id)
          const fixedId = edgeDrag.end === 'from' ? dragEdge?.to : dragEdge?.from
          let snap = null
          for (const node of current?.nodes ?? []) {
            if (node.id === fixedId) continue
            const nodeRect = rectOfNode(node)
            const dx = Math.max(nodeRect.x - canvasPoint.x, 0, canvasPoint.x - (nodeRect.x + nodeRect.w))
            const dy = Math.max(nodeRect.y - canvasPoint.y, 0, canvasPoint.y - (nodeRect.y + nodeRect.h))
            const distance = Math.hypot(dx, dy)
            if (distance > grabRadius) continue
            const anchor = nearestAnchor(nodeRect, canvasPoint, Infinity)
            if (anchor && (!snap || distance < snap.distance)) snap = { nodeId: node.id, side: anchor.side, distance }
          }
          setPointerSnapTarget(snap)
        }
        const onUp = (event) => {
          const el = surfaceInnerRef.current
          const rect = el?.getBoundingClientRect()
          if (!el || !rect) { setEdgeDrag(null); return }
          // R6 单击 vs 拖拽：位移 <4 屏幕px 视为单击——保持选中态（面板/手柄已出现），不改锚
          const moved = edgeDrag.sx !== undefined
            && Math.hypot(event.clientX - edgeDrag.sx, event.clientY - edgeDrag.sy) > 4
          if (!moved) { setEdgeDrag(null); setPointerPos(null); return }
          const canvasPoint = {
            x: (event.clientX - rect.left) / zoom,
            y: (event.clientY - rect.top) / zoom,
          }
          const grabRadius = 32 / (zoom || 1)
          // 吸附判定：靠近节点（矩形 24px 邻域内最近者）即绑定——不必精确点中锚点，
          // 锚点自动取该节点上离指针最近的一面。固定端自身的节点不参与。
          const dragEdge = (current?.edges ?? []).find((item) => item.id === edgeDrag.id)
          const fixedId = edgeDrag.end === 'from' ? dragEdge?.to : dragEdge?.from
          let best = null
          for (const node of current?.nodes ?? []) {
            if (node.id === fixedId) continue
            const rect = rectOfNode(node)
            const dx = Math.max(rect.x - canvasPoint.x, 0, canvasPoint.x - (rect.x + rect.w))
            const dy = Math.max(rect.y - canvasPoint.y, 0, canvasPoint.y - (rect.y + rect.h))
            const distance = Math.hypot(dx, dy)
            // R6 交互（用户指令）：grabRadius 邻域外、节点矩形内松手也绑定（最近锚点）——
            // 「拖到节点上松手必连」，消除灵敏度上限
            const insideRect = canvasPoint.x >= rect.x && canvasPoint.x <= rect.x + rect.w
              && canvasPoint.y >= rect.y && canvasPoint.y <= rect.y + rect.h
            if (distance > grabRadius && !insideRect) continue
            const anchor = nearestAnchor(rect, canvasPoint, Infinity)
            if (anchor && (!best || distance < best.distance)) best = { nodeId: node.id, side: anchor.side, distance }
          }
          if (best) {
            mutate((wf) => {
              wf.edges = wf.edges.map((item) => {
                if (item.id !== edgeDrag.id) return item
                if (edgeDrag.end === 'from') {
                  // 拖 from 端：换来源节点与出射面
                  return { ...item, from: best.nodeId, fromSide: best.side, customPath: undefined }
                }
                return { ...item, to: best.nodeId, toSide: best.side, customPath: undefined }
              })
              return wf
            })
          }
          setEdgeDrag(null)
          setPointerPos(null)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        return () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
        }
      }, [edgeDrag, current, zoom])

      // 标号定位（修复漂移）：不再用数学近似（edgeMidpoint 与实际折线/贝塞尔脱节），
      // 渲染后对每条可见路径调 getPointAtLength(len/2) 取**真实线上的中点**。
      // 路由缓存（R2.3：key=边的结构签名，见 edgeDCached 处）——不再随 current 引用整体作废
      const routeCacheRef = useRef(new Map())
      const edgePathEls = useRef(new Map())
      const [edgeMids, setEdgeMids] = useState(() => new Map())
      // R2.4 增量测量：getTotalLength/getPointAtLength 会强制同步 layout（每边两次）。
      // 缓存每边的 d 串，路径未变的边直接复用上次中点——拖拽/缩放时只测真正变形的边。
      const midCacheRef = useRef({ ds: new Map(), mids: new Map() })
      // Round4 step5：测量与值比较委托引擎纯函数（DOM loop 整体迁移，此处只留 effect 外壳）
      useEffect(() => {
        const next = measureEdgeMids(edgePathEls.current, midCacheRef.current)
        setEdgeMids((prev) => mergeEdgeMids(prev, next))
      }, [current, zoom])
      // R2.3 失效粒度：缓存 key 从「current 引用」改为「边的结构签名」——
      // 此前任何 mutate（拖拽每 move）都换 current 引用，全部边路由作废重算（O(E×路由)/move）。
      // 签名含两端锚点坐标/面/车道偏移，任一变化才重算该边。
      // H2 性能修复：移除 current?.nodes.length 项——增删节点会让未变几何的边缓存全失效（伪失效）。
      // Round4 step4：路由键与缓存查找委托引擎纯函数（cache 经 ref 显式传入）
      const routeKey = (edge, fromRect, toRect, oA, oB) => routeKeyOf(edge, fromRect, toRect, oA, oB)
      const routeCache = routeCacheRef.current
      const edgeDCached = (fromRect, toRect, edge, oA, oB) => cachedEdgePath(routeCache, fromRect, toRect, edge, oA, oB)

      // 路由探针：把每条边**实际算出**的路径解析成折线，
      // 检查结构性问题。放在客户端做，避免把路由器在宿主侧再实现一遍（两处实现必然漂移）。
      // 结果并入 issues，由校验按钮与开发者面板统一展示。
      const parsePathPoints = (d) => {
        const points = []
        const re = /[ML]\s*(-?[\d.]+)\s+(-?[\d.]+)/g
        let m
        while ((m = re.exec(String(d ?? ''))) !== null) points.push({ x: Number(m[1]), y: Number(m[2]) })
        return points
      }
      const segmentsCross = (p1, p2, p3, p4) => {
        const dir = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
        const d1 = dir(p3, p4, p1), d2 = dir(p3, p4, p2), d3 = dir(p1, p2, p3), d4 = dir(p1, p2, p4)
        return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
      }
      const probeRoutes = () => {
        const nodes = current?.nodes ?? []
        const byId = new Map(nodes.map((node) => [node.id, node]))
        const issues = []
        const traced = []
        const anchorCount = new Map()
        for (const edge of current?.edges ?? []) {
          const from = byId.get(edge.from)
          const to = byId.get(edge.to)
          if (!from || !to) continue
          const fromSide = edge.fromSide && EDGE_SIDES.includes(edge.fromSide) ? edge.fromSide : 'right'
          const toSide = edge.toSide && EDGE_SIDES.includes(edge.toSide) ? edge.toSide : 'left'
          const d = edgePath(rectOfNode(from), rectOfNode(to), edge, obstacleGrid, 0, 0)
          const points = parsePathPoints(d)
          if (points.length < 2) continue
          traced.push({ edge, points })
          const key = edge.from + '|' + fromSide
          anchorCount.set(key, (anchorCount.get(key) ?? 0) + 1)
          const head = points[0]
          const tail = points[points.length - 1]
          const straight = Math.hypot(tail.x - head.x, tail.y - head.y) || 1
          let polyline = 0
          for (let i = 1; i < points.length; i += 1) polyline += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
          if (polyline / straight > ROUTE_DETOUR_LIMIT) {
            issues.push({ level: 'warning', code: 'route-detour', message: `连线绕行过长（${(polyline / straight).toFixed(1)}× 直线）：${from.title} → ${to.title}`, edgeId: edge.id })
          }
          for (const node of nodes) {
            if (node.id === edge.from || node.id === edge.to) continue
            const rect = rectOfNode(node)
            let hugging = false
            for (let i = 1; i < points.length && !hugging; i += 1) {
              if (segmentHitsRect(points[i - 1], points[i], rect, 2)) hugging = true
            }
            if (hugging) {
              issues.push({ level: 'warning', code: 'route-hugging', message: `连线贴着节点「${node.title}」`, edgeId: edge.id, nodeId: node.id })
            }
          }
        }
        // 交叉候选预筛（性能审计 P-C）：每条边的包围盒入网格，只有同格的边对
        // 才进入逐段精确判定——把 O(E²) 的两两组合降为 O(同格对数)。
        const crossGrid = createSpatialGrid(320)
        traced.forEach((item, index) => {
          const xs = item.points.map((point) => point.x)
          const ys = item.points.map((point) => point.y)
          crossGrid.insert(
            { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) },
            index,
          )
        })
        const bboxOf = (index) => {
          const xs = traced[index].points.map((point) => point.x)
          const ys = traced[index].points.map((point) => point.y)
          return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) }
        }
        for (let i = 0; i < traced.length; i += 1) {
          const candidates = crossGrid.query(bboxOf(i)).filter((j) => j > i)
          for (const j of candidates) {
            const left = traced[i], right = traced[j]
            if (left.edge.from === right.edge.from || left.edge.to === right.edge.to) continue
            let crossed = false
            for (let x = 1; x < left.points.length && !crossed; x += 1) {
              for (let y = 1; y < right.points.length && !crossed; y += 1) {
                if (segmentsCross(left.points[x - 1], left.points[x], right.points[y - 1], right.points[y])) crossed = true
              }
            }
            if (crossed) {
              issues.push({ level: 'warning', code: 'route-crossing', message: `两条连线交叉：${left.edge.id} × ${right.edge.id}`, edgeId: left.edge.id, otherId: right.edge.id })
            }
          }
        }
        for (const [key, count] of anchorCount) {
          if (count <= 3) continue
          const [nodeId, side] = key.split('|')
          issues.push({ level: 'warning', code: 'anchor-conflict', message: `「${byId.get(nodeId)?.title ?? nodeId}」的 ${side} 面挂了 ${count} 条连线，建议分散锚点`, nodeId })
        }
        return issues
      }
      // 动效治理：一个读者开关 + 一个运动预算 + 语义归属让位。
      // 预算随图规模分级：图越大，同屏流动的边越少，避免大面积动画拖慢渲染。
      const visibleNodeCount = (current?.nodes ?? []).length
      const motionBudget = motionOff ? 0 : (visibleNodeCount <= 20 ? 6 : visibleNodeCount <= 60 ? 4 : 2)
      // 归属优先级：正在跑的边最先保住，其次主干，最后是已完成的边。
      const edgeMotionScore = (edge) => {
        const fromState = statusOf(edge.from)
        const toState = statusOf(edge.to)
        let score = 0
        if (toState === 'running' || fromState === 'running') score += 100
        if (fromState === 'succeeded' && toState === 'running') score += 50
        if (mainPathSet.has(edge.from) && mainPathSet.has(edge.to)) score += 10
        return score
      }
      const budgetEdgeIds = new Set(
        (current?.edges ?? [])
          .map((edge) => ({ id: edge.id, score: edgeMotionScore(edge) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, motionBudget)
          .filter((item) => item.score > 0)
          .map((item) => item.id),
      )
      // P2 视口裁剪（用户指令）：视口外的节点与边跳过渲染。豁免：选中边、拖拽预览、手柄。
      const viewport = (() => {
        const el = surfaceRef.current
        if (!el) return null
        return {
          x: el.scrollLeft / (zoom || 1) - 200,
          y: el.scrollTop / (zoom || 1) - 200,
          w: el.clientWidth / (zoom || 1) + 400,
          h: el.clientHeight / (zoom || 1) + 400,
        }
      })()
      const inViewNode = (node) => {
        if (!viewport) return true
        return node.pos.x + NODE_WIDTH >= viewport.x && node.pos.x <= viewport.x + viewport.w
          && node.pos.y + NODE_HEIGHT >= viewport.y && node.pos.y <= viewport.y + viewport.h
      }
      const inViewEdge = (edge) => {
        if (!viewport) return true
        const f = nodesById.get(edge.from)
        const t = nodesById.get(edge.to)
        if (!f || !t) return true
        return inViewNode(f) || inViewNode(t)
      }
      const edgeList = (current?.edges ?? []).map((edge) => {
        const from = nodesById.get(edge.from)
        const to = nodesById.get(edge.to)
        if (!from || !to) return null
        // P2 视口裁剪：选中/拖拽中的边豁免，其余按两端节点视口可见性
        const edgePinned = edge.id === selectedEdgeId || (edgeDrag && edgeDrag.id === edge.id)
        if (!edgePinned && !inViewEdge(edge)) return null
        const fromRect = rectOfNode(from)
        const toRect = rectOfNode(to)
        const fk = `${edge.from}|${edge.fromSide ?? 'right'}`
        const tk = `${edge.to}|${edge.toSide ?? 'left'}`
        // 路由缓存接入：同一边在同画布内只算一次（缓存随 current 引用失效）
        const d = edgeDCached(fromRect, toRect, edge, obstacleGrid,
          (fromLaneTotal.get(fk) ?? 1) > 1 ? ((fromLaneSeen.get(fk) ?? 0) - ((fromLaneTotal.get(fk) ?? 1) - 1) / 2) * 8 : 0,
          (toLaneTotal.get(tk) ?? 1) > 1 ? ((toLaneSeen.get(tk) ?? 0) - ((toLaneTotal.get(tk) ?? 1) - 1) / 2) * 8 : 0)
        fromLaneSeen.set(fk, (fromLaneSeen.get(fk) ?? 0) + 1)
        toLaneSeen.set(tk, (toLaneSeen.get(tk) ?? 0) + 1)
        const state = edgeState(edge)
        const traversals = run.traversals?.[edge.id] ?? 0
        const resolvedColor = Number.isFinite(Number(edge.color)) ? Number(edge.color) : autoColors.get(edge.id)
        const colorStyle = Number.isFinite(resolvedColor) ? { stroke: `var(--daf-edge-${resolvedColor % EDGE_PALETTE_SIZE})` } : undefined
        const mid = edgeMids.get(edge.id) ?? edgeMidpoint(fromRect, toRect, edge)
        const flowState = state === 'idle' ? undefined : state
        const onMain = mainPathSet.size > 0 && mainPathSet.has(edge.from) && mainPathSet.has(edge.to)
        // 动效治理：预算内的边才播放流动；预算外的保留颜色与状态，只是不播动画。
        // 预算按语义归属分配，而不是按渲染顺序先到先得——否则前面的边会吃掉全部预算。
        const animating = state === 'active' && budgetEdgeIds.has(edge.id)
        const budgetSkip = state === 'active' && !animating ? 'skip' : undefined
        // R6 选中边端点手柄：显式拖拽入口（此前只能「按住线中间猜」——可发现性差）
        const edgeHandles = selectedEdgeId === edge.id
          ? ['from', 'to'].map((which) => {
            const handleNode = nodesById.get(which === 'from' ? edge.from : edge.to)
            if (!handleNode) return null
            const handleSide = (which === 'from' ? edge.fromSide : edge.toSide) ?? 'right'
            const handleAnchor = anchorPoint(rectOfNode(handleNode), handleSide)
            return h('circle', {
              key: 'handle:' + which,
              cx: handleAnchor.x,
              cy: handleAnchor.y,
              r: 7,
              className: 'daf-edge-handle',
              'data-end': which,
              style: { pointerEvents: 'all', cursor: 'grab' },
              onPointerDown: (event) => {
                if (event.button !== 0) return
                if (Date.now() - suppressEdgeClickRef.current < 800) return
                event.preventDefault()
                event.stopPropagation()
                setEdgeDrag({ id: edge.id, end: which, sx: event.clientX, sy: event.clientY })
              },
            })
          }).filter(Boolean)
          : []
        return h('g', { key: edge.id },
          h('path', { className: 'daf-edge-glow', d, 'data-state': flowState, 'data-main': onMain ? 'true' : undefined, style: colorStyle }),
          h('path', { className: 'daf-edge-flow', d, 'data-state': flowState, 'data-budget': budgetSkip, 'data-main': onMain ? 'true' : undefined,
            'data-animate': String(state === 'active' || (onMain && state !== 'failed')), style: colorStyle }),
          h('path', { className: 'daf-edge-bolus', d, 'data-state': flowState, 'data-budget': budgetSkip, style: colorStyle }),
          h('path', {
            d,
            fill: 'none',
            stroke: 'transparent',
            strokeWidth: 14,
            style: { pointerEvents: 'stroke', cursor: selectedEdgeId === edge.id ? 'grab' : 'pointer' },
            onContextMenu: (event) => {
              event.preventDefault()
              event.stopPropagation()
              setEdgeMenu({ id: edge.id, x: event.clientX, y: event.clientY })
            },
            onPointerDown: (event) => {
              // R6 连线交互重构：左键按下 = 选中该边（高亮 + 端点手柄 + 锚点编辑面板出现），
              // 拖动 = 换锚（onUp 按位移区分单击与拖拽）；右键交给 onContextMenu 开菜单。
              // A5 防误触：节点拖拽结束后 800ms 内的落点不进入边交互（此前 suppress 只写不读）。
              if (event.button !== 0) return
              if (Date.now() - suppressEdgeClickRef.current < 800) return
              event.preventDefault()
              event.stopPropagation()
              const from = nodesById.get(edge.from)
              const to = nodesById.get(edge.to)
              if (!from || !to) return
              const dragRect = surfaceInnerRef.current?.getBoundingClientRect()
              if (!dragRect) return
              const canvasPoint = {
                // 用内层缩放面的 rect（含滚动补偿）；外层 wrap 的 rect 会差出 scrollLeft/zoom。
                x: (event.clientX - dragRect.left) / zoom,
                y: (event.clientY - dragRect.top) / zoom,
              }
              const dFrom = Math.hypot(canvasPoint.x - (rectOfNode(from).x + rectOfNode(from).w / 2), canvasPoint.y - (rectOfNode(from).y + rectOfNode(from).h / 2))
              const dTo = Math.hypot(canvasPoint.x - (rectOfNode(to).x + rectOfNode(to).w / 2), canvasPoint.y - (rectOfNode(to).y + rectOfNode(to).h / 2))
              setEdgeDrag({ id: edge.id, end: dFrom < dTo ? 'from' : 'to', sx: event.clientX, sy: event.clientY })
              setSelectedEdgeId(edge.id)
              setEdgeMenu(null)
            },
          }),
          h('path', {
            className: 'daf-edge',
            ref: (el) => { if (el) edgePathEls.current.set(edge.id, el); else edgePathEls.current.delete(edge.id) },
            d,
            'data-state': flowState,
            'data-kind': 'seq',
            'data-selected': String(selectedEdgeId === edge.id),
            title: t.deleteEdge,
            style: { pointerEvents: 'none', ...(colorStyle ?? {}) },
          }),
          traversals > 0 && state !== 'done'
            ? h('path', { key: `${edge.id}:${traversals}`, className: 'daf-edge-anim', d, style: colorStyle })
            : null,
          ...edgeHandles,
          h('g', {
            className: 'daf-edge-chip',
            transform: `translate(${mid.x}, ${mid.y})`,
            style: { pointerEvents: 'auto', cursor: 'pointer' },
            onClick: (event) => {
              event.stopPropagation()
              mutate((wf) => {
                wf.edges = wf.edges.map((item) => (item.id === edge.id
                  ? { ...item, color: ((Number.isFinite(Number(item.color)) ? Number(item.color) : -1) + 1) % EDGE_PALETTE_SIZE }
                  : item))
                return wf
              })
            },
          },
            h('circle', {
              r: 7,
              fill: 'var(--dsw-alias-bg-layer-1)',
              strokeWidth: 2,
              style: colorStyle ?? { stroke: 'var(--dsw-alias-border-l2)' },
            }),
            h('text', {
              x: 0,
              y: 3,
              textAnchor: 'middle',
              style: { fill: 'var(--dsw-alias-label-secondary)', fontSize: 8, pointerEvents: 'none' },
            }, String(Number.isFinite(Number(edge.color)) ? Number(edge.color) : (autoColors.get(edge.id) ?? '＋')))))
      })

      const bindEdges = (current?.nodes ?? [])
        .filter((node) => node.parentId && nodesById.has(node.parentId))
        .map((child) => {
          const parent = nodesById.get(child.parentId)
          const d = edgePath(rectOfNode(parent), rectOfNode(child), { fromSide: 'bottom', toSide: 'left' })
          const level = parent?.parentId ? 1 : 0
          return h('path', {
            key: `bind:${parent.id}->${child.id}`,
            className: 'daf-bind',
            d,
            'data-level': level,
            title: `${parent.title} → ${child.title}`,
            style: { pointerEvents: 'none' },
          })
        })
      const seqPairs = new Set((current?.edges ?? []).map((edge) => `${edge.from}->${edge.to}`))
      const depEdges = (current?.nodes ?? []).flatMap((node) => (Array.isArray(node.reliesOn) ? node.reliesOn : [])
        .filter((ref) => nodesById.has(ref) && ref !== node.id && !seqPairs.has(`${ref}->${node.id}`))
        .map((ref) => {
          const from = nodesById.get(ref)
          const d = edgePath(rectOfNode(from), rectOfNode(node), { fromSide: 'right', toSide: 'left' })
          return h('path', {
            key: `dep:${ref}->${node.id}`,
            className: 'daf-edge daf-edge-dep',
            'data-kind': 'dep',
            d,
            markerEnd: 'url(#daf-arrow)',
            title: `${t.legendDep}: ${from.title} → ${node.title}`,
            style: { pointerEvents: 'none' },
          })
        }))
      // 预览时的吸附目标：全部节点里最近的锚点（排除起点自身）。
      // 提前到 nodesView 之前算，锚点按钮据此高亮「会绑到哪一个」。
      const previewSnap = connecting && pointerPos
        ? (() => {
          let best = null
          for (const node of current?.nodes ?? []) {
            if (node.id === connecting.nodeId) continue
            const hit = nearestAnchor(rectOfNode(node), pointerPos, ANCHOR_SNAP_PX * 2 / (zoom || 1))
            if (hit && (!best || hit.distance < best.distance)) best = { nodeId: node.id, side: hit.side, distance: hit.distance }
          }
          return best
        })()
        : null

      // R6 选中边置顶：选中边的 g 排到最后（DOM 后者在上）——选中后再拖手柄不怕节点遮挡
      // #301 触发侧根治：edgeList 的 null 项（视口裁剪 / 悬空边，P2 语义：整条边不渲染）
      // 不是 vnode——R6 置顶排序直接取 item.key 会抛 TypeError 进 safeView catch。
      // filter(Boolean) 与 R6 前「数组含 null、React 渲染 null children 为空」等价，
      // 置顶排序语义不变。
      const edgesView = safeView('edges', () => {
        const all = [...edgeList, ...bindEdges, ...depEdges].filter(Boolean)
        const picked = all.filter((item) => item.key === selectedEdgeId)
        return picked.length > 0 ? [...all.filter((item) => item.key !== selectedEdgeId), ...picked] : all
      })

      const selectedEdgeView = (() => {
        // R6 交互修正：拖拽换锚进行中隐藏编辑面板——此前面板随选中同时出现，
        // 拖拽时挡住目标节点与吸附预览（用户反馈「只能在弹框中手动选择锚点」的成因之一）
        if (!selectedEdge || edgeDrag) return null
        const fromNode = nodesById.get(selectedEdge.from)
        const toNode = nodesById.get(selectedEdge.to)
        if (!fromNode || !toNode) return null
        const mid = edgeMidpoint(rectOfNode(fromNode), rectOfNode(toNode), selectedEdge)
        const sides = ['right', 'left', 'top', 'bottom', 'top-right', 'top-left', 'bottom-right', 'bottom-left']
        const sideRow = (which) => h('div', { className: 'daf-edge-editor-row' },
          h('span', { className: 'daf-muted' }, which === 'from' ? t.edgeFrom : t.edgeTo),
          sides.map((side) => {
            const active = (which === 'from' ? selectedEdge.fromSide : selectedEdge.toSide) ?? (which === 'from' ? 'right' : 'left')
            return h('button', {
              key: side,
              type: 'button',
              className: `daf-anchor-pick${active === side ? ' is-on' : ''}`,
              title: side,
              onClick: () => mutate((wf) => {
                const target = wf.edges.find((item) => item.id === selectedEdge.id)
                if (target) {
                  delete target.customPath
                  if (which === 'from') target.fromSide = side
                  else target.toSide = side
                }
                return wf
              }),
            }, sideAbbr(side))
          }))
        return h('div', { className: 'daf-edge-editor daf-glass', style: { left: mid.x + 12, top: mid.y - 24 } },
          h('div', { className: 'daf-muted' }, `${fromNode.title} → ${toNode.title}`),
          sideRow('from'),
          sideRow('to'),
          h(Btn, { onClick: () => setSelectedEdgeId(null) }, t.cancel))
      })()

      // R6 分层渲染（用户指令）：按运行状态三排序——已完成(0) → 计划(1) → 运行中(2)，
      // DOM 顺序即 z 序（运行中节点永远在最上层不被计划层遮挡）；done 层内按泳道与 y 二级排序
      //（同泳道聚簇、父子随容器）。这是后续按层 memo/视口裁剪的挂点——分层结构已就位。
      const statusRank = (id) => {
        const st = statusOf(id)
        return st === 'running' ? 2 : (st === 'succeeded' || st === 'failed' || st === 'dead') ? 0 : 1
      }
      // Round4：laneRank memo 化（引擎 laneRankOf 纯函数）——原每渲染新建 Map
      // 却排在 orderedNodes 的 useMemo deps 中，导致 memo 每渲染必失效（白建）
      const laneRank = useMemo(() => laneRankOf(current?.lanes), [current?.lanes])
      // H2 性能修复：orderedNodes 全量排序 memo 化——此前每次渲染 O(N log N)
      const orderedNodes = useMemo(
        () => [...(current?.nodes ?? [])].sort((x, y) => {
          const rank = statusRank(x.id) - statusRank(y.id)
          if (rank !== 0) return rank
          const lane = (laneRank.get(x.id) ?? 0) - (laneRank.get(y.id) ?? 0)
          if (lane !== 0) return lane
          return (Number(x.pos?.y) || 0) - (Number(y.pos?.y) || 0)
        }),
        [current, run, laneRank]
      )
      const nodesView = orderedNodes.filter((node) => inViewNode(node)).map((node) => {
        const status = statusOf(node.id)
        const nodeRun = run.nodes?.[node.id]
        const isGroup = node.kind === 'group.steps'
        const children = isGroup ? childrenOf(node.id) : []
        const phaseChildren = node.kind === 'phase' || node.phaseId
          ? (current?.nodes ?? []).filter((item) => item.phaseId === node.id)
          : []
        const outPorts = node.kind === 'branch.condition'
          ? ['true', 'false']
          : node.kind === 'flow.loop'
            ? ['body', 'exit']
            : node.kind === 'human.checkpoint'
              ? ['out', 'stop']
              : ['out']
        const logicPorts = outPorts.length > 1 ? outPorts : []
        return h('div', {
          key: node.id,
          className: 'daf-node daf-glass',
          ref: (el) => { if (el) nodeElsRef.current.set(node.id, el); else nodeElsRef.current.delete(node.id) },
          'data-node-id': node.id,
          'data-kind': node.kind,
          'data-status': status === 'idle' ? undefined : status,
          'data-selected': String(node.id === selectedId),
          'data-search-hit': searchHitIds.has(node.id) ? 'true' : undefined,
          'data-child': String(Boolean(node.parentId)),
          'data-diff': diff ? (diff.added.has(node.id) ? 'added' : diff.moved.has(node.id) ? 'moved' : undefined) : undefined,
          'data-pinned': node.pos?.pinned === true ? 'true' : undefined,
          // R6 复检修正：zIndex 分层化——此前子节点固定 zIndex 2，分层排序后 planned 层的
          // 子节点会盖过 running 层节点。改为按状态层给基础 z（done 1 / planned 2 / running 3），
          // 子节点在其层内 +1（保持「子随父在上」且层间有序）。
          style: {
            transform: `translate3d(${node.pos.x}px, ${node.pos.y}px, 0)`,
            zIndex: statusRank(node.id) + 1 + (node.parentId ? 1 : 0),
          },
          onPointerDown: (event) => {
            // 起点只能从锚点按钮发起（见下面的 .daf-anchor 渲染）。
            // 节点矩形体一律用于拖动——矩形不再是起线区域。
            // 只响应左键：中键留给画布平移，右键留给上下文菜单（手势互斥）
            if (event.button !== 0) return
            // H5：普通左键点非多选成员节点 = 退出多选（注释承诺「点单节点退出」，此前未实现）
            if (multiSelectIds && multiSelectIds.size > 0 && !multiSelectIds.has(node.id)) {
              setMultiSelectIds(new Set())
            }
            if (event.target.closest('.daf-anchor') || event.target.closest('.daf-port') || event.target.closest('button')) return
            const dragNode = current.nodes.find((item) => item.id === node.id) ?? node
            const isDragContainer = dragNode.kind === 'group.steps' || dragNode.kind === 'phase'
            // U2 多选拖拽（用户指令）：拖动多选集内的节点时，整个多选集一起位移（复用
            // 容器拖拽的 childIds/childStart 通道）；多选成员中已 pinned 的保持不动。
            const isMultiSelected = multiSelectIds.has(node.id) && multiSelectIds.size > 1
            const dragMemberIds = isMultiSelected
              ? new Set([...multiSelectIds].filter((id) => id !== node.id && multiSelectIds.has(id)))
              : new Set()
            // 容器拖动预算：pointerdown 时算好未钉住子节点集合与起始位（move 期零扫描）
            const dragChildIds = isDragContainer
              ? new Set(current.nodes.filter((item) => (item.parentId === node.id || item.phaseId === node.id) && item.pos?.pinned !== true).map((item) => item.id))
              : isMultiSelected
                ? new Set([...dragMemberIds].filter((id) => {
                  const m = current.nodes.find((item) => item.id === id)
                  return m && m.pos?.pinned !== true
                }))
                : new Set()
            const dragChildStart = new Map()
            for (const childId of dragChildIds) {
              const childNode = current.nodes.find((item) => item.id === childId)
              if (childNode) dragChildStart.set(childId, { x: childNode.pos.x, y: childNode.pos.y })
            }
            dragRef.current = { id: node.id, px: event.clientX, py: event.clientY, x: node.pos.x, y: node.pos.y, zoom, childIds: dragChildIds, childStart: dragChildStart }
            setSelectedId(node.id)
          },
          onPointerUp: () => {
            // 预览=提交：吸附高亮承诺的面必须与实际绑定面一致；未吸附时才退回方向推算
            if (connecting) completeConnection(node.id, pointerPos, previewSnap?.nodeId === node.id ? previewSnap.side : null)
          },
          onContextMenu: (event) => {
            if (!connecting) return
            event.preventDefault()
            setConnecting(null)
            setPointerPos(null)
          },
        },
          h('span', { className: 'daf-node-glow', 'aria-hidden': 'true' }),
          EDGE_SIDES.map((side) => h('button', {
            key: side,
            type: 'button',
            className: 'daf-anchor',
            'data-side': side,
            'data-armed': String(connecting?.nodeId === node.id && connecting?.side === side),
            // data-snap 高亮「会绑到哪一个」：新建连线看 previewSnap，换锚拖拽看 pointerSnapTarget
            'data-snap': String(Boolean(
              (previewSnap && previewSnap.nodeId === node.id && previewSnap.side === side)
              || (edgeDrag && pointerSnapTarget && pointerSnapTarget.nodeId === node.id && pointerSnapTarget.side === side))),
            style: anchorStyle(side),
            title: `${t.connectHint} (${side})`,
            'aria-label': `${t.connectHint} ${side}`,
            onPointerDown: (event) => {
              event.stopPropagation()
              setConnecting({ nodeId: node.id, port: 'out', side })
            },
          })),
          h('div', { className: 'daf-node-head' },
            h('span', { className: 'daf-node-tick' }, status === 'succeeded' ? '✓' : status === 'failed' ? '✕' : status === 'running' ? '●' : ''),
            // Task 7 轮次可视化（design §6）：publish 新追加的 sub 泳道节点带「本轮新计划」小圆点
            taskRoundDotIds.has(node.id)
              ? h('span', {
                  className: 'daf-node-round-dot',
                  title: t.taskRoundNew,
                  'aria-label': t.taskRoundNew,
                  style: {
                    width: 6, height: 6, borderRadius: '50%', flex: 'none',
                    background: 'var(--dsw-alias-brand-primary)', display: 'inline-block',
                  },
                })
              : null,
            h('span', {
              className: 'daf-node-title',
              title: node.title,
              style: { fontSize: fittedFontSize(node.title, NODE_WIDTH - 44, 12.5, 9) + 'px' },
            }, node.title),
            h('span', { className: 'daf-node-kind' }, kindLabel(node.kind, ctx))),
          h('div', { className: 'daf-node-summary' }, nodeSummary(node, ctx)),
          isGroup
            ? h('div', { className: 'daf-group-children' },
              h('div', { className: 'daf-muted' }, `${children.length} ${t.childStepsUnit} · ${t.branchBound}`),
              h('button', {
                type: 'button',
                className: 'daf-chip',
                onClick: (event) => {
                  event.stopPropagation()
                  addChild(node.id)
                },
              }, `+ ${t.addStep}`))
            : null,
          h('div', { className: 'daf-node-foot' },
            status === 'running' ? h('span', { className: 'daf-run-ring' }) : null,
            (nodeRun?.toolCalls ?? []).slice(-2).map((call, index) => h('span', {
              key: `${call.name}-${index}`,
              className: 'daf-node-tool',
              'data-state': call.status,
            }, `${call.status === 'running' ? '⏳' : call.status === 'ok' ? '✓' : '✕'} ${call.name}`)),
            nodeRun?.error ? h('span', { className: 'daf-node-tool', 'data-state': 'error', title: nodeRun.error.message }, t.errorBadge) : null,
            h('span', { className: 'daf-spacer' }),
            logicPorts.map((port, portIndex) => h('button', {
              key: port,
              type: 'button',
              className: 'daf-port daf-port-out',
              style: { right: -6, top: 18 + 18 * portIndex },
              title: `${t.connectHint} (${port})`,
              'data-armed': String(connecting?.nodeId === node.id && connecting?.port === port),
              onPointerDown: (event) => {
                event.stopPropagation()
                setConnecting({ nodeId: node.id, port, side: 'right' })
              },
            }))),
            node.id === selectedId ? null : h('div', { className: 'daf-node-hovercard', 'aria-hidden': 'true' },
              h('div', { className: 'daf-hovercard-title' }, node.title),
              h('div', { className: 'daf-muted' }, kindLabel(node.kind, ctx)),
              node.kind === 'tool.call' && node.params?.name
                ? h('div', { className: 'daf-muted' }, `${t.tool}: ${String(node.params.name)}`)
                : null,
              status !== 'idle'
                ? h('div', { className: 'daf-hovercard-status', 'data-state': status },
                    status === 'running' ? `${t.statusRunning} · #${nodeRun?.attempt ?? 1}` : status === 'succeeded' ? t.statusOk : t.statusFail)
                : null,
              (nodeRun?.toolCalls ?? []).length > 0
                ? h('div', { className: 'daf-hovercard-calls' },
                    nodeRun.toolCalls.slice(-3).map((call, index) => h('div', {
                      key: `${call.name}-${index}`,
                      className: 'daf-node-tool',
                      'data-state': call.status,
                    }, `${call.status === 'ok' ? '✓' : call.status === 'error' ? '✕' : '⋯'} ${call.name}`)))
                : null,
              nodeRun?.error ? h('div', { className: 'daf-hovercard-error' }, String(nodeRun.error.message ?? '').slice(0, 90)) : null),
            node.id === selectedId
              ? h('div', { className: 'daf-node-detail', role: 'region', 'aria-label': node.title },
                  h('div', { className: 'daf-node-detail-row' }, `${t.nodeKind}: ${kindLabel(node.kind, ctx)}`),
                  node.kind === 'tool.call' && node.params?.name
                    ? h('div', { className: 'daf-node-detail-row' }, `${t.tool}: ${String(node.params.name)}`)
                    : null,
                  node.kind === 'tool.call' && node.params?.argsTemplate
                    ? h('div', { className: 'daf-node-detail-row' }, `args: ${String(node.params.argsTemplate).slice(0, 70)}`)
                    : null,
                  node.kind === 'agent.task' && node.params?.prompt
                    ? h('div', { className: 'daf-node-detail-row' }, String(node.params.prompt).slice(0, 90))
                    : null,
                  Array.isArray(node.params?.names) && node.params.names.length > 0
                    ? h('div', { className: 'daf-node-detail-row' }, `${t.skills}: ${node.params.names.join('、')}`)
                    : null,
                  phaseChildren.length > 0
                    ? h('div', { className: 'daf-node-detail-row' }, `${t.subworks}: ${phaseChildren.map((item) => item.title).join('、')}`)
                    : null,
                  children.length > 0
                    ? h('div', { className: 'daf-node-detail-row' }, `${t.childSteps}: ${children.map((item) => item.title).join('、')}`)
                    : null,
                  Array.isArray(node.reliesOn) && node.reliesOn.length > 0
                    ? h('div', { className: 'daf-node-detail-row' }, `${t.dependsOn}: ${node.reliesOn.map((ref) => nodesById.get(ref)?.title ?? ref).join('、')}`)
                    : null)
              : null,
        )
      })

      // 连线拖动预览：从固定端锚点画到指针（吸附时画到目标锚点）
      const edgeDragPreview = (() => {
        if (!edgeDrag || !pointerPos || !current) return null
        const dragEdge = (current.edges ?? []).find((item) => item.id === edgeDrag.id)
        if (!dragEdge) return null
        const anchorNodeId = edgeDrag.end === 'from' ? dragEdge.from : dragEdge.to
        const anchorNode = nodesById.get(anchorNodeId)
        if (!anchorNode) return null
        const anchorSide = edgeDrag.end === 'from' ? (dragEdge.fromSide ?? 'right') : (dragEdge.toSide ?? 'left')
        const sourceRect = rectOfNode(anchorNode)
        const target = pointerSnapTarget
          ? (() => {
            const node = nodesById.get(pointerSnapTarget.nodeId)
            // 吸附中用真实节点矩形 + 障碍网格：预览与松手提交后的路由效果 1:1（含绕行折线）
            if (!node) return { x: pointerPos.x, y: pointerPos.y, w: 0, h: 0 }
            return rectOfNode(node)
          })()
          : { x: pointerPos.x, y: pointerPos.y, w: 0, h: 0 }
        const d = edgePath(sourceRect, target, { fromSide: anchorSide, toSide: pointerSnapTarget?.side }, obstacleGrid, 0, 0)
        return h('path', { className: 'daf-connect-preview', d })
      })()

      const previewPath = connecting && pointerPos && nodesById.get(connecting.nodeId)
        ? h('path', {
          className: 'daf-connect-preview',
          // 已吸附到锚点时，预览线直接结束在该锚点上（用户能看见会绑到哪一颗）。
          d: (() => {
            const sourceRect = rectOfNode(nodesById.get(connecting.nodeId))
            const fromSide = connecting.side ?? 'right'
            if (!previewSnap) return edgePath(sourceRect, { x: pointerPos.x, y: pointerPos.y, w: 0, h: 0 }, { fromSide })
            const targetNode = nodesById.get(previewSnap.nodeId)
            if (!targetNode) return edgePath(sourceRect, { x: pointerPos.x, y: pointerPos.y, w: 0, h: 0 }, { fromSide })
            const anchor = anchorPoint(rectOfNode(targetNode), previewSnap.side)
            return edgePath(sourceRect, { x: anchor.x, y: anchor.y, w: 0, h: 0 }, { fromSide, toSide: previewSnap.side })
          })(),
        })
        : null


      // P3 导览：把相机送到第 index 站（-1 表示退出导览）。
      // R6.5 二轮修复（React #310）：tourGo 的 useCallback 必须无条件调用——
      // 此前它在「空画布分支」与「主路径」各定义一次以对齐 hooks 数量（二轮审计误判为
      // 复制死代码删掉了空分支那次 → current 从 null 变有值时 hooks 数 +1 → #310 崩溃）。
      // 上提到 if 之前单次定义，两个渲染路径共用。
      const tourGo = useCallback((index) => {
        if (tourStops.length === 0) return
        const next = index < 0 ? -1 : (index + tourStops.length) % tourStops.length
        setTourIndex(next)
        if (next >= 0) focusNode(tourStops[next].id)
      }, [tourStops, focusNode])

      // 徽章菜单点外关闭（徽章自身 stopPropagation + closest 双保险，避免「开即关」）
      useEffect(() => {
        if (!taskMenuOpen) return undefined
        const onDown = (event) => {
          if (event.target && typeof event.target.closest === 'function' && event.target.closest('.daf-task-phase')) return
          setTaskMenuOpen(false)
        }
        window.addEventListener('pointerdown', onDown)
        return () => window.removeEventListener('pointerdown', onDown)
      }, [taskMenuOpen])

      if (!current) {
        return h('div', { className: 'daf-scope', 'data-contrast': highContrast ? 'high' : 'normal', 'data-theme': themeAttr, 'data-motion': motionOff ? 'off' : undefined, 'data-pan': spaceHeld ? 'true' : undefined, 'data-camera': cameraState, 'data-busy': sessionBusy ? 'true' : undefined, 'data-connecting': connecting ? 'true' : undefined, style: { height: '100%', minHeight: 0 } },
          h(StyleTag, { css: BASE_CSS + CANVAS_CSS }),
          h('div', { className: 'daf-canvas-root' },
            h('div', { className: 'daf-toolbar' },
              h(Btn, { variant: 'primary', onClick: createFlow, disabled: busy }, `+ ${t.newFlow}`),
              h(Btn, { onClick: () => void loadFlows(false) }, h(Icon, { name: 'refresh' })),
              plan.workflowId ? h(Btn, { onClick: loadPlanWorkflow }, `${t.planEdit}`) : null,
              h('span', { className: 'daf-spacer' }),
              error ? h('span', { className: 'daf-error', title: error }, String(error).slice(0, 80)) : null),
            plan.status === 'awaiting'
              ? h('div', { className: 'daf-plan daf-glass', style: { margin: '8px 0' } },
                h('div', { className: 'daf-muted' }, `${t.planAsk} · ${(plan.steps ?? []).length} ${t.stepsUnit} · ${t.turnLabel} ${plan.turn ?? 1}`),
                h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                  h(Btn, { variant: 'primary', onClick: loadPlanWorkflow }, `${t.planEdit}`),
                  h(Btn, { onClick: () => resolvePlanNow('skip') }, t.planSkip)))
              : null,
            h('div', { className: 'daf-muted', style: { padding: 12, display: 'flex', flexDirection: 'column', gap: 6 } },
              h('div', null, t.canvasEmpty),
              h('div', null, t.canvasEmptyHint))))
      }
      const laneBandsView = safeView('lanes', () => {
        const lanes = Array.isArray(current?.lanes) ? current.lanes : []
        const all = current?.nodes ?? []
        const bands = []
        for (const lane of lanes) {
          if (lane.id === 'main') continue
          const memberSet = new Set(Array.isArray(lane.nodeIds) ? lane.nodeIds : [])
          const members = all.filter((node) => memberSet.has(node.id))
          if (members.length === 0) continue
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
          for (const member of members) {
            const rect = rectOf(member)
            minX = Math.min(minX, rect.x); minY = Math.min(minY, rect.y)
            maxX = Math.max(maxX, rect.x + rect.w); maxY = Math.max(maxY, rect.y + rect.h)
          }
          const PAD = 26
          bands.push(h('div', {
            key: 'laneband:' + lane.id,
            className: 'daf-lane-band',
            style: {
              transform: 'translate3d(' + (minX - PAD) + 'px, ' + (minY - PAD) + 'px, 0)',
              width: (maxX - minX + PAD * 2) + 'px',
              height: (maxY - minY + PAD * 2) + 'px',
            },
          }, h('span', { className: 'daf-lane-band-label' }, lane.label)))
        }
        return bands.length > 0 ? bands : null
      })

      // 阶段容器框。
      // 把阶段节点与其子节点一起框起来，阶段节点就是框内的标题。
      const phaseFramesView = safeView('phases', () => {
        const all = current?.nodes ?? []
        const frames = []
        for (const phase of all.filter((node) => node.kind === 'phase')) {
          const members = [phase, ...all.filter((node) => node.phaseId === phase.id)]
          if (members.length < 2) continue
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
          for (const member of members) {
            const rect = rectOf(member)
            minX = Math.min(minX, rect.x); minY = Math.min(minY, rect.y)
            maxX = Math.max(maxX, rect.x + rect.w); maxY = Math.max(maxY, rect.y + rect.h)
          }
          const PAD_X = 18, PAD_TOP = 22, PAD_BOTTOM = 16
          frames.push(h('div', {
            key: 'phaseframe:' + phase.id,
            className: 'daf-phase-frame',
            style: {
              transform: 'translate3d(' + (minX - PAD_X) + 'px, ' + (minY - PAD_TOP) + 'px, 0)',
              width: (maxX - minX + PAD_X * 2) + 'px',
              height: (maxY - minY + PAD_TOP + PAD_BOTTOM) + 'px',
            },
          }, h('span', { className: 'daf-phase-frame-label' }, phase.title)))
        }
        return frames.length > 0 ? frames : null
      })

      // P3 大纲树：阶段 → 子节点（可折叠）；无阶段归属的节点直接列在根层。
      const outlineRows = (() => {
        const nodes = current?.nodes ?? []
        if (nodes.length === 0) return [h('div', { key: 'outline:none', className: 'daf-muted', style: { padding: '6px 8px' } }, t.canvasEmpty)]
        const rows = []
        const phases = nodes.filter((node) => node.kind === 'phase')
        for (const phase of phases) {
          const collapsed = collapsedPhases.has(phase.id)
          rows.push(h('button', {
            key: 'outline:ph:' + phase.id,
            type: 'button',
            className: 'daf-outline-row daf-outline-phase',
            'aria-expanded': String(!collapsed),
            onClick: () => setCollapsedPhases((prev) => {
              const next = new Set(prev)
              if (next.has(phase.id)) next.delete(phase.id)
              else next.add(phase.id)
              return next
            }),
          }, h('span', { className: 'daf-outline-caret' }, collapsed ? '▸' : '▾'),
            h('span', { className: 'daf-outline-title' }, phase.title)))
          if (collapsed) continue
          for (const child of nodes.filter((node) => node.phaseId === phase.id)) {
            rows.push(h('button', {
              key: 'outline:n:' + child.id,
              type: 'button',
              className: 'daf-outline-row',
              'data-selected': String(child.id === selectedId),
              onClick: () => focusNode(child.id),
            }, h('span', { className: 'daf-outline-dot', 'data-st': statusOf(child.id) }),
              h('span', { className: 'daf-outline-title' }, child.title)))
          }
        }
        for (const node of nodes.filter((item) => !item.phaseId && !item.parentId && item.kind !== 'phase')) {
          rows.push(h('button', {
            key: 'outline:r:' + node.id,
            type: 'button',
            className: 'daf-outline-row',
            'data-selected': String(node.id === selectedId),
            onClick: () => focusNode(node.id),
          }, h('span', { className: 'daf-outline-dot', 'data-st': statusOf(node.id) }),
            h('span', { className: 'daf-outline-title' }, node.title)))
        }
        return rows
      })()

      // ── Task 7 画布渲染（design §6 逐条落地）──────────────────────────────────────
      // 相位 → 徽章元数据：七值矩阵（Task 6 评审要求的 none 空值态 = 中性色 + 「无任务」）。
      // phase 色逐字对齐 design §6：armed 灰 / active 品牌色 / paused 黄 / blocked 红 /
      // complete 绿 / disarmed 灰 / none 中性。
      const TASK_PHASE_TONE = {
        armed: 'var(--dsw-alias-label-secondary)',
        active: 'var(--dsw-alias-brand-primary)',
        paused: 'var(--dsw-alias-state-warn-primary)',
        blocked: 'var(--dsw-alias-state-error-primary)',
        complete: 'var(--dsw-alias-state-success-primary)',
        disarmed: 'var(--dsw-alias-label-secondary)',
        none: 'var(--dsw-alias-border-l1)',
      }
      const TASK_PHASE_LABEL_KEY = {
        armed: 'taskPhaseArmed',
        active: 'taskPhaseActive',
        paused: 'taskPhasePaused',
        blocked: 'taskPhaseBlocked',
        complete: 'taskPhaseComplete',
        disarmed: 'taskPhaseDisarmed',
        none: 'taskPhaseNone',
      }
      const taskPhaseMeta = (phase) => {
        const key = Object.prototype.hasOwnProperty.call(TASK_PHASE_TONE, phase) ? phase : 'none'
        return { phase: key, tone: TASK_PHASE_TONE[key], label: t[TASK_PHASE_LABEL_KEY[key]] }
      }
      // 徽章菜单合法矩阵（host TASK_TRANSITIONS 的客户端副本；host 不导出矩阵给 client）。
      // 逐行对齐 design §4 / src/host/task.js 的显式动作面：pause 仅 active；resume 仅
      // paused；complete 仅 active；block 限 active/paused；clear 任意相位（留档不删）。
      // selfcheck 的矩阵一致性断言按这五行与 host 表逐行核对（行数/触发词/来源相位）。
      const TASK_ACTION_MATRIX = [
        { action: 'pause', from: ['active'] },
        { action: 'resume', from: ['paused'] },
        { action: 'block', from: ['active', 'paused'] },
        { action: 'complete', from: ['active'] },
        { action: 'clear', from: ['*'] },
      ]
      const TASK_ACTION_LABEL_KEY = {
        pause: 'taskActionPause',
        resume: 'taskActionResume',
        block: 'taskActionBlock',
        complete: 'taskActionComplete',
        clear: 'taskActionClear',
      }
      /** 当前相位合法的动作列表（非法迁移不显示，而非点了报错——design §6 徽章菜单）。
       *  none（无任务）不列任何动作：没有任务可操作，POST 也只会回 NO_TASK。 */
      const taskActionsFor = (phase) => {
        if (phase === 'none') return []
        return TASK_ACTION_MATRIX
          .filter((row) => row.from[0] === '*' || row.from.includes(phase))
          .map((row) => ({ action: row.action, label: t[TASK_ACTION_LABEL_KEY[row.action]] }))
      }

      const taskMeta = taskPhaseMeta(taskPhase)
      const taskMenuItems = taskActionsFor(taskPhase)
      const taskRounds = Number(task.roundsStarted) || 0
      const taskMaxRounds = Number(task.maxRounds) || 0
      const taskRoundText = taskMaxRounds > 0
        ? `${t.taskRoundLabel} ${taskRounds}/${taskMaxRounds} ${t.taskRoundUnit}`
        : `${t.taskRoundLabel} ${taskRounds} ${t.taskRoundUnit}`
      const taskBlockKindLabel = (blocked) => {
        const kind = typeof blocked?.kind === 'string' ? blocked.kind : ''
        if (kind === 'run-failed') return t.taskKindRunFailed
        if (kind === 'await-timeout') return t.taskKindAwaitTimeout
        if (kind === 'node-error') return t.taskKindNodeError
        if (kind === 'max-rounds') return t.taskKindMaxRounds
        if (kind === 'user-stop') return t.taskKindUserStop
        return kind === '' ? t.taskKindOther : kind
      }
      // run 按钮相位禁用（Task 5 评审建议）：active 才可点；blocked/complete/disarmed/
      // armed/paused 五态禁用并按相位给 title 提示——与 host POST /runs 的 phase 守卫
      // （src/host/routes/runs.js）同口径。none（无任务的手工画布）保持可点：
      // host 守卫同样放行无任务会话，这里不新增发起门槛。
      const taskRunAllowed = taskPhase === 'active' || taskPhase === 'none'
      const taskRunHint = taskPhase === 'blocked' ? t.taskRunHintBlocked
        : taskPhase === 'paused' ? t.taskRunHintPaused
          : taskPhase === 'complete' ? t.taskRunHintComplete
            : taskPhase === 'disarmed' ? t.taskRunHintDisarmed
              : taskPhase === 'armed' ? t.taskRunHintArmed
                : t.run

      /** POST /task/:action（Task 5 路由）。expectedRevision 自动填当前值；先判 payload.ok。 */
      const runTaskAction = async (action, extra) => {
        if (!sessionId) return
        if (action === 'clear' && !window.confirm(t.taskBlockedClearConfirm)) return
        setTaskMenuOpen(false)
        try {
          // 业务拒绝（PHASE_CONFLICT / REVISION_CONFLICT / BLOCK_REASON_REQUIRED / NO_TASK /
          // PLAN_NOT_CONFIRMED / RUN_NOT_SUCCEEDED）是 HTTP 200 + { ok:false, error }——
          // 不判 ok 就会把拒绝当成功（Task 5 客户端契约）。
          const payload = await request('POST', `/task/${action}`, {
            sessionId,
            expectedRevision: Number(task.revision) || 0,
            ...(extra ?? {}),
          })
          if (payload?.ok === false) {
            setNotice(payload.error === 'REVISION_CONFLICT'
              ? t.taskRevisionConflict
              : `${t.taskActionFailed}：${payload.error ?? 'unknown'}`)
            await loadTask(sessionId)
            return
          }
          setNotice(t.taskActionDone)
          await loadTask(sessionId)
        } catch (problem) {
          setError(problem.message)
        }
      }

      const submitTaskBlock = async () => {
        const detail = taskBlockDraft.trim()
        if (detail === '') {
          setNotice(t.taskBlockRejected)
          return
        }
        setTaskBlockOpen(false)
        setTaskBlockDraft('')
        await runTaskAction('block', { kind: 'user-stop', detail })
      }

      return h('div', { className: 'daf-scope', 'data-contrast': highContrast ? 'high' : 'normal', 'data-theme': themeAttr, 'data-motion': motionOff ? 'off' : undefined, style: { height: '100%', minHeight: 0 } },
        h(StyleTag, { css: BASE_CSS + CANVAS_CSS }),
        h('div', { className: 'daf-canvas-root' },
            h('div', { className: 'daf-side-rail', role: 'toolbar', 'aria-orientation': 'vertical', 'aria-label': t.flowDock },
            h(Btn, { onClick: () => setFlowDock((value) => !value), 'aria-expanded': String(Boolean(flowDock)), 'data-tip': t.flowDock }, h(Icon, { name: 'layers', size: 15 })),
            h(Btn, { onClick: createFlow, disabled: busy, 'data-tip': t.newFlow }, h(Icon, { name: 'plus', size: 15 })),
            h(Btn, { onClick: saveFlow, disabled: busy || !current || !dirty, 'data-tip': t.saveFlow }, h(Icon, { name: 'save', size: 15 })),
            h(Btn, { onClick: undo, disabled: busy || !canUndo, 'data-tip': t.undo }, h(Icon, { name: 'undo', size: 15 })),
            h(Btn, { onClick: () => void archiveCurrent(), disabled: busy || !current, 'data-tip': t.archiveFlow }, h(Icon, { name: 'archive', size: 15 })),
            h(Btn, { variant: 'danger', onClick: () => void deleteCurrent(), disabled: busy || !current, 'data-tip': t.deleteFlow }, h(Icon, { name: 'trash', size: 15 })),
            h('span', { className: 'daf-toolbar-sep', 'aria-hidden': 'true' }),
            h(Btn, { onClick: toggleDevPanels, title: t.devPanels, 'data-tip': t.devPanels, 'aria-pressed': String(Boolean(showDevPanels)), className: showDevPanels ? 'daf-btn-dev is-on' : 'daf-btn-dev' }, h(Icon, { name: 'gear', size: 15 })),
            run.runStatus === 'running' && !paused ? h(Btn, { onClick: () => control('pause'), title: t.pause, 'data-tip': t.pause }, h(Icon, { name: 'pause', size: 15 })) : run.runStatus === 'running' && paused ? h(Btn, { onClick: () => control('resume'), 'data-tip': t.resume }, h(Icon, { name: 'play', size: 15 })) : h(Btn, { variant: 'primary', onClick: startRun, disabled: busy || !current || !taskRunAllowed, title: taskRunHint, 'data-tip': taskRunHint }, h(Icon, { name: 'play', size: 15 })),
            runId && run.runStatus === 'running' ? h(Btn, { variant: 'danger', onClick: () => control('cancel'), 'data-tip': t.cancelRun }, h(Icon, { name: 'cross', size: 15 })) : null,
            h(Btn, { onClick: validate, disabled: busy || !current, 'data-tip': t.validate }, h(Icon, { name: 'check', size: 15 })),
            h(Btn, { onClick: () => current && mutate((wf) => autoLayout(wf)), disabled: !current, 'data-tip': t.autoLayout }, h(Icon, { name: 'refresh', size: 15 })),
            h(Btn, { onClick: () => void copyMermaid(), disabled: !current, 'data-tip': t.mermaidCopy }, h(Icon, { name: 'copy', size: 15 })),
            h(Btn, { onClick: () => setMermaidOpen(true), 'data-tip': t.mermaidImport }, h(Icon, { name: 'layers', size: 15 }))
            ),
            h('div', { className: 'daf-toolbar' },
            h('span', { className: 'daf-search' },
              h(Icon, { name: 'search', size: 12 }),
              h('input', {
                ref: searchInputRef,
                className: 'daf-search-input',
                value: searchQuery,
                placeholder: t.searchHint,
                'aria-label': t.searchHint,
                onChange: (event) => { setSearchQuery(event.target.value); setSearchIndex(0) },
                onKeyDown: (event) => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  if (searchMatches.length === 0) return
                  const next = (searchIndex + (event.shiftKey ? -1 : 1) + searchMatches.length) % searchMatches.length
                  setSearchIndex(next)
                  focusNode(searchMatches[next].id)
                },
              }),
              searchQuery === '' ? null : h('span', { className: 'daf-search-count' },
                searchMatches.length === 0 ? t.searchNone : String(Math.min(searchIndex + 1, searchMatches.length)) + '/' + String(searchMatches.length))),
            // R6 确认模式滑条（用户指令）：画布主界面运行时切换 auto/manual（prefs 持久化，flow_plan 实时读取）
            h('div', { className: 'daf-confirm-toggle', role: 'switch',
              'aria-checked': String(confirmModeUi === 'auto'),
              'aria-label': t.confirmModeLabel,
              onClick: () => {
                const next = confirmModeUi === 'auto' ? 'manual' : 'auto'
                setConfirmModeUi(next)
                void api.savePrefs({ confirmMode: next }).catch(() => {})
              } },
              h('span', { className: 'daf-confirm-toggle-label' + (confirmModeUi === 'auto' ? ' is-on' : '') }, t.confirmAuto),
              h('span', { className: 'daf-confirm-toggle-track' }, h('span', { className: 'daf-confirm-toggle-knob' })),
              h('span', { className: 'daf-confirm-toggle-label' + (confirmModeUi === 'manual' ? ' is-on' : '') }, t.confirmManual)),
            // Task 7 头部阶段条（design §6）：阶段徽章 · 第 N/M 轮 · objective 截断。
            // 徽章即菜单入口（点开只列当前相位合法动作）；菜单挂徽章下方，不占画布布局。
            h('span', { className: 'daf-task-phase', style: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              h('button', {
                type: 'button',
                className: 'daf-tip',
                'data-tip': t.taskMenuHint,
                'aria-label': t.taskMenuTitle,
                'aria-expanded': String(taskMenuOpen),
                'aria-haspopup': 'menu',
                disabled: taskMenuItems.length === 0,
                onClick: (event) => {
                  event.stopPropagation()
                  setTaskMenuOpen((open) => !open)
                },
                style: {
                  display: 'inline-flex', alignItems: 'center', gap: 5, flex: 'none',
                  border: `1px solid ${taskMeta.tone}`, borderRadius: 999, padding: '2px 8px',
                  background: 'transparent', color: taskMeta.tone, fontSize: 11, fontWeight: 600,
                  cursor: taskMenuItems.length === 0 ? 'default' : 'pointer',
                  opacity: taskPhase === 'disarmed' || taskPhase === 'none' ? 0.72 : 1,
                },
              },
                h('span', { style: { width: 7, height: 7, borderRadius: '50%', background: taskMeta.tone, display: 'inline-block' } }),
                taskMeta.label,
                taskPhase === 'disarmed' ? `· ${t.taskPhaseDisarmed}` : null),
              h('span', { className: 'daf-muted', style: { fontVariantNumeric: 'tabular-nums', flex: 'none' } }, taskRoundText),
              task.objective
                ? h('span', {
                    className: 'daf-muted',
                    title: task.objective,
                    style: { maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  }, task.objective)
                : null,
              taskMenuOpen && taskMenuItems.length > 0
                ? h('div', {
                    role: 'menu',
                    'aria-label': t.taskMenuTitle,
                    style: {
                      position: 'absolute', top: '100%', left: 0, marginTop: 6, zIndex: 30,
                      display: 'flex', flexDirection: 'column', gap: 2, minWidth: 150, padding: 6,
                      borderRadius: 10, border: '1px solid var(--dsw-alias-border-l1)',
                      background: 'var(--dsw-alias-bg-overlay)', boxShadow: 'var(--daf-shadow-2)',
                    },
                  },
                    taskMenuItems.map((item) => h('button', {
                      key: item.action,
                      type: 'button',
                      role: 'menuitem',
                      className: 'daf-tip',
                      'data-tip': `${t.taskMenuTitle} · ${taskMeta.label}`,
                      style: {
                        textAlign: 'left', border: 'none', background: 'transparent', borderRadius: 6,
                        padding: '5px 8px', fontSize: 12, cursor: 'pointer',
                        color: item.action === 'clear' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-primary)',
                      },
                      onClick: (event) => {
                        event.stopPropagation()
                        if (item.action === 'block') {
                          setTaskBlockDraft('')
                          setTaskBlockOpen(true)
                          setTaskMenuOpen(false)
                          return
                        }
                        void runTaskAction(item.action)
                      },
                    }, item.label)))
                : null),
            // Task 7 blocked 红色原因横幅（design §6）：{kind, detail, sinceRound, rounds} 全展示 + 解除
            taskPhase === 'blocked'
              ? h('div', {
                  className: 'daf-task-banner',
                  role: 'status',
                  'data-phase': 'blocked',
                  style: {
                    flex: '1 1 100%', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
                    border: '1px solid var(--dsw-alias-state-error-primary)', borderRadius: 10, padding: '6px 8px',
                    background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)',
                  },
                },
                  h('strong', { style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 } }, t.taskBlockedTitle),
                  h('span', { className: 'daf-muted' }, `${t.taskBlockedKind}: ${taskBlockKindLabel(task.blocked)}`),
                  h('span', { style: { flex: '1 1 240px', minWidth: 0, fontSize: 12 } }, String(task.blocked?.detail ?? '').slice(0, 300)),
                  h('span', { className: 'daf-muted', style: { fontVariantNumeric: 'tabular-nums', flex: 'none' } },
                    `${t.taskBlockedSince} ${Number(task.blocked?.sinceRound) || 0} ${t.taskRoundUnit} · ${t.taskBlockedRounds} ${Number(task.blocked?.rounds) || 0} ${t.taskBlockedRoundsUnit}`),
                  h(Btn, { variant: 'danger', onClick: () => void runTaskAction('clear'), disabled: busy }, t.taskBlockedClear))
              : null,
            // Task 7 complete 绿色总结条（design §6）：objective 全句 + 轮次统计
            taskPhase === 'complete'
              ? h('div', {
                  className: 'daf-task-banner',
                  role: 'status',
                  'data-phase': 'complete',
                  style: {
                    flex: '1 1 100%', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
                    border: '1px solid var(--dsw-alias-state-success-primary)', borderRadius: 10, padding: '6px 8px',
                    background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)',
                  },
                },
                  h('strong', { style: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 12 } }, t.taskCompleteTitle),
                  h('span', { style: { flex: '1 1 240px', minWidth: 0, fontSize: 12 } }, task.objective),
                  h('span', { className: 'daf-muted', style: { fontVariantNumeric: 'tabular-nums', flex: 'none' } }, taskRoundText))
              : null,
            // Task 7 paused 冻结（design §6）：半透明遮罩条 + 「已暂停」角标 + 冻结 run 显示。
            // 遮罩条给整条头部半透明黄底 + 角标；run 显示的冻结是自然结果——host 暂停后
            // run 帧停更，taskStore 的 nodes/cursor/logs 保持最后一帧（不另做状态快照）。
            taskPhase === 'paused'
              ? h('div', {
                  className: 'daf-task-banner',
                  role: 'status',
                  'data-phase': 'paused',
                  style: {
                    flex: '1 1 100%', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
                    border: '1px solid var(--dsw-alias-state-warn-primary)', borderRadius: 10, padding: '6px 8px',
                    background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent)',
                    opacity: 0.88,
                  },
                },
                  h('span', {
                    className: 'daf-badge',
                    style: {
                      border: '1px solid var(--dsw-alias-state-warn-primary)', color: 'var(--dsw-alias-state-warn-primary)',
                      borderRadius: 999, padding: '1px 8px', fontSize: 11, fontWeight: 600, flex: 'none',
                    },
                  }, t.taskPausedBadge),
                  h('span', { className: 'daf-muted', style: { flex: '1 1 200px', minWidth: 0 } }, t.taskPausedNote),
                  h('span', { className: 'daf-muted', style: { flex: 'none', fontVariantNumeric: 'tabular-nums' } }, t.taskPausedFreeze))
              : null,
            sessionBusy ? h('span', { className: 'daf-busy-pill', title: t.busyHint }, h('span', { className: 'daf-busy-dot' }), t.busyNow) : null,
            notice ? h('span', { className: 'daf-muted' }, notice) : null,
            error ? h('span', { className: 'daf-error', title: error }, error.slice(0, 60)) : null,
            edgeMenuView,
            mermaidOpen ? h(RightDrawer, { title: t.mermaidImport, onClose: () => setMermaidOpen(false) },
              // R6 图层修复（用户指令）：与流程管理抽屉同款等高容器（此前内容块不撑满、textarea 固定 10 行）
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, flex: '1 1 auto' } },
                h('textarea', {
                  className: 'daf-textarea',
                  style: { flex: '1 1 auto', minHeight: 0, resize: 'none', fontFamily: 'monospace' },
                  value: mermaidText,
                  placeholder: 'flowchart TD\n  A["开始"] --> B["结束"]\n  B -.-> C["可选"]',
                  onChange: (event) => setMermaidText(event.target.value),
                }),
                h('div', { style: { display: 'flex', gap: 6, justifyContent: 'flex-end' } },
                  h(Btn, { onClick: () => setMermaidOpen(false) }, t.cancel),
                  h(Btn, { variant: 'primary', onClick: () => void importMermaid(), disabled: busy || mermaidText.trim() === '' }, t.mermaidImport)))) : null,
            taskBlockOpen
              ? h(Modal, { title: t.taskBlockPromptTitle, onClose: () => setTaskBlockOpen(false) },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 300 } },
                  h(Field, { label: t.taskBlockPromptKind },
                    h('input', { className: 'daf-input', value: 'user-stop', readOnly: true, 'aria-label': t.taskBlockPromptKind })),
                  h(Field, { label: t.taskBlockPromptDetail, hint: t.taskBlockPromptHint },
                    h('textarea', {
                      className: 'daf-textarea',
                      rows: 4,
                      value: taskBlockDraft,
                      'aria-label': t.taskBlockPromptDetail,
                      placeholder: t.taskBlockPromptDetail,
                      onChange: (event) => setTaskBlockDraft(event.target.value),
                    })),
                  h('div', { style: { display: 'flex', gap: 6, justifyContent: 'flex-end' } },
                    h(Btn, { onClick: () => setTaskBlockOpen(false) }, t.cancel),
                    h(Btn, { variant: 'primary', onClick: () => void submitTaskBlock(), disabled: taskBlockDraft.trim() === '' }, t.taskBlockPromptSubmit))))
              : null,
            composeOpen ? h(Modal, { title: t.compose, onClose: () => setComposeOpen(false) },
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h('textarea', {
                  className: 'daf-textarea',
                  rows: 14,
                  value: composeText,
                  readOnly: true,
                  'aria-label': t.compose,
                }),
                composeWarnings.length > 0
                  ? h('div', { className: 'daf-muted' }, t.composeWarn + composeWarnings.map((item) => item.message).join('；'))
                  : null,
                h('div', { style: { display: 'flex', gap: 6, justifyContent: 'flex-end' } },
                  h(Btn, { onClick: () => setComposeOpen(false) }, t.close),
                  h(Btn, {
                    variant: 'primary',
                    onClick: () => {
                      void navigator.clipboard.writeText(composeText)
                        .then(() => setNotice(t.composeCopied))
                        .catch(() => {})
                    },
                  }, t.composeCopy)))) : null,
            h('span', { className: 'daf-spacer' }),
              h('span', { className: 'daf-zoom', title: t.zoomHint },
                h('button', { type: 'button', className: 'daf-tip', 'data-tip': t.zoomOut, onClick: () => cameraZoom(zoom / 1.15, { smooth: true }), 'aria-label': t.zoomOut }, '−'),
                h('input', {
                  value: `${Math.round(zoom * 100)}%`,
                  'aria-label': t.zoom,
                  onChange: (event) => {
                    const parsed = Number(String(event.target.value).replace('%', '').trim())
                    if (Number.isFinite(parsed) && parsed > 0) cameraZoom(parsed / 100, { smooth: true })
                  },
                }),
                h('button', { type: 'button', className: 'daf-tip', 'data-tip': t.zoomIn, onClick: () => cameraZoom(zoom * 1.15, { smooth: true }), 'aria-label': t.zoomIn }, '+'),
                h('button', { type: 'button', className: 'daf-tip', 'data-tip': t.zoomFit, onClick: fitToContent, 'aria-label': t.zoomFit }, t.zoomFitLabel),
                h('button', { type: 'button', className: 'daf-tip', 'data-tip': t.zoomReset, onClick: () => cameraZoom(1, { smooth: true }), 'aria-label': t.zoomReset }, '1:1')),
            h('span', { className: 'daf-flow-cell' },
