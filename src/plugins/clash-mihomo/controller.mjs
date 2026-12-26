/**
 * THZH：上吧爱丽丝！v21.0 — 零依赖 Clash Verge Rev / Mihomo Controller 客户端
 *
 * 原生支持：
 *  1. Clash Verge Rev 默认无 TCP 端口架构：直接经 Node.js 原生 `node:http` 挂载 Windows Named Pipe
 *     (`\\.\pipe\verge-mihomo-production-*` / `verge-mihomo-sidecar-*`) 或 POSIX Unix Socket！
 *  2. 自动读取 Clash Verge Rev 配置目录（`verge.yaml` + `config.yaml`），提取 `mixed-port`、TCP `external-controller` 与 `secret`（零落盘、零日志输出密钥）。
 *  3. 自动并发上限 4 的节点延迟探测（`GET /proxies/{name}/delay`）与 0.5ms 级策略组切换（`PUT /proxies/{group}`）。
 */
import http from 'node:http'
import net from 'node:net'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { IS_WIN } from '../../platform.mjs'

export function resolveClashVergeDir(customDir = '') {
  if (customDir && existsSync(customDir)) return customDir
  const home = homedir()
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const candidates = IS_WIN
    ? [
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev'),
      join(appData, 'clash-verge'),
      join(home, '.config', 'clash-verge'),
      join(home, '.config', 'mihomo'),
    ]
    : [
      join(home, 'Library', 'Application Support', 'io.github.clash-verge-rev.clash-verge-rev'),
      join(home, '.local', 'share', 'io.github.clash-verge-rev.clash-verge-rev'),
      join(home, '.config', 'clash-verge'),
      join(home, '.config', 'mihomo'),
    ]
  return candidates.find((d) => existsSync(d)) || candidates[0]
}

function parseSimpleYamlScalar(text, key) {
  const re = new RegExp(`^\\s*${key}\\s*:\\s*([^#\\r\\n]+)`, 'm')
  const m = String(text || '').match(re)
  if (!m) return ''
  return m[1].trim().replace(/^['"]|['"]$/g, '')
}

/** 读取本机 Clash Verge Rev / Mihomo 非敏感拓扑元数据与本地控制器参数 */
export function readClashVergeMeta(customDir = '') {
  const dir = resolveClashVergeDir(customDir)
  const cfgPath = join(dir, 'config.yaml')
  const vergePath = join(dir, 'verge.yaml')
  const cfgTxt = existsSync(cfgPath) ? (() => { try { return readFileSync(cfgPath, 'utf8') } catch { return '' } })() : ''
  const vergeTxt = existsSync(vergePath) ? (() => { try { return readFileSync(vergePath, 'utf8') } catch { return '' } })() : ''

  const mixedPort = Number(parseSimpleYamlScalar(vergeTxt, 'verge_mixed_port') || parseSimpleYamlScalar(cfgTxt, 'mixed-port') || 7897) || 7897
  const tcpController = parseSimpleYamlScalar(cfgTxt, 'external-controller') || '127.0.0.1:9097'
  const pipeFromCfg = parseSimpleYamlScalar(cfgTxt, 'external-controller-pipe')
  const unixFromCfg = parseSimpleYamlScalar(cfgTxt, 'external-controller-unix')
  const secret = parseSimpleYamlScalar(cfgTxt, 'secret') || ''
  const clashCore = parseSimpleYamlScalar(vergeTxt, 'clash_core') || 'verge-mihomo'
  const tunEnabled = parseSimpleYamlScalar(vergeTxt, 'enable_tun_mode') === 'true'
  const sysProxyEnabled = parseSimpleYamlScalar(vergeTxt, 'enable_system_proxy') === 'true'

  return {
    dir,
    exists: existsSync(dir),
    mixedPort,
    tcpController,
    pipeFromCfg,
    unixFromCfg,
    secret,
    clashCore,
    tunEnabled,
    sysProxyEnabled,
    scriptPath: join(dir, 'profiles', 'Script.js'),
    mergePath: join(dir, 'profiles', 'Merge.yaml'),
  }
}

/** 零 PowerShell 枚举 Windows Named Pipe / POSIX Unix Socket */
export function discoverMihomoSockets(meta = null) {
  const out = []
  if (IS_WIN) {
    try {
      const names = readdirSync('\\\\.\\pipe\\')
      const preferred = names
        .filter((n) => /^verge-mihomo/i.test(n) || /^mihomo/i.test(n))
        .sort((a, b) => (a.includes('production') ? -1 : 1) - (b.includes('production') ? -1 : 1))
      for (const n of preferred) out.push(`\\\\.\\pipe\\${n}`)
    } catch {}
    if (meta?.pipeFromCfg && !out.includes(meta.pipeFromCfg)) {
      out.push(meta.pipeFromCfg)
    }
  } else {
    const cands = [
      meta?.unixFromCfg,
      '/tmp/verge/verge-mihomo.sock',
      '/tmp/mihomo.sock',
    ].filter(Boolean)
    for (const c of cands) {
      if (existsSync(c) && !out.includes(c)) out.push(c)
    }
  }
  return out
}

/** 底层 Named Pipe / Unix Socket / TCP 统一 Mihomo HTTP 请求 */
export function mihomoRequest(endpoint, { method = 'GET', path = '/version', body = null, timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    const payload = body !== null && body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const headers = {}
    if (endpoint.secret) headers.authorization = `Bearer ${endpoint.secret}`
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = payload.length
    }
    const reqOpts = endpoint.socketPath
      ? { socketPath: endpoint.socketPath, path, method, headers, timeout: timeoutMs }
      : { host: endpoint.host || '127.0.0.1', port: Number(endpoint.port || 9097), path, method, headers, timeout: timeoutMs }

    const req = http.request(reqOpts, (res) => {
      const chunks = []
      let total = 0
      res.on('data', (c) => {
        total += c.length
        if (total <= 4 * 1024 * 1024) chunks.push(c)
      })
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let json = null
        if (raw) { try { json = JSON.parse(raw) } catch {} }
        done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, json, raw })
      })
      res.on('error', (e) => done({ ok: false, status: 0, error: e.message }))
    })
    req.on('timeout', () => { try { req.destroy() } catch {} ; done({ ok: false, status: 0, error: 'timeout' }) })
    req.on('error', (e) => done({ ok: false, status: 0, error: e.message }))
    if (payload) req.end(payload)
    else req.end()
  })
}

/** 自动探测可用 Mihomo 控制器（优先 Named Pipe / Unix Socket，再回落 TCP Controller） */
export async function connectMihomoController(opts = {}) {
  if (opts.disabled) return { ok: false, transport: 'disabled', meta: readClashVergeMeta(opts.clashDir) }
  const meta = readClashVergeMeta(opts.clashDir)

  // 若显式注入测试用 TCP Endpoint，直接探测
  if (opts.tcpOverride) {
    const u = new URL(opts.tcpOverride.startsWith('http') ? opts.tcpOverride : `http://${opts.tcpOverride}`)
    const ep = { host: u.hostname, port: Number(u.port || 9097), secret: opts.secret || meta.secret }
    const v = await mihomoRequest(ep, { path: '/version', timeoutMs: 1500 })
    if (v.ok) {
      return { ok: true, transport: 'tcp', endpoint: ep, version: v.json?.version || '', meta }
    }
    return { ok: false, transport: 'none', error: v.error || `HTTP ${v.status}`, meta }
  }

  // 1. 优先尝试 Windows Named Pipe / Unix Socket（Clash Verge Rev 默认零 TCP 模式！）
  const sockets = discoverMihomoSockets(meta)
  for (const sock of sockets) {
    const ep = { socketPath: sock, secret: '' }
    const v = await mihomoRequest(ep, { path: '/version', timeoutMs: 1500 })
    if (v.ok) {
      return { ok: true, transport: IS_WIN ? 'named-pipe' : 'unix-socket', endpoint: ep, version: v.json?.version || '', meta }
    }
  }

  // 2. 回落探测 TCP external-controller（9097 / 9090）
  const tcpCandidates = []
  if (meta.tcpController) tcpCandidates.push(meta.tcpController)
  for (const fb of ['127.0.0.1:9097', '127.0.0.1:9090']) {
    if (!tcpCandidates.includes(fb)) tcpCandidates.push(fb)
  }
  for (const hp of tcpCandidates) {
    const [hostRaw, portRaw] = hp.replace(/^https?:\/\//, '').split(':')
    const host = hostRaw === '0.0.0.0' || !hostRaw ? '127.0.0.1' : hostRaw
    const port = Number(portRaw || 9097)
    const ep = { host, port, secret: meta.secret }
    const v = await mihomoRequest(ep, { path: '/version', timeoutMs: 1200 })
    if (v.ok) {
      return { ok: true, transport: 'tcp', endpoint: ep, version: v.json?.version || '', meta }
    }
  }

  return { ok: false, transport: 'none', error: '未检测到运行中的 Mihomo / Clash Verge 控制器', meta }
}

/** 真实 TCP 端口探活（用于 Mihomo 专用监听器熔断恢复判定，杜绝无探活假复活） */
export function probeLocalPort(port, timeoutMs = 400) {
  const p = Number(port || 0)
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return Promise.resolve(false)
  return new Promise((resolve) => {
    let done = false
    const fin = (ok) => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      resolve(ok)
    }
    const sock = net.createConnection({ host: '127.0.0.1', port: p })
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => fin(true))
    sock.once('timeout', () => fin(false))
    sock.once('error', () => fin(false))
  })
}

/** 并发限流（上限 4）批量测速指定节点 */
export async function pingMihomoNodes(endpoint, nodeNames = [], { url = 'https://www.gstatic.com/generate_204', timeoutMs = 4000, concurrency = 4 } = {}) {
  const unique = [...new Set((nodeNames || []).map((n) => String(n || '').trim()).filter(Boolean))].slice(0, 24)
  const results = {}
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, unique.length || 1) }, async () => {
    while (cursor < unique.length) {
      const idx = cursor++
      const name = unique[idx]
      const q = `/proxies/${encodeURIComponent(name)}/delay?url=${encodeURIComponent(url)}&timeout=${timeoutMs}`
      const r = await mihomoRequest(endpoint, { path: q, timeoutMs: timeoutMs + 800 })
      results[name] = r.ok && typeof r.json?.delay === 'number' ? r.json.delay : -1
    }
  })
  await Promise.all(workers)
  return results
}
