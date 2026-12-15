/* THZH：上吧爱丽丝！v21.0 — Emil Kowalski / Linear 级零依赖原生弹簧物理动效引擎 (WAAPI + FLIP + Sonner + Spotlight) */

const _motionJobs = new WeakMap()

export function isReducedMotion() {
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

export function isHoverCapable() {
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(hover: hover)').matches)
  } catch {
    return false
  }
}

const EASE_MAP = {
  'out-expo': 'cubic-bezier(0.16, 1, 0.3, 1)',
  drawer: 'cubic-bezier(0.32, 0.72, 0, 1)',
  spring: 'linear(0, 0.087 6%, 0.323 13%, 0.628 21%, 0.878 30%, 1.018 40%, 1.047 49%, 1.029 60%, 1.006 73%, 0.998 86%, 1)',
}

/** 可中途打断的 WAAPI 弹簧位移动画（仅操作 transform / opacity，零布局抖动） */
export function runSpring(node, keyframes, { duration = 220, easing = 'out-expo', delay = 0 } = {}) {
  if (!node || typeof node.animate !== 'function' || isReducedMotion()) return null
  const prev = _motionJobs.get(node)
  if (prev) {
    try { prev.cancel() } catch {}
  }
  const anim = node.animate(keyframes, {
    duration,
    delay,
    easing: EASE_MAP[easing] || easing,
    fill: 'none',
  })
  _motionJobs.set(node, anim)
  anim.onfinish = () => { if (_motionJobs.get(node) === anim) _motionJobs.delete(node) }
  anim.oncancel = () => { if (_motionJobs.get(node) === anim) _motionJobs.delete(node) }
  return anim
}

/**
 * 01 | FLIP 液态共享滑块指示器（Sidebar 导航 & Compact Tab 栏通用）
 * 使用 GPU-only translate3d + scaleX/scaleY 变形，支持高速连续点击无缝打断反向，零拉伸文字！
 */
export function attachMorphPill(container, { itemSelector = '[data-nav]', activeClass = 'is-active' } = {}) {
  if (!container) return { sync() {}, dispose() {} }
  const pill = document.createElement('span')
  pill.className = 'al-morph-pill'
  pill.setAttribute('aria-hidden', 'true')
  container.insertBefore(pill, container.firstChild)

  let lastRect = null
  let lastTarget = null

  const sync = (immediate = false) => {
    const active = container.querySelector(`${itemSelector}.${activeClass}`)
    if (!active) {
      pill.style.opacity = '0'
      lastTarget = null
      return
    }
    const cRect = container.getBoundingClientRect()
    const tRect = active.getBoundingClientRect()
    if (!tRect.width || !tRect.height || !cRect.width) return

    const x = tRect.left - cRect.left + container.scrollLeft
    const y = tRect.top - cRect.top + container.scrollTop
    const w = tRect.width
    const h = tRect.height

    pill.style.opacity = '1'
    pill.style.width = `${w}px`
    pill.style.height = `${h}px`
    pill.style.transform = `translate3d(${x}px, ${y}px, 0)`

    if (!immediate && lastRect && lastTarget !== active && !isReducedMotion()) {
      const dx = lastRect.x - x
      const dy = lastRect.y - y
      const sx = Math.max(0.4, lastRect.w / Math.max(1, w))
      const sy = Math.max(0.4, lastRect.h / Math.max(1, h))
      runSpring(pill, [
        { transform: `translate3d(${x + dx}px, ${y + dy}px, 0) scale(${sx}, ${sy})` },
        { transform: `translate3d(${x}px, ${y}px, 0) scale(1, 1)` },
      ], { duration: 260, easing: 'spring' })
    }
    lastRect = { x, y, w, h }
    lastTarget = active
  }

  let ro = null
  try {
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => sync(true))
      ro.observe(container)
    }
  } catch {}

  return {
    sync,
    dispose() {
      try { ro?.disconnect() } catch {}
      try { pill.remove() } catch {}
    },
  }
}

/**
 * 02 | 视图空间平滑入场 + 前 5 卡片 18ms 阶梯 Stagger（严守 transform/opacity，绝不拖慢键盘与断言）
 */
export function animateViewEnter(panelEl) {
  if (!panelEl || isReducedMotion()) return
  runSpring(panelEl, [
    { opacity: 0.01, transform: 'translate3d(0, 6px, 0)' },
    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
  ], { duration: 190, easing: 'out-expo' })

  const items = panelEl.querySelectorAll(':scope > .al-card, :scope > section, :scope > .al-armory-sections > .al-card')
  const cap = Math.min(items.length, 5)
  for (let i = 0; i < cap; i++) {
    runSpring(items[i], [
      { opacity: 0.4, transform: 'translate3d(0, 8px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 220, delay: i * 18, easing: 'out-expo' })
  }
}

/**
 * 03 | Pointer-Tracking 卡片聚光高光（严格限 @media (hover: hover) + rAF 合并写 CSS 变量，零重排）
 */
export function attachPointerSpotlight(root, selector = '.al-card, .al-deck-chip, .al-armory-item') {
  if (!root || !isHoverCapable() || isReducedMotion()) return () => {}
  let rafId = 0
  let pendingCard = null
  let px = 0
  let py = 0

  const flush = () => {
    rafId = 0
    if (!pendingCard) return
    const r = pendingCard.getBoundingClientRect()
    pendingCard.style.setProperty('--spot-x', `${Math.round(px - r.left)}px`)
    pendingCard.style.setProperty('--spot-y', `${Math.round(py - r.top)}px`)
  }

  const onMove = (e) => {
    const card = e.target?.closest?.(selector)
    if (!card) return
    pendingCard = card
    px = e.clientX
    py = e.clientY
    if (!rafId) rafId = requestAnimationFrame(flush)
  }

  root.addEventListener('pointermove', onMove, { passive: true })
  return () => {
    root.removeEventListener('pointermove', onMove)
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0 }
  }
}

/**
 * 04 | Sonner 级多条堆叠弹簧 Toast 队列（悬停展开 + 暂停倒计时 + 进度条 + 点击关闭）
 */
export function createSonnerToaster() {
  const stack = document.createElement('div')
  stack.className = 'al-sonner-stack'
  stack.setAttribute('role', 'status')
  stack.setAttribute('aria-live', 'polite')

  const items = [] // newest first
  let seq = 0
  let hovered = false

  const layoutStack = () => {
    stack.classList.toggle('is-expanded', hovered)
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      it.el.dataset.idx = String(i)
      if (i >= 3) {
        it.el.style.opacity = '0'
        it.el.style.pointerEvents = 'none'
        it.el.style.transform = 'translate3d(0, -24px, 0) scale(0.88)'
      } else if (hovered) {
        it.el.style.opacity = '1'
        it.el.style.pointerEvents = 'auto'
        it.el.style.transform = `translate3d(0, ${-i * 56}px, 0) scale(1)`
      } else {
        it.el.style.opacity = String(Math.max(0.65, 1 - i * 0.14))
        it.el.style.pointerEvents = i === 0 ? 'auto' : 'none'
        it.el.style.transform = `translate3d(0, ${-i * 8}px, 0) scale(${1 - i * 0.04})`
      }
    }
  }

  const removeItem = (id) => {
    const idx = items.findIndex((x) => x.id === id)
    if (idx < 0) return
    const [removed] = items.splice(idx, 1)
    if (removed.timer) clearTimeout(removed.timer)
    if (!isReducedMotion() && typeof removed.el.animate === 'function') {
      const a = removed.el.animate([
        { opacity: 1, transform: removed.el.style.transform || 'translate3d(0,0,0)' },
        { opacity: 0, transform: 'translate3d(0, 12px, 0) scale(0.95)' },
      ], { duration: 150, easing: EASE_MAP['out-expo'] })
      a.onfinish = () => { try { removed.el.remove() } catch {} }
    } else {
      try { removed.el.remove() } catch {}
    }
    layoutStack()
  }

  const armTimer = (it) => {
    if (it.timer) clearTimeout(it.timer)
    it.startedAt = Date.now()
    it.timer = setTimeout(() => removeItem(it.id), Math.max(400, it.remainingMs))
  }

  stack.addEventListener('mouseenter', () => {
    hovered = true
    for (const it of items) {
      if (it.timer) {
        clearTimeout(it.timer)
        it.timer = 0
        it.remainingMs = Math.max(400, it.remainingMs - (Date.now() - it.startedAt))
      }
    }
    layoutStack()
  })
  stack.addEventListener('mouseleave', () => {
    hovered = false
    for (const it of items) armTimer(it)
    layoutStack()
  })

  const push = (msg, durationMs = 3400) => {
    const text = String(msg || '').trim()
    if (!text) return
    // 去重相邻相同消息
    if (items[0] && items[0].text === text) {
      items[0].remainingMs = durationMs
      if (!hovered) armTimer(items[0])
      return
    }
    const id = ++seq
    const tone = /失败|异常|错误|拦截|断连|冲突/.test(text) ? 'is-warn' : /成功|完成|就绪|接管|已切|已收编|已启用|已重载/.test(text) ? 'is-ok' : ''
    const node = document.createElement('div')
    node.className = `al-sonner-item ${tone}`
    const dot = document.createElement('i')
    dot.className = 'al-sonner-dot'
    const span = document.createElement('span')
    span.className = 'al-sonner-msg'
    span.textContent = text
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'al-sonner-x'
    closeBtn.setAttribute('aria-label', '关闭通知')
    closeBtn.textContent = '×'
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); removeItem(id) })
    const bar = document.createElement('span')
    bar.className = 'al-sonner-bar'
    bar.style.animationDuration = `${durationMs}ms`
    node.append(dot, span, closeBtn, bar)
    node.addEventListener('click', () => removeItem(id))
    stack.appendChild(node)

    const rec = { id, text, el: node, remainingMs: durationMs, startedAt: Date.now(), timer: 0 }
    items.unshift(rec)
    while (items.length > 4) removeItem(items[items.length - 1].id)
    layoutStack()

    runSpring(node, [
      { opacity: 0, transform: 'translate3d(0, 18px, 0) scale(0.94)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
    ], { duration: 360, easing: 'spring' })

    if (!hovered) armTimer(rec)
  }

  return {
    el: stack,
    push,
    dispose() {
      for (const it of items) { if (it.timer) clearTimeout(it.timer) }
      items.length = 0
      try { stack.remove() } catch {}
    },
  }
}
