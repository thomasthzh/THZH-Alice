/**
 * THZH-Alice Watching v2.0 — Tailscale Status & Serve Inspector (Inspect-Only Default)
 *
 * Strictly enforces P0-02:
 *  - Inspects `tailscale status --json` and `tailscale serve status --json` read-only.
 *  - Extracts `CertDomains` and trailing-dot-stripped `Self.DNSName`.
 *  - Detects and warns loudly if Tailscale Funnel (`AllowFunnel`) is active (NEVER enables Funnel!).
 *  - Never mutates Tailscale Serve unless explicit user confirmation is passed to helper command builder.
 */
import { execFile } from 'node:child_process'

function stripTrailingDot(s) {
  return String(s || '').trim().replace(/\.+$/, '')
}

export function parseTailscaleStatusJson(rawJson = '') {
  if (!rawJson || !String(rawJson).trim()) {
    return {
      ok: false,
      tailscaleRunning: false,
      backendState: '',
      hostName: '',
      dnsName: '',
      certDomains: [],
      tailscaleIPs: [],
      peerCount: 0,
      onlinePeers: 0,
      reason: 'empty_status',
    }
  }
  let parsed
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
  } catch {
    return {
      ok: false,
      tailscaleRunning: false,
      backendState: '',
      hostName: '',
      dnsName: '',
      certDomains: [],
      tailscaleIPs: [],
      peerCount: 0,
      onlinePeers: 0,
      reason: 'invalid_json',
    }
  }

  const backendState = String(parsed?.BackendState || '')
  const tailscaleRunning = backendState === 'Running'
  const certDomains = Array.isArray(parsed?.CertDomains)
    ? parsed.CertDomains.map(stripTrailingDot).filter(Boolean)
    : []
  const selfDns = stripTrailingDot(parsed?.Self?.DNSName || '')
  const dnsName = certDomains[0] || selfDns
  const hostName = String(parsed?.Self?.HostName || '').trim()
  const tailscaleIPs = Array.isArray(parsed?.Self?.TailscaleIPs)
    ? parsed.Self.TailscaleIPs.map((ip) => String(ip).trim()).filter(Boolean)
    : []

  const peerMap = parsed?.Peer && typeof parsed.Peer === 'object' ? parsed.Peer : {}
  const peers = Object.values(peerMap)
  const onlinePeers = peers.filter((p) => Boolean(p?.Online)).length

  return {
    ok: true,
    tailscaleRunning,
    backendState,
    hostName,
    dnsName,
    certDomains,
    tailscaleIPs,
    peerCount: peers.length,
    onlinePeers,
    reason: tailscaleRunning ? '' : (backendState ? `backend_${backendState.toLowerCase()}` : 'not_running'),
  }
}

export function parseTailscaleServeStatusJson(rawJson = '', targetPort = 47821, fallbackDnsName = '') {
  const port = Number(targetPort) || 47821
  if (!rawJson || !String(rawJson).trim()) {
    return {
      serveActive: false,
      funnelActive: false,
      httpsUrl: '',
      matchedTarget: '',
      reason: 'no_serve_config',
    }
  }
  let parsed
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
  } catch {
    return {
      serveActive: false,
      funnelActive: false,
      httpsUrl: '',
      matchedTarget: '',
      reason: 'invalid_serve_json',
    }
  }

  // Check Funnel flag strictly (P0-02 forbids Funnel)
  let funnelActive = false
  if (parsed?.AllowFunnel && typeof parsed.AllowFunnel === 'object') {
    for (const val of Object.values(parsed.AllowFunnel)) {
      if (val === true) {
        funnelActive = true
        break
      }
    }
  }

  let serveActive = false
  let httpsUrl = ''
  let matchedTarget = ''
  const targetNeedle = `127.0.0.1:${port}`
  const altNeedle = `localhost:${port}`

  const web = parsed?.Web && typeof parsed.Web === 'object' ? parsed.Web : {}
  for (const [hostPort, cfg] of Object.entries(web)) {
    const handlers = cfg?.Handlers && typeof cfg.Handlers === 'object' ? cfg.Handlers : {}
    for (const [mountPath, handler] of Object.entries(handlers)) {
      const proxy = String(handler?.Proxy || '')
      if (proxy.includes(targetNeedle) || proxy.includes(altNeedle)) {
        serveActive = true
        matchedTarget = proxy
        const [rawHost, rawPort] = hostPort.split(':')
        const cleanHost = stripTrailingDot(rawHost) || stripTrailingDot(fallbackDnsName)
        if (cleanHost) {
          const portSuffix = rawPort && rawPort !== '443' ? `:${rawPort}` : ''
          const pathSuffix = mountPath && mountPath !== '/' ? mountPath.replace(/\/+$/, '') : ''
          httpsUrl = `https://${cleanHost}${portSuffix}${pathSuffix}`
        }
        break
      }
    }
    if (serveActive) break
  }

  let reason = ''
  if (funnelActive) reason = 'funnel_forbidden'
  else if (!serveActive) reason = 'serve_not_configured'

  return {
    serveActive,
    funnelActive,
    httpsUrl,
    matchedTarget,
    reason,
  }
}

function runExecFile(execFileFn, cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFileFn(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve({ ok: false, stdout: '', code: err.code || 'EXEC_ERR' })
        resolve({ ok: true, stdout: String(stdout || ''), code: '' })
      })
    } catch {
      resolve({ ok: false, stdout: '', code: 'EXEC_THROW' })
    }
  })
}

export async function inspectTailscale({
  execFileFn = execFile,
  tailscaleBin = 'tailscale',
  targetPort = 47821,
  timeoutMs = 3000,
} = {}) {
  const [stRes, svRes] = await Promise.all([
    runExecFile(execFileFn, tailscaleBin, ['status', '--json'], timeoutMs),
    runExecFile(execFileFn, tailscaleBin, ['serve', 'status', '--json'], timeoutMs),
  ])

  if (!stRes.ok) {
    return {
      tailscaleRunning: false,
      serveActive: false,
      funnelActive: false,
      dnsName: '',
      httpsUrl: '',
      hostName: '',
      tailscaleIPs: [],
      peerCount: 0,
      onlinePeers: 0,
      reason: 'tailscale_unavailable',
      suggestedServeCommand: buildServeCommandHint(targetPort),
    }
  }

  const st = parseTailscaleStatusJson(stRes.stdout)
  const sv = svRes.ok
    ? parseTailscaleServeStatusJson(svRes.stdout, targetPort, st.dnsName)
    : { serveActive: false, funnelActive: false, httpsUrl: '', matchedTarget: '', reason: 'serve_status_unavailable' }

  return {
    tailscaleRunning: st.tailscaleRunning,
    serveActive: sv.serveActive && !sv.funnelActive,
    funnelActive: sv.funnelActive,
    dnsName: st.dnsName,
    httpsUrl: sv.httpsUrl || (st.dnsName ? `https://${st.dnsName}` : ''),
    hostName: st.hostName,
    tailscaleIPs: st.tailscaleIPs,
    peerCount: st.peerCount,
    onlinePeers: st.onlinePeers,
    reason: sv.funnelActive ? 'funnel_forbidden' : (st.reason || sv.reason),
    suggestedServeCommand: buildServeCommandHint(targetPort),
  }
}

export function buildServeCommandHint(targetPort = 47821, httpsPort = 443) {
  const p = Number(targetPort) || 47821
  const hp = Number(httpsPort) || 443
  return `tailscale serve --bg --https=${hp} http://127.0.0.1:${p}`
}
