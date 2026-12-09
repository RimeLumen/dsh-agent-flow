/* @client-shard: 09-entry */
              h(Btn, { onClick: () => setMoreOpen((value) => !value), title: t.more, 'aria-expanded': String(Boolean(moreOpen)), 'data-more-toggle': 'true' }, h(Icon, { name: 'more', size: 14 })),
              moreOpen ? moreMenu : null)),
          plan.status === 'awaiting'
            ? h('div', { className: 'daf-plan daf-glass' },
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                h('strong', null, `${t.planAsk}`),
                h('span', { className: 'daf-muted' }, `${plan.workflowName ?? ''} · ${(plan.steps ?? []).length} ${t.stepsUnit} · ${t.turnLabel} ${plan.turn ?? 1}`),
                h('span', { className: 'daf-spacer' })),
              h('div', { className: 'daf-muted' }, t.planHint),
              plan.mode === 'design'
                ? h('span', { className: 'daf-tag daf-tag-ai', style: { marginBottom: 4, display: 'inline-block' } }, t.designMode)
                : null,
              (plan.warnings ?? []).length > 0
                ? h('div', { className: 'daf-muted', style: { color: 'var(--dsw-alias-state-warn-primary)' } },
                  `${t.planWarnings}: ${(plan.warnings ?? []).slice(0, 3).map((warning) => warning.message ?? warning.ref ?? '').join('；')}`)
                : null,
              experienceCards,
              plan.turn > 0 && plan.turn % 10 === 0
                ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { className: 'daf-muted' }, `${t.experienceHint}（${t.turnLabel} ${plan.turn}）`),
                  h(Btn, { onClick: () => void saveExperience(), disabled: busy }, t.experienceSave))
                : null,
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h(Btn, { variant: 'primary', onClick: () => resolvePlanNow('confirm', true) }, t.planConfirm),
                h(Btn, { onClick: loadPlanWorkflow }, t.planAdjust),
                h(Btn, { onClick: () => void relayoutPlan(), disabled: !current }, t.planRelayout),
                h(Btn, { onClick: () => resolvePlanNow('skip') }, t.planSkip)))
            : null,
          !current
            ? h('div', { className: 'daf-muted', style: { padding: 12 } }, t.canvasEmpty)
            : h('div', { className: 'daf-canvas-main', 'data-dev': String(Boolean(showDevPanels)) },
              h('div', { className: 'daf-surface-wrap', ref: surfaceRef },
                h('div', {
                  className: 'daf-surface',
                  ref: surfaceInnerRef,
                  style: { transform: `scale(${zoom})` },
                  onPointerDown: (event) => {
                    // U1 自由起线（用户指令）：空白处左键按下即从「拖动方向上最近的节点」起线——
                    // 不再必须精确命中节点上的锚点按钮（画布基本可用性）。节点/边/按钮不冒泡至此。
                    // U2 框选（用户指令）：Alt+左键空白拖动 = 框选多选（与自由起线/平移互斥）
                    if (event.altKey && !connecting) {
                      event.preventDefault()
                      const rect0 = surfaceInnerRef.current?.getBoundingClientRect()
                      if (!rect0) return
                      const p0 = { x: (event.clientX - rect0.left) / zoom, y: (event.clientY - rect0.top) / zoom }
                      setSelectionBox({ x: p0.x, y: p0.y, w: 0, h: 0 })
                      return
                    }

                    if (event.button !== 0 || spaceHeldRef.current || connecting) return
                    if (event.target.closest('.daf-node') || event.target.closest('.daf-edge-handle') || event.target.closest('button')) return
                    const rect = surfaceInnerRef.current?.getBoundingClientRect()
                    if (!rect) return
                    const point = { x: (event.clientX - rect.left) / zoom, y: (event.clientY - rect.top) / zoom }
                    let best = null
                    for (const node of current?.nodes ?? []) {
                      const r = rectOfNode(node)
                      const dx = Math.max(r.x - point.x, 0, point.x - (r.x + r.w))
                      const dy = Math.max(r.y - point.y, 0, point.y - (r.y + r.h))
                      const dist = Math.hypot(dx, dy)
                      if (dist <= 160 && (!best || dist < best.dist)) best = { nodeId: node.id, dist }
                    }
                    if (!best) return
                    const srcNode = nodesById.get(best.nodeId)
                    if (!srcNode) return
                    const r = rectOfNode(srcNode)
                    const cx = r.x + r.w / 2
                    const cy = r.y + r.h / 2
                    const side = Math.abs(point.x - cx) >= Math.abs(point.y - cy) ? (point.x >= cx ? 'right' : 'left') : (point.y >= cy ? 'bottom' : 'top')
                    setConnecting({ nodeId: best.nodeId, port: 'out', side })
                    setPointerPos(point)
                  },

                  onPointerMove: (event) => {
                    // U2 框选拖动：实时更新世界坐标矩形
                    if (selectionBox) {
                      const r2 = surfaceInnerRef.current?.getBoundingClientRect()
                      if (r2) {
                        const px = (event.clientX - r2.left) / zoom
                        const py = (event.clientY - r2.top) / zoom
                        setSelectionBox({ x: Math.min(selectionBox.x, px), y: Math.min(selectionBox.y, py), w: Math.abs(px - selectionBox.x), h: Math.abs(py - selectionBox.y) })
                      }
                      return
                    }
                    if (!connecting) return
                    const rect = surfaceInnerRef.current?.getBoundingClientRect()
                    if (!rect) return
                    setPointerPos({ x: (event.clientX - rect.left) / zoom, y: (event.clientY - rect.top) / zoom })
                  },
                  onPointerUp: () => {
                    // U2 框选结算：矩形相交节点进入多选集
                    if (selectionBox) {
                      const picked = new Set()
                      for (const node of current?.nodes ?? []) {
                        const r = rectOfNode(node)
                        if (r.x + r.w >= selectionBox.x && r.x <= selectionBox.x + selectionBox.w
                          && r.y + r.h >= selectionBox.y && r.y <= selectionBox.y + selectionBox.h) picked.add(node.id)
                      }
                      setMultiSelectIds(picked)
                      setSelectionBox(null)
                      return
                    }
                    if (!connecting) return
                    if (Date.now() - lastConnectRef.current < 80) {
                      setConnecting(null)
                      setPointerPos(null)
                      return
                    }
                    const point = pointerPos
                    if (point) {
                      // 落点必须是锚点：未落在任何锚点半径内就不建立连线（矩形不是吸附目标）。
                      let best = null
                      for (const node of current?.nodes ?? []) {
                        if (node.id === connecting.nodeId) continue
                        const hit = nearestAnchor(rectOfNode(node), point, ANCHOR_SNAP_PX / (zoom || 1))
                        if (hit && (!best || hit.distance < best.distance)) best = { nodeId: node.id, side: hit.side, distance: hit.distance }
                      }
                      if (best) {
                        completeConnection(best.nodeId, point, best.side)
                        return
                      }
                    }
                    setConnecting(null)
                    setPointerPos(null)
                  },
                },
                  laneBandsView,
                  h('svg', { className: 'daf-edges' },
                    h('defs', null,
                      h('marker', {
                        id: 'daf-arrow',
                        viewBox: '0 0 8 8',
                        refX: 7,
                        refY: 4,
                        markerWidth: 6,
                        markerHeight: 6,
                        orient: 'auto-start-reverse',
                      }, h('path', { d: 'M0,0 L8,4 L0,8 z', fill: 'var(--dsw-alias-brand-primary)' }))),
                    edgesView,
                    previewPath,
                    edgeDragPreview),
                  selectedEdgeView,
                  (diff?.removed ?? []).map((ghost) => h('div', {
                    key: `ghost:${ghost.id}`,
                    className: 'daf-node daf-node-ghost daf-glass',
                    style: { transform: `translate3d(${ghost.x}px, ${ghost.y}px, 0)` },
                    title: `${t.diffRemoved}: ${ghost.title}`,
                  }, h('span', { className: 'daf-node-ghost-title' }, ghost.title))),
                  phaseFramesView,
                  nodesView),
                  // Task 10（终审 F1）：paused 画布级整幅遮罩（design §6「画布半透明遮罩 +
                  // 「已暂停」角标」）——Task 7 交付的 paused 渲染只给头部条带半透明
                  // （08-canvas.js 的 daf-task-banner），本条补画布级覆盖。挂点选择：
                  // 作为 daf-surface 的兄弟节点挂在 daf-surface-wrap（position: relative
                  // 的可视区）内，而不是 surface 内——surface 带 scale(zoom)，放进里面的
                  // 文字会被缩放，fit 缩放到 25% 时不可读；挂在 wrap 上则是屏幕像素常驻。
                  // 滚动冻结用 CSS :has 以遮罩在身为闸（同一条规则，无第二处 JS 相位条件）。
                  taskPhase === 'paused'
                    ? h('div', {
                        className: 'daf-paused-mask',
                        role: 'status',
                        'data-phase': 'paused',
                        'aria-label': t.taskPausedBadge,
                      },
                        h('strong', null, t.taskPausedBadge),
                        h('span', { className: 'daf-muted' }, t.taskPausedNote),
                        h(Btn, { variant: 'primary', onClick: () => void runTaskAction('resume'), disabled: busy }, t.taskActionResume))
                    : null)),
              h('div', { className: 'daf-legend-box' },
                h('span', { className: 'daf-legend-item' },
                  h('span', { className: 'daf-legend-swatch', style: { borderTop: '2px dashed var(--dsw-alias-border-l2)', height: 0 } }),
                  t.legendSeq),
                h('span', { className: 'daf-legend-item' },
                  h('span', { className: 'daf-legend-swatch', style: { borderTop: '2px solid var(--dsw-alias-brand-primary)', height: 0 } }),
                  t.legendDep),
                pinnedCount > 0 ? h('span', { className: 'daf-legend-item', title: t.layoutPinned }, `${pinnedCount}`) : null,
                diff
                  ? h('span', { className: 'daf-legend-item' }, `+${diff.added.size} / -${diff.removed.length} / ~${diff.moved.size}`)
                  : null),
              // Round4 step6：缩略图几何委托引擎（布局比例 + 节点色块样式，原 JSX 内联 IIFE）
              h('div', { className: 'daf-thumb', 'aria-hidden': 'true' },
                (() => {
                  const bounds = contentBounds()
                  const { scale } = thumbLayout(bounds)
                  return (current?.nodes ?? []).map((node) => h('span', {
                    key: `thumb:${node.id}`,
                    style: thumbSpanStyle(node, bounds, scale, statusOf(node.id)),
                  }))
                })()),
              h('div', { className: 'daf-thumb-viewlayer', 'aria-hidden': 'true' },
                h('span', { ref: thumbViewRef, className: 'daf-thumb-viewrect' })),
              tourIndex >= 0
                ? h('div', { className: 'daf-tour' },
                  h(Btn, { onClick: () => tourGo(tourIndex - 1), title: t.tourPrev }, '←'),
                  h('span', { className: 'daf-tour-count', title: tourStops[tourIndex]?.title }, String(tourIndex + 1) + '/' + String(tourStops.length)),
                  h(Btn, { onClick: () => tourGo(tourIndex + 1), title: t.tourNext }, '→'),
                  h(Btn, { onClick: () => tourGo(-1), title: t.tourExit }, t.close))
                : null,
              outlineOpen
                ? h('div', { className: 'daf-outline' },
                  h('div', { className: 'daf-outline-head' },
                    h('strong', null, t.outline),
                    h('button', { type: 'button', className: 'daf-dock-switch', onClick: () => setOutlineOpen(false) }, t.close)),
                  h('div', { className: 'daf-outline-body' }, outlineRows))
                : null,
              flowDockView,
              showDevPanels ? h(DevLayer, { selected, t, mutate, statusOf, run, checkpoint, current, setError, childrenOf, ctx, issues, runId, setSelectedId, addChild, control, nodesById, steps }) : null,
            ))
    }

    function apply(ctx) {
      const disposers = []
      try {
        const locale = ctx.get('locale')
        if (locale && typeof locale.register === 'function') {
          disposers.push(locale.register('dsh-agent-flow', 'zh', DICT.zh))
          disposers.push(locale.register('dsh-agent-flow', 'en', DICT.en))
        }
      } catch {
      }

      const disposeInjector = ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock',
        id: 'agent-flow-injector',
        order: 50,
        label: () => 'Agent Flow',
      }, (slotProps) => h(SafeRender, { resetKey: 'ib:' + (slotProps?.sessionId ?? '') }, h(InjectorBarSlot, { ctx, sessionId: slotProps?.sessionId, workspaceId: slotProps?.session?.workspaceId }))))
      disposers.push(disposeInjector)

      const disposeSettings = ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'agent-flow',
        order: 60,
        label: () => dictFor(ctx).settingsTitle,
      }, () => h(SafeRender, { resetKey: 'settings' }, h(SettingsSection, { ctx }))))
      disposers.push(disposeSettings)

      const reportMount = (mode, detail) => {
        uiState.set({ mount: mode, mountError: detail ?? null })
        if (mode === 'error') {
          try {
            console.warn(`[dsh-agent-flow] canvas mount failed: ${detail}`)
          } catch {
          }
        }
      }

      const disposeNative = ctx.inject(['sidebarRightTabs'], (injected) => {
        const tabs = injected.get('sidebarRightTabs')
        if (!tabs || typeof tabs.register !== 'function') return undefined
        const local = []
        try {
          local.push(tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            multiple: false,
            keepMounted: true,
            title: () => dictFor(ctx).tabTitle,
            guide: [{
              id: TAB_KIND,
              order: 300,
              title: () => dictFor(ctx).tabTitle,
              description: () => dictFor(ctx).settingsLead,
            }],
          }))
        } catch (problem) {
          reportMount('error', `registerTab: ${problem?.message ?? problem}`)
          return undefined
        }
        try {
          local.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            inject: (sessionId) => ({ sessionId }),
          }, (slotProps) => h(SafeRender, { resetKey: 'canvas:' + (slotProps?.sessionId ?? '') }, h(CanvasTabSlot, { ctx, sessionId: slotProps?.sessionId, workspaceId: slotProps?.workspaceId })))))
          local.push(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: TAB_ID,
            inject: (sessionId) => ({ sessionId }),
          }, () => h(CanvasTabTitleMemo, { ctx }))))
        } catch (problem) {
          reportMount('error', `pane tab slot: ${problem?.message ?? problem}`)
          for (const dispose of local.reverse()) {
            try {
              dispose?.()
            } catch {
            }
          }
          return undefined
        }
        reportMount('native')
        return () => {
          for (const dispose of local.reverse()) {
            try {
              dispose?.()
            } catch {
            }
          }
        }
      })
      disposers.push(typeof disposeNative === 'function' ? disposeNative : () => {})

      const disposeHeader = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'agent-flow-open',
        order: 40,
        label: () => dictFor(ctx).openCanvas,
      }, (slotProps) => h(SafeRender, { resetKey: 'header:' + (slotProps?.sessionId ?? '') }, h(HeaderButton, { ctx, sessionId: slotProps?.sessionId }))))
      disposers.push(disposeHeader)

      const disposeOverlay = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'agent-flow-float',
        order: 40,
        label: () => dictFor(ctx).openCanvas,
      }, () => h(SafeRender, { resetKey: 'float' }, h(FloatingCanvas, { ctx }))))
      disposers.push(disposeOverlay)

      const disposePanelEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'agent-flow',
        order: 60,
        label: () => dictFor(ctx).tabTitle,
      }, () => h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h(Icon, { name: 'bolt' }),
        h('span', null, dictFor(ctx).tabTitle))))
      disposers.push(disposePanelEntry)

      const disposeMainPanel = ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'agent-flow',
      }, () => h(SafeRender, { resetKey: 'main' }, h('div', { className: 'daf-scope', style: { height: '100%', minHeight: 0 } },
        h(CanvasTabSlot, { ctx })))))
      disposers.push(disposeMainPanel)

      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose?.()
          } catch {
          }
        }
      }
    }

    // R6 #301 根治（真机 LOOP#301 定位：12 连渲 chain=(none)，插件自身零 setState，
    // 根因为宿主 slot 树每秒 ~65 次重渲染（流式输出/状态事件）经 ctx props 新引用传导）。
    // memo 边界按 sessionId 比较：宿主同会话风暴不再进组件；组件内部 setState 不受影响。
    const CanvasTabSlot = memo(CanvasTab, (prev, next) => prev.sessionId === next.sessionId)
    const InjectorBarSlot = memo(InjectorBar, (prev, next) => prev.sessionId === next.sessionId)
    return { inject: ['slots'], apply }
  },
})
