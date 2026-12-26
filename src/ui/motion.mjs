/* THZH：上吧爱丽丝！v23.0 — 零依赖临界阻尼动效微内核 (纯合成器 WAAPI + 脏矩形 FLIP + Sonner) */

const _motionJobs = new WeakMap()
const _activeAnims = new Set()

export function cancelAllAnimations() {
  for (const anim of [..._activeAnims]) {
    _activeAnims.delete(anim)
    try { anim.cancel() } catch {}
  }
}

export function getActiveAnimationCount() {
  return _activeAnims.size
}

let _mqInitialized = false
let _reducedMq = null
let _hoverMq = null
let _visBound = false
let _reducedMatches = false
let _hoverMatches = false

function _bindMqChange(mq, onChange) {
  if (!mq) return
  try {
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange)
    else if (typeof mq.addListener === 'function') mq.addListener(onChange)
  } catch {}
}

function _onVisibilityCancel() {
  if (typeof document !== 'undefined' && document.hidden) cancelAllAnimations()
}

function _ensureMediaQueries() {
  if (_mqInitialized) return
  _mqInitialized = true
  if (typeof document !== 'undefined' && !_visBound && typeof document.addEventListener === 'function') {
    _visBound = true
    document.addEventListener('visibilitychange', _onVisibilityCancel)
  }
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
  try {
    _reducedMq = window.matchMedia('(prefers-reduced-motion: reduce)')
    _reducedMatches = Boolean(_reducedMq.matches)
    _bindMqChange(_reducedMq, (e) => {
      _reducedMatches = Boolean(e?.matches)
      if (_reducedMatches) cancelAllAnimations()
    })
  } catch {}
  try {
    _hoverMq = window.matchMedia('(hover: hover)')
    _hoverMatches = Boolean(_hoverMq.matches)
    _bindMqChange(_hoverMq, (e) => { _hoverMatches = Boolean(e?.matches) })
  } catch {}
}

export function isReducedMotion() {
  _ensureMediaQueries()
  return _reducedMatches
}

export function isHoverCapable() {
  _ensureMediaQueries()
  return _hoverMatches
}

const EASE_MAP = {
  'out-expo': 'cubic-bezier(0.2, 0, 0, 1)',
  drawer: 'cubic-bezier(0.32, 0.72, 0, 1)',
  spring: 'cubic-bezier(0.22, 1, 0.36, 1)',
}

const WAAPI_META_KEYS = new Set(['offset', 'easing', 'composite'])

function _cancelJob(node) {
  if (!node) return
  const prev = _motionJobs.get(node)
  if (!prev) return
  _motionJobs.delete(node)
  try { prev.cancel() } catch {}
}

function _applyFinalKeyframe(node, keyframes) {
  if (!node || !node.style || !Array.isArray(keyframes) || keyframes.length === 0) return
  const last = keyframes[keyframes.length - 1]
  if (!last || typeof last !== 'object') return
  for (const [key, val] of Object.entries(last)) {
    if (WAAPI_META_KEYS.has(key) || val === undefined || val === null) continue
    try { node.style[key] = String(val) } catch {}
  }
}

/** 可中途打断的 WAAPI 临界阻尼动画（仅操作 transform / opacity，减弱动效时同步提交终态） */
export function runSpring(node, keyframes, { duration = 220, easing = 'out-expo', delay = 0 } = {}) {
  if (!node) return null
  _cancelJob(node)
  if (typeof node.animate !== 'function' || isReducedMotion()) {
    _applyFinalKeyframe(node, keyframes)
    return null
  }
  const anim = node.animate(keyframes, {
    duration,
    delay,
    easing: EASE_MAP[easing] || easing,
    fill: 'none',
  })
  _activeAnims.add(anim)
  _motionJobs.set(node, anim)
  const clear = () => {
    _activeAnims.delete(anim)
    if (_motionJobs.get(node) === anim) _motionJobs.delete(node)
  }
  anim.onfinish = clear
  anim.oncancel = clear
  return anim
}

/**
 * 01 | FLIP 液态共享滑块指示器（Sidebar 导航 & Compact Tab 栏通用）
 * 脏矩形短路消除 SSE 刷新强制布局；基准宽高仅锁一次，切换全程纯合成器 translate3d + scaleX/scaleY。
 */
export function attachMorphPill(container, { itemSelector = '[data-nav]', activeClass = 'is-active' } = {}) {
  if (!container) return { sync() {}, dispose() {} }
  const pill = document.createElement('span')
  pill.className = 'al-morph-pill'
  pill.setAttribute('aria-hidden', 'true')
  container.insertBefore(pill, container.firstChild)

  let lastRect = null
  let lastTarget = null
  let baseW = 0
  let baseH = 0
  let disposed = false

  const sync = (immediate = false) => {
    if (disposed) return
    const active = container.querySelector(`${itemSelector}.${activeClass}`)
    if (!active) {
      _cancelJob(pill)
      pill.style.opacity = '0'
      lastTarget = null
      lastRect = null
      return
    }
    // 脏矩形短路：常规 SSE 刷新时若激活项未切换则跳过全部几何读取
    if (!immediate && active === lastTarget && lastRect !== null) return

    const cRect = container.getBoundingClientRect()
    const tRect = active.getBoundingClientRect()
    if (!tRect.width || !tRect.height || !cRect.width) return

    const x = tRect.left - cRect.left + (container.scrollLeft || 0)
    const y = tRect.top - cRect.top + (container.scrollTop || 0)
    const w = tRect.width
    const h = tRect.height

    if (
      lastTarget === active &&
      lastRect !== null &&
      Math.abs(lastRect.x - x) < 0.5 &&
      Math.abs(lastRect.y - y) < 0.5 &&
      Math.abs(lastRect.w - w) < 0.5 &&
      Math.abs(lastRect.h - h) < 0.5
    ) {
      return
    }

    if (!baseW || !baseH) {
      baseW = w
      baseH = h
      pill.style.width = `${baseW}px`
      pill.style.height = `${baseH}px`
    }

    const nextTransform = `translate3d(${x}px, ${y}px, 0) scaleX(${w / baseW}) scaleY(${h / baseH})`
    const prevRect = lastRect
    const prevTarget = lastTarget
    lastRect = { x, y, w, h }
    lastTarget = active

    pill.style.opacity = '1'
    pill.style.transform = nextTransform

    if (!immediate && prevRect && prevTarget !== active && !isReducedMotion()) {
      const prevTransform = `translate3d(${prevRect.x}px, ${prevRect.y}px, 0) scaleX(${prevRect.w / baseW}) scaleY(${prevRect.h / baseH})`
      runSpring(pill, [
        { transform: prevTransform },
        { transform: nextTransform },
      ], { duration: 220, easing: 'spring' })
    } else {
      _cancelJob(pill)
    }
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
      disposed = true
      try { ro?.disconnect() } catch {}
      ro = null
      _cancelJob(pill)
      lastRect = null
      lastTarget = null
      try { pill.remove() } catch {}
    },
  }
}

/**
 * 02 | 视图空间平滑入场 + 前 5 卡片 18ms 阶梯 Stagger（严守 transform/opacity，绝不拖慢键盘与断言）
 */
export function animateViewEnter(panelEl) {
  if (!panelEl) return
  runSpring(panelEl, [
    { opacity: 0.01, transform: 'translate3d(0, 6px, 0)' },
    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
  ], { duration: 180, easing: 'out-expo' })

  if (isReducedMotion()) return
  const items = panelEl.querySelectorAll(':scope > .al-card, :scope > section, :scope > .al-armory-sections > .al-card')
  const cap = Math.min(items.length, 5)
  for (let i = 0; i < cap; i++) {
    runSpring(items[i], [
      { opacity: 0.4, transform: 'translate3d(0, 8px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 200, delay: i * 18, easing: 'out-expo' })
  }
}

/**
 * 03 | 已退役的聚光高光接口（保留零开销兼容空实现，零 rAF / 零布局读取）
 */
export function attachPointerSpotlight() {
  return () => {}
}

/**
 * 04 | Sonner 级多条堆叠 Toast 队列（悬停/聚焦暂停 + 进度条 --toast-dur 变量 + WAAPI 统一纳管）
 */
export function createSonnerToaster() {
  const stack = document.createElement('div')
  stack.className = 'al-sonner-stack'
  stack.setAttribute('role', 'status')
  stack.setAttribute('aria-live', 'polite')

  const items = [] // newest first
  const exiting = new Set()
  let seq = 0
  let hovered = false
  let focused = false
  let disposed = false

  const isPaused = () => hovered || focused

  const layoutStack = () => {
    const expanded = isPaused()
    stack.classList.toggle('is-expanded', expanded)
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      it.el.dataset.idx = String(i)
      if (i >= 3) {
        it.el.style.opacity = '0'
        it.el.style.pointerEvents = 'none'
        it.el.style.transform = 'translate3d(0, -24px, 0) scale(0.88)'
      } else if (expanded) {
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
    if (removed.timer) { clearTimeout(removed.timer); removed.timer = 0 }
    _cancelJob(removed.el)
    if (!disposed && !isReducedMotion() && typeof removed.el.animate === 'function') {
      exiting.add(removed.el)
      const anim = runSpring(removed.el, [
        { opacity: 1, transform: removed.el.style.transform || 'translate3d(0, 0, 0)' },
        { opacity: 0, transform: 'translate3d(0, 12px, 0) scale(0.95)' },
      ], { duration: 150, easing: 'out-expo' })
      if (anim) {
        const finalize = () => {
          exiting.delete(removed.el)
          if (_motionJobs.get(removed.el) === anim) _motionJobs.delete(removed.el)
          try { removed.el.remove() } catch {}
        }
        anim.onfinish = finalize
        anim.oncancel = finalize
      } else {
        exiting.delete(removed.el)
        try { removed.el.remove() } catch {}
      }
    } else {
      try { removed.el.remove() } catch {}
    }
    layoutStack()
  }

  const armTimer = (it) => {
    if (disposed) return
    if (it.timer) clearTimeout(it.timer)
    it.startedAt = Date.now()
    it.timer = setTimeout(() => removeItem(it.id), Math.max(400, it.remainingMs))
  }

  const pauseAllTimers = () => {
    for (const it of items) {
      if (it.timer) {
        clearTimeout(it.timer)
        it.timer = 0
        it.remainingMs = Math.max(400, it.remainingMs - (Date.now() - it.startedAt))
      }
    }
  }

  const resumeAllTimers = () => {
    if (isPaused()) return
    for (const it of items) armTimer(it)
  }

  const resetProgressBar = (it, durationMs) => {
    if (!it.bar) return
    const nextBar = it.bar.cloneNode(false)
    nextBar.style.setProperty('--toast-dur', `${durationMs}ms`)
    if (typeof it.bar.replaceWith === 'function') it.bar.replaceWith(nextBar)
    it.bar = nextBar
  }

  const onMouseEnter = () => {
    hovered = true
    pauseAllTimers()
    layoutStack()
  }
  const onMouseLeave = () => {
    hovered = false
    resumeAllTimers()
    layoutStack()
  }
  const onFocusIn = () => {
    focused = true
    pauseAllTimers()
    layoutStack()
  }
  const onFocusOut = (e) => {
    if (e?.relatedTarget && stack.contains(e.relatedTarget)) return
    focused = false
    resumeAllTimers()
    layoutStack()
  }

  stack.addEventListener('mouseenter', onMouseEnter)
  stack.addEventListener('mouseleave', onMouseLeave)
  stack.addEventListener('focusin', onFocusIn)
  stack.addEventListener('focusout', onFocusOut)

  const push = (msg, durationMs = 3400) => {
    if (disposed) return
    const text = String(msg || '').trim()
    if (!text) return
    // 去重相邻相同消息：同步刷新计时与进度条动画
    if (items[0] && items[0].text === text) {
      items[0].remainingMs = durationMs
      resetProgressBar(items[0], durationMs)
      if (!isPaused()) armTimer(items[0])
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
    bar.style.setProperty('--toast-dur', `${durationMs}ms`)
    node.append(dot, span, closeBtn, bar)
    node.addEventListener('click', () => removeItem(id))
    stack.appendChild(node)

    const rec = { id, text, el: node, bar, remainingMs: durationMs, startedAt: Date.now(), timer: 0 }
    items.unshift(rec)
    while (items.length > 4) removeItem(items[items.length - 1].id)
    layoutStack()

    runSpring(node, [
      { opacity: 0, transform: 'translate3d(0, 14px, 0) scale(0.96)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
    ], { duration: 280, easing: 'spring' })

    if (!isPaused()) armTimer(rec)
  }

  return {
    el: stack,
    push,
    dispose() {
      disposed = true
      stack.removeEventListener('mouseenter', onMouseEnter)
      stack.removeEventListener('mouseleave', onMouseLeave)
      stack.removeEventListener('focusin', onFocusIn)
      stack.removeEventListener('focusout', onFocusOut)
      for (const it of items) {
        if (it.timer) { clearTimeout(it.timer); it.timer = 0 }
        _cancelJob(it.el)
      }
      for (const el of Array.from(exiting)) {
        _cancelJob(el)
        try { el.remove() } catch {}
      }
      exiting.clear()
      items.length = 0
      try { stack.remove() } catch {}
    },
  }
}
