/**
 * THZH：上吧爱丽丝！v15.2 — 统一出口判定、自指环回拦截与叠车风险评估
 *
 * 被 src/proxy.mjs 与 src/net/network-intel.mjs 共用，保证路由快照单一事实源：
 *  1. 精准识别 IPv4 / localhost / ::1 / ::ffff:127.0.0.1 指向本机任意监听端口的环回死循环；
 *  2. 显式配置指向自身端口时阻止环回并给出明确诊断；环境/系统代理指向自身端口时安全回退直连；
 *  3. 识别 TUN 虚拟网卡 + 系统代理并存（Antigravity v2.39+ 客户端自读系统代理时的潜在叠车风险）；
 *  4. 统一脱敏日志 URL 中的代理鉴权凭据。
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::ffff:127.0.0.1'])

export function normalizeHost(rawHost = '') {
  return String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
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
 * 判断代理 URL 是否指向爱丽丝自身监听端口（涵盖 IPv4 / localhost / ::1 / IPv4-mapped IPv6 与兼容端口）
 */
export function isSelfProxyUrl(proxyUrl, listenPorts = [50100, 18899]) {
  if (!proxyUrl) return false
  try {
    const u = new URL(String(proxyUrl).trim())
    const host = normalizeHost(u.hostname)
    if (!LOOPBACK_HOSTS.has(host)) return false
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
