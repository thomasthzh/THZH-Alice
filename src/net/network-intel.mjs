/**
 * THZH：上吧爱丽丝！v15.0 — 网络一体化分析与智能绕过限制引擎
 *
 * 功能：
 *  1. 自动识别本机网络拓扑：免 TUN 系统代理 / TUN 虚拟网卡 / 直连，以及 Clash / Mihomo External Controller。
 *  2. 异步探测「代理出口 IP & 国家」与「直连出口 IP & 国家」，实时给出 Google AI / OpenAI 地域资格判定
 *     （CN / HK / RU 等红灯告警，US / TW / JP / SG / UK / DE 绿灯放行）。
 *  3. 四大核心 AI 上游端到端 RTT 测速（daily-cloudcode-pa / generativelanguage / chatgpt.com / agent.minimax.cn）。
 *  4. 追踪实时网络事件账本：地区锁剥离次数 (geoStripped)、400 地区拒绝次数 (location400)、
 *     本地坏代理自动直连回退次数 (directFallbacks)，并支持一键向 Clash Controller 切至推荐支持地区节点！
 */
import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import tls from 'node:tls'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { evaluateEgressSnapshot } from './egress-guard.mjs'

// Google Gemini / Antigravity & OpenAI 明确拒绝或极高风险的出口地区码
const BLOCKED_COUNTRIES = new Set(['CN', 'HK', 'MO', 'RU', 'BY', 'KP', 'IR', 'SY', 'CU'])
const PREFERRED_COUNTRIES = new Set(['US', 'TW', 'JP', 'SG', 'GB', 'DE', 'KR', 'CA', 'NL', 'AU'])
const PREFERRED_NODE_RE = /(?:美国|台湾|日本|新加坡|韩国|英国|德国|US|USA|TW|Taiwan|JP|Japan|SG|Singapore|KR|Korea|UK|DE)/i
const BLOCKED_NODE_RE = /(?:香港|HK|Hong\s*Kong|中国|CN|澳门|MO|俄|RU)/i

export function assessLocationEligibility(countryCode = '') {
  const cc = String(countryCode || '').toUpperCase().trim()
  if (!cc) return { status: 'unknown', label: '未知地区', eligible: false }
  if (BLOCKED_COUNTRIES.has(cc)) {
    return { status: 'blocked', label: `${cc} · 不支持地区（易触发 400）`, eligible: false }
  }
  if (PREFERRED_COUNTRIES.has(cc)) {
    return { status: 'ok', label: `${cc} · 优质支持地区`, eligible: true }
  }
  return { status: 'ok', label: `${cc} · 支持地区`, eligible: true }
}

function tunnelConnect(proxyUrl, host, port, timeoutMs = 4500) {
  const pu = new URL(proxyUrl)
  const headers = { Host: `${host}:${port}` }
  if (pu.username || pu.password) {
    const cred = Buffer.from(`${decodeURIComponent(pu.username)}:${decodeURIComponent(pu.password)}`).toString('base64')
    headers['Proxy-Authorization'] = `Basic ${cred}`
  }
  return new Promise((resolve, reject) => {
    let done = false
    let rawSock = null
    let tlsSock = null
    const cleanup = () => {
      try { req.destroy() } catch {}
      try { tlsSock?.destroy() } catch {}
      try { rawSock?.destroy() } catch {}
    }
    const fin = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v) }
    const timer = setTimeout(() => { cleanup(); fin(reject, new Error('proxy-timeout')) }, timeoutMs)
    timer.unref?.()
    const req = httpRequest({
      host: pu.hostname,
      port: Number(pu.port || 80),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers,
    })
    req.on('connect', (res, sock) => {
      if (done) { try { sock.destroy() } catch {} ; return }
      rawSock = sock
      if (res.statusCode !== 200) {
        try { sock.destroy() } catch {}
        return fin(reject, new Error(`proxy-${res.statusCode}`))
      }
      tlsSock = tls.connect({ socket: sock, servername: host })
      tlsSock.once('secureConnect', () => {
        if (done) { try { tlsSock.destroy() } catch {} ; return }
        fin(resolve, tlsSock)
      })
      tlsSock.once('error', (e) => { cleanup(); fin(reject, e) })
    })
    req.on('error', (e) => { cleanup(); fin(reject, e) })
    req.end()
  })
}

export function classifyHttpProbeStatus(statusCode = 0) {
  const status = Number(statusCode || 0)
  if (!Number.isFinite(status) || status <= 0 || status >= 500) {
    return { transportOk: false, serviceOk: false, ok: false }
  }
  if (status >= 200 && status < 400) {
    return { transportOk: true, serviceOk: true, ok: true }
  }
  return { transportOk: true, serviceOk: false, ok: false }
}

async function probeHttpEndpoint(urlStr, proxyUrl = '', timeoutMs = 4500) {
  const u = new URL(urlStr)
  const t0 = Date.now()
  let socket = null
  try {
    if (proxyUrl && u.protocol === 'https:') {
      socket = await tunnelConnect(proxyUrl, u.hostname, Number(u.port || 443), timeoutMs)
    }
    const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
    return await new Promise((resolve) => {
      let done = false
      const fin = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v) }
      const timer = setTimeout(() => { try { req.destroy() } catch {} ; try { socket?.destroy() } catch {} ; fin({ ok: false, transportOk: false, serviceOk: false, rttMs: Date.now() - t0, status: 0, error: 'timeout', body: '' }) }, timeoutMs)
      timer.unref?.()
      const opts = {
        host: u.hostname,
        port: u.port || undefined,
        path: u.pathname + (u.search || ''),
        method: 'GET',
        headers: { 'user-agent': 'THZH-Alice/15.1', connection: 'close' },
      }
      if (socket) opts.createConnection = () => socket
      const req = mod(opts, (res) => {
        const chunks = []
        res.on('data', (c) => { if (chunks.length < 16) chunks.push(c) })
        res.on('end', () => {
          const verdict = classifyHttpProbeStatus(res.statusCode)
          fin({
            ...verdict,
            status: res.statusCode,
            rttMs: Date.now() - t0,
            error: verdict.serviceOk ? '' : `http-${res.statusCode}`,
            body: Buffer.concat(chunks).toString('utf8').slice(0, 4096),
          })
        })
        res.on('error', (e) => fin({ ok: false, transportOk: false, serviceOk: false, rttMs: Date.now() - t0, status: 0, error: e.code || e.message, body: '' }))
      })
      req.on('error', (e) => fin({ ok: false, transportOk: false, serviceOk: false, rttMs: Date.now() - t0, status: 0, error: e.code || e.message, body: '' }))
      req.end()
    })
  } catch (e) {
    try { socket?.destroy() } catch {}
    return { ok: false, transportOk: false, serviceOk: false, rttMs: Date.now() - t0, status: 0, error: e.code || e.message, body: '' }
  }
}

async function probeGeoIp(proxyUrl = '') {
  // 优先 Cloudflare trace（全球节点极稳 <200ms），回退 ip.sb 并记录实际有效 rttMs
  const trace = await probeHttpEndpoint('https://cloudflare.com/cdn-cgi/trace', proxyUrl, 4500)
  let ip = ''
  let country = ''
  let colo = ''
  let rttMs = trace.ok ? trace.rttMs : 0
  if (trace.ok && trace.body) {
    for (const line of trace.body.split(/\r?\n/)) {
      const [k, v] = line.split('=')
      if (k === 'ip') ip = (v || '').trim()
      else if (k === 'loc') country = (v || '').trim().toUpperCase()
      else if (k === 'colo') colo = (v || '').trim()
    }
  }
  let isp = ''
  let city = ''
  if (!country) {
    const sb = await probeHttpEndpoint('https://api.ip.sb/geoip', proxyUrl, 4500)
    if (sb.ok && sb.body) {
      rttMs = sb.rttMs
      try {
        const j = JSON.parse(sb.body)
        ip = ip || String(j.ip || '')
        country = String(j.country_code || '').toUpperCase()
        isp = String(j.isp || j.organization || '')
        city = String(j.city || j.region || '')
      } catch {}
    }
  }
  const elig = assessLocationEligibility(country)
  return {
    ok: Boolean(ip || country),
    ip: ip ? maskIpForDisplay(ip) : '',
    country,
    colo,
    isp,
    city,
    rttMs,
    ...elig,
  }
}

function maskIpForDisplay(ip) {
  const s = String(ip || '').trim()
  const parts = s.split('.')
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.${parts[3]}`
  return s.slice(0, 18)
}

function detectTunAdapterAsync() {
  // v21.0.2 零子进程纯内存探测（os.networkInterfaces），0ms 且绝不拉起外部终端进程抢焦点！
  try {
    const nics = networkInterfaces() || {}
    for (const [name, addrs] of Object.entries(nics)) {
      if (!Array.isArray(addrs) || !addrs.length) continue
      const hasNonInternal = addrs.some((a) => a && !a.internal)
      if (!hasNonInternal) continue
      if (/^(?:utun\d+|tun\d+|Mihomo|Clash|Meta|Wintun|Sing)/i.test(name) || /mihomo|clash|wintun|sing-?box/i.test(name)) {
        return Promise.resolve({ hasTun: true, adapterName: name })
      }
    }
  } catch {}
  return Promise.resolve({ hasTun: false, adapterName: '' })
}

/** 自动发现本机 Clash Verge / Mihomo External Controller（绝不泄露 secret 至前端或日志） */
export function discoverClashController() {
  const home = homedir()
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const configFiles = [
    join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
    join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'config.yaml'),
    join(home, '.config', 'clash-verge', 'clash-verge.yaml'),
    join(home, '.config', 'mihomo', 'config.yaml'),
  ]
  for (const f of configFiles) {
    if (!existsSync(f)) continue
    try {
      const txt = readFileSync(f, 'utf8')
      const mCtrl = txt.match(/external-controller\s*:\s*['"]?([^'"\r\n#]+)['"]?/i)
      const mSec = txt.match(/^\s*secret\s*:\s*['"]?([^'"\r\n#]*)['"]?/im)
      if (mCtrl) {
        let hostPort = mCtrl[1].trim()
        if (hostPort.startsWith(':')) hostPort = '127.0.0.1' + hostPort
        if (!/^https?:\/\//i.test(hostPort)) hostPort = 'http://' + hostPort
        return { url: hostPort.replace('0.0.0.0', '127.0.0.1'), secret: mSec ? mSec[1].trim() : '', source: 'clash-config' }
      }
    } catch {}
  }
  return { url: 'http://127.0.0.1:9097', secret: '', source: 'default' }
}

function clashApiRequest(ctrl, method, path, bodyObj = null, timeoutMs = 2500) {
  return new Promise((resolve) => {
    try {
      const u = new URL(ctrl.url + path)
      const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null
      const headers = {}
      if (ctrl.secret) headers.Authorization = `Bearer ${ctrl.secret}`
      if (payload) {
        headers['content-type'] = 'application/json'
        headers['content-length'] = payload.length
      }
      let done = false
      const fin = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v) }
      const timer = setTimeout(() => fin({ ok: false, status: 0, data: null }), timeoutMs)
      timer.unref?.()
      const req = httpRequest({ host: u.hostname, port: u.port || 80, path: u.pathname + (u.search || ''), method, headers }, (res) => {
        const ch = []
        res.on('data', (c) => ch.push(c))
        res.on('end', () => {
          let data = null
          try { data = JSON.parse(Buffer.concat(ch).toString('utf8')) } catch {}
          fin({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data })
        })
      })
      req.on('error', () => fin({ ok: false, status: 0, data: null }))
      if (payload) req.write(payload)
      req.end()
    } catch {
      resolve({ ok: false, status: 0, data: null })
    }
  })
}

async function probeClashGroups() {
  const ctrl = discoverClashController()
  const r = await clashApiRequest(ctrl, 'GET', '/proxies')
  if (!r.ok || !r.data?.proxies) return { available: false, controllerUrl: ctrl.url, groups: [] }
  const groups = []
  for (const [name, p] of Object.entries(r.data.proxies)) {
    if (!p || !Array.isArray(p.all) || p.all.length === 0) continue
    if (!/Selector|URLTest|Fallback|LoadBalance/i.test(String(p.type || ''))) continue
    const nowNode = String(p.now || '')
    const isBlockedNode = BLOCKED_NODE_RE.test(nowNode)
    const suggested = p.all.filter((n) => PREFERRED_NODE_RE.test(n) && !BLOCKED_NODE_RE.test(n)).slice(0, 6)
    groups.push({
      name,
      type: p.type,
      now: nowNode,
      isBlockedNode,
      totalNodes: p.all.length,
      suggested,
    })
  }
  // 优先展示含 Google / AI / Proxy / 节点选择 相关的策略组
  groups.sort((a, b) => {
    const score = (g) => (/google|gemini|ai|openai|proxy|节点|代理|选择|GLOBAL/i.test(g.name) ? 0 : 1) + (g.isBlockedNode ? -0.5 : 0)
    return score(a) - score(b)
  })
  return { available: true, controllerUrl: ctrl.url, groups: groups.slice(0, 8) }
}

export function createNetworkIntel({ getProxyUrl, getEgressInfo, getUpstreams, getListenPorts, disabled = false } = {}) {
  let cachedReport = null
  let lastProbeAt = 0
  let inflight = null

  // 实时运行期绕过与网络异常账本
  const counters = {
    geoStripped: 0,
    lastGeoStripAt: 0,
    lastGeoReasons: [],
    location400: 0,
    lastLocation400At: 0,
    directFallbacks: 0,
    lastDirectFallbackAt: 0,
    l0Rescues: 0,
    fakePassRescues: 0,
    eofSeals: 0,
    oversizedTrims: 0,
    noVisibleRescues: 0,
    selfLoopBlocks: 0,
    cyberPolicyRescues: 0,
    astra63Fallbacks: 0,
    recentEvents: [],
    trimEvents: [],
  }

  const pushEvent = (kind, detail) => {
    const entry = { at: Date.now(), kind, detail: String(detail || '').slice(0, 140) }
    if (kind === 'trim') {
      counters.trimEvents.unshift(entry)
      if (counters.trimEvents.length > 20) counters.trimEvents.length = 20
      // 限频：recentEvents 最多保留 2 条最新 trim 汇总，保证 location_400 / direct_fallback / geo_strip 永不被淹没
      let trimSeen = 0
      const kept = []
      for (const ev of counters.recentEvents) {
        if (ev.kind === 'trim') {
          if (trimSeen < 1) {
            kept.push(ev)
            trimSeen++
          }
        } else {
          kept.push(ev)
        }
      }
      counters.recentEvents = [entry, ...kept]
      if (counters.recentEvents.length > 20) counters.recentEvents.length = 20
      return
    }
    counters.recentEvents.unshift(entry)
    if (counters.recentEvents.length > 20) counters.recentEvents.length = 20
  }

  const buildAdvice = (topo, proxyExit, directExit, egress = null) => {
    const activeExit = topo.proxyUrl ? proxyExit : directExit
    const advice = []
    if (egress?.selfLoopBlocked) {
      advice.push(`⛔ 已拦截代理自指环回（${egress.selfLoopEndpoint} 指向爱丽丝自身监听端口），请检查系统代理或 config.json 中的 proxy 配置。`)
    }
    if (egress?.stackingRisk) {
      advice.push(`⚠ 检测到 TUN 虚拟网卡 (${topo.tunAdapter || 'virtual-tun'}) 与上级代理 (${topo.proxyUrl}) 并存：Antigravity 2.39+ 客户端自身也会读取系统代理，可能产生两段叠车延迟；建议关闭 TUN 或将 config.json 的 proxy 设为 "direct"。`)
    } else if (!topo.hasTun && topo.proxyUrl) {
      advice.push('当前已处于免 TUN 系统代理模式，零虚拟网卡冲突，Antigravity v2.39+ 与爱丽丝均可直接通行。')
    } else if (topo.hasTun) {
      advice.push(`检测到 TUN 虚拟网卡 (${topo.tunAdapter})，如使用 Antigravity v2.39+ 配合爱丽丝可关闭 TUN 改用系统代理降低延迟。`)
    }
    if (activeExit?.status === 'blocked') {
      advice.push(`⚠ 当前活动出口位于 ${activeExit.country}（不支持地区），极易触发 400 User location is not supported，请立即切至美/台/日/新节点！`)
    } else if (activeExit?.eligible) {
      advice.push(`活动出口 ${activeExit.country}${activeExit.colo ? ' / ' + activeExit.colo : ''} 处于 Google & OpenAI 绿灯支持区。`)
    }
    if (counters.geoStripped > 0) {
      advice.push(`已自动剥离 ${counters.geoStripped} 次 Antigravity 账号地区锁 (loadCodeAssist ineligibleTiers)。`)
    }
    if (counters.location400 > 0) {
      advice.push(`本会话捕获 ${counters.location400} 次上游 400 地域拒绝，请将 Clash 中 Google AI 分流锁定至单一支持地区节点。`)
    }
    return advice
  }

  const withDynamicMeta = (report, extra = {}) => ({
    ...report,
    ...extra,
    advice: buildAdvice(report.topology, report.proxyExit, report.directExit, report.egress),
    counters: { ...counters, recentEvents: [...counters.recentEvents], trimEvents: [...counters.trimEvents] },
  })

  const runProbe = async () => {
    const listenPorts = getListenPorts?.() || [50100, 18899]
    const rawEgress = getEgressInfo?.() || { configuredProxy: '', envProxy: '', systemProxy: getProxyUrl?.() || '' }
    if (disabled) {
      const egress = evaluateEgressSnapshot({
        configuredProxy: rawEgress.configuredProxy || '',
        envProxy: rawEgress.envProxy || '',
        systemProxy: rawEgress.systemProxy || getProxyUrl?.() || 'http://127.0.0.1:7897',
        hasTun: false,
        tunAdapter: '',
        listenPorts,
      })
      const snap = {
        ok: true,
        simulated: true,
        probedAt: Date.now(),
        topology: { mode: egress.mode, hasTun: false, tunAdapter: '', proxyUrl: egress.endpoint || 'http://127.0.0.1:7897' },
        egress,
        proxyExit: { ok: true, ip: '114.26.*.136', country: 'TW', colo: 'TPE', rttMs: 142, status: 'ok', label: 'TW · 优质支持地区', eligible: true },
        directExit: { ok: true, ip: '58.250.*.73', country: 'CN', colo: 'LAX', rttMs: 118, status: 'blocked', label: 'CN · 不支持地区（易触发 400）', eligible: false },
        upstreams: [
          { id: 'gemini-ccpa', label: 'Google CloudCode (Antigravity)', host: 'daily-cloudcode-pa.googleapis.com', ...classifyHttpProbeStatus(401), rttMs: 185, status: 401 },
          { id: 'gemini-api', label: 'Google Gemini API', host: 'generativelanguage.googleapis.com', ...classifyHttpProbeStatus(403), rttMs: 162, status: 403 },
          { id: 'astra-codex', label: 'OpenAI Codex / Astra', host: 'chatgpt.com', ...classifyHttpProbeStatus(200), rttMs: 214, status: 200 },
          { id: 'openai-api', label: 'OpenAI API', host: 'api.openai.com', ...classifyHttpProbeStatus(401), rttMs: 196, status: 401 },
          { id: 'minimax-m4', label: 'MiniMax M4 Cloud', host: 'agent.minimax.cn', ...classifyHttpProbeStatus(404), rttMs: 68, status: 404 },
        ],
        clash: { available: false, controllerUrl: 'http://127.0.0.1:9097', groups: [] },
      }
      cachedReport = snap
      lastProbeAt = Date.now()
      return withDynamicMeta(snap)
    }

    const proxyUrl = getProxyUrl?.() || ''
    const ups = getUpstreams?.() || {}
    const targets = [
      { id: 'gemini-ccpa', label: 'Google CloudCode (Antigravity)', url: (ups.upstream || 'https://daily-cloudcode-pa.googleapis.com') + '/' },
      { id: 'gemini-api', label: 'Google Gemini API', url: (ups.apiUpstream || 'https://generativelanguage.googleapis.com') + '/' },
      { id: 'astra-codex', label: 'OpenAI Codex / Astra', url: (ups.astraUpstream || 'https://chatgpt.com') + '/' },
      { id: 'openai-api', label: 'OpenAI API', url: (ups.openaiUpstream || 'https://api.openai.com') + '/' },
      { id: 'minimax-m4', label: 'MiniMax M4 Cloud', url: (ups.minimaxUpstream || 'https://agent.minimax.cn') + '/' },
    ]

    const [tunInfo, proxyExit, directExit, clash, ...upRes] = await Promise.all([
      detectTunAdapterAsync(),
      proxyUrl ? probeGeoIp(proxyUrl) : Promise.resolve({ ok: false, ip: '', country: '', status: 'unknown', label: '未配置代理', eligible: false }),
      probeGeoIp(''),
      probeClashGroups(),
      ...targets.map((t) => probeHttpEndpoint(t.url, t.id === 'minimax-m4' ? '' : proxyUrl, 4500)),
    ])

    const egress = evaluateEgressSnapshot({
      configuredProxy: rawEgress.configuredProxy || '',
      envProxy: rawEgress.envProxy || '',
      systemProxy: rawEgress.systemProxy || proxyUrl,
      hasTun: tunInfo.hasTun,
      tunAdapter: tunInfo.adapterName,
      listenPorts,
    })

    const upstreams = targets.map((t, i) => ({
      id: t.id,
      label: t.label,
      host: (() => { try { return new URL(t.url).hostname } catch { return t.url } })(),
      ok: upRes[i].ok,
      transportOk: upRes[i].transportOk,
      serviceOk: upRes[i].serviceOk,
      rttMs: upRes[i].rttMs,
      status: upRes[i].status,
      error: upRes[i].error,
    }))

    cachedReport = {
      ok: true,
      simulated: false,
      probedAt: Date.now(),
      topology: { mode: egress.mode, hasTun: tunInfo.hasTun, tunAdapter: tunInfo.adapterName, proxyUrl: egress.endpoint },
      egress,
      proxyExit,
      directExit,
      upstreams,
      clash,
    }
    lastProbeAt = Date.now()
    return withDynamicMeta(cachedReport)
  }

  return {
    recordGeoStrip(reasons = []) {
      counters.geoStripped++
      counters.lastGeoStripAt = Date.now()
      counters.lastGeoReasons = reasons.slice(0, 4)
      pushEvent('geo_strip', `已剥离账号地区拦截 (${reasons.join(', ')})`)
    },
    recordLocation400(path = '') {
      counters.location400++
      counters.lastLocation400At = Date.now()
      pushEvent('location_400', `出口地区触发 400 拒绝 (${String(path).slice(0, 40)})`)
    },
    recordDirectFallback(reason = '') {
      counters.directFallbacks++
      counters.lastDirectFallbackAt = Date.now()
      pushEvent('direct_fallback', `本地代理异常已自动回退直连 (${reason})`)
    },
    recordBreakthroughEvent(kind, detail) {
      if (kind === 'l0_rescue') counters.l0Rescues++
      else if (kind === 'fake_pass') counters.fakePassRescues++
      else if (kind === 'eof_seal') counters.eofSeals++
      else if (kind === 'trim') counters.oversizedTrims++
      else if (kind === 'no_visible') counters.noVisibleRescues++
      else if (kind === 'self_loop') counters.selfLoopBlocks++
      else if (kind === 'cyber_policy') counters.cyberPolicyRescues++
      else if (kind === 'astra63_fallback') counters.astra63Fallbacks++
      pushEvent(kind, detail)
    },
    getCounters() {
      return { ...counters, recentEvents: [...counters.recentEvents], trimEvents: [...counters.trimEvents] }
    },
    async getSnapshot({ force = false } = {}) {
      if (!force && cachedReport && Date.now() - lastProbeAt < 30000) {
        return withDynamicMeta(cachedReport, { cached: true })
      }
      if (!inflight) {
        inflight = runProbe().finally(() => { inflight = null })
      }
      if (!force && cachedReport) {
        return withDynamicMeta(cachedReport, { cached: true, refreshing: true })
      }
      return inflight
    },
    async switchClashNode(groupName, nodeName) {
      if (disabled) return { ok: true, group: groupName, node: nodeName, simulated: true }
      if (!groupName || !nodeName) return { ok: false, error: 'missing-group-or-node' }
      const ctrl = discoverClashController()
      const res = await clashApiRequest(ctrl, 'PUT', `/proxies/${encodeURIComponent(groupName)}`, { name: nodeName })
      if (res.ok) {
        cachedReport = null
        pushEvent('clash_switch', `已将策略组「${groupName}」切换至「${nodeName}」`)
        return { ok: true, group: groupName, node: nodeName }
      }
      return { ok: false, error: `clash-api-${res.status || 'unreachable'}` }
    },
  }
}
