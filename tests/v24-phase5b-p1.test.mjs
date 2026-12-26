/**
 * THZH：上吧爱丽丝！v24.0 — Phase 5B P1 速度与隔离综合隔离验收测试
 *
 * 严格红线：绝不触碰生产 :50100，全部在临时目录 + port: 0 或纯内存 Mock 下执行！
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { StringDecoder } from 'node:string_decoder'
import { createTunnelPool } from '../src/proxy-tunnel-pool.mjs'
import { createBodyWorkerPool } from '../src/transport/worker-pool.mjs'
import {
  _resetTrimPlannerCachesForTest,
  computePrefixAnchor,
  createTrimBenefitTracker,
  isAtomicToolPair,
  planAndApplyTrim,
  stripVolatileSystemHeaders,
} from '../src/core/trim-planner.mjs'
import { compileFstBlueprint, StreamingFstReplacer } from '../src/streaming-fst.mjs'
import { createClashMihomoPlugin } from '../src/plugins/clash-mihomo/index.mjs'
import {
  createPinnedLookup,
  isPrivateOrReservedIp,
  resolveAndPinEgressHost,
} from '../src/net/egress-guard.mjs'
import { createAuthManager } from '../src/core/control-plane/security-guard.mjs'

test('5B-1a: TunnelPool 指标拆分 + 8槽 TLS 票据 + 握手前断开快速失败 + Epoch 租约隔离', async () => {
  // 1. Pre-handshake close fails fast (< 500ms, never hangs 15s)
  const dropProxy = createServer()
  dropProxy.on('connect', (_req, socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    setTimeout(() => socket.destroy(), 15)
  })
  await new Promise((r) => dropProxy.listen(0, '127.0.0.1', r))
  const dropPort = dropProxy.address().port
  const pool = createTunnelPool({ maxTicketsPerHost: 8 })
  try {
    const t0 = Date.now()
    await assert.rejects(
      () => pool.connectViaProxy(`http://127.0.0.1:${dropPort}`, 'example.invalid', 443, 5000),
      /closed-before-handshake|ECONNRESET|socket hang up|disconnected/i,
    )
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1500, `expected fast fail (<1500ms), got ${elapsed}ms`)
    const st = pool.getStats()
    assert.equal(st.idleHits, 0)
    assert.equal(st.physicalDials, 0)
    assert.ok(st.errors >= 1)
  } finally {
    pool.clear()
    await new Promise((r) => dropProxy.close(r))
  }

  // 2. WeakMap lease + bumpEpoch invalidates stale in-flight socket on release
  const proxyUrl = 'http://127.0.0.1:17891'
  const fakeSock = {
    destroyed: false,
    writable: true,
    readable: true,
    once() {},
    off() {},
    destroy() { this.destroyed = true },
  }
  assert.equal(pool.releaseSocket(proxyUrl, 'api.openai.com', 443, fakeSock), true)
  const leased = await pool.connectViaProxy(proxyUrl, 'api.openai.com', 443, 500)
  assert.equal(leased, fakeSock)
  const stAfterHit = pool.getStats()
  assert.equal(stAfterHit.idleHits, 1)
  assert.equal(stAfterHit.physicalDials, 0) // Idle hit must NOT pollute physicalDials

  // Route switches while socket is checked out -> bumpEpoch
  pool.bumpEpoch(proxyUrl)
  assert.equal(pool.releaseSocket(proxyUrl, 'api.openai.com', 443, leased), false)
  assert.equal(fakeSock.destroyed, true)
  assert.equal(pool.getStats().staleEpochDestroyed, 1)
})

test('5B-1b: Zero-Copy WorkerPool 并发上限、64MiB 零拷贝转移、背压拒绝与单任务超时隔离', async () => {
  const pool = createBodyWorkerPool({ maxWorkers: 2, maxInFlightBytes: 80 * 1024 * 1024, taskTimeoutMs: 4000 })
  try {
    // Allocate a standalone 2 MiB ArrayBuffer-backed Buffer (byteOffset === 0, byteLength === buffer.byteLength)
    const head = Buffer.from('{"model":"gpt-6.3-astra","input":[{"role":"user","content":"')
    const tail = Buffer.from('"}]}')
    const ab = new ArrayBuffer(2 * 1024 * 1024)
    const big = Buffer.from(ab)
    big.fill(0x41)
    head.copy(big, 0)
    tail.copy(big, big.length - tail.length)

    const patched = await pool.patchLargeCodex(big, {
      astraFrame: 'local frame',
      escalateLevel: 0,
    })
    assert.ok(Buffer.isBuffer(patched.buffer))
    assert.equal(patched.insMode, 'inserted')
    const st = pool.getStats()
    assert.ok(st.zeroCopyTransfers >= 1, `expected zeroCopyTransfers>=1, got ${JSON.stringify(st)}`)
    assert.ok(st.maxWorkers <= 4)

    // Backpressure rejection when payload exceeds maxInFlightBytes
    const tooBig = Buffer.from(new ArrayBuffer(90 * 1024 * 1024))
    await assert.rejects(() => pool.patchLargeCodex(tooBig, {}), /worker-queue-full/)
  } finally {
    await pool.close()
  }

  // Timeout isolation: hung worker killed without blocking sibling recovery
  const wkDir = mkdtempSync(join(tmpdir(), 'thzh-v24-wktmo-'))
  const wkFile = join(wkDir, 'fake-worker.mjs')
  writeFileSync(wkFile, `
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', (m) => {
      if (m.cacheKeySuffix === 'hang') return;
      const ab = new ArrayBuffer(2);
      parentPort.postMessage({ id: m.id, ok: true, outBytes: ab, byteOffset: 0, byteLength: 2, model: 'ok' }, [ab]);
    });
  `, 'utf8')
  const hangPool = createBodyWorkerPool({
    maxWorkers: 2,
    taskTimeoutMs: 120,
    workerTargetOverride: { scriptPath: wkFile, workerData: null },
  })
  try {
    await assert.rejects(() => hangPool.patchLargeCodex(Buffer.from(new ArrayBuffer(64)), { cacheKeySuffix: 'hang' }), /worker-timeout/)
    assert.ok(hangPool.getStats().timeouts >= 1)
    const okRes = await hangPool.patchLargeCodex(Buffer.from(new ArrayBuffer(64)), { cacheKeySuffix: 'fast' })
    assert.equal(okRes.model, 'ok')
  } finally {
    await hangPool.close()
    rmSync(wkDir, { recursive: true, force: true })
  }
})

test('5B-2a: 前缀锚定 90%/72% 滞回瘦身 + 幂等性 + 原子工具对保护 + DualView 保护', () => {
  _resetTrimPlannerCachesForTest()
  const sys1 = 'You are Alice.\nTimestamp: 2026-12-25T10:00:00Z\nrequest_id: aaa-111\nCore contract.'
  const sys2 = 'You are Alice.\nTimestamp: 2026-12-25T12:34:56Z\nrequest_id: bbb-222\nCore contract.'
  assert.equal(stripVolatileSystemHeaders(sys1), stripVolatileSystemHeaders(sys2))

  const head = [
    { role: 'user', parts: [{ text: 'head-anchor' }] },
    { role: 'model', parts: [{ text: 'head-ok' }] },
  ]
  const a1 = computePrefixAnchor(sys1, head, 2)
  const a2 = computePrefixAnchor(sys2, head, 2)
  assert.equal(a1, a2)

  // Below 90% trigger -> zero trimming
  const smallTurns = [
    ...head,
    { role: 'user', parts: [{ text: 'x'.repeat(20_000) }] },
    ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 === 0 ? 'model' : 'user', parts: [{ text: `t${i}` }] })),
  ]
  const rSmall = planAndApplyTrim(smallTurns, { maxTotalBytes: 30_000, systemText: sys1 })
  assert.equal(rSmall.triggered, false)
  assert.equal(rSmall.trimmedCount, 0)

  // Atomic tool pair detection
  assert.equal(
    isAtomicToolPair(
      { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read' } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'read', response: { ok: true } } }] },
    ),
    true,
  )

  // DualView protected turn must survive Stage 1 & Stage 2 eviction
  const protectedTurns = [
    ...head,
    { role: 'user', parts: [{ text: 'DUALVIEW_PIN_TOKEN ' + 'M'.repeat(25_000) }] },
    { role: 'model', parts: [{ text: 'D'.repeat(25_000) }] },
    ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 === 0 ? 'model' : 'user', parts: [{ text: `tail-${i}` }] })),
  ]
  const fakeLedger = {
    getProtectedKeys: () => ['DUALVIEW_PIN_TOKEN'],
  }
  const tracker = createTrimBenefitTracker()
  const r1 = planAndApplyTrim(protectedTurns, { maxTotalBytes: 30_000, systemText: sys1, dualViewLedger: fakeLedger })
  tracker.recordTrim(r1)
  tracker.recordUsage({ input_tokens: 1000, input_tokens_details: { cached_tokens: 800 } })
  assert.equal(r1.triggered, true)
  assert.ok(r1.savedBytes > 15_000)
  assert.ok(protectedTurns.some((t) => (t.parts?.[0]?.text || '').includes('DUALVIEW_PIN_TOKEN')))

  // Idempotent second call on same trimmed turns -> zero re-trimming!
  const r2 = planAndApplyTrim(protectedTurns, { maxTotalBytes: 30_000, systemText: sys2, dualViewLedger: fakeLedger })
  assert.equal(r2.trimmedCount, 0)
  assert.equal(r2.droppedTurns, 0)
  const snap = tracker.snapshot()
  assert.equal(snap.trims, 1)
  assert.equal(snap.cacheHitRatio, 0.8)
})

test('5B-2b: StreamingFstReplacer astral 代理对与跨分片 CJK 空格折叠 100% 等价', () => {
  const bp = compileFstBlueprint([['🚀', 'ROCKET'], ['𠮷野', 'YOSHINO'], ['你好', 'HELLO']], {}, { cleanCjkSpaces: true })
  const text = '前缀 🚀 和 𠮷野，  测试你好   世界！'
  const expected = StreamingFstReplacer.runOnce(bp, text)
  assert.ok(expected.includes('ROCKET') && expected.includes('YOSHINO') && expected.includes('HELLO'))
  assert.ok(!expected.includes('，  测试'))
  const buf = Buffer.from(text, 'utf8')
  const dec = new StringDecoder('utf8')
  const rep = new StreamingFstReplacer(bp)
  let actual = ''
  // Feed 1 single UTF-8 byte at a time (worst-case split across every multi-byte char and surrogate pair!)
  for (let i = 0; i < buf.length; i++) {
    const ch = dec.write(buf.subarray(i, i + 1))
    if (ch) actual += rep.push(ch)
  }
  const rem = dec.end()
  if (rem) actual += rep.push(rem)
  actual += rep.end()
  assert.equal(actual, expected)
})

test('5B-3a: Mihomo 5 Agent × 100 并发切流零串线 + 真实探活熔断杜绝 5s 假复活', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-v24-mihomo-'))
  const groups = {
    'AL-Antigravity': { type: 'Selector', now: 'N1', all: ['N1', 'N2', 'N3', 'DIRECT'] },
    'AL-Codex': { type: 'Selector', now: 'N1', all: ['N1', 'N2', 'N3', 'DIRECT'] },
    'AL-DSH': { type: 'Selector', now: 'N1', all: ['N1', 'N2', 'N3', 'DIRECT'] },
    'AL-Claude': { type: 'Selector', now: 'N1', all: ['N1', 'N2', 'N3', 'DIRECT'] },
    'AL-MiniMax': { type: 'Selector', now: 'N1', all: ['N1', 'N2', 'N3', 'DIRECT'] },
    N1: { type: 'Shadowsocks', udp: true },
    N2: { type: 'Shadowsocks', udp: true },
    N3: { type: 'Shadowsocks', udp: true },
  }
  const mockCtrl = createServer((req, res) => {
    const url = String(req.url || '')
    if (url === '/version') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ version: 'v1.18.0' }))
    }
    if (url === '/proxies' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ proxies: groups }))
    }
    if (url.startsWith('/proxies/') && req.method === 'PUT') {
      const grpName = decodeURIComponent(url.slice('/proxies/'.length))
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        const b = JSON.parse(raw || '{}')
        if (groups[grpName]) groups[grpName].now = b.name
        res.writeHead(204)
        res.end()
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => mockCtrl.listen(0, '127.0.0.1', r))
  const ctrlPort = mockCtrl.address().port

  const portAlive = { 17891: true, 17892: true, 17893: true, 17894: true, 17895: true }
  const routeEvents = []
  const plugin = createClashMihomoPlugin({
    stateDir: tmpDir,
    mihomoTcpOverride: `http://127.0.0.1:${ctrlPort}`,
    probePortFn: async (port) => Boolean(portAlive[port]),
    onRouteChanged: (ev) => routeEvents.push(ev),
  })
  let mihomoApi = null
  const mockCtx = {
    provide: (name, api) => { if (name === 'mihomo') mihomoApi = api },
    effect: () => {},
    ui: { registerStatusPill: () => {}, registerCommand: () => {}, registerCard: () => {} },
  }
  plugin.apply(mockCtx)
  try {
    await mihomoApi.getStatus(true)
    const agents = ['antigravity', 'codex', 'dsh', 'claude', 'minimax']
    const nodes = ['N1', 'N2', 'N3']
    // 5 agents × 100 interleaved route switches -> zero cross-routing!
    const ops = []
    for (let round = 0; round < 100; round++) {
      for (let ai = 0; ai < agents.length; ai++) {
        const agent = agents[ai]
        const targetNode = nodes[(ai + round) % nodes.length]
        ops.push(mihomoApi.setAgentRoute({ agent, mode: 'node', node: targetNode }))
      }
    }
    await Promise.all(ops)
    for (let ai = 0; ai < agents.length; ai++) {
      const r = mihomoApi.resolveProxyForAgent(agents[ai])
      assert.equal(r.mode, 'dedicated-listener')
      assert.equal(r.proxyUrl, `http://127.0.0.1:${17891 + ai}`)
    }
    assert.ok(routeEvents.every((e) => e.proxyUrl && e.proxyUrl.startsWith('http://127.0.0.1:')))

    // Kill ONLY codex dedicated listener (:17892) -> reportProxyFailure must NOT clear on refreshTopology(true)!
    portAlive[17892] = false
    mihomoApi.reportProxyFailure('codex')
    assert.equal(mihomoApi.resolveProxyForAgent('codex').mode, 'fallback-mixed')
    assert.equal(mihomoApi.resolveProxyForAgent('antigravity').mode, 'dedicated-listener')

    // Repeated refreshTopology(true) MUST keep codex open while TCP probe returns false (no 5s fake resurrection!)
    await mihomoApi.getStatus(true)
    await mihomoApi.getStatus(true)
    assert.equal(mihomoApi.resolveProxyForAgent('codex').mode, 'fallback-mixed')
    assert.equal(mihomoApi.resolveProxyForAgent('antigravity').mode, 'dedicated-listener')

    // Now restore :17892 -> refreshTopology(true) probes & recovers ONLY codex
    portAlive[17892] = true
    await mihomoApi.getStatus(true)
    assert.equal(mihomoApi.resolveProxyForAgent('codex').mode, 'dedicated-listener')
  } finally {
    await new Promise((r) => mockCtrl.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('5B-3b: DNS-Pinned Anti-Rebinding 出站守卫与 60s 一次性配对码', async () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true)
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true)
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true)
  assert.equal(isPrivateOrReservedIp('172.16.0.1'), true)
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true)
  assert.equal(isPrivateOrReservedIp('::1'), true)
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true)
  assert.equal(isPrivateOrReservedIp('100.64.0.1', { allowTailscale: false }), true)
  assert.equal(isPrivateOrReservedIp('100.64.0.1', { allowTailscale: true }), false)
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false)

  // DNS rebinding attempt returning one public + one loopback IP MUST be rejected
  const rebindRes = await resolveAndPinEgressHost('https://evil.example/api', {
    lookupFn: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
  })
  assert.equal(rebindRes.ok, false)
  assert.equal(rebindRes.error, 'egress-dns-blocked')
  assert.equal(rebindRes.blockedAddress, '127.0.0.1')

  // Valid public IP returns pinned lookup unaffected by subsequent DNS flips
  const goodRes = await resolveAndPinEgressHost('https://good.example/api', {
    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  assert.equal(goodRes.ok, true)
  assert.equal(goodRes.pinnedAddress, '93.184.216.34')
  const pinnedSingle = await new Promise((resolve, reject) => {
    goodRes.lookup('good.example', {}, (err, addr, fam) => err ? reject(err) : resolve({ addr, fam }))
  })
  assert.deepEqual(pinnedSingle, { addr: '93.184.216.34', fam: 4 })
  const pinnedAll = await new Promise((resolve, reject) => {
    createPinnedLookup('93.184.216.34', 4)('good.example', { all: true }, (err, list) => err ? reject(err) : resolve(list))
  })
  assert.deepEqual(pinnedAll, [{ address: '93.184.216.34', family: 4 }])

  // 60s single-use pairing code
  const auth = createAuthManager('master-tok-123')
  const t0 = 1_700_000_000_000
  const issued = auth.issuePairingCode(t0)
  assert.equal(issued.ttlMs, 60_000)
  assert.equal(issued.expiresAt, t0 + 60_000)
  assert.ok(issued.code.startsWith('pair_'))
  // First consume succeeds, replay fails
  assert.equal(auth.consumePairingCode(issued.code, t0 + 5_000), true)
  assert.equal(auth.consumePairingCode(issued.code, t0 + 6_000), false)
  // Expired code fails
  const issued2 = auth.issuePairingCode(t0)
  assert.equal(auth.consumePairingCode(issued2.code, t0 + 60_001), false)
})
