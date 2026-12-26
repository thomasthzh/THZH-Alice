import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createServer, request as httpRequest } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALICE_VERSION, startAliceProxy } from '../src/proxy.mjs'
import { createUpgradeSupervisor, stripHopByHopHeaders } from '../src/runtime/supervisor.mjs'
import { acquireInstanceLease, buildLeaseEndpoint, probeLeaseOwner } from '../src/runtime/lease.mjs'
import { checkLegacyIdleAndCutover } from '../tools/cutover-legacy.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolve({ status: res.statusCode, buf, text: buf.toString('utf8'), headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

function wsUpgradeRoundtrip(port, path, payload) {
  return new Promise((resolve, reject) => {
    const key = Buffer.from('alice-v24-ws-key').toString('base64')
    const sock = net.connect(port, '127.0.0.1')
    let buf = ''
    let upgraded = false
    sock.on('connect', () => {
      sock.write(
        `GET ${path} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`,
      )
    })
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      if (!upgraded && buf.includes('\r\n\r\n')) {
        if (!buf.startsWith('HTTP/1.1 101')) {
          sock.destroy()
          return reject(new Error(`bad-upgrade:${buf.slice(0, 60)}`))
        }
        upgraded = true
        sock.write(payload)
      } else if (upgraded && buf.includes(`ECHO:${payload}`)) {
        sock.end()
        resolve({ ok: true, echoed: buf.slice(buf.indexOf('\r\n\r\n') + 4) })
      }
    })
    sock.on('error', reject)
    sock.setTimeout(5000, () => { sock.destroy(); reject(new Error('ws-timeout')) })
  })
}

function slowChunkedUpload(port, path, chunks, delayMs = 20) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'transfer-encoding': 'chunked', 'content-type': 'text/plain' },
    }, (res) => {
      const out = []
      res.on('data', (c) => out.push(c))
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(out).toString('utf8') }))
    })
    req.on('error', reject)
    ;(async () => {
      for (const ch of chunks) {
        req.write(ch)
        await new Promise((r) => setTimeout(r, delayMs))
      }
      req.end()
    })()
  })
}

test('S5-1: single-source version 24.0.0 & /__alice/healthz identity contract (<256B)', async () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const tauri = JSON.parse(readFileSync(join(ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'))
  const cargo = readFileSync(join(ROOT, 'desktop', 'src-tauri', 'Cargo.toml'), 'utf8')

  assert.equal(ALICE_VERSION, '24.0.0')
  assert.equal(pkg.version, '24.0.0')
  assert.equal(tauri.version, '24.0.0')
  assert.match(cargo, /^version\s*=\s*"24\.0\.0"/m)
  assert.equal(/光之剑|武装舱|穿甲|v21\.0|v23\.1/.test(pkg.description), false)
  assert.equal(/光之剑|武装舱|穿甲|v21\.0|v23\.1/.test(cargo), false)

  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-s5-hz-'))
  const srv = startAliceProxy({
    port: 0,
    allowSelfReplace: false,
    disableSignals: true,
    disableLocalModelProbe: true,
    disableMihomoProbe: true,
    stateDir: join(tmpDir, 'state'),
    logDir: join(tmpDir, 'logs'),
    pluginsDir: join(tmpDir, 'plugins'),
    configPath: join(tmpDir, 'config.json'),
  })
  await new Promise((r) => srv.once('listening', r))
  const port = srv.address().port
  try {
    const hz = await httpGet(port, '/__alice/healthz')
    assert.equal(hz.status, 200)
    assert.ok(hz.buf.length < 256, `healthz must be <256B, got ${hz.buf.length}B`)
    const json = JSON.parse(hz.text)
    assert.equal(json.ok, true)
    assert.equal(json.service, 'thzh-alice')
    assert.equal(json.version, '24.0.0')
    assert.equal(typeof json.commitSha, 'string')
    assert.match(json.bundleSha256, /^[0-9a-f]{64}$/)
  } finally {
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('S5-2: supervisor 61 concurrent streams (30 SSE + 30 WS + 1 slow upload) across 10 upgrades + rollbackTo + graceful close', async () => {
  const cleaned = stripHopByHopHeaders({ host: 'x', connection: 'keep-alive, x-custom', 'x-custom': '1', 'x-keep': '2' }, false)
  assert.equal(cleaned.connection, undefined)
  assert.equal(cleaned['x-custom'], undefined)
  assert.equal(cleaned['x-keep'], '2')

  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-s5-sup-'))
  const stateDir = join(tmpDir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const sup = createUpgradeSupervisor({
    listenHost: '127.0.0.1',
    listenPort: 0,
    stateDir,
    healthTimeoutMs: 1000,
    warmStandbyMs: 15_000,
    commitSha: 'a'.repeat(40),
    bundleSha256: 'b'.repeat(64),
  })
  const { port: supPort } = await sup.start()

  const genServers = []
  const makeGen = async (version, holdMs = 120) => {
    const srv = createServer((req, res) => {
      if (req.url === '/__alice/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, service: 'thzh-alice', version, commitSha: 'a'.repeat(40), bundleSha256: 'b'.repeat(64) }))
        return
      }
      if (req.url === '/upload') {
        const parts = []
        req.on('data', (c) => parts.push(c))
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end(`UP:${Buffer.concat(parts).toString('utf8')}`)
        })
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: {"v":"${version}","step":1}\n\n`)
      const t = setTimeout(() => {
        res.end(`data: {"v":"${version}","step":2,"done":true}\n\n`)
      }, holdMs)
      t.unref?.()
    })
    srv.on('upgrade', (req, sock) => {
      const wsKey = String(req.headers['sec-websocket-key'] || '')
      const accept = createHash('sha1').update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      sock.on('data', (chunk) => {
        const t = setTimeout(() => {
          try { sock.write(`ECHO:${chunk.toString('utf8')}`) } catch {}
        }, holdMs)
        t.unref?.()
      })
      sock.once('end', () => { try { sock.end() } catch {} })
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    genServers.push(srv)
    return { srv, port: srv.address().port }
  }

  try {
    const g0 = await makeGen('24.0.0', 120)
    const p0 = await sup.promoteGeneration({ version: '24.0.0', port: g0.port, closeFn: () => g0.srv.close() })
    assert.equal(p0.ok, true)

    // 30 SSE + 30 WS + 1 slow chunked upload = 61 concurrent long-lived streams
    const sseJobs = Array.from({ length: 30 }, (_, i) =>
      httpGet(supPort, `/sse/${i}`).then((r) => r.status === 200 && r.text.includes('"done":true')),
    )
    const wsJobs = Array.from({ length: 30 }, (_, i) =>
      wsUpgradeRoundtrip(supPort, `/ws/${i}`, `PING-${i}`).then((r) => r.ok && r.echoed.includes(`ECHO:PING-${i}`)),
    )
    const uploadJob = slowChunkedUpload(supPort, '/upload', ['A', 'B', 'C', 'D', 'E', 'F'], 25)
      .then((r) => r.status === 200 && r.text === 'UP:ABCDEF')

    for (let g = 1; g <= 10; g++) {
      const gen = await makeGen(`24.0.${g}`, 80)
      const pr = await sup.promoteGeneration({ version: `24.0.${g}`, port: gen.port, closeFn: () => gen.srv.close() })
      assert.equal(pr.ok, true)
    }

    const results = await Promise.all([...sseJobs, ...wsJobs, uploadJob])
    assert.equal(results.every(Boolean), true, `some streams failed: ${results.filter((x) => !x).length}`)
    assert.equal(sup.getStatus().droppedOnCutover, 0)

    // Atomic rollbackTo warm standby generation (epoch 10)
    const rb = await sup.rollbackTo(10)
    assert.equal(rb.ok, true)
    assert.equal(sup.getStatus().activeEpoch, 10)

    const receipt = JSON.parse(readFileSync(join(stateDir, 'upgrade-receipt.json'), 'utf8'))
    assert.equal(receipt.schemaVersion, '2.0.0')
    assert.equal(receipt.commitSha, 'a'.repeat(40))
    assert.equal(receipt.bundleSha256, 'b'.repeat(64))

    // Graceful close must wait for in-flight stream instead of killing it
    const lateStream = httpGet(supPort, '/sse/late')
    await new Promise((r) => setTimeout(r, 15))
    const closePromise = sup.close({ force: false })
    const lateRes = await lateStream
    await closePromise
    assert.equal(lateRes.status, 200)
    assert.ok(lateRes.text.includes('"done":true'))
  } finally {
    await sup.close({ force: true })
    for (const s of genServers) { try { s.closeAllConnections?.(); s.close() } catch {} }
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('S5-3: lease scope separation & fail-closed rejection when token missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-s5-lease-'))
  try {
    assert.notEqual(buildLeaseEndpoint(dir, 51234, 'sup'), buildLeaseEndpoint(dir, 51234, 'gen-1'))
    assert.notEqual(buildLeaseEndpoint(dir, 51234), buildLeaseEndpoint(dir, 51234, 'sup'))

    const lease = await acquireInstanceLease({
      stateDir: dir,
      port: 51234,
      scope: 'failclosed',
      getStatus: () => ({ ok: true, pid: process.pid }),
    })
    assert.equal(lease.acquired, true)
    try {
      const probe = await probeLeaseOwner(lease.endpoint, 600, '')
      assert.equal(probe.error, 'unauthorized')
    } finally {
      lease.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S5-4: cutover-legacy refuses busy/unknown 100% and migrates cleanly when active===0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-s5-cutover-'))
  const startMockLegacy = async (payload, token = 'leg-tok') => {
    const srv = createServer((req, res) => {
      if (req.url === '/__alice/healthz' || req.url === '/__alice/alive') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
        return
      }
      if (req.url === '/__alice/shutdown' && req.method === 'POST') {
        if (req.headers['x-alice-token'] !== token) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        setTimeout(() => { try { srv.closeAllConnections?.(); srv.close() } catch {} }, 10)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    return { srv, port: srv.address().port }
  }

  const servers = []
  try {
    // Busy (active: 14)
    const busy = await startMockLegacy({ ok: true, service: 'thzh-alice', version: '22.1.0', pid: 4320, active: 14 })
    servers.push(busy.srv)
    const rBusy = await checkLegacyIdleAndCutover({ legacyPort: busy.port, legacyToken: 'leg-tok', stateDir: dir })
    assert.equal(rBusy.ok, false)
    assert.equal(rBusy.aborted, true)
    assert.equal(rBusy.active, 14)

    // Unknown (missing active)
    const unk = await startMockLegacy({ ok: true, name: '爱丽丝', version: '22.1.0', pid: 4321 })
    servers.push(unk.srv)
    const rUnk = await checkLegacyIdleAndCutover({ legacyPort: unk.port, legacyToken: 'leg-tok', stateDir: dir })
    assert.equal(rUnk.ok, false)
    assert.equal(rUnk.aborted, true)
    assert.equal(rUnk.active, null)

    // Explicit null
    const nul = await startMockLegacy({ ok: true, service: 'thzh-alice', version: '22.1.0', pid: 4322, active: null })
    servers.push(nul.srv)
    const rNul = await checkLegacyIdleAndCutover({ legacyPort: nul.port, legacyToken: 'leg-tok', stateDir: dir })
    assert.equal(rNul.ok, false)
    assert.equal(rNul.aborted, true)

    // Idle (active: 0) -> clean cutover & receipt with cutoverGapMs
    const idle = await startMockLegacy({ ok: true, service: 'thzh-alice', version: '22.1.0', pid: 4323, active: 0 })
    servers.push(idle.srv)
    const rIdle = await checkLegacyIdleAndCutover({
      legacyPort: idle.port,
      legacyToken: 'leg-tok',
      stateDir: dir,
      startNewSupervisor: async (port) => {
        const nextSrv = createServer((req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, service: 'thzh-alice', version: '24.0.0', commitSha: 'c'.repeat(40), bundleSha256: 'd'.repeat(64) }))
        })
        await new Promise((r) => nextSrv.listen(port, '127.0.0.1', r))
        servers.push(nextSrv)
      },
    })
    assert.equal(rIdle.ok, true)
    assert.equal(typeof rIdle.cutoverGapMs, 'number')
    assert.ok(rIdle.cutoverGapMs >= 0)
    const receipt = JSON.parse(readFileSync(join(dir, 'upgrade-receipt.json'), 'utf8'))
    assert.equal(receipt.schemaVersion, '2.0.0')
    assert.equal(receipt.mode, 'legacy_cutover_complete')
    assert.equal(receipt.version, '24.0.0')
  } finally {
    for (const s of servers) { try { s.closeAllConnections?.(); s.close() } catch {} }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S5-5: lib.rs static safety gates (zero dead_code, real JobObject assign/disarm, supervisor launch, clean labels)', () => {
  const libRs = readFileSync(join(ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8')
  assert.equal(/#\[allow\(dead_code\)\]/.test(libRs), false, 'lib.rs must have 0 #[allow(dead_code)]')
  assert.equal(libRs.includes('job.assign_pid('), true, 'lib.rs must call job.assign_pid(')
  assert.equal(libRs.includes('disarm_kill_on_close()'), true, 'lib.rs must call disarm_kill_on_close()')
  assert.equal(libRs.includes('"--supervisor"'), true, 'lib.rs must launch via --supervisor')
  assert.equal(/武装舱|光之剑|全员接管|全链路常开击穿/.test(libRs), false, 'lib.rs tray labels must be jargon-free')
})
