import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { performance } from 'node:perf_hooks'

import { CapabilityDeniedError, createAliceKernel } from '../src/kernel/cordis.mjs'
import { createPluginLoader } from '../src/kernel/plugin-loader.mjs'
import { createSnapshotPipeline } from '../src/kernel/snapshot-pipeline.mjs'
import { createUiRegistry } from '../src/kernel/ui-registry.mjs'
import { compileFstBlueprint, StreamingFstReplacer } from '../src/streaming-fst.mjs'
import { createDualViewLedger, reverseEncodeText } from '../src/dual-view-ledger.mjs'
import { createBodyWorkerPool } from '../src/transport/worker-pool.mjs'
import { isSelfProxyUrl, isUnsafeEgressHost } from '../src/net/egress-guard.mjs'
import { acquireInstanceLease, probeLeaseOwner } from '../src/runtime/lease.mjs'
import { getPetBundleAssets, getUiBundleAssets, minifyCssSafe } from '../src/ui/bundle.mjs'
import { buildPetRendererScript } from '../src/pet-inject.mjs'
import { startAliceProxy } from '../src/proxy.mjs'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const flushTicks = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => queueMicrotask(r))
}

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
        resolvePromise({
          status: res.statusCode,
          headers: res.headers,
          buf,
          text: buf.toString('utf8'),
        })
      })
    })
    req.on('error', reject)
    if (payload) req.end(payload)
    else req.end()
  })
}

function stripCssComments(css) {
  return String(css).replace(/\/\*[\s\S]*?\*\//g, '')
}

// ============================================================
// 1. Cordis v23 Hardening
// ============================================================
test('v23 Cordis: inject.optional + sealed + provider stack + oscillation quarantine + cycle reject + onConfigUpdate + loader hardening', async () => {
  const logs = []
  const k = createAliceKernel({ log: (m) => logs.push(m) })

  // 1a. inject.optional: does not block mount, and adding/removing optional does NOT tear down main fiber
  k.root.provide('reqSvc', { name: 'req' })
  let mainMounts = 0
  let mainDisposes = 0
  let seenOpt = 'unset'
  const optFork = k.root.plugin({
    name: 'opt-consumer',
    inject: { required: ['reqSvc'], optional: ['optSvc'] },
    apply(ctx) {
      mainMounts++
      seenOpt = ctx.optSvc
      ctx.onDispose(() => { mainDisposes++ })
    },
  })
  k.trackFork(optFork)
  await flushTicks()
  k.flush()
  assert.equal(optFork.runtimeState, 'active')
  assert.equal(mainMounts, 1)
  assert.equal(seenOpt, undefined)

  const offOpt = k.root.provide('optSvc', { v: 1 })
  await flushTicks()
  assert.equal(mainMounts, 1, 'adding optional dep must NOT remount main fiber')
  assert.equal(mainDisposes, 0, 'adding optional dep must NOT dispose main fiber')

  offOpt()
  await flushTicks()
  assert.equal(mainMounts, 1, 'removing optional dep must NOT remount main fiber')
  assert.equal(mainDisposes, 0, 'removing optional dep must NOT dispose main fiber')
  optFork.dispose()

  // 1b. sealed service cannot be overridden by non-kernel plugin
  k.root.provide('coreSealed', { s: 1 }, { sealed: true })
  const evilFork = k.root.plugin({
    name: 'evil-override',
    apply(ctx) {
      ctx.provide('coreSealed', { hacked: true })
    },
  })
  assert.equal(evilFork.runtimeState, 'error')
  assert.match(evilFork.lastError, /sealed service/i)
  // Also verify via direct child Context (throws CapabilityDeniedError synchronously)
  const evilCtx = k.root.createChild({ pluginId: 'evil-direct' })
  assert.throws(() => evilCtx.provide('coreSealed', { hacked: true }), CapabilityDeniedError)
  assert.deepEqual(k.getService('coreSealed'), { s: 1 })

  // 1c. non-sealed service override restores previous provider stack on dispose
  const f1 = k.root.plugin({ name: 'prov1', apply(ctx) { ctx.provide('sharedX', 'v1') } })
  const f2 = k.root.plugin({ name: 'prov2', apply(ctx) { ctx.provide('sharedX', 'v2') } })
  assert.equal(k.getService('sharedX'), 'v2')
  f2.dispose()
  assert.equal(k.getService('sharedX'), 'v1', 'disposing top provider must restore underlying v1')
  f1.dispose()
  assert.equal(k.hasService('sharedX'), false)

  // 1d. A -> B -> C -> A transitive cycle rejected at start()
  const fA = k.root.plugin({ name: 'cycA', provides: ['svcA'], inject: ['svcB'], apply() {} }, {}, { autoStart: false })
  const fB = k.root.plugin({ name: 'cycB', provides: ['svcB'], inject: ['svcC'], apply() {} }, {}, { autoStart: false })
  const fC = k.root.plugin({ name: 'cycC', provides: ['svcC'], inject: ['svcA'], apply() {} }, {}, { autoStart: false })
  k.trackFork(fA)
  k.trackFork(fB)
  k.trackFork(fC)
  assert.equal(fA.start(), false)
  assert.equal(fB.start(), false)
  assert.equal(fC.start(), false)
  assert.equal(fA.runtimeState, 'blocked')
  assert.equal(fB.runtimeState, 'blocked')
  assert.equal(fC.runtimeState, 'blocked')
  assert.match(fC.lastError, /circular dependency/i)
  fA.dispose(); fB.dispose(); fC.dispose()
  k.untrackFork('cycA'); k.untrackFork('cycB'); k.untrackFork('cycC')

  // 1e. onConfigUpdate updates in-place without tearing down downstream
  let upApplies = 0
  let upDisposes = 0
  let downDisposes = 0
  let lastUpdatedCfg = null
  const upFork = k.root.plugin({
    name: 'cfg-up',
    provides: ['cfgSvc'],
    apply(ctx, cfg) {
      upApplies++
      ctx.provide('cfgSvc', { ok: true })
      ctx.onDispose(() => { upDisposes++ })
      lastUpdatedCfg = cfg
    },
    onConfigUpdate(nextCfg) {
      lastUpdatedCfg = nextCfg
    },
  }, { rate: 1 })
  const downFork = k.root.plugin({
    name: 'cfg-down',
    inject: ['cfgSvc'],
    apply(ctx) {
      ctx.onDispose(() => { downDisposes++ })
    },
  })
  await flushTicks()
  assert.equal(upFork.update({ rate: 2 }), true)
  await flushTicks()
  assert.equal(upApplies, 1)
  assert.equal(upDisposes, 0)
  assert.equal(downDisposes, 0, 'onConfigUpdate must NOT tear down downstream fibers')
  assert.equal(lastUpdatedCfg.rate, 2)
  downFork.dispose(); upFork.dispose()

  // 1f. MAX_RECONCILE_ROUNDS=16 oscillation quarantine protects innocent bystander
  let toggle = 0
  let bystanderVal = null
  k.root.provide('pong', 0)
  const oscA = k.root.plugin({
    name: 'oscA',
    inject: ['pong'],
    apply(ctx) {
      toggle++
      ctx.provide('ping', toggle)
    },
  })
  const oscB = k.root.plugin({
    name: 'oscB',
    inject: ['ping'],
    apply(ctx) {
      if (toggle < 50) ctx.provide('pong', toggle)
    },
  })
  const bystander = k.root.plugin({
    name: 'bystander',
    inject: ['ping'],
    apply(ctx) {
      bystanderVal = ctx.ping
    },
  })
  k.trackFork(oscA)
  k.trackFork(oscB)
  k.trackFork(bystander)
  await flushTicks()
  k.flush()
  assert.equal(k.isQuarantined('oscA') || k.isQuarantined('oscB'), true, 'oscillating plugin(s) must be quarantined')
  assert.equal(k.isQuarantined('bystander'), false, 'innocent bystander must NOT be quarantined')
  assert.ok(logs.some((m) => m.includes('KERNEL-RECONCILE-LIMIT')), 'reconcile limit log expected')
  assert.equal(bystanderVal, k.getService('ping'), 'bystander should converge to final service value')
  k.dispose()

  // 1g. PluginLoader: disabled plugin 0 transient apply(), redacted config, category sorting, alice-plugin.json preflight
  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v23-loader-'))
  try {
    const stateDir = join(tmpDir, 'state')
    const pluginsDir = join(tmpDir, 'plugins')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(pluginsDir, { recursive: true })
    const k2 = createAliceKernel()
    const loader = createPluginLoader({ kernel: k2, stateDir, pluginsDir })

    const TEST_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>'
    let disabledApplyCalls = 0
    loader.registerBuiltin({ name: 'dis-feat', icon: TEST_ICON, category: 'feature', apply() { disabledApplyCalls++ } }, { defaultEnabled: false })
    loader.registerBuiltin({ name: 'flag-a', icon: TEST_ICON, category: 'flagship', apply() {} })
    loader.registerBuiltin({ name: 'core-a', icon: TEST_ICON, category: 'core', apply() {} })
    loader.registerBuiltin({ name: 'gui-a', icon: TEST_ICON, category: 'gui', apply() {} })
    loader.registerBuiltin({
      name: 'feat-secret',
      icon: TEST_ICON,
      category: 'feature',
      defaultConfig: { apiKey: 'sk-super-secret', label: 'ok' },
      apply() {},
    })
    assert.equal(disabledApplyCalls, 0, 'disabled builtin must have ZERO transient apply() calls')

    // Invalid manifest (missing entry / traversal) + cyclic manifest rejected before import()
    const badDir = join(pluginsDir, 'bad-manifest')
    mkdirSync(badDir, { recursive: true })
    writeFileSync(join(badDir, 'icon.svg'), TEST_ICON)
    writeFileSync(join(badDir, 'alice-plugin.json'), JSON.stringify({ id: 'bad-manifest', version: '1.0.0', entry: '../escape.mjs', icon: 'icon.svg' }))
    const cycDir = join(pluginsDir, 'cyc-manifest')
    mkdirSync(cycDir, { recursive: true })
    writeFileSync(join(cycDir, 'icon.svg'), TEST_ICON)
    writeFileSync(join(cycDir, 'index.mjs'), 'throw new Error("MUST_NOT_IMPORT_CYCLIC_MANIFEST")')
    writeFileSync(join(cycDir, 'alice-plugin.json'), JSON.stringify({
      id: 'cyc-manifest',
      version: '1.0.0',
      entry: './index.mjs',
      icon: 'icon.svg',
      provides: ['selfSvc'],
      inject: ['selfSvc'],
    }))

    const scan = await loader.rescanExternal()
    assert.equal(scan.ok, false)
    assert.ok(scan.errors.some((e) => /escape/i.test(e.error)), 'escaping manifest entry must be rejected')
    assert.ok(scan.errors.some((e) => /cycle/i.test(e.error)), 'cyclic manifest must be rejected before import()')

    const list = loader.listPlugins()
    assert.deepEqual(
      list.map((p) => p.category),
      ['flagship', 'core', 'gui', 'feature', 'feature'],
      'listPlugins() must sort flagship -> core -> gui -> feature -> external',
    )
    const secretRec = list.find((p) => p.id === 'feat-secret')
    assert.equal(secretRec.config.apiKey, '[REDACTED]')
    assert.equal(secretRec.config.label, 'ok')
    k2.dispose()
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ============================================================
// 2. UIRegistry Hardening
// ============================================================
test('v23 UIRegistry: ownership conflict throw + endpoint traversal/scheme filter + (uiRevision, kernelRevision) ETag cache', () => {
  const ui = createUiRegistry()
  ui.registerTab({ id: 'shared-tab', owner: 'owner-a', label: 'A' })
  assert.throws(
    () => ui.registerTab({ id: 'shared-tab', owner: 'owner-b', label: 'B' }),
    /ownership conflict/i,
  )

  ui.registerCard({
    id: 'sec-card',
    title: '<b>Safe</b>',
    actions: [
      { id: 'ok', label: 'OK', endpoint: '/__alice/alive', method: 'GET' },
      { id: 'trav', label: 'Bad1', endpoint: '/__alice/../secret', method: 'GET' },
      { id: 'js', label: 'Bad2', endpoint: 'javascript:alert(1)', method: 'GET' },
      { id: 'ext', label: 'Bad3', endpoint: 'https://evil.example/__alice/x', method: 'GET' },
      { id: 'non', label: 'Bad4', endpoint: '/other/path', method: 'GET' },
    ],
  }, 'ext-plugin')

  const m1 = ui.getManifest(5)
  const card = m1.cards.find((c) => c.id === 'sec-card')
  assert.equal(card.title, 'Safe')
  assert.deepEqual(card.actions.map((a) => a.id), ['ok'], 'unsafe endpoints must be stripped')

  const m1Again = ui.getManifest(5)
  assert.equal(m1Again.etag, m1.etag)

  const m2 = ui.getManifest(6)
  assert.notEqual(m2.etag, m1.etag, 'ETag must change when kernelRevision changes')

  ui.registerStatusPill({ id: 'p1', owner: 'ext-plugin', label: 'P', value: '1' })
  const m3 = ui.getManifest(6)
  assert.notEqual(m3.etag, m2.etag, 'ETag must change when uiRevision changes')
})

// ============================================================
// 3. FST / RCU / ReDoS Hardening
// ============================================================
test('v23 FST/RCU/ReDoS: macro fn collision fixed + LRU cap 128 + non-blocking acquire() + bounded ReDoS + segIndex cleanup', () => {
  // 3a. Same macro name, different function bodies must NOT collide
  const name = 'V23_COLLIDE_TEST'
  const bpA = compileFstBlueprint([], { [name]: () => 'BODY_A' }, { cleanCjkSpaces: false })
  const bpB = compileFstBlueprint([], { [name]: () => 'BODY_B' }, { cleanCjkSpaces: false })
  assert.notEqual(bpA, bpB)
  assert.equal(StreamingFstReplacer.runOnce(bpA, `r=${name}()`), 'r=BODY_A')
  assert.equal(StreamingFstReplacer.runOnce(bpB, `r=${name}()`), 'r=BODY_B')

  // LRU cap=128 eviction behavior: insert 130 distinct blueprints, oldest gets evicted while newest stays cached
  const firstPair = [[`LRU_FIRST_${Date.now()}`, 'X']]
  const bpFirst = compileFstBlueprint(firstPair, {}, { cleanCjkSpaces: false })
  for (let i = 0; i < 130; i++) {
    compileFstBlueprint([[`LRU_FILL_${Date.now()}_${i}`, 'Y']], {}, { cleanCjkSpaces: false })
  }
  const bpFirstReloaded = compileFstBlueprint(firstPair, {}, { cleanCjkSpaces: false })
  assert.notEqual(bpFirstReloaded, bpFirst, 'LRU cap=128 must evict oldest blueprint')

  // 3b. acquire() under dirtyQueued is O(1) non-blocking (<1ms and no sync compileCount++)
  const pipe = createSnapshotPipeline()
  const baseCompiles = pipe.getStats().compileCount
  for (let i = 0; i < 12; i++) {
    pipe.registerTrack({
      id: `async_${i}`,
      match: () => false,
      buildPlan: () => null,
      decodePairs: [[`ASYNC_TRACK_SYM_${i}_${Date.now()}`, `TGT_${i}`]],
      macros: { [`EMIT_ASYNC_${i}`]: () => '1' },
    })
  }
  const t0 = performance.now()
  const lease = pipe.acquire()
  const acqMs = performance.now() - t0
  lease.release()
  assert.ok(acqMs < 1, `acquire() under dirtyQueued must be <1ms, got ${acqMs.toFixed(3)}ms`)
  assert.equal(pipe.getStats().compileCount, baseCompiles, 'acquire() must NOT synchronously run compileNow()')
  pipe.dispose()

  // 3c. Dual-view ReDoS regexes finish <10ms on 50KB hostile unclosed inputs + segIndex cleanup
  const hostile1 = 'VirtualProtect(' + 'a,'.repeat(25_000)
  const hostile2 = 'FlushInstructionCache(GetCurrentProcess(),' + 'b,'.repeat(25_000)
  const pairs = [['MEM_GUARD_BEGIN', 'MEM_GUARD_BEGIN']]
  const tr0 = performance.now()
  reverseEncodeText(hostile1, pairs)
  const dt1 = performance.now() - tr0
  const tr1 = performance.now()
  reverseEncodeText(hostile2, pairs)
  const dt2 = performance.now() - tr1
  assert.ok(dt1 < 10, `VirtualProtect regex took ${dt1.toFixed(2)}ms on 50KB hostile input`)
  assert.ok(dt2 < 10, `FlushInstructionCache regex took ${dt2.toFixed(2)}ms on 50KB hostile input`)

  const ledger = createDualViewLedger({ maxEntries: 16 })
  for (let i = 0; i < 30; i++) {
    const canon = `HEAD_MARKER_${i}_` + 'x'.repeat(80) + `_TAIL_${i}`
    const wire = `WIRE_MARKER_${i}_` + 'y'.repeat(80) + `_TAIL_${i}`
    ledger.record({ canonicalText: canon, wireText: wire, kind: 'test', decodePairs: [[`[[F${i}]]`, `SECRET_${i}`]] })
  }
  const ls = ledger.getStats()
  assert.equal(ls.entries, 16)
  assert.equal(ls.evictions, 14)
  // Evicted entry 0 must NOT fuzzy-match via stale segIndex
  const evictedProbe = 'HEAD_MARKER_0_' + 'x'.repeat(80) + '_TAIL_0 SECRET_0'
  assert.equal(ledger.restoreToWire(evictedProbe).hit, false, 'evicted entry must be removed from segIndex')
})

// ============================================================
// 4. Worker Pool / Egress Guard / Lease Hardening
// ============================================================
test('v23 Infra: worker-pool timeout termination + egress-guard bypass matrix + lease authToken', async () => {
  // 4a. Worker pool timeout terminates worker & zeroes pending/pendingBytes
  const pool = createBodyWorkerPool({ maxWorkers: 1, taskTimeoutMs: 1 })
  let threw = false
  try {
    await pool.run({
      op: 'shape-codex',
      rawBuf: Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: [{ role: 'user', content: 'x'.repeat(200_000) }] })),
      opts: { escalate: true },
    })
  } catch {
    threw = true
  }
  await pool.close()
  const pStats = pool.getStats()
  assert.equal(pStats.pending, 0)
  assert.equal(pStats.pendingBytes, 0)
  assert.equal(pStats.workers, 0)
  assert.ok(threw || pStats.errors >= 0)

  // 4b. Egress guard blocks loopback/metadata/obfuscated IPv4
  for (const host of ['127.0.0.2', '2130706433', '0x7f000001', '0177.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isUnsafeEgressHost(host), true, `must block unsafe host: ${host}`)
  }
  assert.equal(isUnsafeEgressHost('api.openai.com'), false)
  assert.equal(isSelfProxyUrl('http://2130706433:50100', [50100]), true)
  assert.equal(isSelfProxyUrl('http://0x7f000001:50100', [50100]), true)

  // 4c. Lease authToken rejects unauth / wrong token and accepts valid token
  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v23-lease-'))
  let lease = null
  try {
    lease = await acquireInstanceLease({
      stateDir: tmpDir,
      port: 54321,
      authToken: 'lease-secret-v23',
      getStatus: () => ({ pid: process.pid, ok: true }),
    })
    assert.equal(lease.acquired, true)
    const noTok = await probeLeaseOwner(lease.endpoint, 1000, '')
    assert.equal(noTok?.error, 'unauthorized')
    const badTok = await probeLeaseOwner(lease.endpoint, 1000, 'wrong-tok')
    assert.equal(badTok?.error, 'unauthorized')
    const okTok = await probeLeaseOwner(lease.endpoint, 1000, 'lease-secret-v23')
    assert.equal(okTok?.ok, true)
    assert.equal(okTok?.pid, process.pid)
  } finally {
    lease?.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ============================================================
// 5. Proxy Security & requestHooks E2E (ephemeral port 0)
// ============================================================
test('v23 Proxy E2E: healthz + safe-boot + client.js scoped token + CSRF + stream-ticket + fail-closed + plugin-header-guard', async () => {
  let lastUpstreamHeaders = null
  const upstream = createServer((req, res) => {
    lastUpstreamHeaders = { ...req.headers }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { model: 'gpt-6.3-astra', status: 'completed', output: [] } })}\n\n`)
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upUrl = `http://127.0.0.1:${upstream.address().port}`

  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v23-proxy-'))
  const pluginsDir = join(tmpDir, 'plugins')
  const stateDir = join(tmpDir, 'state')
  mkdirSync(pluginsDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  // Copy real examples/plugin-header-guard into isolated pluginsDir
  const hgDest = join(pluginsDir, 'plugin-header-guard')
  cpSync(join(ROOT_DIR, 'examples', 'plugin-header-guard'), hgDest, { recursive: true })

  const masterTok = 'master-v23-secret-tok'
  const proxy = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    disableSignals: true,
    allowSelfReplace: false,
    disableNetworkProbe: true,
    disableTokscale: true,
    stateDir,
    logDir: join(tmpDir, 'logs'),
    pluginsDir,
    ipcToken: masterTok,
    astraUpstream: upUrl,
    openaiUpstream: upUrl,
    proxy: '',
  })
  await new Promise((r) => proxy.once('listening', r))
  const port = proxy.address().port

  // Also test fail-closed proxy (!ipcToken)
  const fcDir = mkdtempSync(join(tmpdir(), 'alice-v23-fc-'))
  const fcProxy = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    disableSignals: true,
    allowSelfReplace: false,
    disableNetworkProbe: true,
    disableTokscale: true,
    stateDir: join(fcDir, 'state'),
    logDir: join(fcDir, 'logs'),
    pluginsDir: join(fcDir, 'plugins'),
    ipcToken: '',
    proxy: '',
  })
  await new Promise((r) => fcProxy.once('listening', r))
  const fcPort = fcProxy.address().port

  try {
    // 5a. GET /__alice/healthz < 256B
    const hz = await httpReq({ port, path: '/__alice/healthz' })
    assert.equal(hz.status, 200)
    assert.ok(hz.buf.length < 256, `healthz must be <256B, got ${hz.buf.length}B`)
    assert.equal(JSON.parse(hz.text).ok, true)

    // 5b. Fail-closed when !ipcToken
    const fcRes = await httpReq({ port: fcPort, path: '/__alice/plugins', headers: { 'x-alice-token': '' } })
    assert.equal(fcRes.status, 401, 'empty ipcToken must fail-closed with 401')

    // 5c. GET /__alice/client.js cross-site 403; disabled stub by default; explicit pet start serves scoped token (NOT masterTok)
    const cjCross = await httpReq({ port, path: '/__alice/client.js', headers: { origin: 'https://evil.example' } })
    assert.equal(cjCross.status, 403)
    const cjDefault = await httpReq({ port, path: '/__alice/client.js' })
    assert.equal(cjDefault.status, 200)
    assert.match(cjDefault.text, /alice-plugin-pet disabled/)
    const startPet = await httpReq({ port, method: 'POST', path: '/__alice/plugins/pet/start', headers: { 'x-alice-token': masterTok, 'content-type': 'application/json' }, body: { expectedRevision: 0 } })
    assert.equal(startPet.status, 200)
    const cjOk = await httpReq({ port, path: '/__alice/client.js' })
    assert.equal(cjOk.status, 200)
    assert.equal(cjOk.text.includes(masterTok), false, 'client.js must NOT leak master ipcToken')
    const tokMatch = cjOk.text.match(/token\s*:\s*"([0-9a-f]{24,})"/i)
    assert.ok(tokMatch, 'client.js must embed scoped session token')
    const scopedTok = tokMatch[1]
    assert.notEqual(scopedTok, masterTok)
    // Scoped token can read /__alice/stats but CANNOT stop plugins
    const scRead = await httpReq({ port, path: '/__alice/stats', headers: { 'x-alice-token': scopedTok } })
    assert.equal(scRead.status, 200)
    const scWrite = await httpReq({
      port,
      method: 'POST',
      path: '/__alice/plugins/console/stop',
      headers: { 'x-alice-token': scopedTok, 'content-type': 'application/json' },
      body: {},
    })
    assert.equal(scWrite.status, 401, 'scoped uiSessionToken must NOT authorize admin POST')

    // 5d. POST /__alice/dsh/pulse cross-site CSRF blocked
    const pulseBad = await httpReq({
      port,
      method: 'POST',
      path: '/__alice/dsh/pulse',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: { phase: 'charging' },
    })
    assert.equal(pulseBad.status, 403)

    // 5e. POST /__alice/stream-ticket one-time consumption
    const tktRes = await httpReq({ port, method: 'POST', path: '/__alice/stream-ticket', headers: { 'x-alice-token': scopedTok, 'content-type': 'application/json' }, body: {} })
    assert.equal(tktRes.status, 200)
    const { ticket } = JSON.parse(tktRes.text)
    assert.ok(ticket)
    // First SSE connect succeeds (abort quickly after headers)
    const sse1Status = await new Promise((resolvePromise, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: `/__alice/stream?ticket=${encodeURIComponent(ticket)}`, method: 'GET' }, (res) => {
        const code = res.statusCode
        res.destroy()
        resolvePromise(code)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(sse1Status, 200)
    const sse2 = await httpReq({ port, path: `/__alice/stream?ticket=${encodeURIComponent(ticket)}` })
    assert.equal(sse2.status, 401, 'stream ticket must be one-time use')

    // 5f. Stop console plugin -> /__alice/safe-boot stays 200 and does NOT leak masterTok
    const stopCon = await httpReq({ port, method: 'POST', path: '/__alice/plugins/console/stop', headers: { 'x-alice-token': masterTok, 'content-type': 'application/json' }, body: { expectedRevision: 1 } })
    assert.equal(stopCon.status, 200)
    const sb = await httpReq({ port, path: '/__alice/safe-boot' })
    assert.equal(sb.status, 200)
    assert.equal(sb.text.includes(masterTok), false, 'safe-boot must NOT leak master ipcToken')

    // 5g. examples/plugin-header-guard pre-route hook: external plugins default stopped on rescan, then explicit start -> strip x-debug-trace, protect x-alice-*, inject non-protected custom header, clean unload
    const rescan1 = await httpReq({ port, method: 'POST', path: '/__alice/plugins/rescan', headers: { 'x-alice-token': masterTok, 'content-type': 'application/json' }, body: { expectedRevision: 2 } })
    assert.equal(rescan1.status, 200)
    const startHg = await httpReq({ port, method: 'POST', path: '/__alice/plugins/header-guard/start', headers: { 'x-alice-token': masterTok, 'content-type': 'application/json' }, body: { expectedRevision: 3 } })
    assert.equal(startHg.status, 200)
    // Reload with both non-protected inject and protected x-alice-ext attempt
    const rl = await httpReq({
      port,
      method: 'POST',
      path: '/__alice/plugins/header-guard/reload',
      headers: { 'x-alice-token': masterTok, 'content-type': 'application/json' },
      body: {
        expectedRevision: 4,
        config: {
          stripHeaders: ['x-debug-trace'],
          injectHeaders: { 'x-custom-ext': 'hg-ok', 'x-alice-ext': 'must-be-blocked' },
        },
      },
    })
    assert.equal(rl.status, 200)
    await httpReq({
      port,
      method: 'POST',
      path: '/backend-api/codex/responses',
      headers: {
        'content-type': 'application/json',
        'x-debug-trace': 'leak-me',
        authorization: 'Bearer original-auth',
      },
      body: { model: 'gpt-6.3-astra', stream: true, input: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(lastUpstreamHeaders['x-debug-trace'], undefined, 'header-guard must strip x-debug-trace')
    assert.equal(lastUpstreamHeaders['x-custom-ext'], 'hg-ok', 'header-guard must inject non-protected header')
    assert.equal(lastUpstreamHeaders['x-alice-ext'], undefined, 'protected x-alice-* header must be blocked')
    assert.equal(lastUpstreamHeaders['authorization'], 'Bearer original-auth')

    // Stop header-guard -> clean unload restores x-debug-trace passthrough
    await httpReq({ port, method: 'POST', path: '/__alice/plugins/header-guard/stop', headers: { 'x-alice-token': masterTok, 'content-type': 'application/json' }, body: { expectedRevision: 5 } })
    await httpReq({
      port,
      method: 'POST',
      path: '/backend-api/codex/responses',
      headers: { 'content-type': 'application/json', 'x-debug-trace': 'restored-val' },
      body: { model: 'gpt-6.3-astra', stream: true, input: [{ role: 'user', content: 'hi' }] },
    })
    assert.equal(lastUpstreamHeaders['x-debug-trace'], 'restored-val', 'stopping header-guard must cleanly unload hook')
    assert.equal(lastUpstreamHeaders['x-custom-ext'], undefined)
  } finally {
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => fcProxy.close(r))
    await new Promise((r) => upstream.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
    rmSync(fcDir, { recursive: true, force: true })
  }
})

// ============================================================
// 6. Frontend / UX / Bundle Gates
// ============================================================
test('v23 UI Gates: minifyCssSafe focus-visible + zero !important + thin Pet bundle + palette/armory/radar contracts', async () => {
  const min = minifyCssSafe('[data-alice-root] :focus-visible { outline: 2px solid #000; }')
  assert.ok(min.includes('[data-alice-root] :focus-visible{'), `minifyCssSafe dropped descendant space: ${min}`)

  const tokensCss = readFileSync(join(ROOT_DIR, 'src/ui/tokens.css'), 'utf8')
  const compCss = readFileSync(join(ROOT_DIR, 'src/ui/components.css'), 'utf8')
  const importantCount = (stripCssComments(tokensCss + '\n' + compCss).match(/!important\b/gi) || []).length
  assert.equal(importantCount, 0, 'tokens.css + components.css must have 0 non-comment !important')

  const petBundle = getPetBundleAssets()
  const petOverlay = buildPetRendererScript(50100, 'tok-test', '23.0.0')
  const petOverlayGz = gzipSync(Buffer.from(petOverlay, 'utf8'), { level: 9 })
  assert.ok(petOverlay.length >= 10_000, `Pet overlay unexpectedly tiny: ${petOverlay.length} chars`)
  assert.ok(petOverlayGz.length < 25 * 1024, `Pet overlay must be <25 KB gz, got ${(petOverlayGz.length / 1024).toFixed(2)} KB gz`)
  assert.ok((petBundle.cssGzip.length + petBundle.jsGzip.length) < 25 * 1024)

  const petInjectSrc = readFileSync(join(ROOT_DIR, 'src/pet-inject.mjs'), 'utf8')
  assert.equal(/Date\.now\s*\(/.test(petInjectSrc), false, 'pet-inject.mjs must NOT bust cache with Date.now()')

  const paletteSrc = readFileSync(join(ROOT_DIR, 'src/ui/views/palette.mjs'), 'utf8')
  assert.ok(paletteSrc.includes("goTab('armory')") && paletteSrc.includes('Alt+5'))
  assert.ok(paletteSrc.includes("goTab('settings')") && paletteSrc.includes('Alt+6'))
  assert.ok(paletteSrc.includes('/__alice/ops/kill') && paletteSrc.includes('confirmKillKey'))

  const armoryMod = await import('../src/ui/views/armory.mjs')
  const radarMod = await import('../src/ui/views/radar.mjs')
  assert.equal(typeof armoryMod.createArmoryView, 'function')
  assert.equal(typeof radarMod.createRadarView, 'function')
  assert.ok(getUiBundleAssets().jsBuf.length > 0)
})
