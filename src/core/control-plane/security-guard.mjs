/**
 * THZH：上吧爱丽丝！v23.1 — 控制面纵深安全守卫与认证管理器 (SecurityGuard)
 *
 * 从 src/proxy.mjs 精确抽离：
 *  - Origin / Host / CSRF / 代理转发头校验（支持 allowCrossSiteScriptLoad 兼容 IDE Classic <script> 加载 /__alice/client.js）
 *  - 统一 CONSOLE_CSP_HEADER
 *  - createAuthManager(ipcToken)：常量时间比对、!ipcToken fail-closed、只读作用域 uiSessionToken、60s 一次性 stream-ticket
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'

export const ADMIN_PROXY_HEADERS = Object.freeze([
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
])

export const CONSOLE_CSP_HEADER =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'"

export function isTauriWebviewOrigin(origin = '') {
  return /^(?:tauri:\/\/localhost|https?:\/\/tauri\.localhost(?::\d+)?)$/i.test(String(origin || '').trim())
}

function isEmbeddedAppOrigin(origin = '') {
  return /^(?:vscode-file:\/\/|app:\/\/)/i.test(String(origin || '').trim())
}

export function isAllowedOrigin(origin, allowTailscale = false) {
  if (!origin) return true
  if (origin === 'null') return false
  if (isTauriWebviewOrigin(origin)) return true
  if (/^(?:file:\/\/|vscode-file:\/\/[^/\s]*|app:\/\/[^/\s]*|https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)$/i.test(origin)) return true
  if (allowTailscale && /^https?:\/\/(?:[a-z0-9.-]+\.ts\.net|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)(?::\d+)?$/i.test(origin)) return true
  return false
}

export function isAllowedAdminHost(hostHeader = '', allowTailscale = false) {
  const h = String(hostHeader || '').trim().toLowerCase()
  if (!h) return true
  if (/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(h)) return true
  if (allowTailscale && /^(?:[a-z0-9.-]+\.ts\.net|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)(?::\d+)?$/.test(h)) return true
  return false
}

export function isLoopbackRemote(req) {
  const ip = String(req?.socket?.remoteAddress || '')
  return !ip || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

/**
 * 管理面纵深防线：
 *  1. 拒绝非法 Origin（含字符串 "null"）与非法 Host（防 DNS Rebinding）；
 *  2. 拒绝 cross-site 请求；例外：
 *     - Tauri WebView Origin
 *     - 当 method==='GET' 且 allowCrossSiteScriptLoad===true（仅限 /__alice/client.js Classic <script>）时，
 *       允许空 Origin / vscode-file:// / app:// 的 cross-site 加载，但仍严格拦截 http(s)://evil.com 等外部 Origin！
 *  3. 非 Tailscale 模式下拒绝反向代理转发头；
 *  4. 写操作（POST/PUT/DELETE）强制 Content-Type: application/json（无内容体例外）。
 */
export function guardAdminRequest(req, { allowTailscale = false, allowCrossSiteScriptLoad = false } = {}) {
  const method = String(req?.method || 'GET').toUpperCase()
  const origin = String(req?.headers?.origin || '').trim()
  if (origin && !isAllowedOrigin(origin, allowTailscale)) {
    return { ok: false, status: 403, error: 'forbidden-origin' }
  }
  if (!isAllowedAdminHost(req?.headers?.host, allowTailscale)) {
    return { ok: false, status: 403, error: 'forbidden-host' }
  }
  const secFetchSite = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase()
  if (secFetchSite === 'cross-site' && !isTauriWebviewOrigin(origin)) {
    const allowedScriptOrigin = !origin || isEmbeddedAppOrigin(origin)
    if (!(method === 'GET' && allowCrossSiteScriptLoad && allowedScriptOrigin)) {
      return { ok: false, status: 403, error: 'cross-site-blocked' }
    }
  }
  if (!allowTailscale) {
    for (const h of ADMIN_PROXY_HEADERS) {
      if (String(req?.headers?.[h] || '').trim()) {
        return { ok: false, status: 403, error: `proxy-header-blocked:${h}` }
      }
    }
  }
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    const ct = String(req?.headers?.['content-type'] || '').trim().toLowerCase()
    const cl = Number(req?.headers?.['content-length'] || 0)
    const hasTransfer = Boolean(req?.headers?.['transfer-encoding'])
    const hasPayload = cl > 0 || hasTransfer || Boolean(ct)
    if (hasPayload && !/^application\/json(?:\s*;|$)/i.test(ct)) {
      return { ok: false, status: 415, error: 'unsupported-media-type:require-application-json' }
    }
  }
  return { ok: true, status: 200, error: '' }
}

export function sendJson(req, res, code, data, allowTailscale = false) {
  const origin = req?.headers?.origin || ''
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-alice-token, if-none-match',
    'vary': 'Origin',
  }
  if (origin && isAllowedOrigin(origin, allowTailscale)) {
    headers['access-control-allow-origin'] = origin
  }
  res.writeHead(code, headers)
  res.end(JSON.stringify(data))
}

export function safeTokenEqual(a, b) {
  const sa = String(a || '')
  const sb = String(b || '')
  if (!sa || !sb) return false
  const ba = Buffer.from(sa, 'utf8')
  const bb = Buffer.from(sb, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

export function isScopedUiAllowed(reqUrl, method = 'GET') {
  const pathOnly = String(reqUrl || '').split('?')[0]
  const m = String(method || 'GET').toUpperCase()
  if (m === 'POST' && pathOnly === '/__alice/stream-ticket') return true
  if (m !== 'GET') return false
  return (
    pathOnly === '/__alice/stream' ||
    pathOnly === '/__alice/alive' ||
    pathOnly === '/__alice/healthz' ||
    pathOnly === '/__alice/stats' ||
    pathOnly === '/__alice/tasks' ||
    pathOnly === '/__alice/logs' ||
    pathOnly === '/__alice/network' ||
    pathOnly === '/__alice/ops' ||
    pathOnly === '/__alice/tokscale' ||
    pathOnly === '/__alice/vibe-projects' ||
    pathOnly === '/__alice/plugins/ui-manifest' ||
    pathOnly === '/__alice/marketplace/catalog'
  )
}

/**
 * 封装主 ipcToken（fail-closed）、只读作用域 uiSessionToken 与 60s 一次性 stream-ticket。
 */
export function createAuthManager(initialIpcToken = '', opts = {}) {
  let masterToken = String(initialIpcToken || '').trim()
  const ticketTtlMs = Number.isFinite(opts.ticketTtlMs) && opts.ticketTtlMs > 0 ? opts.ticketTtlMs : 60_000
  const maxTickets = Number.isFinite(opts.maxTickets) && opts.maxTickets > 0 ? opts.maxTickets : 256
  const pairingTtlMs = Number.isFinite(opts.pairingTtlMs) && opts.pairingTtlMs > 0 ? opts.pairingTtlMs : 60_000
  const maxPairingCodes = Number.isFinite(opts.maxPairingCodes) && opts.maxPairingCodes > 0 ? opts.maxPairingCodes : 32
  const uiSessionToken = String(opts.uiSessionToken || `ui_${randomBytes(24).toString('hex')}`)

  /** @type {Map<string, number>} ticket -> expiresAt */
  const streamTickets = new Map()
  /** @type {Map<string, number>} pairingCode -> expiresAt (60s single-use) */
  const pairingCodes = new Map()

  const prunePairing = (now = Date.now()) => {
    for (const [code, exp] of pairingCodes) {
      if (exp <= now) pairingCodes.delete(code)
    }
    while (pairingCodes.size >= maxPairingCodes) {
      const oldestKey = pairingCodes.keys().next().value
      if (!oldestKey) break
      pairingCodes.delete(oldestKey)
    }
  }

  const issuePairingCode = (now = Date.now()) => {
    prunePairing(now)
    const code = `pair_${randomBytes(16).toString('hex')}`
    const expiresAt = now + pairingTtlMs
    pairingCodes.set(code, expiresAt)
    return { code, expiresAt, ttlMs: pairingTtlMs }
  }

  const consumePairingCode = (rawCode, now = Date.now()) => {
    const candidate = String(rawCode || '').trim()
    if (!candidate) return false
    for (const [stored, exp] of pairingCodes) {
      if (exp <= now) {
        pairingCodes.delete(stored)
        continue
      }
      if (safeTokenEqual(candidate, stored)) {
        pairingCodes.delete(stored)
        return true
      }
    }
    return false
  }

  const pruneTickets = (now = Date.now()) => {
    for (const [tok, exp] of streamTickets) {
      if (exp <= now) streamTickets.delete(tok)
    }
    while (streamTickets.size >= maxTickets) {
      const oldestKey = streamTickets.keys().next().value
      if (!oldestKey) break
      streamTickets.delete(oldestKey)
    }
  }

  const issueStreamTicket = (now = Date.now()) => {
    if (!masterToken) return null
    pruneTickets(now)
    const ticket = `st_${randomBytes(18).toString('hex')}`
    const expiresAt = now + ticketTtlMs
    streamTickets.set(ticket, expiresAt)
    return { ticket, expiresAt, ttlMs: ticketTtlMs }
  }

  const consumeStreamTicket = (rawTicket, now = Date.now()) => {
    const candidate = String(rawTicket || '').trim()
    if (!candidate) return false
    for (const [stored, exp] of streamTickets) {
      if (exp <= now) {
        streamTickets.delete(stored)
        continue
      }
      if (safeTokenEqual(candidate, stored)) {
        streamTickets.delete(stored)
        return true
      }
    }
    return false
  }

  const setMasterToken = (nextToken) => {
    masterToken = String(nextToken || '').trim()
    streamTickets.clear()
  }

  const isMasterToken = (candidate) => Boolean(masterToken) && safeTokenEqual(candidate, masterToken)

  const isUiSessionToken = (candidate) => Boolean(uiSessionToken) && safeTokenEqual(candidate, uiSessionToken)

  const isAuthorized = (req) => {
    // Fail-closed：未配置主 ipcToken 时一律拒绝
    if (!masterToken) return false
    const headerTok = String(req?.headers?.['x-alice-token'] || '').trim()
    if (safeTokenEqual(headerTok, masterToken)) return true
    if (safeTokenEqual(headerTok, uiSessionToken) && isScopedUiAllowed(req?.url, req?.method)) {
      return true
    }
    // 仅允许 SSE EventSource 通过一次性 ticket 或只读 uiSessionToken 鉴权（不再在 URL ?token= 暴露主 ipcToken）
    if (String(req?.url || '').startsWith('/__alice/stream')) {
      try {
        const u = new URL(req.url, 'http://127.0.0.1')
        const ticket = u.searchParams.get('ticket') || ''
        if (ticket && consumeStreamTicket(ticket)) return true
        const qTok = u.searchParams.get('token') || ''
        if (qTok && safeTokenEqual(qTok, uiSessionToken)) return true
      } catch {}
    }
    return false
  }

  return {
    get uiSessionToken() {
      return uiSessionToken
    },
    get hasMasterToken() {
      return Boolean(masterToken)
    },
    get pendingTicketCount() {
      pruneTickets()
      return streamTickets.size
    },
    setMasterToken,
    issueStreamTicket,
    consumeStreamTicket,
    issuePairingCode,
    consumePairingCode,
    isMasterToken,
    isUiSessionToken,
    isAuthorized,
    isScopedUiAllowed,
  }
}
