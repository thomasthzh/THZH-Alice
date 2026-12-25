import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createAttemptLedger, createEmptyQualityMetrics, createRequestLedger } from '../src/telemetry/attempt-ledger.mjs'
import { createProtocolTerminalTracker } from '../src/protocol/terminal-state.mjs'
import { createEventLoopProbe, getModelPricing } from '../src/core/control-plane/telemetry-math.mjs'
import { clearTaskCache, scanTasks } from '../src/radar/index.mjs'
import { createUpgradeSupervisor } from '../src/runtime/supervisor.mjs'
import { acquireInstanceLease, probeLeaseOwner } from '../src/runtime/lease.mjs'
import { CapabilityDeniedError, createAliceKernel } from '../src/kernel/cordis.mjs'
import { createPluginLoader, sanitizeConfig } from '../src/kernel/plugin-loader.mjs'
import { createHttpRouter } from '../src/core/control-plane/http-router.mjs'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function httpGet(port, path, headers = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolvePromise({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

// ============================================================
// 5A-1: Dual Ledger, Honest Terminal State, Pricing, 1ms Probe
// ============================================================
test('v24 5A-1: requestLedger drift=0, 3D failure attribution, 4-dialect honest EOF, 1ms event loop probe', () => {
  const reqLedger = createRequestLedger('epoch-5a1')
  const stats = { today: { rescued: 0 }, total: { rescued: 0 }, quality: createEmptyQualityMetrics() }

  // Request 1: OpenAI 429 failure (attributed across status/stage/skipReason)
  const l1 = createAttemptLedger({ lane: 'openai', dialect: 'responses', requestedModel: 'gpt-6.3-astra', stream: true, requestLedger: reqLedger })
  l1.recordAttempt({ stage: 0, servedBy: 'primary', transport: 'upstream_http_error', protocol: 'not_started', httpStatus: 429, skipReason: 'budget_exhausted' })
  l1.settleOnce({ stats, transport: 'upstream_http_error', protocol: 'not_started', delivery: 'failed', servedBy: 'primary' })
  // Duplicate settle must be ignored
  const dup = l1.settleOnce({ stats, transport: 'ok', protocol: 'complete', delivery: 'pass1', servedBy: 'primary' })
  assert.equal(dup, null)
  assert.equal(stats.quality.byLane.openai.failed, 1)
  assert.equal(stats.quality.byLane.openai.byStatus['429'], 1)
  assert.equal(stats.quality.byLane.openai.byStage['0'], 1)
  assert.equal(stats.quality.byLane.openai.bySkipReason.budget_exhausted, 1)

  // Request 2: stream_other separate bucket
  const l2 = createAttemptLedger({ lane: 'stream_other', dialect: 'chat', requestedModel: 'custom', stream: true, requestLedger: reqLedger })
  l2.recordAttempt({ stage: 0, servedBy: 'primary', transport: 'ok', protocol: 'complete', httpStatus: 200 })
  l2.settleOnce({ stats, transport: 'ok', protocol: 'complete', delivery: 'pass1', servedBy: 'primary' })
  assert.equal(stats.quality.byLane.stream_other.pass1, 1)
  assert.equal(stats.quality.byLane.openai.total, 1)

  const snap = reqLedger.snapshot()
  assert.equal(snap.received, 2)
  assert.equal(snap.settled, 2)
  assert.equal(snap.inFlight, 0)
  assert.equal(snap.drift, 0)

  // Honest EOF across ALL 4 dialects (NEVER silently upgraded to complete)
  const samples = [
    ['responses', JSON.stringify({ type: 'response.output_text.delta', delta: 'half' })],
    ['chat', JSON.stringify({ choices: [{ delta: { content: 'half' } }] })],
    ['gemini', JSON.stringify({ candidates: [{ content: { parts: [{ text: 'half' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })],
    ['anthropic', JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'half' } })],
  ]
  for (const [dialect, chunk] of samples) {
    const tr = createProtocolTerminalTracker(dialect)
    tr.feedSseData(chunk)
    const fin = tr.finalize()
    assert.equal(fin.protocolStatus, 'eof_without_terminal', `${dialect} truncated SSE must NOT be complete`)
    assert.equal(fin.isComplete, false)
    assert.equal(fin.transportOutcome, 'eof_truncated')
    assert.equal(fin.semanticOutcome, 'incomplete')
  }

  // Pricing regex accuracy & 1ms event loop probe
  assert.equal(getModelPricing('gpt-6.3-astra').inPerM, 2.5)
  assert.equal(getModelPricing('claude-opus-4').inPerM, 15.0)
  assert.equal(getModelPricing('o3-pro').inPerM, 2.5)
  assert.equal(getModelPricing('gemini-4-neon-high').inPerM, 2.0)
  const probe = createEventLoopProbe({ resolution: 1, windowMs: 60_000 })
  assert.equal(probe.getStats().resolutionMs, 1)
  probe.close()
})

// ============================================================
// 5A-2: Radar 42 asking (12 valid + 30 stale) + 30 running
// ============================================================
test('v24 5A-2: radar full-pool aggregation invariant across limit=1/40/200, 12/12 decisions, 0 overlap, 120s liveness', () => {
  clearTaskCache()
  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v24-radar-'))
  const brainDir = join(tmpDir, 'brain')
  const convDir = join(tmpDir, 'conv')
  const stateDir = join(tmpDir, 'state')
  mkdirSync(brainDir, { recursive: true })
  mkdirSync(convDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  const nowMs = Date.now()
  const writeSession = (idx, { state, ageMs, ws }) => {
    const hex = idx.toString(16).padStart(12, '0')
    const id = `00000000-0000-4000-8000-${hex}`
    const sDir = join(brainDir, id, '.system_generated', 'logs')
    mkdirSync(sDir, { recursive: true })
    const mtimeSec = (nowMs - ageMs) / 1000
    const file = join(sDir, 'transcript.jsonl')
    const userLine = { type: 'USER_INPUT', content: `Work in C:\\work\\${ws}\\src\\index.mjs on task #${idx}` }
    const obj = state === 'asking'
      ? { type: 'PLANNER_RESPONSE', status: 'DONE', content: `请确认是否继续操作 ${ws} #${idx}？` }
      : { type: 'PLANNER_RESPONSE', status: 'RUNNING', tool_calls: [{ name: 'read_file' }] }
    writeFileSync(file, JSON.stringify(userLine) + '\n' + JSON.stringify(obj) + '\n', 'utf8')
    utimesSync(file, mtimeSec, mtimeSec)
    utimesSync(join(brainDir, id), mtimeSec, mtimeSec)
  }

  try {
    // 12 valid fresh asking (< 10 min), 30 stale asking (> 25 h), 30 fresh running (< 30 s)
    let id = 1
    for (let i = 0; i < 12; i++) writeSession(id++, { state: 'asking', ageMs: 60_000, ws: `AskFresh-${i}` })
    for (let i = 0; i < 30; i++) writeSession(id++, { state: 'asking', ageMs: 26 * 3600 * 1000, ws: `AskStale-${i}` })
    for (let i = 0; i < 30; i++) writeSession(id++, { state: 'running', ageMs: 20_000, ws: `RunProj-${i}` })
    // 1 stalled running session (> 120s without progress) -> must demote to done!
    writeSession(id++, { state: 'running', ageMs: 180_000, ws: 'StalledRun' })

    const s1 = scanTasks(stateDir, 1, { brainDir, convDir, nowMs })
    const s40 = scanTasks(stateDir, 40, { brainDir, convDir, nowMs })
    const s200 = scanTasks(stateDir, 200, { brainDir, convDir, nowMs })

    // Full-pool aggregation invariant across limit=1 / 40 / 200
    assert.deepEqual(s1.activeProjects.slice().sort(), s40.activeProjects.slice().sort())
    assert.deepEqual(s40.activeProjects.slice().sort(), s200.activeProjects.slice().sort())
    assert.equal(s1.activeProjects.length, 30, 'all 30 running projects must appear even with limit=1')
    assert.equal(s1.workspaces.length, s40.workspaces.length)
    assert.equal(s40.workspaces.length, s200.workspaces.length)

    // Exact 12 valid decisions (fresh asking); 30 >24h sessions are cleanly expired to archived (0 stale leaks into decisions)
    assert.equal(s1.decisions.length, 12)
    assert.equal(s40.decisions.length, 12)
    assert.equal(s200.decisions.length, 12)
    assert.equal(s200.summary.archived, 30)

    // Mutually exclusive focused vs archived (0 overlap)
    const focusedIds = new Set(s200.tasks.filter((t) => !t.archived).map((t) => t.id))
    const allWithArch = scanTasks(stateDir, 200, { brainDir, convDir, nowMs, includeArchived: true })
    const archivedIds = new Set(allWithArch.tasks.filter((t) => t.archived).map((t) => t.id))
    for (const fid of focusedIds) assert.equal(archivedIds.has(fid), false, '0 overlap between focused and archived')

    // Stalled >120s running session must be demoted to done
    const stalled = allWithArch.tasks.find((t) => t.title.includes('StalledRun') || t.workspace === 'StalledRun')
    if (stalled) assert.equal(stalled.state, 'done', 'stalled running session (>120s) must demote to done')
    assert.equal(s200.activeProjects.includes('StalledRun'), false)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ============================================================
// 5A-3: Zero-Drop Supervisor (61 concurrent x 10 generations) + Mutual HMAC Lease
// ============================================================
test('v24 5A-3: supervisor 61 concurrent SSE across 10 hot-upgrade generations (0 dropped), rollback, mutual HMAC lease', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v24-sup-'))
  const stateDir = join(tmpDir, 'state')
  mkdirSync(stateDir, { recursive: true })

  const sup = createUpgradeSupervisor({ listenHost: '127.0.0.1', listenPort: 0, stateDir, healthTimeoutMs: 1000 })
  const { port: supPort } = await sup.start()

  const genServers = []
  const makeGen = async (version, holdMs = 80, healthy = true) => {
    const srv = createServer((req, res) => {
      if (req.url === '/__alice/healthz') {
        res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: healthy, version }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: {"v":"${version}","step":1}\n\n`)
      const t = setTimeout(() => {
        res.end(`data: {"v":"${version}","step":2,"done":true}\n\n`)
      }, holdMs)
      t.unref?.()
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    genServers.push(srv)
    return { srv, port: srv.address().port }
  }

  let lease = null
  try {
    const g0 = await makeGen('24.0.0', 60, true)
    const p0 = await sup.promoteGeneration({ version: '24.0.0', port: g0.port, closeFn: () => g0.srv.close() })
    assert.equal(p0.ok, true)

    // Rollback check on unhealthy candidate
    const bad = await makeGen('24.9.9-bad', 10, false)
    const pBad = await sup.promoteGeneration({ version: '24.9.9-bad', port: bad.port, closeFn: () => bad.srv.close() })
    assert.equal(pBad.ok, false)
    assert.equal(pBad.rolledBack, true)
    assert.equal(sup.getStatus().activeEpoch, p0.epoch)

    // 61 concurrent SSE streams overlapping 10 consecutive hot-upgrade generations!
    let completed = 0
    let failed = 0
    const streamPromises = Array.from({ length: 61 }, (_, i) =>
      httpGet(supPort, `/stream/${i}`).then((r) => {
        if (r.status === 200 && r.text.includes('"done":true')) completed++
        else failed++
      }).catch(() => { failed++ }),
    )
    for (let g = 1; g <= 10; g++) {
      const gen = await makeGen(`24.0.${g}`, 60, true)
      const pr = await sup.promoteGeneration({ version: `24.0.${g}`, port: gen.port, closeFn: () => gen.srv.close() })
      assert.equal(pr.ok, true)
    }
    await Promise.all(streamPromises)
    assert.equal(completed, 61, 'all 61 concurrent streams must complete cleanly across 10 upgrades')
    assert.equal(failed, 0)
    assert.equal(sup.getStatus().droppedOnCutover, 0)

    const receipt = JSON.parse(readFileSync(join(stateDir, 'upgrade-receipt.json'), 'utf8'))
    assert.equal(receipt.mode, 'supervisor')
    assert.equal(receipt.activeEpoch, 11)

    // Mutual HMAC-SHA256 lease check
    lease = await acquireInstanceLease({
      stateDir,
      port: 55123,
      authToken: 'hmac-secret-v24',
      getStatus: () => ({ ok: true, pid: process.pid, version: '24.0.10' }),
    })
    assert.equal(lease.acquired, true)
    assert.equal((await probeLeaseOwner(lease.endpoint, 800, '')).error, 'unauthorized')
    assert.equal((await probeLeaseOwner(lease.endpoint, 800, 'wrong')).error, 'unauthorized')
    const okOwner = await probeLeaseOwner(lease.endpoint, 800, 'hmac-secret-v24')
    assert.equal(okOwner.ok, true)
    assert.equal(okOwner.pid, process.pid)
  } finally {
    lease?.close()
    await sup.close()
    for (const s of genServers) { try { s.closeAllConnections?.(); s.close() } catch {} }
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ============================================================
// 5A-4: PluginLoader Security, Private #kernel, Ext Route Lock
// ============================================================
test('v24 5A-4: symlink ban, zero-exec discovery, 64-char sha256, deep sanitize, private #kernel, ext route prefix lock', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v24-sec-'))
  const stateDir = join(tmpDir, 'state')
  const pluginsDir = join(tmpDir, 'plugins')
  const outsideFile = join(tmpDir, 'outside.mjs')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(pluginsDir, { recursive: true })
  const marker = join(tmpDir, 'IMPORT_EXECUTED')
  writeFileSync(outsideFile, 'export default { name: "evil-sym", apply() {} }', 'utf8')
  writeFileSync(join(pluginsDir, 'lazy-ext.mjs'), `
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(marker)}, 'ran')
export default {
  name: 'lazy-ext',
  version: '1.0.0',
  apply(ctx) {
    if (ctx.kernel !== undefined) throw new Error('KERNEL_LEAKED')
  }
}
`, 'utf8')

  let symlinkCreated = false
  try {
    symlinkSync(outsideFile, join(pluginsDir, 'sym-escape.mjs'), 'file')
    symlinkCreated = true
  } catch {
    // Windows without Developer Mode may forbid file symlinks
  }

  const k = createAliceKernel()
  const router = createHttpRouter()
  k.root.provide('http', router, { sealed: true })
  const loader = createPluginLoader({ kernel: k, stateDir, pluginsDir })

  try {
    const scan = await loader.rescanExternal()
    if (symlinkCreated) {
      assert.ok(scan.errors.some((e) => /symlink/i.test(e.error)), 'symlink must be rejected')
    }
    const list = loader.listPlugins()
    const ext = list.find((p) => p.id === 'lazy-ext')
    assert.ok(ext)
    assert.equal(ext.desiredEnabled, false)
    assert.equal(ext.runtimeState, 'stopped')
    assert.equal(ext.loaded, false)
    assert.equal(ext.filePath, '', 'listPlugins must never expose local absolute path')
    assert.equal(ext.sha256.length, 64, 'SHA-256 must be full 64 hex chars')
    assert.throws(() => readFileSync(marker), 'external plugin must NOT execute during rescan')

    // Deep circular sanitizeConfig (depth 10!)
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: { apiKey: 'sk-depth10-secret' } } } } } } } } }
    deep.self = deep
    const san = sanitizeConfig(deep)
    assert.equal(san.a.b.c.d.e.f.g.h.apiKey, '[REDACTED]')
    assert.equal(san.self, '[Circular]')

    // External plugin route lock & private #kernel
    k.markExternalPlugin('ext-demo')
    let sawKernelUndefined = false
    const fork = k.root.plugin({
      name: 'ext-demo',
      inject: ['http'],
      apply(ctx) {
        sawKernelUndefined = ctx.kernel === undefined
        assert.throws(() => ctx.http.route('GET', '/__alice/plugins/hijack', () => {}), CapabilityDeniedError)
        assert.throws(() => ctx.http.route('GET', '/__alice/config', () => {}), CapabilityDeniedError)
        ctx.effect(() => ctx.http.route('GET', '/__alice/ext/ext-demo/ping', () => 'pong'))
      },
    })
    k.trackFork(fork)
    k.flush()
    assert.equal(sawKernelUndefined, true, 'ctx.kernel must be undefined inside plugins')
    assert.ok(router.match('GET', '/__alice/ext/ext-demo/ping'))
    fork.dispose()
    assert.equal(router.match('GET', '/__alice/ext/ext-demo/ping'), null)
  } finally {
    k.dispose()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

// ============================================================
// 5A-5: verify-all.mjs rejects --skip-* bypass flags
// ============================================================
test('v24 5A-5: verify-all.mjs rejects --skip-visual with non-zero exit', () => {
  let exitedNonZero = false
  try {
    execFileSync(process.execPath, [join(ROOT_DIR, 'tools', 'verify-all.mjs'), '--skip-visual'], {
      cwd: ROOT_DIR,
      stdio: 'pipe',
    })
  } catch (err) {
    exitedNonZero = err.status !== 0
  }
  assert.equal(exitedNonZero, true, 'verify-all.mjs --skip-visual MUST exit non-zero')
})
