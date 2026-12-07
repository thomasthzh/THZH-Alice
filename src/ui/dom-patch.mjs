/* THZH：上吧爱丽丝！v14 — 零依赖 Keyed DOM Patcher 与安全工具库 */

export function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function fmtK(n) {
  const v = Number(n || 0)
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M'
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K'
  return String(Math.round(v))
}

export function fmtAge(mtimeMs, nowMs = Date.now()) {
  if (!mtimeMs) return '--'
  const sec = Math.max(0, Math.round((nowMs - mtimeMs) / 1000))
  if (sec < 60) return sec + 's 前'
  const min = Math.floor(sec / 60)
  if (min < 60) return min + 'm 前'
  const hr = Math.floor(min / 60)
  if (hr < 24) return hr + 'h 前'
  return Math.floor(hr / 24) + 'd 前'
}

export function fmtTimeShort(ms) {
  if (!ms) return '--:--'
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

/** 严格的异步剪贴板复制（必 await 且提供安全降级，绝不静默假装成功） */
export async function copyTextSafe(text) {
  const s = String(text ?? '')
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(s)
      return true
    }
  } catch {}
  try {
    const ta = document.createElement('textarea')
    ta.value = s
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return Boolean(ok)
  } catch {
    return false
  }
}

export function setText(el, next) {
  if (!el) return
  const s = String(next ?? '')
  if (el.textContent !== s) el.textContent = s
}

/**
 * 零依赖 Keyed DOM 列表差分器：
 * - 复用已有 key 对应的 DOM 节点（零重建、零焦点丢失、零滚动漂移）
 * - 仅移除已消失的节点、插入新节点，并按目标顺序最小化移动
 */
export function patchKeyedList(container, items, getKey, createNode, updateNode) {
  if (!container) return
  const prevScroll = container.scrollTop
  const existing = new Map()
  for (const child of Array.from(container.children)) {
    const k = child.dataset?.alKey
    if (k !== undefined) existing.set(k, child)
  }

  const nextKeys = new Set()
  const orderedNodes = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const key = String(getKey(item, i))
    nextKeys.add(key)
    let node = existing.get(key)
    if (!node) {
      node = createNode(item, i)
      node.dataset.alKey = key
    }
    updateNode(node, item, i)
    orderedNodes.push(node)
  }

  // 删除不在目标列表的旧节点（含非 keyed 占位节点）
  for (const child of Array.from(container.children)) {
    const k = child.dataset?.alKey
    if (k === undefined || !nextKeys.has(k)) {
      container.removeChild(child)
    }
  }

  // 按目标顺序最小化重排
  let cursor = container.firstElementChild
  for (let i = 0; i < orderedNodes.length; i++) {
    const target = orderedNodes[i]
    if (target === cursor) {
      cursor = cursor.nextElementSibling
    } else {
      container.insertBefore(target, cursor)
    }
  }

  // 保护滚动位置（防微漂移）
  if (Math.abs(container.scrollTop - prevScroll) > 1) {
    container.scrollTop = prevScroll
  }
}

/** rAF 合批渲染调度器 */
export function createRafBatcher(fn) {
  let scheduled = false
  let disposed = false
  return {
    schedule() {
      if (scheduled || disposed) return
      scheduled = true
      requestAnimationFrame(() => {
        scheduled = false
        if (!disposed) fn()
      })
    },
    dispose() {
      disposed = true
    },
  }
}
