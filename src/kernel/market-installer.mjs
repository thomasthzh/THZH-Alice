/**
 * THZH：上吧爱丽丝！v24.0 — 不可变版本化市场安装器 (MarketInstaller, <= 280L)
 * Fail-Closed: versions/<id>/<digest>/ + atomic pointers/<id>/current.json (enabled:false default) +
 * persistent marketplace-seq.json + Symlink/Junction/ADS/Win32-reserved/64-file/5MiB guards + zero PII paths.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { atomicWriteJson, safeLoadJson } from '../state-store.mjs'
import { isValidPluginId, verifyPluginFilesIntegrity } from './marketplace-client.mjs'
import { validatePluginIconBuffer, validatePluginIconPath } from './plugin-icon.mjs'
import { pinnedHttpsGet } from '../net/pinned-https.mjs'

const MAX_PLUGIN_FILES = 64
const MAX_PLUGIN_BYTES = 5 * 1024 * 1024
const SHA256_64_RE = /^[0-9a-f]{64}$/i
const WIN32_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const ALLOWED_EXT_RE = /\.(?:mjs|js|json|md|txt|svg|png)$/i

const isInsideReal = (baseReal, targetReal) => {
  const rel = relative(baseReal, targetReal)
  return Boolean(rel) && !rel.startsWith('..') && !rel.includes(':') && resolve(baseReal, rel) === targetReal
}

export function validateSafeArchiveRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return { ok: false, error: 'empty-path' }
  if (relPath.includes('\\') || relPath.includes(':') || relPath.includes('\0')) return { ok: false, error: `forbidden-char:${relPath}` }
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) return { ok: false, error: `absolute-path:${relPath}` }
  const parts = relPath.split('/')
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return { ok: false, error: `path-traversal:${relPath}` }
    if (seg.endsWith(' ') || seg.endsWith('.')) return { ok: false, error: `unsafe-trailing-char:${seg}` }
    if (WIN32_RESERVED_RE.test(seg)) return { ok: false, error: `win32-reserved-name:${seg}` }
  }
  if (!ALLOWED_EXT_RE.test(relPath)) return { ok: false, error: `disallowed-extension:${relPath}` }
  return { ok: true, parts }
}

function assertNoSymlinkChain(rootReal, relParts) {
  let cur = rootReal
  for (let i = 0; i < relParts.length; i++) {
    cur = join(cur, relParts[i])
    if (!existsSync(cur)) continue
    if (lstatSync(cur).isSymbolicLink()) throw new Error(`symlink-or-junction-blocked:${relParts.slice(0, i + 1).join('/')}`)
    if (!isInsideReal(rootReal, realpathSync.native(cur))) throw new Error(`realpath-escape:${relParts.slice(0, i + 1).join('/')}`)
  }
}

export function createMarketInstaller({ stateDir, pluginsDir, pluginLoader = null, log = () => {} } = {}) {
  const basePluginsDir = resolve(String(pluginsDir || join(stateDir || '.', 'plugins')))
  const versionsRoot = join(basePluginsDir, 'versions')
  const pointersRoot = join(basePluginsDir, 'pointers')
  const seqFile = stateDir ? join(stateDir, 'marketplace-seq.json') : ''
  const catalogFile = stateDir ? join(stateDir, 'marketplace-catalog.json') : ''
  const jobs = new Map()
  const ensureRoots = () => { mkdirSync(versionsRoot, { recursive: true }); mkdirSync(pointersRoot, { recursive: true }) }

  const readSeqState = () => {
    if (!seqFile) return { minSeq: 0, lastSha256: '' }
    const s = safeLoadJson(seqFile, { minSeq: 0, lastSha256: '' }) || {}
    return { minSeq: Math.max(0, Number(s.minSeq || 0)), lastSha256: String(s.lastSha256 || '') }
  }

  const recordSeqState = (seq, sha256) => {
    if (!seqFile) return
    const cur = readSeqState()
    if (seq < cur.minSeq) throw new Error(`rollback-detected:seq=${seq}<minSeq=${cur.minSeq}`)
    if (seq === cur.minSeq && cur.lastSha256 && sha256 && cur.lastSha256 !== sha256) {
      throw new Error(`replay-detected:seq=${seq}-digest-mismatch`)
    }
    atomicWriteJson(seqFile, { minSeq: seq, lastSha256: String(sha256 || cur.lastSha256), updatedAt: Date.now() })
  }

  const readPointer = (id) => {
    const pFile = join(pointersRoot, id, 'current.json')
    if (!existsSync(pFile)) return null
    try {
      const st = lstatSync(pFile)
      return !st.isSymbolicLink() && st.isFile() ? JSON.parse(readFileSync(pFile, 'utf8')) : null
    } catch { return null }
  }

  const writePointer = (id, ptr) => {
    mkdirSync(join(pointersRoot, id), { recursive: true })
    const safePtr = {
      id,
      version: String(ptr.version || '0.0.0'),
      digest: String(ptr.digest || ''),
      entry: String(ptr.entry || 'index.mjs'),
      icon: String(ptr.icon || ''),
      enabled: Boolean(ptr.enabled),
      trustLevel: String(ptr.trustLevel || 'official'),
      history: Array.isArray(ptr.history) ? ptr.history.slice(-8) : [],
      updatedAt: Date.now(),
    }
    atomicWriteJson(join(pointersRoot, id, 'current.json'), safePtr)
    return safePtr
  }

  const listInstalledVersions = (id) => {
    const dir = join(versionsRoot, id)
    if (!existsSync(dir)) return []
    try { return readdirSync(dir).filter((d) => SHA256_64_RE.test(d)).sort() } catch { return [] }
  }

  const makeJob = (action, id, extra = {}) => {
    const jobId = `mkt_${Date.now()}_${randomBytes(3).toString('hex')}`
    const job = { jobId, action, id, state: 'completed', updatedAt: Date.now(), ...extra }
    jobs.set(jobId, job)
    while (jobs.size > 64) jobs.delete(jobs.keys().next().value)
    return job
  }

  const listCatalog = async () => {
    const cached = catalogFile && existsSync(catalogFile) ? (safeLoadJson(catalogFile, { plugins: [], cachedAt: null }) || {}) : { plugins: [], cachedAt: null }
    const installedMap = {}
    if (existsSync(pointersRoot)) {
      for (const name of readdirSync(pointersRoot)) {
        if (!isValidPluginId(name)) continue
        const ptr = readPointer(name)
        if (!ptr) continue
        installedMap[name] = { id: ptr.id, version: ptr.version, digest: ptr.digest, enabled: Boolean(ptr.enabled), trustLevel: ptr.trustLevel, availableVersions: listInstalledVersions(name) }
      }
    }
    const plugins = Array.isArray(cached.plugins)
      ? cached.plugins.map((p) => ({ ...p, installed: Boolean(installedMap[p.id]), enabled: Boolean(installedMap[p.id]?.enabled), installedDigest: installedMap[p.id]?.digest || '' }))
      : []
    return { ok: true, cachedAt: cached.cachedAt || null, seqState: readSeqState(), installed: Object.values(installedMap), plugins }
  }

  const installPlugin = async ({ pluginEntry, filesMap = {}, allowedTrustLevels = ['official', 'verified'] } = {}) => {
    ensureRoots()
    if (!pluginEntry || !isValidPluginId(pluginEntry.id)) return { ok: false, status: 400, error: 'invalid-plugin-id' }
    if (!allowedTrustLevels.includes(pluginEntry.trustLevel)) return { ok: false, status: 403, error: `untrusted-tier:${pluginEntry.trustLevel || 'none'}` }
    const files = pluginEntry.integrity?.files
    if (!Array.isArray(files) || files.length === 0) return { ok: false, status: 400, error: 'missing-integrity-manifest' }
    if (files.length > MAX_PLUGIN_FILES) return { ok: false, status: 400, error: `too-many-files:>${MAX_PLUGIN_FILES}` }

    let totalBytes = 0
    const parsedSpecs = []
    const parsedSpecsMap = new Map()
    const seenLower = new Set()
    for (const spec of files) {
      const check = validateSafeArchiveRelPath(spec?.path)
      if (!check.ok) return { ok: false, status: 400, error: check.error }
      const lk = spec.path.toLowerCase()
      if (seenLower.has(lk)) return { ok: false, status: 400, error: `duplicate-path:${spec.path}` }
      seenLower.add(lk)
      const raw = filesMap[spec.path]
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8')
      totalBytes += buf.byteLength
      if (totalBytes > MAX_PLUGIN_BYTES) return { ok: false, status: 413, error: `plugin-too-large:>${MAX_PLUGIN_BYTES}` }
      parsedSpecs.push({ path: spec.path, parts: check.parts, buf })
      parsedSpecsMap.set(spec.path, buf)
    }

    const integrity = verifyPluginFilesIntegrity(pluginEntry, filesMap)
    if (!integrity.ok) return { ok: false, status: 400, error: integrity.error }
    const entryRel = String(pluginEntry.source?.entry || 'index.mjs').replace(/\\/g, '/').replace(/^\.\//, '')
    const entryCheck = validateSafeArchiveRelPath(entryRel)
    if (!entryCheck.ok) return { ok: false, status: 400, error: `unsafe-entry:${entryCheck.error}` }

    // 强制插件图标标准 v1：严格基于 integrity.files 已验哈希 Map 校验
    if (!parsedSpecsMap.has('alice-plugin.json')) return { ok: false, status: 400, error: 'missing-plugin-manifest' }
    let manifestObj
    try { manifestObj = JSON.parse(parsedSpecsMap.get('alice-plugin.json').toString('utf8')) } catch { return { ok: false, status: 400, error: 'invalid-plugin-manifest' } }
    const iconRelRaw = typeof manifestObj?.icon === 'string' ? manifestObj.icon.trim() : ''
    if (!iconRelRaw) return { ok: false, status: 400, error: 'missing-plugin-icon' }
    if (!pluginEntry.icon || String(pluginEntry.icon).trim() !== iconRelRaw) return { ok: false, status: 400, error: 'plugin-icon-manifest-mismatch' }
    const iconPathCheck = validatePluginIconPath(iconRelRaw)
    if (!iconPathCheck.ok) return { ok: false, status: 400, error: `invalid-plugin-icon:${iconPathCheck.error}` }
    const iconBuf = parsedSpecsMap.get(iconPathCheck.relPath)
    if (!iconBuf) return { ok: false, status: 400, error: 'missing-plugin-icon-file' }
    const iconCheck = validatePluginIconBuffer(iconPathCheck.relPath, iconBuf)
    if (!iconCheck.ok) return { ok: false, status: 400, error: `invalid-plugin-icon:${iconCheck.error}` }
    const iconRel = iconCheck.relPath

    const { id, version = '0.0.0', trustLevel } = pluginEntry
    const digest = integrity.digest
    const idVersionsDir = join(versionsRoot, id)
    const targetDir = join(idVersionsDir, digest)
    try {
      mkdirSync(idVersionsDir, { recursive: true })
      const baseReal = realpathSync.native(basePluginsDir)
      assertNoSymlinkChain(baseReal, ['versions', id])
      if (!existsSync(targetDir)) {
        const stageName = `.stage-${digest.slice(0, 12)}-${process.pid}-${randomBytes(4).toString('hex')}`
        const stageDir = join(idVersionsDir, stageName)
        assertNoSymlinkChain(baseReal, ['versions', id, stageName])
        mkdirSync(stageDir, { recursive: true })
        try {
          const stageReal = realpathSync.native(stageDir)
          for (const item of parsedSpecs) {
            assertNoSymlinkChain(stageReal, item.parts)
            const dst = resolve(stageReal, item.path)
            if (!isInsideReal(stageReal, dst)) throw new Error(`path-escape:${item.path}`)
            mkdirSync(dirname(dst), { recursive: true })
            writeFileSync(dst, item.buf)
          }
          atomicWriteJson(join(stageDir, '.alice-integrity.json'), { id, version: String(version), digest, fileCount: parsedSpecs.length, installedAt: Date.now() })
          assertNoSymlinkChain(baseReal, ['versions', id, digest])
          if (!existsSync(targetDir)) renameSync(stageDir, targetDir)
          else rmSync(stageDir, { recursive: true, force: true })
        } catch (err) {
          try { rmSync(stageDir, { recursive: true, force: true }) } catch {}
          throw err
        }
      } else {
        assertNoSymlinkChain(baseReal, ['versions', id, digest])
      }
      assertNoSymlinkChain(baseReal, ['pointers', id])
      const prevPtr = readPointer(id)
      const history = prevPtr?.digest && prevPtr.digest !== digest
        ? [...(prevPtr.history || []), { digest: prevPtr.digest, version: prevPtr.version, at: Date.now() }]
        : (prevPtr?.history || [])
      const ptr = writePointer(id, { id, version: String(version), digest, entry: entryRel, icon: iconRel, enabled: false, trustLevel, history })
      await pluginLoader?.rescanExternal?.()
      const job = makeJob('install', id, { digest, version: ptr.version, icon: iconRel, enabled: false })
      log(`MARKET-INSTALLED id=${id} version=${ptr.version} digest=${digest.slice(0, 12)} icon=${iconRel} enabled=false`)
      return { ok: true, id, version: ptr.version, digest, icon: iconRel, enabled: false, fileCount: parsedSpecs.length, jobId: job.jobId }
    } catch (err) {
      const msg = String(err?.message || err?.code || 'io-error').replace(/(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp)\/)[^\s"'`,;)]+/g, '<path>')
      return { ok: false, status: 400, error: `install-failed:${msg}` }
    }
  }

  const enablePlugin = async (id) => {
    if (!isValidPluginId(id)) return { ok: false, status: 400, error: 'invalid-plugin-id' }
    const ptr = readPointer(id)
    if (!ptr) return { ok: false, status: 404, error: 'plugin-not-installed' }
    writePointer(id, { ...ptr, enabled: true })
    await pluginLoader?.rescanExternal?.()
    const res = pluginLoader?.startPlugin ? await pluginLoader.startPlugin(id) : { ok: true, runtimeState: 'enabled' }
    const job = makeJob('enable', id, { digest: ptr.digest, ok: Boolean(res?.ok) })
    return { ok: Boolean(res?.ok), id, version: ptr.version, digest: ptr.digest, enabled: Boolean(res?.ok), runtimeState: res?.runtimeState || 'unknown', error: res?.error || '', jobId: job.jobId }
  }

  const disablePlugin = async (id) => {
    if (!isValidPluginId(id)) return { ok: false, status: 400, error: 'invalid-plugin-id' }
    const ptr = readPointer(id)
    if (!ptr) return { ok: false, status: 404, error: 'plugin-not-installed' }
    writePointer(id, { ...ptr, enabled: false })
    const res = pluginLoader?.stopPlugin ? pluginLoader.stopPlugin(id) : { ok: true, runtimeState: 'stopped' }
    const job = makeJob('disable', id, { digest: ptr.digest })
    return { ok: true, id, version: ptr.version, digest: ptr.digest, enabled: false, runtimeState: res?.runtimeState || 'stopped', jobId: job.jobId }
  }

  const rollbackPlugin = async (id, targetDigest = '') => {
    if (!isValidPluginId(id)) return { ok: false, status: 400, error: 'invalid-plugin-id' }
    const ptr = readPointer(id)
    if (!ptr) return { ok: false, status: 404, error: 'plugin-not-installed' }
    const chosen = targetDigest ? String(targetDigest).trim() : (ptr.history?.[ptr.history.length - 1]?.digest || '')
    if (!SHA256_64_RE.test(chosen)) return { ok: false, status: 404, error: 'no-rollback-target' }
    if (!existsSync(join(versionsRoot, id, chosen))) return { ok: false, status: 404, error: 'rollback-version-missing' }
    try {
      const baseReal = realpathSync.native(basePluginsDir)
      assertNoSymlinkChain(baseReal, ['versions', id, chosen])
      assertNoSymlinkChain(baseReal, ['pointers', id])
    } catch { return { ok: false, status: 400, error: 'symlink-or-junction-blocked' } }
    const histRec = (ptr.history || []).find((h) => h.digest === chosen)
    const nextPtr = writePointer(id, {
      ...ptr,
      digest: chosen,
      version: histRec?.version || ptr.version,
      enabled: ptr.enabled,
      history: [...(ptr.history || []).filter((h) => h.digest !== chosen), { digest: ptr.digest, version: ptr.version, at: Date.now() }],
    })
    await pluginLoader?.rescanExternal?.()
    const job = makeJob('rollback', id, { digest: chosen, previousDigest: ptr.digest })
    return { ok: true, id, digest: chosen, version: nextPtr.version, enabled: nextPtr.enabled, jobId: job.jobId }
  }

  const uninstallPlugin = async (id) => {
    if (!isValidPluginId(id)) return { ok: false, status: 400, error: 'invalid-plugin-id' }
    const ptr = readPointer(id)
    const pDir = join(pointersRoot, id)
    if (!ptr && !existsSync(pDir)) return { ok: false, status: 404, error: 'plugin-not-installed' }
    try { await pluginLoader?.uninstallPlugin?.(id) } catch {}
    if (existsSync(pDir)) rmSync(pDir, { recursive: true, force: true })
    const vDir = join(versionsRoot, id)
    if (existsSync(vDir)) rmSync(vDir, { recursive: true, force: true })
    const job = makeJob('uninstall', id, { removedDigest: ptr?.digest || '' })
    return { ok: true, id, removed: true, jobId: job.jobId }
  }

  const installById = async (id, version = '', opts = {}) => {
    const pid = String(id || '').trim()
    if (!isValidPluginId(pid)) return { ok: false, status: 400, error: 'invalid-plugin-id' }
    const cat = await listCatalog()
    const match = opts?.pluginEntry || (cat.plugins || []).find((p) => p && p.id === pid && (!version || p.version === version))
    if (!match) return { ok: false, status: 404, error: `plugin-not-in-catalog:${pid}` }
    if (opts?.filesMap && typeof opts.filesMap === 'object') {
      return installPlugin({ pluginEntry: match, filesMap: opts.filesMap, allowedTrustLevels: opts.allowedTrustLevels })
    }
    let baseUrl = String(match.source?.baseUrl || opts?.baseUrl || '').replace(/\/+$/, '')
    if (!baseUrl && match.source?.type === 'in-repo' && match.source?.repo === 'thomasthzh/THZH-Alice-Marketplace' && /^plugins\/[a-z0-9][a-z0-9-]{0,63}$/.test(String(match.source?.path || ''))) {
      const ref = /^[0-9a-f]{40}$/i.test(String(opts?.commitSha || match.source?.commitSha || '')) ? (opts?.commitSha || match.source.commitSha) : 'main'
      baseUrl = `https://raw.githubusercontent.com/thomasthzh/THZH-Alice-Marketplace/${ref}/${match.source.path}`
    }
    if (!baseUrl) return { ok: false, status: 400, error: 'missing-plugin-source-url' }
    const filesMap = {}
    for (const spec of match.integrity?.files || []) {
      const check = validateSafeArchiveRelPath(spec?.path)
      if (!check.ok) return { ok: false, status: 400, error: check.error }
      const url = `${baseUrl}/${spec.path.replace(/^\.\//, '')}`
      const res = await pinnedHttpsGet(url, { maxBytes: MAX_PLUGIN_BYTES, timeoutMs: 8000, lookupFn: opts?.lookupFn })
      if (!res.ok) return { ok: false, status: 502, error: `plugin-fetch-failed:${spec.path}:${res.error}` }
      filesMap[spec.path] = res.body
    }
    return installPlugin({ pluginEntry: match, filesMap, allowedTrustLevels: opts?.allowedTrustLevels })
  }

  let catalogIconCache = { mtimeMs: -1, size: -1, map: new Map() }
  const getCatalogIcon = (id) => {
    const pid = String(id || '').trim()
    if (!isValidPluginId(pid) || !catalogFile || !existsSync(catalogFile)) return null
    let st
    try { st = statSync(catalogFile) } catch { return null }
    if (st.mtimeMs !== catalogIconCache.mtimeMs || st.size !== catalogIconCache.size) {
      const cached = safeLoadJson(catalogFile, { plugins: [] }) || {}
      const nextMap = new Map()
      if (Array.isArray(cached.plugins)) {
        for (const entry of cached.plugins) {
          if (!entry || !isValidPluginId(String(entry.id || ''))) continue
          if (nextMap.size >= 256) break
          const uri = typeof entry.iconDataUri === 'string' ? entry.iconDataUri.trim() : ''
          const m = uri.match(/^data:(image\/(?:svg\+xml|png));base64,([A-Za-z0-9+/]*={0,2})$/)
          if (!m || m[2].length > 96 * 1024 || m[2].length % 4 !== 0) continue
          const iconRel = typeof entry.icon === 'string' && entry.icon.trim()
            ? entry.icon.trim()
            : (m[1] === 'image/png' ? 'icon.png' : 'icon.svg')
          const pCheck = validatePluginIconPath(iconRel)
          if (!pCheck.ok) continue
          if (m[1] !== (pCheck.ext === '.png' ? 'image/png' : 'image/svg+xml')) continue
          const buf = Buffer.from(m[2], 'base64')
          if (buf.toString('base64') !== m[2]) continue
          const bCheck = validatePluginIconBuffer(iconRel, buf)
          if (!bCheck.ok) continue
          nextMap.set(entry.id, { buf, mime: bCheck.mime, sha256: createHash('sha256').update(buf).digest('hex') })
        }
      }
      catalogIconCache = { mtimeMs: st.mtimeMs, size: st.size, map: nextMap }
    }
    return catalogIconCache.map.get(pid) || null
  }

  return {
    listCatalog, getCatalogIcon, installPlugin, installById, enablePlugin, disablePlugin, rollbackPlugin, uninstallPlugin,
    getJob: (jobId) => jobs.get(String(jobId || '')) || null,
    readSeqState, recordSeqState,
    verifyDigestOfText: (buf) => createHash('sha256').update(buf).digest('hex'),
  }
}
