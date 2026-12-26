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

export function getDeepActiveElement(root = (typeof document !== 'undefined' ? document : null)) {
  if (!root) return null
  const start = typeof root.getRootNode === 'function' ? root.getRootNode() : root
  const doc = typeof document !== 'undefined' ? document : null
  let cur = start?.activeElement || (doc ? doc['activeElement'] : null)
  const seen = new Set()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const inner = cur.shadowRoot?.activeElement
    if (!inner) break
    cur = inner
  }
  return cur || null
}

export function getEventTarget(e) {
  return (typeof e?.composedPath === 'function' ? e.composedPath()[0] : null) || e?.target || null
}

export function isEditingSubtree(container, root = (typeof document !== 'undefined' ? document : null)) {
  if (!container) return false
  const active = getDeepActiveElement(root)
  if (!active || !container.contains?.(active)) return false
  const tag = String(active.tagName || '').toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(active.isContentEditable) || active.getAttribute?.('contenteditable') === 'true'
}

export function createImeGuard() {
  const states = new WeakMap()
  const getState = (target) => {
    let st = states.get(target)
    if (!st) {
      st = { composing: false, endedAt: 0 }
      states.set(target, st)
    }
    return st
  }
  const attach = (target) => {
    if (!target || typeof target.addEventListener !== 'function') return () => {}
    const onStart = () => { const st = getState(target); st.composing = true }
    const onEnd = () => { const st = getState(target); st.composing = false; st.endedAt = Date.now() }
    target.addEventListener('compositionstart', onStart)
    target.addEventListener('compositionend', onEnd)
    return () => {
      target.removeEventListener('compositionstart', onStart)
      target.removeEventListener('compositionend', onEnd)
    }
  }
  const isComposing = (target) => Boolean(target && states.get(target)?.composing)
  const isPostCompositionEnter = (target, e) => {
    if (!e) return false
    if (e.isComposing || e.keyCode === 229 || isComposing(target)) return true
    if (e.key === 'Enter') {
      const endedAt = target ? (states.get(target)?.endedAt || 0) : 0
      if (endedAt > 0 && Date.now() - endedAt < 50) return true
    }
    return false
  }
  return { attach, isComposing, isPostCompositionEnter }
}

/** Parse trusted static SVG markup into a safe DOM Node (zero .innerHTML assignment). */
export function svgEl(svgMarkup) {
  const fallback = () => document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  if (!svgMarkup || typeof DOMParser !== 'function') return fallback()
  try {
    const doc = new DOMParser().parseFromString(String(svgMarkup), 'image/svg+xml')
    const elNode = doc?.documentElement
    if (!elNode || String(elNode.nodeName || '').toLowerCase() === 'parsererror') return fallback()
    return document.importNode(elNode, true)
  } catch {
    return fallback()
  }
}

/** 严格安全的异步剪贴板复制（必 await 且提供安全降级，绝不静默假装成功） */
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

const SAFE_DATA_IMG_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href'])

function isSafeAttrUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return true
  if (/^(?:javascript|vbscript):/i.test(s)) return false
  if (/^data:/i.test(s)) return SAFE_DATA_IMG_RE.test(s)
  return true
}

/** 零 innerHTML 安全声明式 DOM 节点构造器（封禁 on* 字符串属性与危险 URL，彻底防 XSS） */
export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      const lk = k.toLowerCase()
      if (k === 'class' || k === 'className') node.className = String(v)
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv)
        }
      } else if (k === 'style' && typeof v === 'object') {
        Object.assign(node.style, v)
      } else if (lk.startsWith('on')) {
        // 严禁 on* 字符串内联处理器，仅允许函数绑定 addEventListener
        if (typeof v === 'function') {
          node.addEventListener(lk.slice(2), v)
        }
      } else if (URL_ATTRS.has(lk)) {
        if (isSafeAttrUrl(v)) {
          node.setAttribute(k, String(v))
        }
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
 * v23.0 人话错误翻译器（覆盖网络/鉴权/内核生命周期/插件隔离等全场景）：
 * 把底层异常转译为“影响 + 原因 + 可执行修复动作”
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
  if (/quarantin/i.test(s)) {
    return { title: '插件已熔断隔离', cause: '该插件连续启动失败或触发收敛震荡，已被内核安全隔离，可在武装舱查看根因并解除隔离。', action: 'armory', actionLabel: '查看隔离根因' }
  }
  if (/esm[-_\s]?cap|esmRev|reload[-_\s]?limit|32\s*reloads?/i.test(s)) {
    return { title: '插件热重载次数已达上限', cause: '为防止 V8 动态 ESM 模块表内存累积，建议重启本地内核以彻底回收旧模块槽位。', action: 'restart', actionLabel: '重启内核' }
  }
  if (/cycle|oscillat|reconcile oscillation/i.test(s)) {
    return { title: '检测到插件依赖环或收敛震荡', cause: '插件间存在循环依赖或反复互相重注册，内核已拦截挂载以防止死循环。', action: 'armory', actionLabel: '检查插件依赖' }
  }
  if (/missing[-_\s]?dep|dependency missing|缺少依赖/i.test(s)) {
    return { title: '插件缺少必要依赖服务', cause: '目标插件依赖的上游服务尚未激活或已被停用，请先启用其依赖项。', action: 'armory', actionLabel: '前往武装舱' }
  }
  if (/EBUSY|\bbusy\b|locked|being used|文件被占/i.test(s)) {
    return { title: '目标文件或宿主进程正被占用', cause: 'IDE 或目标进程正在运行并锁定文件，请先关闭相关窗口后重试。', action: 'retry', actionLabel: '稍后重试' }
  }
  if (/413|payload too large|body too large|超限/i.test(s)) {
    return { title: '请求载荷超出上限 (HTTP 413)', cause: '单次压缩或解压后请求体超过安全阈值，请清理过长上下文或检查上限设置。', action: 'settings', actionLabel: '检查引擎设置' }
  }
  if (/\b403\b|forbidden|csrf|origin/i.test(s)) {
    return { title: '管理面请求被安全策略拦截 (HTTP 403)', cause: 'Origin / CSRF 或管理面来源校验未通过，请从本机控制台页面重新发起操作。', action: 'retry', actionLabel: '刷新页面重试' }
  }
  if (/401|unauthorized|token/i.test(s)) {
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
      updateNode(node, item, i)
    } else if (!isEditingSubtree(node, container)) {
      updateNode(node, item, i)
    }
    orderedNodes.push(node)
  }

  // 删除不在目标列表的旧节点（含非 keyed 占位节点，但保护正在输入编辑的子树）
  for (const child of Array.from(container.children)) {
    const k = child.dataset?.alKey
    if ((k === undefined || !nextKeys.has(k)) && !isEditingSubtree(child, container)) {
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
