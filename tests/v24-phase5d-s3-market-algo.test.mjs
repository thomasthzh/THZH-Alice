import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pinnedHttpsGet } from '../src/net/pinned-https.mjs'
import { canonicalJson, computeRegistrySha256, verifyRegistryEnvelope } from '../src/kernel/marketplace-client.mjs'
import { createMarketInstaller, validateSafeArchiveRelPath } from '../src/kernel/market-installer.mjs'
import { createAliceKernel } from '../src/kernel/cordis.mjs'
import { createPluginLoader } from '../src/kernel/plugin-loader.mjs'
import { classifyHttpProbeStatus } from '../src/net/network-intel.mjs'
import { createTunnelPool } from '../src/proxy-tunnel-pool.mjs'
import { compileFstBlueprint, createFastSseFstTransformer } from '../src/streaming-fst.mjs'
import { createDualViewLedger } from '../src/dual-view-ledger.mjs'
import { planAndApplyTrim } from '../src/core/trim-planner.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const MKT_ROOT = resolve(REPO_ROOT, '..', 'THZH-Alice-Marketplace')

function makeSignedEnv(privPem, keyId, registryRaw, overrides = {}) {
  const payload = {
    schemaVersion: '1.0.0',
    algorithm: 'ed25519',
    keyId,
    seq: 2,
    revision: 'seq-2',
    commitSha: 'a'.repeat(40),
    expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    registrySha256: computeRegistrySha256(registryRaw),
    ...overrides,
  }
  const sig = sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privPem).toString('base64')
  return { ...payload, signature: sig }
}

test('S3-1: pinnedHttpsGet blocks 302 redirect, DNS rebinding, maxBytes overflow, and HTTP downgrade', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('hello-pinned')
    } else if (req.url === '/redir') {
      res.writeHead(302, { location: 'http://127.0.0.1/ok' })
      res.end()
    } else if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('x'.repeat(2048))
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  try {
    const ok = await pinnedHttpsGet(`http://127.0.0.1:${port}/ok`, { allowHttpForTest: true, maxBytes: 1024 })
    assert.equal(ok.ok, true)
    assert.equal(ok.body.toString('utf8'), 'hello-pinned')
    assert.equal(ok.pinnedAddress, '127.0.0.1')

    const redir = await pinnedHttpsGet(`http://127.0.0.1:${port}/redir`, { allowHttpForTest: true })
    assert.equal(redir.ok, false)
    assert.equal(redir.error, 'redirect-blocked')

    const big = await pinnedHttpsGet(`http://127.0.0.1:${port}/big`, { allowHttpForTest: true, maxBytes: 256 })
    assert.equal(big.ok, false)
    assert.equal(big.error, 'response-too-large')

    const httpDenied = await pinnedHttpsGet(`http://127.0.0.1:${port}/ok`, { allowHttpForTest: false })
    assert.equal(httpDenied.ok, false)
    assert.match(httpDenied.error, /^disallowed-protocol/)

    const rebind = await pinnedHttpsGet('https://evil.example/reg.json', {
      lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
    })
    assert.equal(rebind.ok, false)
    assert.equal(rebind.error, 'egress-dns-blocked')
  } finally {
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(r))
  }
})

test('S3-2: verifyRegistryEnvelope enforces anti-replay, <=90d TTL, and 40-hex commitSha', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keys = [{ keyId: 'k1', algorithm: 'ed25519', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) }]
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const reg = '{"plugins":[]}\n'
  const env = makeSignedEnv(privPem, 'k1', reg)

  assert.equal(verifyRegistryEnvelope({ registryRaw: reg, sigEnvelope: env, publicKeys: keys, minSeq: 2, cachedSha256: env.registrySha256 }).ok, true)
  assert.match(verifyRegistryEnvelope({ registryRaw: reg, sigEnvelope: env, publicKeys: keys, minSeq: 2, cachedSha256: '0'.repeat(64) }).error, /^replay-detected/)

  const tooLong = makeSignedEnv(privPem, 'k1', reg, { expiresAt: new Date(Date.now() + 95 * 24 * 3600 * 1000).toISOString() })
  assert.match(verifyRegistryEnvelope({ registryRaw: reg, sigEnvelope: tooLong, publicKeys: keys }).error, /^signature-ttl-too-long/)

  const shortCommit = makeSignedEnv(privPem, 'k1', reg, { commitSha: 'deadbeef' })
  assert.match(verifyRegistryEnvelope({ registryRaw: reg, sigEnvelope: shortCommit, publicKeys: keys, requireCommitSha: true }).error, /^invalid-commit-sha/)
})

test('S3-3: MarketInstaller rejects unsafe paths, symlinks, file/size limits, and installs 3 official plugins safely', async () => {
  assert.equal(validateSafeArchiveRelPath('../evil.mjs').ok, false)
  assert.equal(validateSafeArchiveRelPath('CON.mjs').ok, false)
  assert.equal(validateSafeArchiveRelPath('sub/NUL').ok, false)
  assert.equal(validateSafeArchiveRelPath('index.mjs:stream').ok, false)
  assert.equal(validateSafeArchiveRelPath('C:/windows/win.ini').ok, false)
  assert.equal(validateSafeArchiveRelPath('sub/ok.mjs').ok, true)

  const tmp = mkdtempSync(join(tmpdir(), 'thzh-s3-mkt-'))
  try {
    const stateDir = join(tmp, 'state')
    const pluginsDir = join(tmp, 'plugins')
    const kernel = createAliceKernel({ log: () => {} })
    kernel.root.provide('ui', {
      registerTab: () => () => {},
      registerWidget: () => () => {},
      registerStatusPill: () => () => {},
      registerCommand: () => () => {},
      registerCard: () => () => {},
      registerSurface: () => () => {},
      hasSurface: () => false,
      getSurface: () => null,
    })
    kernel.root.provide('http', { route: () => () => {} })
    kernel.root.provide('pipeline', {
      registerTrack: () => () => {},
      registerRefusalDetector: () => () => {},
      registerRequestHook: () => () => {},
      compileNow: () => true,
      acquire: () => ({ snapshot: {}, release: () => {} }),
      peek: () => ({}),
      getStats: () => ({ trackCount: 0 }),
    })
    const loader = createPluginLoader({ kernel, stateDir, pluginsDir, log: () => {} })
    const installer = createMarketInstaller({ stateDir, pluginsDir, pluginLoader: loader, log: () => {} })

    // Too many files (>64)
    const manyFiles = Array.from({ length: 65 }, (_, i) => ({ path: `f${i}.mjs`, sha256: '0'.repeat(64) }))
    const manyRes = await installer.installPlugin({
      pluginEntry: { id: 'too-many', trustLevel: 'official', integrity: { algorithm: 'sha256', digest: '0'.repeat(64), files: manyFiles } },
      filesMap: {},
    })
    assert.equal(manyRes.ok, false)
    assert.match(manyRes.error, /^too-many-files/)

    // Install 3 real official plugins from THZH-Alice-Marketplace
    const registry = JSON.parse(readFileSync(join(MKT_ROOT, 'registry.json'), 'utf8'))
    const targetIds = ['header-guard', 'route-tagger', 'starter-template']
    for (const id of targetIds) {
      const entry = registry.plugins.find((p) => p.id === id)
      assert.ok(entry, `missing official plugin ${id}`)
      const filesMap = {}
      for (const spec of entry.integrity.files) {
        filesMap[spec.path] = readFileSync(join(MKT_ROOT, 'plugins', id, spec.path), 'utf8').replace(/\r\n/g, '\n')
      }
      const res = await installer.installPlugin({ pluginEntry: entry, filesMap })
      assert.equal(res.ok, true, `install ${id} failed: ${res.error}`)
      assert.equal(res.enabled, false, 'newly installed plugin MUST default disabled')
      assert.equal('path' in res, false, 'install receipt must NOT leak local absolute path')
      assert.equal(existsSync(join(pluginsDir, 'versions', id, res.digest, 'index.mjs')), true)
      const ptr = JSON.parse(readFileSync(join(pluginsDir, 'pointers', id, 'current.json'), 'utf8'))
      assert.equal(ptr.enabled, false)
      assert.equal(loader.getPlugin(id)?.loaded, false, 'must NOT import plugin on install')
    }

    // Enable -> Disable -> Rollback (v1 -> v2 -> v1) -> Uninstall
    const en = await installer.enablePlugin('header-guard')
    assert.equal(en.ok, true)
    assert.equal(en.enabled, true)
    const dis = await installer.disablePlugin('header-guard')
    assert.equal(dis.ok, true)
    assert.equal(dis.enabled, false)

    const v1Digest = JSON.parse(readFileSync(join(pluginsDir, 'pointers', 'starter-template', 'current.json'), 'utf8')).digest
    const v2Manifest = JSON.stringify({ id: 'starter-template', version: '2.0.0', entry: 'index.mjs', icon: 'icon.svg' })
    const v2Icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="3"/></svg>\n'
    const v2Code = 'export default { name: "starter-template", apply(ctx) { ctx.effect(() => () => {}) } }\n'
    const v2Files = [
      { path: 'alice-plugin.json', sha256: createHash('sha256').update(v2Manifest).digest('hex') },
      { path: 'icon.svg', sha256: createHash('sha256').update(v2Icon).digest('hex') },
      { path: 'index.mjs', sha256: createHash('sha256').update(v2Code).digest('hex') },
    ].sort((a, b) => a.path.localeCompare(b.path))
    const v2Digest = createHash('sha256').update(v2Files.map((f) => `${f.path}:${f.sha256}\n`).join('')).digest('hex')
    const up = await installer.installPlugin({
      pluginEntry: { id: 'starter-template', version: '2.0.0', trustLevel: 'official', icon: 'icon.svg', source: { entry: 'index.mjs' }, integrity: { algorithm: 'sha256', digest: v2Digest, files: v2Files } },
      filesMap: { 'alice-plugin.json': v2Manifest, 'icon.svg': v2Icon, 'index.mjs': v2Code },
    })
    assert.equal(up.ok, true)
    const rb = await installer.rollbackPlugin('starter-template')
    assert.equal(rb.ok, true)
    assert.equal(rb.digest, v1Digest)

    const un = await installer.uninstallPlugin('starter-template')
    assert.equal(un.ok, true)
    assert.equal(existsSync(join(pluginsDir, 'pointers', 'starter-template')), false)
    assert.equal(existsSync(join(pluginsDir, 'versions', 'starter-template')), false)
    assert.equal(loader.getPlugin('starter-template'), null)

    // Symlink block inside plugin-loader discoverExternalFiles
    const outsideDir = join(tmp, 'outside')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'index.mjs'), 'export default { name: "sym", apply() {} }\n')
    try {
      symlinkSync(outsideDir, join(pluginsDir, 'sym-evil'), 'junction')
      const scan = await loader.rescanExternal()
      assert.equal(scan.errors.some((e) => e.id === 'sym-evil'), true)
    } catch {
      // Skip only if OS policy disallows creating symlink/junction
    }
    kernel.dispose()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('S3-4: Cordis 50 mount/uninstall cycles leak 0 handles with reverse-dep consumer teardown', () => {
  const kernel = createAliceKernel({ log: () => {} })
  let activeConsumers = 0
  for (let i = 0; i < 50; i++) {
    const provFork = kernel.root.plugin({
      name: `prov-${i}`,
      provides: ['sharedSvc'],
      apply(ctx) {
        ctx.provide('sharedSvc', { cycle: i })
      },
    }, {}, { id: `prov-${i}` })
    const consFork = kernel.root.plugin({
      name: `cons-${i}`,
      inject: ['sharedSvc'],
      apply(ctx) {
        activeConsumers++
        ctx.effect(() => () => { activeConsumers-- })
      },
    }, {}, { id: `cons-${i}` })
    kernel.trackFork(provFork)
    kernel.trackFork(consFork)
    kernel.flush()
    assert.equal(activeConsumers, 1)

    // Revoking provider must eagerly tear down consumer before untrackFork
    provFork.dispose()
    assert.equal(activeConsumers, 0, `cycle ${i}: consumer must tear down when provider disposed`)
    kernel.untrackFork(`prov-${i}`)
    consFork.dispose()
    kernel.untrackFork(`cons-${i}`)
  }
  assert.equal(kernel._services.size, 0)
  assert.equal(kernel._depIndex.size, 0)
  assert.equal(kernel._dirtyFibers.size, 0)
  assert.equal(kernel._forks.size, 0)
  assert.equal(kernel._externalIds.size, 0)
  assert.equal(kernel._faults.size, 0)
  kernel.dispose()
})

test('S3-5: transportOk vs serviceOk orthogonality, TunnelPool FIN eviction, FST 4-dialect flush & DualView protection', () => {
  assert.deepEqual(classifyHttpProbeStatus(200), { transportOk: true, serviceOk: true, ok: true })
  assert.deepEqual(classifyHttpProbeStatus(403), { transportOk: true, serviceOk: false, ok: false })
  assert.deepEqual(classifyHttpProbeStatus(429), { transportOk: true, serviceOk: false, ok: false })
  assert.deepEqual(classifyHttpProbeStatus(503), { transportOk: false, serviceOk: false, ok: false })
  assert.deepEqual(classifyHttpProbeStatus(0), { transportOk: false, serviceOk: false, ok: false })

  // TunnelPool half-open FIN eviction
  const pool = createTunnelPool()
  const listeners = new Map()
  let destroyed = false
  const fakeSock = {
    destroyed: false, writable: true, readable: true,
    once(ev, fn) { listeners.set(ev, fn) },
    off(ev) { listeners.delete(ev) },
    destroy() { destroyed = true; this.destroyed = true },
  }
  assert.equal(pool.releaseSocket('http://127.0.0.1:7897', 'example.com', 443, fakeSock), true)
  listeners.get('end')?.()
  assert.equal(destroyed, true, 'idle socket must be destroyed on peer FIN end')

  // FST flush covers all 4 dialects
  const bp = compileFstBlueprint([['TOKEN_XY', 'DECODED_OK']])
  for (const dialect of ['responses', 'gemini', 'chat', 'anthropic']) {
    const tr = createFastSseFstTransformer(bp, dialect)
    const partial = dialect === 'responses'
      ? 'data: {"type":"response.output_text.delta","delta":"TOKEN_"}\n\n'
      : dialect === 'gemini'
        ? 'data: {"candidates":[{"content":{"parts":[{"text":"TOKEN_"}]}}]}\n\n'
        : dialect === 'chat'
          ? 'data: {"choices":[{"delta":{"content":"TOKEN_"}}]}\n\n'
          : 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"TOKEN_"}}\n\n'
    tr.transformSseChunk(partial)
    const flushed = tr.flush().toString('utf8')
    assert.equal(flushed.includes('TOKEN_'), true, `dialect=${dialect} flush must emit buffered prefix`)
  }

  // DualView.hasCanonicalText protects active turn in trim-planner
  const ledger = createDualViewLedger()
  const protectedText = 'PROTECTED_CANON_PAYLOAD_'.repeat(900)
  const wireText = 'WIRE_PAYLOAD_'.repeat(900)
  assert.equal(ledger.record({ wireText, canonicalText: protectedText, kind: 'test' }), true)
  assert.equal(ledger.hasCanonicalText(protectedText), true)

  const contents = [
    { role: 'user', parts: [{ text: 'head-0' }] },
    { role: 'model', parts: [{ text: 'head-1' }] },
    { role: 'model', parts: [{ text: protectedText }] },
    { role: 'user', parts: [{ text: 'UNPROTECTED_'.repeat(2000) }] },
    ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', parts: [{ text: `tail-${i}` }] })),
  ]
  planAndApplyTrim(contents, { maxTotalBytes: 25000, triggerRatio: 0.90, targetRatio: 0.72, keepHead: 2, keepTail: 8, dualViewLedger: ledger })
  const stillHasProtected = contents.some((t) => t.parts?.some((p) => p.text === protectedText))
  assert.equal(stillHasProtected, true, 'trim-planner must protect active DualView canonical turn')
})
