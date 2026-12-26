/**
 * THZH：上吧爱丽丝！v24.0 — Phase 5C 供应链安全与控制面集成验收测试
 *
 * 严格红线：绝不触碰生产 :50100，全部在临时目录 + port: 0 + 临时内存 Ed25519 密钥对下执行！
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  canonicalJson,
  computeRegistrySha256,
  fetchSignedCatalog,
  installVerifiedPlugin,
  isValidPluginId,
  OFFICIAL_MARKETPLACE_KEYS,
  verifyPluginFilesIntegrity,
  verifyRegistryEnvelope,
} from '../src/kernel/marketplace-client.mjs'
import { startAliceProxy } from '../src/proxy.mjs'

function makeSignedEnvelope({ registryRaw, privateKeyPem, keyId, seq = 1, expiresAt }) {
  const payload = {
    schemaVersion: '1.0.0',
    algorithm: 'ed25519',
    keyId,
    seq,
    revision: `seq-${seq}`,
    commitSha: 'a'.repeat(40),
    expiresAt: expiresAt || new Date(Date.now() + 86_400_000).toISOString(),
    registrySha256: computeRegistrySha256(registryRaw),
  }
  const msg = Buffer.from(canonicalJson(payload), 'utf8')
  const signature = sign(null, msg, privateKeyPem).toString('base64')
  return { ...payload, signature }
}

function makeHttpCall(port, path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        ...(raw ? { 'content-type': 'application/json', 'content-length': raw.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, text, json })
      })
    })
    req.on('error', reject)
    if (raw) req.end(raw)
    else req.end()
  })
}

test('5C-1: marketplace-client Ed25519 验签/防篡改/防回滚/防过期/未知密钥/严格 pluginId', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const testKeys = [{ keyId: 'test-key-1', algorithm: 'ed25519', publicKeyPem: pubPem }]
  const registryRaw = JSON.stringify({ schemaVersion: '1.0.0', plugins: [] })

  const env = makeSignedEnvelope({ registryRaw, privateKeyPem: privPem, keyId: 'test-key-1', seq: 3 })
  assert.equal(verifyRegistryEnvelope({ registryRaw, sigEnvelope: env, publicKeys: testKeys, minSeq: 3 }).ok, true)
  assert.equal(verifyRegistryEnvelope({ registryRaw: registryRaw + ' ', sigEnvelope: env, publicKeys: testKeys }).error, 'registry-sha256-mismatch')
  assert.equal(verifyRegistryEnvelope({ registryRaw, sigEnvelope: { ...env, signature: Buffer.alloc(64, 1).toString('base64') }, publicKeys: testKeys }).error, 'invalid-ed25519-signature')
  assert.match(verifyRegistryEnvelope({ registryRaw, sigEnvelope: env, publicKeys: testKeys, minSeq: 4 }).error, /^rollback-detected/)
  assert.match(verifyRegistryEnvelope({ registryRaw, sigEnvelope: env, publicKeys: [] }).error, /^unknown-key-id/)
  const expEnv = makeSignedEnvelope({ registryRaw, privateKeyPem: privPem, keyId: 'test-key-1', seq: 3, expiresAt: new Date(Date.now() - 1000).toISOString() })
  assert.equal(verifyRegistryEnvelope({ registryRaw, sigEnvelope: expEnv, publicKeys: testKeys }).error, 'signature-expired')

  assert.equal(isValidPluginId('header-guard'), true)
  assert.equal(isValidPluginId('../evil'), false)
  assert.equal(isValidPluginId('Evil_Caps'), false)
  assert.equal(OFFICIAL_MARKETPLACE_KEYS[0].keyId, 'thzh-alice-2026-ed25519-1')
})

test('5C-1: fetchSignedCatalog DNS-Pinned 阻断私网/环回与 HTTP 降级', async () => {
  const httpDenied = await fetchSignedCatalog({
    registryUrl: 'http://example.com/registry.json',
    sigUrl: 'https://example.com/registry.sig.json',
  })
  assert.equal(httpDenied.ok, false)
  assert.match(httpDenied.error, /^disallowed-protocol/)

  const rebindDenied = await fetchSignedCatalog({
    registryUrl: 'https://evil.example/registry.json',
    sigUrl: 'https://evil.example/registry.sig.json',
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    fetchFn: async () => { throw new Error('must never be called') },
  })
  assert.equal(rebindDenied.ok, false)
  assert.equal(rebindDenied.error, 'egress-dns-blocked')
})

test('5C-1: installVerifiedPlugin SHA-256 校验、路径穿越阻断与临时目录原子落盘', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-v24-mpinst-'))
  try {
    const manifestTxt = JSON.stringify({ id: 'demo-plug', version: '1.0.0' })
    const entryTxt = 'export default { name: "demo-plug", apply() {} }\n'
    const shaM = createHash('sha256').update(manifestTxt).digest('hex')
    const shaE = createHash('sha256').update(entryTxt).digest('hex')
    const files = [
      { path: 'alice-plugin.json', sha256: shaM },
      { path: 'index.mjs', sha256: shaE },
    ].sort((a, b) => a.path.localeCompare(b.path))
    const digest = createHash('sha256').update(files.map((f) => `${f.path}:${f.sha256}\n`).join('')).digest('hex')
    const entry = {
      id: 'demo-plug',
      trustLevel: 'official',
      integrity: { algorithm: 'sha256', digest, files },
    }
    const filesMap = { 'alice-plugin.json': manifestTxt, 'index.mjs': entryTxt }

    // Reject untrusted tier
    assert.equal(installVerifiedPlugin({ pluginEntry: { ...entry, trustLevel: 'community' }, filesMap, targetPluginsDir: tmpDir }).error, 'untrusted-tier:community')
    // Reject path traversal
    assert.match(verifyPluginFilesIntegrity({ ...entry, integrity: { algorithm: 'sha256', files: [{ path: '../pwn.mjs', sha256: shaE }] } }, { '../pwn.mjs': entryTxt }).error, /^unsafe-file-path/)
    // Reject tampered file
    assert.match(verifyPluginFilesIntegrity(entry, { ...filesMap, 'index.mjs': 'tampered' }).error, /^file-sha256-mismatch/)

    // Valid atomic install
    const ok = installVerifiedPlugin({ pluginEntry: entry, filesMap, targetPluginsDir: tmpDir })
    assert.equal(ok.ok, true)
    assert.equal(readFileSync(join(tmpDir, 'demo-plug', 'index.mjs'), 'utf8'), entryTxt)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('5C-1: 代理控制面 /__alice/marketplace/catalog 与 /__alice/marketplace/verify 端到端隔离测试', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-v24-mpapi-'))
  const proxy = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    disableSignals: true,
    allowSelfReplace: false,
    disableNetworkProbe: true,
    disableTokscale: true,
    stateDir: join(tmpDir, 'state'),
    logDir: join(tmpDir, 'logs'),
    ipcToken: 'mp-api-tok-123',
    proxy: '',
  })
  await new Promise((r) => proxy.once('listening', r))
  const port = proxy.address().port
  try {
    const cat = await makeHttpCall(port, '/__alice/marketplace/catalog', {
      headers: { 'x-alice-token': 'mp-api-tok-123' },
    })
    assert.equal(cat.status, 200)
    assert.equal(cat.json.ok, true)
    assert.ok(cat.json.pinnedKeyIds.includes('thzh-alice-2026-ed25519-1'))
    assert.equal(cat.json.securityPolicy.dnsPinned, true)
    assert.equal(cat.json.securityPolicy.failClosed, true)

    const badVerify = await makeHttpCall(port, '/__alice/marketplace/verify', {
      method: 'POST',
      headers: { 'x-alice-token': 'mp-api-tok-123' },
      body: { registryRaw: '{}', sigEnvelope: { algorithm: 'ed25519', keyId: 'unknown', seq: 1, expiresAt: '2099-01-01T00:00:00Z', registrySha256: 'bad', signature: 'AA==' } },
    })
    assert.equal(badVerify.status, 400)
    assert.equal(badVerify.json.ok, false)
  } finally {
    try { proxy.closeAllConnections?.() } catch {}
    await new Promise((r) => proxy.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
