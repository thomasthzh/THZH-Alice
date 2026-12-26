/**
 * Phase 5D S2 — 写权权威 (CAS 428/400/409)、100 并发原子仲裁、决策凭据 42->12、零 PII 路径脱敏
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRevisionStore } from '../src/state-store.mjs'
import { buildDecisionTokens, createDecisionTracker, scanTasks } from '../src/tasks.mjs'
import { startAliceProxy } from '../src/proxy.mjs'

function httpReq(port, method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const ch = []
      res.on('data', (c) => ch.push(c))
      res.on('end', () => {
        const text = Buffer.concat(ch).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

test('S2-1: revisionStore 428/400/409, 100 concurrent writes (1 win / 99 conflict), idempotency replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-s2-cas-'))
  try {
    const store = createRevisionStore(dir)
    assert.equal(store.getRevision('config'), 0)

    const missing = await store.commit('config', undefined, () => 'bad')
    assert.equal(missing.ok, false)
    assert.equal(missing.status, 428)

    const invalid = await store.commit('config', -1, () => 'bad')
    assert.equal(invalid.ok, false)
    assert.equal(invalid.status, 400)

    const nonInt = await store.commit('config', '1.5', () => 'bad')
    assert.equal(nonInt.ok, false)
    assert.equal(nonInt.status, 400)

    // 100 concurrent writes at expectedRevision=0 -> strictly 1 win + 99 conflict + 1 side effect
    let effects = 0
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => store.commit('config', 0, async () => {
        effects++
        return { winner: i }
      })),
    )
    const wins = results.filter((r) => r.ok && r.status === 200)
    const conflicts = results.filter((r) => !r.ok && r.status === 409)
    assert.equal(wins.length, 1)
    assert.equal(conflicts.length, 99)
    assert.equal(effects, 1)
    assert.equal(store.getRevision('config'), 1)

    // Idempotency replay does NOT repeat side effect
    let idemEffects = 0
    const r1 = await store.commit('market', 0, () => { idemEffects++; return { ok: true, id: 'p1' } }, { idempotencyKey: 'k-123' })
    const r2 = await store.commit('market', 0, () => { idemEffects++; return { ok: true, id: 'p1' } }, { idempotencyKey: 'k-123' })
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(r2.replayed, true)
    assert.equal(idemEffects, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S2-2: decisions 42 asking (12 valid + 30 stale >24h) + 30 running -> exactly 12 decisions + 409 lock', () => {
  const now = Date.now()
  const tasks = []
  for (let i = 0; i < 12; i++) {
    tasks.push({ id: `valid-${i}`, state: 'asking', staleAsking: false, mtime: now - 60_000, attentionQuestion: `确认部署服务 #${i}？`, leaseGeneration: 2, title: `T${i}` })
  }
  for (let i = 0; i < 30; i++) {
    tasks.push({ id: `stale-${i}`, state: 'asking', staleAsking: true, mtime: now - 48 * 3600_000, attentionQuestion: `旧问句 #${i}？`, leaseGeneration: 1, title: `S${i}` })
  }
  for (let i = 0; i < 30; i++) {
    tasks.push({ id: `run-${i}`, state: 'running', staleAsking: false, mtime: now - 5_000, title: `R${i}` })
  }
  const tokens = buildDecisionTokens(tasks, { nowMs: now, revision: 7 })
  assert.equal(tokens.length, 12)
  assert.equal(tokens[0].expectedRevision, 7)
  assert.equal(tokens[0].generation, 2)
  assert.equal(tokens[0].status, 'pending')

  const tracker = createDecisionTracker()
  tracker.registerSnapshot(tokens)
  // Generation mismatch -> 409
  const badGen = tracker.resolve({ decisionId: tokens[0].decisionId, generation: 1, action: 'approve' })
  assert.equal(badGen.status, 409)
  // First valid resolve -> 200
  const ok1 = tracker.resolve({ decisionId: tokens[0].decisionId, generation: 2, action: 'approve' })
  assert.equal(ok1.status, 200)
  // Second resolve -> 409 already resolved
  const dup = tracker.resolve({ decisionId: tokens[0].decisionId, generation: 2, action: 'reject' })
  assert.equal(dup.status, 409)
})

test('S2-3: live isolated proxy enforces 428/409 CAS, sanitized PII responses, and ops PID startTime guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-s2-http-'))
  const dataDir = join(dir, 'data')
  const stateDir = join(dir, 'state')
  const logDir = join(dir, 'logs')
  const pluginsDir = join(dir, 'plugins')
  const cfgPath = join(dir, 'config.json')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  mkdirSync(pluginsDir, { recursive: true })
  writeFileSync(cfgPath, JSON.stringify({ port: 0, upstreamBase: 'http://127.0.0.1:9', astraCompatPort: 0 }), 'utf8')
  const tok = 'tok-s2-cas-isolated-test'
  const srv = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    configPath: cfgPath,
    dataDir,
    stateDir,
    logDir,
    pluginsDir,
    ipcToken: tok,
    proxy: '',
    disableSignals: true,
    allowSelfReplace: false,
    disableNetworkProbe: true,
    disableTokscale: true,
    disableLocalModelProbe: true,
    brainDir: join(dir, 'brain'),
    codexSessionsDir: '',
    minimaxSessionsDir: '',
    dshSessionsDir: '',
  })
  await new Promise((r) => srv.once('listening', r))
  try {
    const port = srv.address().port
    const auth = { 'x-alice-token': tok }

    // 1. /plugins & /vibe-projects & /tasks contain zero absolute local path PII
    for (const p of ['/__alice/plugins', '/__alice/vibe-projects', '/__alice/tasks']) {
      const r = await httpReq(port, 'GET', p, null, auth)
      assert.equal(r.status, 200, p)
      assert.equal(/[A-Za-z]:\\\\?Users\\\\?/i.test(r.text), false, `PII leak on ${p}`)
    }
    const plug = await httpReq(port, 'GET', '/__alice/plugins', null, auth)
    assert.equal(plug.json.extDir, '~/plugins')

    // 2. Missing expectedRevision -> 428; stale -> 409; correct -> 200
    const noRev = await httpReq(port, 'POST', '/__alice/settings', { petAnimate: false }, auth)
    assert.equal(noRev.status, 428)
    const okRev = await httpReq(port, 'POST', '/__alice/settings', { petAnimate: false, expectedRevision: 0 }, auth)
    assert.equal(okRev.status, 200)
    assert.equal(okRev.json.revision, 1)
    const staleRev = await httpReq(port, 'POST', '/__alice/settings', { petAnimate: true, expectedRevision: 0 }, auth)
    assert.equal(staleRev.status, 409)

    // 3. ops/kill unknown PID -> 404 (never silently kills)
    const killUnknown = await httpReq(port, 'POST', '/__alice/ops/kill', { pid: 999999 }, auth)
    assert.equal(killUnknown.status, 404)
    assert.equal(killUnknown.json.error, 'unknown-pid-not-in-snapshot')

    // 4. Concurrent decision resolve -> 1 win / 1 conflict
    const [d1, d2] = await Promise.all([
      httpReq(port, 'POST', '/__alice/decisions/dec_test_1/resolve', { generation: 1, action: 'approve', expectedRevision: 0 }, auth),
      httpReq(port, 'POST', '/__alice/decisions/dec_test_1/resolve', { generation: 1, action: 'reject', expectedRevision: 0 }, auth),
    ])
    const statuses = [d1.status, d2.status].sort()
    assert.deepEqual(statuses, [200, 409])
  } finally {
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})
