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

/** 零 innerHTML 安全声明式 DOM 节点构造器（供武装舱、Mihomo 节点面板等视图复用，彻底防 XSS） */
export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'class' || k === 'className') node.className = String(v)
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv)
        }
      } else if (k === 'style' && typeof v === 'object') {
        Object.assign(node.style, v)
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v)
      } else if (v === true) {
        node.setAttribute(k, '')
      } else {
        node.setAttribute(k, String(v))
      }
    }
  }
  for (const ch of children.flat(Infinity)) {
    if (ch === undefined || ch === null || ch === false) continue
    if (typeof ch === 'string' || typeof ch === 'number') {
      node.appendChild(document.createTextNode(String(ch)))
    } else if (ch instanceof Node) {
      node.appendChild(ch)
    }
  }
  return node
}

/**
 * v16.2 人话错误翻译器（来自 Astra 6.3 UX 联合评审）：
 * 把 ECONNREFUSED / ETIMEDOUT / 400 location / 502 等底层异常转译为“影响 + 原因 + 一键修复动作”
 */
export function humanizeError(raw = '') {
  const s = String(raw || '').trim()
  if (!s) return { title: '服务连接异常', cause: '本地内核暂未响应，请检查进程是否已启动。', action: 'retry', actionLabel: '重新连接' }
  if (/ECONNREFUSED|Failed to fetch|NetworkError/i.test(s)) {
    return { title: '本地爱丽丝核心未启动或端口不可达', cause: '无法连接到本机代理端口，可能核心进程尚未启动或被防火墙拦截。', action: 'retry', actionLabel: '立即重连' }
  }
  if (/ETIMEDOUT|timeout|AbortError/i.test(s)) {
    return { title: '上游响应超时', cause: '当前代理节点或网络出口延迟过高，建议切换至 US/TW/JP/SG 低延迟节点。', action: 'network', actionLabel: '去网络诊断' }
  }
  if (/location|region|400|ineligible/i.test(s)) {
    return { title: '出口地区受限 (HTTP 400)', cause: '当前代理出口位于不支持地区（如 CN/HK），建议在网络页一键切换 Clash 节点。', action: 'network', actionLabel: '一键切节点' }
  }
  if (/401|403|unauthorized|token/i.test(s)) {
    return { title: '登录凭据过期或未授权', cause: '本地 OAuth 会话或 IPC 令牌已失效，请刷新凭据或重新登录对应 Agent。', action: 'settings', actionLabel: '检查引擎凭据' }
  }
  if (/502|503|504|UNAVAILABLE/i.test(s)) {
    return { title: '上游网关暂时不可用 (5xx)', cause: '代理节点断连或上游服务波动，爱丽丝已自动尝试直连回退，可点网络测速确认。', action: 'network', actionLabel: '全链路测速' }
  }
  return { title: '运行状态异常', cause: s.slice(0, 120), action: 'retry', actionLabel: '重试' }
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
