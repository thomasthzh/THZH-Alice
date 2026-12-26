import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startAliceProxy } from '../src/proxy.mjs'
import {
  CONSOLE_CSP_HEADER,
  createAuthManager,
  guardAdminRequest,
} from '../src/core/control-plane/security-guard.mjs'
import {
  computeTelemetryAnalytics,
  getModelPricing,
} from '../src/core/control-plane/telemetry-math.mjs'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function httpReq({ port, method = 'GET', path = '/', headers = {}, body = undefined }) {
  return new Promise((resolvePromise, reject) => {
    const payload = body === undefined
      ? null
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    const reqHeaders = { ...headers }
    if (payload && reqHeaders['content-length'] === undefined) {
      reqHeaders['content-length'] = payload.length
    }
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: reqHeaders }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolvePromise({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') })
      })
    })
    req.on('error', reject)
    if (payload) req.end(payload)
    else req.end()
  })
}

test('v23.1 Dynamic plugin HTTP routes: stop -> 404 -> start -> 200 for ops, tokscale, dsh-bridge, clash-mihomo', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v231-routes-'))
  const stateDir = join(tmpDir, 'state')
  const logDir = join(tmpDir, 'logs')
  const pluginsDir = join(tmpDir, 'plugins')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  mkdirSync(pluginsDir, { recursive: true })

  const masterTok = 'tok-v231-strangler'
  const proxy = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    disableSignals: true,
    allowSelfReplace: false,
    disableNetworkProbe: true,
    disableTokscale: true,
    stateDir,
    logDir,
    pluginsDir,
    ipcToken: masterTok,
    proxy: '',
  })
  await new Promise((r) => proxy.once('listening', r))
  const port = proxy.address().port
  const authHeaders = { 'x-alice-token': masterTok }

  try {
    const cases = [
      {
        plugin: 'ops',
        probe: () => httpReq({ port, method: 'GET', path: '/__alice/ops', headers: authHeaders }),
      },
      {
        plugin: 'tokscale',
        probe: () => httpReq({ port, method: 'GET', path: '/__alice/tokscale', headers: authHeaders }),
      },
      {
        plugin: 'dsh-bridge',
        probe: () => httpReq({ port, method: 'GET', path: '/__alice/dsh/status', headers: authHeaders }),
      },
      {
        plugin: 'dsh-bridge',
        // guard-only: no x-alice-token required on loopback JSON POST
        probe: () => httpReq({
          port,
          method: 'POST',
          path: '/__alice/dsh/pulse',
          headers: { 'content-type': 'application/json' },
          body: { phase: 'charging', detail: 'v23.1-test' },
        }),
      },
      {
        plugin: 'clash-mihomo',
        probe: () => httpReq({ port, method: 'GET', path: '/__alice/mihomo/status', headers: authHeaders }),
      },
    ]

    let pluginRev = 0
    for (const c of cases) {
      const r1 = await c.probe()
      assert.equal(r1.status, 200, `${c.plugin} initial route must return 200`)

      const stop = await httpReq({
        port,
        method: 'POST',
        path: `/__alice/plugins/${c.plugin}/stop`,
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: { expectedRevision: pluginRev++ },
      })
      assert.equal(stop.status, 200, `stopping ${c.plugin} failed`)

      const r2 = await c.probe()
      assert.equal(r2.status, 404, `${c.plugin} stopped route must return 404`)

      const start = await httpReq({
        port,
        method: 'POST',
        path: `/__alice/plugins/${c.plugin}/start`,
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: { expectedRevision: pluginRev++ },
      })
      assert.equal(start.status, 200, `restarting ${c.plugin} failed`)

      const r3 = await c.probe()
      assert.equal(r3.status, 200, `${c.plugin} restarted route must return 200`)
    }

    // Verify GET / carries CONSOLE_CSP_HEADER with default-src 'self'
    const rootRes = await httpReq({ port, method: 'GET', path: '/' })
    assert.equal(rootRes.status, 200)
    const csp = String(rootRes.headers['content-security-policy'] || '')
    assert.equal(csp, CONSOLE_CSP_HEADER)
    assert.ok(csp.includes("default-src 'self'"))

    // Verify GET /__alice/client.js allows empty Origin cross-site script load (200) and blocks evil origin (403)
    const cjIde = await httpReq({
      port,
      method: 'GET',
      path: '/__alice/client.js',
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(cjIde.status, 200, 'IDE classic <script> cross-site load with empty Origin must return 200')

    const cjEvil = await httpReq({
      port,
      method: 'GET',
      path: '/__alice/client.js',
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(cjEvil.status, 403, 'evil Origin must be blocked with 403')
  } finally {
    await new Promise((r) => proxy.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v23.1 SecurityGuard: guardAdminRequest + createAuthManager fail-closed, timingSafeEqual, one-time stream ticket', () => {
  assert.equal(
    guardAdminRequest(
      { method: 'GET', headers: { host: '127.0.0.1:50100', 'sec-fetch-site': 'cross-site' } },
      { allowCrossSiteScriptLoad: true },
    ).ok,
    true,
  )
  assert.equal(
    guardAdminRequest(
      { method: 'GET', headers: { host: '127.0.0.1:50100', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } },
      { allowCrossSiteScriptLoad: true },
    ).status,
    403,
  )

  // Fail-closed when masterToken is empty
  const emptyAuth = createAuthManager('')
  assert.equal(emptyAuth.hasMasterToken, false)
  assert.equal(emptyAuth.issueStreamTicket(), null)
  assert.equal(emptyAuth.isAuthorized({ method: 'GET', url: '/__alice/stats', headers: { 'x-alice-token': '' } }), false)

  // Master, scoped uiSessionToken, and one-time stream-ticket
  const auth = createAuthManager('master-secret-token-v231')
  assert.equal(auth.isMasterToken('master-secret-token-v231'), true)
  assert.equal(auth.isMasterToken('master-secret-token-v232'), false)
  assert.equal(auth.isAuthorized({ method: 'GET', url: '/__alice/stats', headers: { 'x-alice-token': auth.uiSessionToken } }), true)
  assert.equal(auth.isAuthorized({ method: 'POST', url: '/__alice/plugins/console/stop', headers: { 'x-alice-token': auth.uiSessionToken } }), false)

  const issued = auth.issueStreamTicket()
  assert.ok(issued && issued.ticket.startsWith('st_'))
  assert.equal(auth.consumeStreamTicket(issued.ticket), true)
  assert.equal(auth.consumeStreamTicket(issued.ticket), false, 'stream ticket must be strictly one-time')
})

test('v23.1 TelemetryMath: gemini-helium-high & gemini-4-neon pricing + todayCostUsd / lifetimeCostUsd', () => {
  const helium = getModelPricing('gemini-helium-high')
  const neon = getModelPricing('gemini-4-neon')
  assert.equal(helium.inPerM, 2.0)
  assert.equal(helium.cachePerM, 0.2)
  assert.equal(helium.outPerM, 12.0)
  assert.equal(helium.ctxLimit, 1_000_000)
  assert.equal(neon.inPerM, helium.inPerM)
  assert.equal(neon.cachePerM, helium.cachePerM)
  assert.equal(neon.outPerM, helium.outPerM)
  assert.equal(neon.ctxLimit, helium.ctxLimit)

  const baseStats = {
    byModel: {
      'gemini-helium-high': { input: 1_000_000, cached: 500_000, output: 100_000, thoughts: 0 },
    },
    history: [],
    total: { costUsd: 42.75 },
  }
  const a1 = computeTelemetryAnalytics(baseStats, Date.now())
  // 0.5M * 2.0 + 0.5M * 0.2 + 0.1M * 12.0 = 1.0 + 0.1 + 1.2 = 2.30
  assert.equal(a1.todayCostUsd, 2.3)
  assert.equal(a1.costUsd, 2.3)
  assert.equal(a1.lifetimeCostUsd, 42.75)

  const a2 = computeTelemetryAnalytics({ ...baseStats, total: {} }, Date.now())
  assert.equal(a2.todayCostUsd, 2.3)
  assert.equal(a2.lifetimeCostUsd, 2.3)
})

test('v23.1 Native JobObject guards & proxy.mjs strangler line budget (<4,000L)', () => {
  const libRs = readFileSync(join(ROOT_DIR, 'desktop/src-tauri/src/lib.rs'), 'utf8')
  for (const sym of ['CreateJobObjectW', 'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE', 'AssignProcessToJobObject', 'SidecarJob']) {
    assert.ok(libRs.includes(sym), `desktop/src-tauri/src/lib.rs missing required JobObject symbol: ${sym}`)
  }

  const proxySrc = readFileSync(join(ROOT_DIR, 'src/proxy.mjs'), 'utf8')
  const lineCount = proxySrc.split(/\r?\n/).length
  assert.ok(lineCount < 4000, `src/proxy.mjs must stay <4,000 lines, got ${lineCount}`)
})
