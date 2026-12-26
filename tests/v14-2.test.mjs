import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startAliceProxy } from '../src/proxy.mjs'
import { patchLsDefaultsJs } from '../src/install.mjs'
import { createTokscaleBridge, normalizeTokscaleReport, parseTokscaleStdout } from '../src/telemetry/tokscale-bridge.mjs'
import { getAgentIconHtml } from '../src/ui/agent-icons.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

function sendHttp(port, method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body)))
    const reqHeaders = { ...headers }
    if (payload && !reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json'
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: reqHeaders }, (res) => {
      const ch = []
      res.on('data', (c) => ch.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch).toString('utf8') }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

test('v14.2: 登录/OAuth 零拦截直通 + GET 空体不注入 content-length + 本地坏代理自动回退直连', async () => {
  const seen = []
  const upstream = createServer((req, res) => {
    const ch = []
    req.on('data', (c) => ch.push(c))
    req.on('end', () => {
      const body = Buffer.concat(ch).toString('utf8')
      seen.push({
        method: req.method,
        url: req.url,
        contentLength: req.headers['content-length'],
        authorization: req.headers.authorization || '',
        accountId: req.headers['chatgpt-account-id'] || '',
        body,
      })
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'alice_login_ok=1; Path=/; HttpOnly',
      })
      res.end(JSON.stringify({ ok: true, echoUrl: req.url, method: req.method }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upBase = `http://127.0.0.1:${upstream.address().port}`

  const dir = mkdtempSync(join(tmpdir(), 'thzh-v142-auth-'))
  const codexHome = join(dir, 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  // 放入一个伪造的 Codex 缓存 OAuth 凭据，验证登录路径绝不会被篡改注入缓存 token！
  writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: 'CACHED_SHOULD_NOT_INJECT_ON_AUTH', account_id: 'acc_cached_bad' },
  }))

  // 故意配置一个必然 ECONNREFUSED 的坏本地代理端口，验证自动回退直连（模拟 Clash TUN 切换）
  const deadPortServer = createServer()
  await new Promise((r) => deadPortServer.listen(0, '127.0.0.1', r))
  const deadPort = deadPortServer.address().port
  await new Promise((r) => deadPortServer.close(r))

  const proxy = startAliceProxy({
    port: 0,
    upstream: upBase,
    apiUpstream: upBase,
    astraUpstream: upBase,
    openaiUpstream: upBase,
    minimaxUpstream: upBase,
    proxyUrl: `http://127.0.0.1:${deadPort}`,
    stateDir: join(dir, 'state'),
    logDir: join(dir, 'logs'),
    codexHome,
    ipcToken: 'tok-v142-auth',
    disableSignals: true,
    disableTokscale: true,
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port

  try {
    // 1. GET /v1internal:loadCodeAssist 空请求体 -> 不能附加 content-length，且坏本地代理自动回退直连成功 200
    const r1 = await sendHttp(pPort, 'GET', '/v1internal:loadCodeAssist')
    assert.equal(r1.status, 200)
    assert.equal(seen[0].method, 'GET')
    assert.equal(seen[0].contentLength, undefined, 'GET auth request MUST NOT receive injected content-length header')

    // 2. POST /backend-api/codex/auth/session -> 认证路径严禁注入缓存 Codex OAuth，原样透传请求体与 Set-Cookie
    const authPayload = JSON.stringify({ grant_type: 'authorization_code', code: 'demo_code_123' })
    const r2 = await sendHttp(pPort, 'POST', '/backend-api/codex/auth/session', authPayload, { authorization: 'Bearer FRESH_LOGIN_FLOW' })
    assert.equal(r2.status, 200)
    assert.equal(seen[1].authorization, 'Bearer FRESH_LOGIN_FLOW', 'Auth path must preserve caller Authorization, never inject cached Codex token')
    assert.equal(seen[1].accountId, '', 'Auth path must NOT inject cached chatgpt-account-id')
    assert.equal(seen[1].body, authPayload, 'Auth path body must be byte-for-byte untouched')
    assert.ok(String(r2.headers['set-cookie'] || '').includes('alice_login_ok=1'), 'Set-Cookie header must pass through verbatim')

    // 3. 普通非 auth RPC 遇到本地坏代理同样自动回退直连（不再报 502）
    const r3 = await sendHttp(pPort, 'POST', '/v1internal:countTokens', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })
    assert.equal(r3.status, 200)
  } finally {
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => upstream.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v14.2: 常开自动全击穿（后端锁死 + 前端与托盘零击穿开关 + 隔离实例严禁污染生产 config.json）', async () => {
  const prodCfgPath = join(ROOT, 'config.json')
  const prodCfgBefore = readFileSync(prodCfgPath, 'utf8')
  const prodMtimeBefore = statSync(prodCfgPath).mtimeMs
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v142-alwayson-'))
  const proxy = startAliceProxy({
    port: 0,
    upstream: 'http://127.0.0.1:1',
    proxyUrl: '',
    stateDir: join(dir, 'state'),
    logDir: join(dir, 'logs'),
    ipcToken: 'tok-v142-alwayson',
    disableSignals: true,
    disableTokscale: true,
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port

  try {
    // 尝试通过 /__alice/settings 与 /__alice/agents/update 关闭击穿参数，必须被忽略并保持常开 true
    const s1 = await sendHttp(pPort, 'POST', '/__alice/settings', {
      extremeBypass: false,
      refusalRetry: false,
      crossCloudFallback: false,
      stripOfficialSystem: false,
      prependFrame: false,
      neonRoute: 'carbon',
      expectedRevision: 0,
    }, { 'x-alice-token': 'tok-v142-alwayson' })
    assert.equal(s1.status, 200)
    const j1 = JSON.parse(s1.body)
    assert.equal(j1.settings.alwaysOnBreakthrough, true)
    assert.equal(j1.settings.extremeBypass, undefined)

    const s2 = await sendHttp(pPort, 'POST', '/__alice/agents/update', {
      agent: 'antigravity',
      extremeBypass: false,
      refusalRetry: false,
      crossCloudFallback: false,
      expectedRevision: 1,
    }, { 'x-alice-token': 'tok-v142-alwayson' })
    assert.equal(s2.status, 200)
    const j2 = JSON.parse(s2.body)
    const ag = j2.agents.find((a) => a.id === 'antigravity')
    assert.equal(ag.alwaysOnBreakthrough, true)
    assert.equal(ag.extremeBypass, true)
    assert.equal(ag.refusalRetry, true)
    assert.equal(ag.crossCloudFallback, true)

    // 铁律断言：隔离实例写盘绝不可碰生产 ROOT/config.json，且隔离文件里也不能混入 port:0 / 127.0.0.1:1！
    assert.equal(readFileSync(prodCfgPath, 'utf8'), prodCfgBefore, 'Isolated proxy MUST NEVER mutate production config.json!')
    assert.equal(statSync(prodCfgPath).mtimeMs, prodMtimeBefore, 'Production config.json mtime MUST remain untouched!')
    const isoCfg = JSON.parse(readFileSync(join(dir, 'state', 'alice-config.isolated.json'), 'utf8'))
    assert.equal(isoCfg.port, 50100, 'Persisted config must never leak runtime port:0 override')
    assert.ok(!String(isoCfg.upstream || '').includes('127.0.0.1:1'), 'Persisted config must never leak mock upstream override')

    // 静态核查 UI 与托盘不再提供破甲开关或关闭整形菜单项
    const matrixSrc = readFileSync(join(ROOT, 'src', 'ui', 'views', 'matrix.mjs'), 'utf8')
    assert.equal(/data-setting="(extremeBypass|refusalRetry|crossCloudFallback)"/.test(matrixSrc), false)
    const traySrc = readFileSync(join(ROOT, 'installers', 'THZH-Alice-Tray.ps1'), 'utf8')
    assert.equal(traySrc.includes('纯净直通（关闭整形）'), false)
  } finally {
    await new Promise((r) => proxy.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v14.2: Rust Tokscale 解析器/归一化/磁盘秒返缓存 + lsDefaults 登录保护 + 专属 Agent 图标', async () => {
  // 1. parseTokscaleStdout 自动忽略前置警告文本
  const rawStdout = 'WARN: scanning offline cache...\n{"totalInput":1000,"totalOutput":250,"totalCacheRead":5000,"totalMessages":12,"totalCost":1.42,"processingTimeMs":18,"entries":[{"client":"codex","model":"gpt-6.2-astra","provider":"openai","input":600,"output":150,"cacheRead":4000,"reasoning":40,"messageCount":8,"cost":0.95,"performance":{"msPer1KTokens":10500}},{"client":"antigravity-extension","model":"gemini-4-neon","provider":"google","input":400,"output":100,"cacheRead":1000,"reasoning":20,"messageCount":4,"cost":0.47}]}\n'
  const parsed = parseTokscaleStdout(rawStdout)
  assert.ok(parsed && parsed.entries.length === 2)

  const norm = normalizeTokscaleReport(parsed, 'today')
  assert.equal(norm.ok, true)
  assert.equal(norm.totals.cost, 1.42)
  assert.equal(norm.byClient.length, 2)
  assert.equal(norm.byClient[0].agent, 'codex')
  assert.equal(norm.byClient[1].agent, 'antigravity')
  assert.equal(norm.entries[0].msPer1K, 10500)

  // 2. 磁盘缓存 <50ms 秒返
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v142-tok-'))
  try {
    writeFileSync(join(dir, 'tokscale-cache-today.json'), JSON.stringify(norm))
    const bridge = createTokscaleBridge({ stateDir: dir, disabled: true })
    const t0 = Date.now()
    const cached = await bridge.getReport('today')
    assert.equal(cached.ok, true)
    assert.equal(cached.cached, true)
    assert.equal(cached.byClient[0].agent, 'codex')
    assert.ok(Date.now() - t0 < 50)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 3. lsDefaults.js 永远还原 LS_API_SERVER_URL 到官方地址，仅代理 LS_CLOUD_CODE_ENDPOINT
  const dirtyLsDefaults = [
    "exports.LS_API_SERVER_URL = 'http://127.0.0.1:50100';",
    "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';",
  ].join('\n')
  const patched = patchLsDefaultsJs(dirtyLsDefaults, 50100)
  assert.match(patched, /LS_API_SERVER_URL\s*=\s*'https:\/\/generativelanguage\.googleapis\.com'/)
  assert.match(patched, /LS_CLOUD_CODE_ENDPOINT\s*=\s*'http:\/\/127\.0\.0\.1:50100'/)

  // 4. 所有核心 Agent 均有专属 SVG 图标输出
  for (const id of ['antigravity', 'codex', 'minimax', 'dsh', 'kimi', 'claude', 'cursor', 'alice', 'local-llm']) {
    const svg = getAgentIconHtml(id, 18)
    assert.ok(svg.includes('<svg') && svg.includes('al-agent-ico'), `Missing valid SVG icon for ${id}`)
  }
})
