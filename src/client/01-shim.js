/* @client-shard: 01-shim */
/*! dsh-agent-flow v0.1.0 | Copyright (c) 2026 RimeLumen | MIT License */
window.__ModuleLoader__.load({
  id: 'dsh-agent-flow',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore, memo } = React

    // R6 渲染守卫（#301 定位用）：组件 1 秒内渲染 >25 次即抛带组件名的描述性错误——
    // React #301「Too many re-renders」本身不指明组件，守卫把根因钉到具体组件。
    // 定位完成后移除。
    const renderGuard = { marks: new Map() }
    function guardRender(name) {
      const now = Date.now()
      let rec = renderGuard.marks.get(name)
      if (!rec || now - rec.windowStart > 1000) {
        rec = { windowStart: now, count: 0 }
        renderGuard.marks.set(name, rec)
      }
      rec.count += 1
      if (rec.count > 25) {
        throw new Error(`RenderGuard#301: ${name} 在 1 秒内渲染 ${rec.count} 次——该组件存在 setState 死循环，请检查它的 effect 依赖与 props 引用身份`)
      }
    }

    const API = '/api/agent-flow'

    const TAB_KIND = 'agent-flow'
    const TAB_ID = 'dsh-agent-flow:canvas'

