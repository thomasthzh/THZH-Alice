/**
 * THZH：上吧爱丽丝！v24.0 — 插件市场供应链安全客户端 (New Core File #6 of 8)
 *
 * Phase 5C-1 硬契约（零外部依赖，Fail-Closed）：
 *  1. 钉扎官方 Ed25519 公钥（与 THZH-Alice-Marketplace/maintainers.json 对齐）；
 *  2. 验证 registry.sig.json（算法、keyId、seq 防回滚、expiresAt 防过期、registrySha256 防篡改、Ed25519 验签）；
 *  3. 出站拉取强制 HTTPS + resolveAndPinEgressHost DNS 钉扎防 SSRF/Rebinding + 体积上限；
 *  4. 插件安装校验 strict plugin.id、路径穿越禁止、每文件 SHA-256、组合 digest、trustLevel 白名单及临时目录原子 rename。
 */
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdirSync, rmSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import { resolveAndPinEgressHost } from '../net/egress-guard.mjs'

export const OFFICIAL_MARKETPLACE_KEYS = Object.freeze([
  Object.freeze({
    keyId: 'thzh-alice-2026-ed25519-1',
    algorithm: 'ed25519',
    publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAn2CusKUAQiJLRK9LWf04cK3leeU+wAcS5MIMjxNRLIc=\n-----END PUBLIC KEY-----\n',
  }),
])

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

export function isValidPluginId(id) {
  return typeof id === 'string' && PLUGIN_ID_RE.test(id)
}

export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonicalJson non-finite number')
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((x) => canonicalJson(x)).join(',') + ']'
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort()
    const parts = []
    for (const k of keys) {
      if (value[k] === undefined) continue
      parts.push(`${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    }
    return '{' + parts.join(',') + '}'
  }
  throw new Error(`canonicalJson unsupported type: ${typeof value}`)
}

export function computeRegistrySha256(registryRaw) {
  const normalized = String(registryRaw || '').replace(/\r\n/g, '\n')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function verifyRegistryEnvelope({
  registryRaw,
  sigEnvelope,
  publicKeys = OFFICIAL_MARKETPLACE_KEYS,
  minSeq = 0,
  nowMs = Date.now(),
} = {}) {
  if (!sigEnvelope || typeof sigEnvelope !== 'object') {
    return { ok: false, error: 'missing-signature-envelope' }
  }
  if (sigEnvelope.algorithm !== 'ed25519') {
    return { ok: false, error: `unsupported-algorithm:${sigEnvelope.algorithm}` }
  }
  const seq = Number(sigEnvelope.seq)
  if (!Number.isInteger(seq) || seq < 1) {
    return { ok: false, error: 'invalid-seq' }
  }
  if (seq < Number(minSeq || 0)) {
    return { ok: false, error: `rollback-detected:seq=${seq}<minSeq=${minSeq}` }
  }
  const expMs = Date.parse(String(sigEnvelope.expiresAt || ''))
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return { ok: false, error: 'signature-expired' }
  }
  const expectedSha = computeRegistrySha256(registryRaw)
  if (sigEnvelope.registrySha256 !== expectedSha) {
    return { ok: false, error: 'registry-sha256-mismatch' }
  }
  const keyRec = (publicKeys || []).find((k) => k && k.keyId === sigEnvelope.keyId && k.algorithm === 'ed25519')
  if (!keyRec || !keyRec.publicKeyPem) {
    return { ok: false, error: `unknown-key-id:${sigEnvelope.keyId}` }
  }
  const { signature, ...unsignedPayload } = sigEnvelope
  if (typeof signature !== 'string' || !signature.length) {
    return { ok: false, error: 'missing-signature-bytes' }
  }
  try {
    const pubKey = createPublicKey(keyRec.publicKeyPem)
    const msg = Buffer.from(canonicalJson(unsignedPayload), 'utf8')
    const sigBuf = Buffer.from(signature, 'base64')
    if (!verify(null, msg, pubKey, sigBuf)) {
      return { ok: false, error: 'invalid-ed25519-signature' }
    }
    return { ok: true, seq, keyId: sigEnvelope.keyId, registrySha256: expectedSha, expiresAt: sigEnvelope.expiresAt }
  } catch (err) {
    return { ok: false, error: `verify-error:${err?.message || err}` }
  }
}

function isSafeRelativeFilePath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return false
  if (relPath.includes('\\') || relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) return false
  const parts = relPath.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return false
  const norm = normalize(relPath).replace(/\\/g, '/')
  return !norm.startsWith('..') && !norm.startsWith('/')
}

export function verifyPluginFilesIntegrity(pluginEntry, filesMap = {}) {
  if (!pluginEntry || !isValidPluginId(pluginEntry.id)) {
    return { ok: false, error: 'invalid-plugin-id' }
  }
  const integrity = pluginEntry.integrity
  if (!integrity || integrity.algorithm !== 'sha256' || !Array.isArray(integrity.files) || integrity.files.length === 0) {
    return { ok: false, error: 'missing-integrity-manifest' }
  }
  const lines = []
  const sorted = [...integrity.files].sort((a, b) => String(a.path).localeCompare(String(b.path)))
  for (const spec of sorted) {
    if (!isSafeRelativeFilePath(spec?.path)) {
      return { ok: false, error: `unsafe-file-path:${spec?.path}` }
    }
    if (!Object.prototype.hasOwnProperty.call(filesMap, spec.path)) {
      return { ok: false, error: `missing-file:${spec.path}` }
    }
    const raw = filesMap[spec.path]
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8')
    const actualSha = createHash('sha256').update(buf).digest('hex')
    if (actualSha !== spec.sha256) {
      return { ok: false, error: `file-sha256-mismatch:${spec.path}` }
    }
    lines.push(`${actualSha}  ${spec.path}\n`)
  }
  if (integrity.digest) {
    const combined = createHash('sha256').update(lines.join(''), 'utf8').digest('hex')
    if (combined !== integrity.digest) {
      return { ok: false, error: 'bundle-digest-mismatch' }
    }
  }
  return { ok: true, id: pluginEntry.id, fileCount: sorted.length }
}

export async function fetchSignedCatalog({
  registryUrl,
  sigUrl,
  minSeq = 0,
  publicKeys = OFFICIAL_MARKETPLACE_KEYS,
  lookupFn,
  fetchFn = globalThis.fetch,
  maxBytes = 2 * 1024 * 1024,
  allowHttpForTest = false,
} = {}) {
  const urls = [registryUrl, sigUrl]
  for (const uStr of urls) {
    let parsed
    try { parsed = new URL(String(uStr || '')) } catch { return { ok: false, error: `invalid-url:${uStr}` } }
    if (parsed.protocol !== 'https:' && !(allowHttpForTest && parsed.protocol === 'http:')) {
      return { ok: false, error: `disallowed-protocol:${parsed.protocol}` }
    }
    const pin = await resolveAndPinEgressHost(parsed.toString(), { lookupFn, allowLoopback: Boolean(allowHttpForTest) })
    if (!pin.ok) return { ok: false, error: pin.error, blockedAddress: pin.blockedAddress || '' }
  }
  const [regRes, sigRes] = await Promise.all([fetchFn(registryUrl), fetchFn(sigUrl)])
  if (!regRes?.ok) return { ok: false, error: `registry-fetch-failed:${regRes?.status || 0}` }
  if (!sigRes?.ok) return { ok: false, error: `sig-fetch-failed:${sigRes?.status || 0}` }
  const registryRaw = await regRes.text()
  const sigRaw = await sigRes.text()
  if (Buffer.byteLength(registryRaw, 'utf8') > maxBytes || Buffer.byteLength(sigRaw, 'utf8') > maxBytes) {
    return { ok: false, error: 'catalog-too-large' }
  }
  let sigEnvelope, catalog
  try { sigEnvelope = JSON.parse(sigRaw) } catch { return { ok: false, error: 'invalid-sig-json' } }
  const sigCheck = verifyRegistryEnvelope({ registryRaw, sigEnvelope, publicKeys, minSeq })
  if (!sigCheck.ok) return sigCheck
  try { catalog = JSON.parse(registryRaw) } catch { return { ok: false, error: 'invalid-registry-json' } }
  return { ok: true, verification: sigCheck, catalog }
}

export function installVerifiedPlugin({
  pluginEntry,
  filesMap,
  targetPluginsDir,
  allowedTrustLevels = ['official', 'verified'],
} = {}) {
  if (!pluginEntry || !isValidPluginId(pluginEntry.id)) {
    return { ok: false, error: 'invalid-plugin-id' }
  }
  if (!allowedTrustLevels.includes(pluginEntry.trustLevel)) {
    return { ok: false, error: `untrusted-tier:${pluginEntry.trustLevel || 'none'}` }
  }
  const integrityCheck = verifyPluginFilesIntegrity(pluginEntry, filesMap)
  if (!integrityCheck.ok) return integrityCheck

  const baseDir = resolve(String(targetPluginsDir || ''))
  if (!baseDir) return { ok: false, error: 'invalid-target-dir' }
  mkdirSync(baseDir, { recursive: true })
  const stageDir = join(baseDir, `.stage-${pluginEntry.id}-${process.pid}-${Date.now()}`)
  const finalDir = join(baseDir, pluginEntry.id)
  try {
    mkdirSync(stageDir, { recursive: true })
    for (const spec of pluginEntry.integrity.files) {
      const dst = resolve(stageDir, spec.path)
      if (!dst.startsWith(stageDir)) throw new Error(`path-escape:${spec.path}`)
      mkdirSync(dirname(dst), { recursive: true })
      const raw = filesMap[spec.path]
      writeFileSync(dst, Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8'))
    }
    if (existsSync(finalDir)) rmSync(finalDir, { recursive: true, force: true })
    renameSync(stageDir, finalDir)
    return { ok: true, id: pluginEntry.id, path: finalDir, fileCount: integrityCheck.fileCount }
  } catch (err) {
    try { rmSync(stageDir, { recursive: true, force: true }) } catch {}
    return { ok: false, error: `install-failed:${err?.message || err}` }
  }
}
