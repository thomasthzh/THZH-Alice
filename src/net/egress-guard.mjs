/**
 * THZH：上吧爱丽丝！v15.2 — 统一出口判定、自指环回拦截与叠车风险评估
 *
 * 被 src/proxy.mjs 与 src/net/network-intel.mjs 共用，保证路由快照单一事实源：
 *  1. 精准识别 IPv4 / localhost / ::1 / ::ffff:127.0.0.1 指向本机任意监听端口的环回死循环；
 *  2. 显式配置指向自身端口时阻止环回并给出明确诊断；环境/系统代理指向自身端口时安全回退直连；
 *  3. 识别 TUN 虚拟网卡 + 系统代理并存（Antigravity v2.39+ 客户端自读系统代理时的潜在叠车风险）；
 *  4. 统一脱敏日志 URL 中的代理鉴权凭据。
 */

import { promises as dns } from 'node:dns'
import { isIP } from 'node:net'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::ffff:127.0.0.1'])

export function normalizeHost(rawHost = '') {
  return String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

function canonicalizeHostViaUrl(rawHost = '') {
  const h = normalizeHost(rawHost)
  if (!h) return ''
  try {
    const candidate = h.includes(':') ? `[${h}]` : h
    const u = new URL(`http://${candidate}`)
    return normalizeHost(u.hostname)
  } catch {
    return h
  }
}

function parseIpv4Octets(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return null
  const o = m.slice(1).map((n) => Number(n))
  if (o.some((n) => n < 0 || n > 255)) return null
  return o
}

function parseMappedIpv4FromIpv6(host) {
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (!m) {
    const mDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host)
    return mDotted ? parseIpv4Octets(mDotted[1]) : null
  }
  const hi = parseInt(m[1], 16)
  const lo = parseInt(m[2], 16)
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]
}

function isLoopbackOrUnspecifiedHost(rawHost = '') {
  const host = canonicalizeHostViaUrl(rawHost)
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::') {
    return true
  }
  if (LOOPBACK_HOSTS.has(host)) return true
  const v4 = parseIpv4Octets(host) || parseMappedIpv4FromIpv6(host)
  if (!v4) return false
  return v4[0] === 127 || v4[0] === 0
}

/**
 * 判定主机名/IP 是否属于危险出站目标（防环回 SSRF / 云元数据窃取 / DNS Rebinding）：
 * 完整覆盖 localhost / 127.0.0.0/8 / 0.0.0.0/8 / ::1 / :: / ::ffff:127.0.0.0/104 / 169.254.0.0/16
 * 以及经 WHATWG URL 规范化的整数 / 十六进制 / 八进制 / 简写 IPv4 变形。
 */
export function isUnsafeEgressHost(rawHost = '') {
  const host = canonicalizeHostViaUrl(rawHost)
  if (!host) return false
  if (isLoopbackOrUnspecifiedHost(host)) return true
  if (host === '169.254.169.254') return true
  const v4 = parseIpv4Octets(host) || parseMappedIpv4FromIpv6(host)
  if (v4) {
    if (v4[0] === 127 || v4[0] === 0) return true
    if (v4[0] === 169 && v4[1] === 254) return true
  }
  return false
}

/**
 * 严格判定 IP 是否属于私网 / 环回 / 链路本地 / 云元数据 / CGNAT / ULA 保留段（Phase 5B-3 DNS Rebinding 防护）
 */
export function isPrivateOrReservedIp(rawIp = '', { allowTailscale = false } = {}) {
  const ip = normalizeHost(rawIp)
  if (!ip) return true
  const family = isIP(ip)
  if (family === 4) {
    const o = parseIpv4Octets(ip)
    if (!o) return true
    if (o[0] === 0 || o[0] === 10 || o[0] === 127) return true
    if (o[0] === 169 && o[1] === 254) return true
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true
    if (o[0] === 192 && o[1] === 168) return true
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return !allowTailscale
    return false
  }
  if (family === 6) {
    if (ip === '::' || ip === '::1') return true
    const mapped = parseMappedIpv4FromIpv6(ip)
    if (mapped) return isPrivateOrReservedIp(mapped.join('.'), { allowTailscale })
    if (/^fe[89ab]/i.test(ip)) return true // fe80::/10 link-local
    if (/^f[cd]/i.test(ip)) return true // fc00::/7 ULA
    return false
  }
  return true
}

/**
 * 生成固定 IP 的 Node.js http/https lookup 回调，彻底阻断 TOCTOU DNS Rebinding
 */
export function createPinnedLookup(pinnedAddress, family = 4) {
  const fam = family === 6 ? 6 : 4
  return (_hostname, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb
    const wantsAll = typeof opts === 'object' && opts && opts.all === true
    if (wantsAll) {
      callback(null, [{ address: pinnedAddress, family: fam }])
    } else {
      callback(null, pinnedAddress, fam)
    }
  }
}

/**
 * 解析并钉扎出站域名 IP：所有 A/AAAA 记录均须通过保留地址检查，否则立刻拒绝
 */
export async function resolveAndPinEgressHost(rawUrlOrHost = '', opts = {}) {
  const s = String(rawUrlOrHost || '').trim()
  if (!s) return { ok: false, error: 'egress-empty-host', blockedAddress: '' }
  let hostname = ''
  try {
    hostname = s.includes('://') ? normalizeHost(new URL(s).hostname) : canonicalizeHostViaUrl(s)
  } catch {
    return { ok: false, error: 'egress-invalid-host', blockedAddress: '' }
  }
  if (!hostname) return { ok: false, error: 'egress-empty-host', blockedAddress: '' }

  const allowLoopback = Boolean(opts.allowLoopback)
  const allowPrivate = Boolean(opts.allowPrivate)
  const allowTailscale = Boolean(opts.allowTailscale)

  if (!allowLoopback && isUnsafeEgressHost(hostname)) {
    return { ok: false, error: 'egress-dns-blocked', hostname, blockedAddress: hostname }
  }

  const litFamily = isIP(hostname)
  if (litFamily) {
    if (!allowPrivate && !allowLoopback && isPrivateOrReservedIp(hostname, { allowTailscale })) {
      return { ok: false, error: 'egress-dns-blocked', hostname, blockedAddress: hostname }
    }
    return {
      ok: true,
      hostname,
      pinnedAddress: hostname,
      family: litFamily,
      addresses: [{ address: hostname, family: litFamily }],
      lookup: createPinnedLookup(hostname, litFamily),
    }
  }

  const lookupFn = typeof opts.lookupFn === 'function' ? opts.lookupFn : dns.lookup
  let records = []
  try {
    const res = await lookupFn(hostname, { all: true, verbatim: true })
    records = Array.isArray(res) ? res : (res ? [res] : [])
  } catch (err) {
    return { ok: false, error: `egress-dns-failed:${err?.code || err?.message || 'unknown'}`, hostname, blockedAddress: '' }
  }
  if (records.length === 0) {
    return { ok: false, error: 'egress-dns-empty', hostname, blockedAddress: '' }
  }
  for (const r of records) {
    const addr = String(r?.address || '')
    if (!allowPrivate && !allowLoopback && isPrivateOrReservedIp(addr, { allowTailscale })) {
      return { ok: false, error: 'egress-dns-blocked', hostname, blockedAddress: addr }
    }
  }
  const first = records[0]
  const pinnedAddress = String(first.address)
  const family = first.family === 6 ? 6 : 4
  return {
    ok: true,
    hostname,
    pinnedAddress,
    family,
    addresses: records,
    lookup: createPinnedLookup(pinnedAddress, family),
  }
}

export function sanitizeProxyUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim()
  if (!s) return ''
  try {
    const u = new URL(s)
    if (u.username || u.password) {
      u.username = '***'
      u.password = ''
    }
    return u.toString().replace(/\/$/, '')
  } catch {
    return s.replace(/\/\/[^@\s]+@/, '//***@')
  }
}

/**
 * 判断代理 URL 是否指向爱丽丝自身监听端口（涵盖 127.0.0.0/8 / localhost / ::1 / IPv4-mapped IPv6 / 整数与十六进制 IPv4）
 */
export function isSelfProxyUrl(proxyUrl, listenPorts = [50100, 18899]) {
  if (!proxyUrl) return false
  try {
    const u = new URL(String(proxyUrl).trim())
    if (!isLoopbackOrUnspecifiedHost(u.hostname)) return false
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    const ports = Array.isArray(listenPorts) ? listenPorts : [listenPorts]
    return ports.some((p) => Number(p) > 0 && Number(p) === port)
  } catch {
    return false
  }
}

/**
 * 统一评估当前出站路径与风险画像
 */
export function evaluateEgressSnapshot({
  configuredProxy = '',
  envProxy = '',
  systemProxy = '',
  hasTun = false,
  tunAdapter = '',
  listenPorts = [50100, 18899],
} = {}) {
  const candidates = [
    { source: 'config', url: String(configuredProxy || '').trim() },
    { source: 'env', url: String(envProxy || '').trim() },
    { source: 'system', url: String(systemProxy || '').trim() },
  ]

  let chosen = { source: 'direct', url: '' }
  let selfLoopBlocked = false
  let selfLoopEndpoint = ''

  for (const c of candidates) {
    if (!c.url) continue
    if (c.url.toLowerCase() === 'direct' || c.url.toLowerCase() === 'none') {
      chosen = { source: `${c.source}:direct`, url: '' }
      break
    }
    if (isSelfProxyUrl(c.url, listenPorts)) {
      selfLoopBlocked = true
      selfLoopEndpoint = sanitizeProxyUrl(c.url)
      continue
    }
    chosen = c
    break
  }

  const endpoint = sanitizeProxyUrl(chosen.url)
  const mode = hasTun && chosen.url
    ? 'tun+proxy'
    : hasTun
      ? 'tun'
      : chosen.url
        ? 'system-proxy'
        : 'direct'

  const risks = []
  if (selfLoopBlocked) {
    risks.push({
      code: 'self_loop_blocked',
      severity: 'danger',
      title: '已拦截代理自指环回',
      detail: `检测到代理地址 ${selfLoopEndpoint} 指向爱丽丝自身监听端口，已自动熔断防止死循环。`,
    })
  }
  if (hasTun && chosen.url) {
    risks.push({
      code: 'tun_proxy_stacking',
      severity: 'warn',
      title: 'TUN 与系统代理并存（可能叠车）',
      detail: `当前同时启用了 TUN 网卡 (${tunAdapter || 'virtual-tun'}) 与上级代理 ${endpoint}；Antigravity 2.39+ 客户端自身也会读取系统代理，如出现偶发高延迟建议关闭 TUN 仅保留系统代理，或在 config.json 将 proxy 设为 "direct"。`,
    })
  } else if (!hasTun && (chosen.source === 'system' || chosen.source === 'env') && chosen.url) {
    risks.push({
      code: 'client_proxy_notice',
      severity: 'info',
      title: '免 TUN 系统代理通行中',
      detail: `爱丽丝通过 ${endpoint}（${chosen.source}）建立 CONNECT 隧道直连上游；若个别客户端不遵循系统代理，可搭配 ProxyLane 做进程级透传而无需开启全局 TUN。`,
    })
  }

  return {
    mode,
    source: chosen.source,
    rawProxyUrl: chosen.url,
    endpoint,
    hasTun: Boolean(hasTun),
    tunAdapter: String(tunAdapter || ''),
    selfLoopBlocked,
    selfLoopEndpoint,
    stackingRisk: Boolean(hasTun && chosen.url),
    risks,
  }
}
