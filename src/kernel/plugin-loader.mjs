/**
 * THZH：上吧爱丽丝！v24.0 — AL-1S 安全加固插件加载器与外部扩展管理器 (PluginLoader)
 *
 * Phase 5A-4 供应链安全加固：
 *  1. 扫描与执行彻底解耦：外部插件默认 desiredEnabled=false，未启用态绝不调用 import() 执行任何顶层代码；
 *  2. 全链路 lstatSync + realpathSync 校验，彻底封杀 Symlink 与 NTFS Junction 目录逃逸；
 *  3. 完整 64 位 SHA-256 哈希（移除 16 位截断），支持目录级确定性摘要；
 *  4. 外部插件注入的 ctx.http 强制锁定 /__alice/ext/<pluginId>/*；
 *  5. sanitizeConfig 无深度上限循环脱敏（WeakSet 防环），彻底消灭 depth>4 泄密；
 *  6. listPlugins() 绝不向 API 暴露本机绝对 filePath。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { atomicWriteJson, safeLoadJson } from '../state-store.mjs'
import { safeErrMsg as _safeErrMsg } from './cordis.mjs'
import { resolveAndValidatePluginIconFile, validateBuiltinIconSvg } from './plugin-icon.mjs'

const ESM_RELOAD_WARN = 32, ESM_RELOAD_CAP = 64
const STAGE_ROOTS = new Set()
let stageExitHooked = false
const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|private_key|auth|cookie|bearer|credential|key)/i
const BAD_CFG = new Set(['__proto__', 'prototype', 'constructor']), CFG_TYPES = new Set(['boolean', 'number', 'string', 'select', 'secret', 'tracks'])
const parseSv = (v) => { const m = String(v || '').trim().replace(/^v/i, '').match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/); return m ? [+m[1], +m[2], +m[3], m[4] || ''] : null }
const cmpPre = (a, b) => {
  if (!a && !b) return 0; if (!a) return 1; if (!b) return -1
  const pa = a.split('.'), pb = b.split('.')
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (i >= pa.length) return -1; if (i >= pb.length) return 1
    const na = /^\d+$/.test(pa[i]), nb = /^\d+$/.test(pb[i])
    if (na && nb) {
      if (pa[i].length !== pb[i].length) return pa[i].length - pb[i].length
      if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
    }
    else if (na !== nb) return na ? -1 : 1
    else if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
  }
  return 0
}
const cmpSv = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]) || cmpPre(a[3], b[3])
const matchSv = (ver, tok) => {
  const t = tok.trim(); if (!t || t === '*') return true
  const m = t.match(/^(>=|<=|>|<|=|\^|~)?\s*(.+)$/); const tgt = m && parseSv(m[2]); if (!tgt) return false
  const op = m[1] || '=', c = cmpSv(ver, tgt)
  if (op === '=') return c === 0; if (op === '>') return c > 0; if (op === '>=') return c >= 0; if (op === '<') return c < 0; if (op === '<=') return c <= 0
  if (op === '~') return c >= 0 && cmpSv(ver, [tgt[0], tgt[1] + 1, 0, '']) < 0
  return c >= 0 && cmpSv(ver, tgt[0] > 0 ? [tgt[0] + 1, 0, 0, ''] : tgt[1] > 0 ? [0, tgt[1] + 1, 0, ''] : [0, 0, tgt[2] + 1, '']) < 0
}
export const satisfiesAliceEngine = (v, r) => !r || String(r).trim() === '*' || (Boolean(parseSv(v)) && String(r).split('||').some((b) => { const ts = b.trim().split(/\s+/).filter(Boolean); return ts.length > 0 && ts.every((t) => matchSv(parseSv(v), t)) }))
export const validatePluginCompatibility = (m, av = '24.1.0') => !m || typeof m !== 'object' ? { ok: true, error: '' } : (m.version !== undefined && !parseSv(m.version)) ? { ok: false, error: `invalid-plugin-version:${m.version}` } : (m.apiVersion !== undefined && m.apiVersion !== 1) ? { ok: false, error: `unsupported-api-version:${m.apiVersion}` } : (m.engines?.alice && !satisfiesAliceEngine(av, m.engines.alice)) ? { ok: false, error: `incompatible-alice-engine:${m.engines.alice}` } : { ok: true, error: '' }
const normOpts = (raw) => { if (!Array.isArray(raw) || raw.length > 64) return null; const s = new Set(), o = []; for (const it of raw) { const id = String(Array.isArray(it) ? it[0] ?? '' : it ?? ''), lb = String(Array.isArray(it) ? it[1] ?? id : id).slice(0, 80); if (!id || id.length > 64 || s.has(id)) return null; s.add(id); o.push([id, lb]) } return o }
export function validateConfigSchema(raw) {
  if (raw == null) return null
  if (typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1 || !Array.isArray(raw.fields) || raw.fields.length > 32) throw new Error('invalid configSchema')
  const seen = new Set(), fields = []
  for (const f of raw.fields) {
    if (!f || typeof f.key !== 'string' || !f.key || BAD_CFG.has(f.key) || seen.has(f.key) || !CFG_TYPES.has(f.type)) throw new Error(`invalid configSchema field:${f?.key}`)
    seen.add(f.key); const o = { key: f.key, type: f.type, label: String(f.label || f.key).slice(0, 64) }
    if (f.description) o.description = String(f.description).slice(0, 140)
    if (f.type === 'number') { if (Number.isFinite(f.min)) o.min = +f.min; if (Number.isFinite(f.max)) o.max = +f.max; if (Number.isFinite(f.step) && f.step > 0) o.step = +f.step }
    else if (f.type === 'string' || f.type === 'secret') { if (Number.isInteger(f.maxLength) && f.maxLength > 0) o.maxLength = Math.min(4096, f.maxLength); if (f.type === 'secret' && f.default !== undefined && f.default !== '') throw new Error(`secret default forbidden:${f.key}`) }
    else if (f.type === 'select' || f.type === 'tracks') { const op = normOpts(f.options); if (!op) throw new Error(`invalid options:${f.key}`); o.options = op }
    if (f.default !== undefined && f.type !== 'secret') o.default = f.default
    fields.push(o)
  }
  return { v: 1, fields }
}
function chkCfgVal(f, v) {
  if (f.type === 'boolean') { if (typeof v !== 'boolean') throw new Error(`invalid-boolean:${f.key}`) }
  else if (f.type === 'number') { if (typeof v !== 'number' || !Number.isFinite(v) || (f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) throw new Error(`invalid-number:${f.key}`) }
  else if (f.type === 'string' || f.type === 'secret') { if (typeof v !== 'string' || v.length > (f.maxLength || (f.type === 'secret' ? 512 : 256))) throw new Error(`invalid-string:${f.key}`) }
  else if (f.type === 'select') { if (typeof v !== 'string' || !(f.options || []).some(([i]) => i === v)) throw new Error(`invalid-option:${f.key}`) }
  else if (f.type === 'tracks') { const al = new Set((f.options || []).map(([i]) => i)), s = new Set(); if (!Array.isArray(v)) throw new Error(`invalid-tracks:${f.key}`); for (const i of v) { if (typeof i !== 'string' || !al.has(i) || s.has(i)) throw new Error(`invalid-track-id:${f.key}`); s.add(i) } }
}
export function mergeConfig(cur = {}, patch = {}, schema = null) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('invalid-config')
  const fm = schema?.fields ? new Map(schema.fields.map((f) => [f.key, f])) : null, next = {}
  if (cur && typeof cur === 'object') for (const [k, v] of Object.entries(cur)) if (!BAD_CFG.has(k)) next[k] = Array.isArray(v) ? [...v] : v
  for (const [k, v] of Object.entries(patch)) {
    if (BAD_CFG.has(k)) throw new Error('invalid-config-key')
    const f = fm?.get(k) || null; if (fm && !f) throw new Error(`invalid-config-key:${k}`)
    if (f?.type === 'secret' || ((!f || f.type === 'string') && SECRET_KEY_RE.test(k))) { if (v === '' || v === '[REDACTED]') continue; if (typeof v !== 'string') throw new Error(`invalid-secret:${k}`) }
    if (f) chkCfgVal(f, v)
    next[k] = Array.isArray(v) ? [...v] : v
  }
  return next
}
const isInsideDir = (baseReal, targetReal) => { const rel = relative(baseReal, targetReal); return Boolean(rel) && !rel.startsWith('..') && !rel.includes(':') && resolve(baseReal, rel) === targetReal }
export function sanitizeConfig(obj, schemaOrSeen = null, maybeSeen = null) {
  const leg = schemaOrSeen instanceof WeakSet, schema = leg ? null : schemaOrSeen, seen = leg ? schemaOrSeen : (maybeSeen || new WeakSet())
  const fm = schema?.fields ? new Map(schema.fields.map((f) => [f.key, f])) : null
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj
  if (seen.has(obj)) return '[Circular]'
  seen.add(obj)
  if (Array.isArray(obj)) return obj.slice(0, 64).map((v) => sanitizeConfig(v, null, seen))
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    const f = fm?.get(k) || null
    out[k] = ((f?.type === 'secret' || ((!f || f.type === 'string') && SECRET_KEY_RE.test(k))) && v !== '' && v != null) ? '[REDACTED]' : sanitizeConfig(v, null, seen)
  }
  return out
}

function normalizeInject(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean).map(String)
  if (raw && typeof raw === 'object' && Array.isArray(raw.required)) {
    return raw.required.filter(Boolean).map(String)
  }
  return []
}

function chkReg(p, dir, root, label) {
  const s = lstatSync(p)
  if (s.isSymbolicLink() || (dir ? !s.isDirectory() : !s.isFile())) throw new Error(`${label} must be a regular non-symlink ${dir ? 'dir' : 'file'}`)
  const r = realpathSync.native(p)
  if (root && !isInsideDir(root, r)) throw new Error(`${label} escapes allowed root`)
  return r
}

function readAndValidateManifest(dirPath, manifestPath, extRootReal = '') {
  const realDir = chkReg(dirPath, true, extRootReal, `plugin directory ${basename(dirPath)}`)
  const realManifest = chkReg(manifestPath, false, realDir, 'alice-plugin.json')
  const raw = JSON.parse(readFileSync(realManifest, 'utf8'))
  if (!raw || typeof raw !== 'object') throw new Error('alice-plugin.json must be an object')
  for (const reqField of ['id', 'version', 'entry', 'icon']) {
    if (typeof raw[reqField] !== 'string' || !raw[reqField].trim()) {
      throw new Error(reqField === 'icon' ? 'missing-plugin-icon: alice-plugin.json missing required field: icon' : `alice-plugin.json missing required field: ${reqField}`)
    }
  }
  const candidateEntry = resolve(realDir, raw.entry)
  if (!isInsideDir(realDir, candidateEntry)) {
    throw new Error(`alice-plugin.json entry escapes plugin directory: ${raw.entry}`)
  }
  if (!existsSync(candidateEntry)) {
    throw new Error(`alice-plugin.json entry not found: ${raw.entry}`)
  }
  const realEntry = chkReg(candidateEntry, false, realDir, `entry ${raw.entry}`)
  const iconCheck = resolveAndValidatePluginIconFile(realDir, raw.icon.trim(), extRootReal)
  if (!iconCheck.ok) {
    throw new Error(`invalid-plugin-icon: ${iconCheck.error}`)
  }
  return {
    id: raw.id.trim(),
    version: raw.version.trim(),
    entryPath: realEntry,
    iconRel: iconCheck.relPath,
    iconPath: iconCheck.absPath,
    iconMime: iconCheck.mime,
    iconHash: iconCheck.sha256.slice(0, 12),
    deps: normalizeInject(raw.inject || raw.deps),
    provides: Array.isArray(raw.provides) ? raw.provides.filter(Boolean).map(String) : [],
    displayName: raw.displayName ? String(raw.displayName) : '',
    description: raw.description ? String(raw.description) : '',
    apiVersion: raw.apiVersion,
    engines: raw.engines && typeof raw.engines === 'object' ? raw.engines : null,
    configSchema: validateConfigSchema(raw.configSchema),
  }
}

export function hashFileSafe(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex')
  } catch {
    return ''
  }
}

function walkDirSafe(dirPath, onFile) {
  const realBase = realpathSync(dirPath)
  const walk = (cur) => {
    for (const name of readdirSync(cur).sort()) {
      if (name === '.DS_Store' || name === 'Thumbs.db') continue
      const full = join(cur, name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) continue
      const realFull = realpathSync(full)
      if (!isInsideDir(realBase, realFull)) continue
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) onFile(relative(realBase, realFull).replace(/\\/g, '/'), realFull)
    }
  }
  walk(realBase)
}

export function hashDirSafe(dirPath) {
  try {
    const parts = []
    walkDirSafe(dirPath, (rel, realFull) => { parts.push(`${rel}:${hashFileSafe(realFull)}\n`) })
    return createHash('sha256').update(parts.join(''), 'utf8').digest('hex')
  } catch {
    return ''
  }
}

export function createPluginLoader({ kernel, stateDir, pluginsDir = '', aliceVersion = '24.1.0', log = () => {}, onChanged = () => {} }) {
  const extDir = pluginsDir !== '' ? pluginsDir : join(homedir(), '.thzh-alice', 'plugins')
  const stateFile = stateDir ? join(stateDir, 'plugins-state.json') : ''

  // id -> Record
  const registry = new Map()
  let rescanSeq = 0
  const mErr = (error) => ({ ok: false, error })
  const wakeLife = (rec) => {
    if (!rec?._lifeWakeups) return
    for (const fn of [...rec._lifeWakeups]) { try { fn() } catch {} }
  }
  const bumpLife = (rec) => {
    const seq = (rec.lifecycleSeq = (rec.lifecycleSeq || 0) + 1)
    wakeLife(rec)
    return seq
  }
  const isOwnFork = (id, rec, fork, lifeSeq) => Boolean(
    fork && registry.get(id) === rec && rec.fork === fork && kernel.getFork(id) === fork
    && (lifeSeq === undefined || rec.lifecycleSeq === lifeSeq),
  )
  const acquireEsmRev = (rec) => {
    if ((rec.esmRev || 0) >= ESM_RELOAD_CAP) {
      throw new Error(`ESM 热重载已达安全上限 (${ESM_RELOAD_CAP} 次)，请重启核心释放模块图内存`)
    }
    if ((rec.esmRev || 0) >= ESM_RELOAD_WARN) {
      log(`PLUGIN-ESM-RELOAD-WARN id=${rec.id} rev=${rec.esmRev}/${ESM_RELOAD_CAP}`)
    }
    return ++rec.esmRev
  }
  const sameArr = (a = [], b = []) => a.length === b.length && a.every((v, i) => v === b[i])
  const disableFailedFork = (rec, fork, err, lifeSeq) => {
    const own = () => isOwnFork(rec.id, rec, fork, lifeSeq)
    if (!own()) return false
    if (fork.ctx || fork.fiber) fork.stop({ keepDesired: false })
    else fork.desiredEnabled = false
    if (!own()) return false
    fork.lastError = err
    if (fork.runtimeState !== 'quarantined') fork.runtimeState = 'error'
    rec.desiredEnabled = false
    rec.lastError = err
    const fd = rec.pointerDigest || rec.fileHash || ''
    if (fd) rec.failedDigest = fd
    return true
  }
  const settleFailedRestart = (rec, fork, err) => {
    if (!isOwnFork(rec.id, rec, fork)) return
    rec.config = fork._committedConfig || fork.config
    if (!fork._restartTxnSeq && (fork.runtimeState === 'error' || fork.runtimeState === 'quarantined' || !fork.desiredEnabled) && (fork.desiredEnabled || rec.desiredEnabled)) {
      if (disableFailedFork(rec, fork, fork.lastError || err || 'recovery-failed')) {
        saveState()
        notifyChanged(`plugin:recovery-failed:${rec.id}`)
      }
    }
  }
  const untrackOwn = (id, fork) => {
    if (fork && kernel.getFork(id) === fork) kernel.untrackFork(id)
  }
  const statSafe = (p) => {
    try { return { ok: true, st: lstatSync(p) } } catch (e) {
      return e?.code === 'ENOENT' ? { ok: false, missing: true } : { ok: false, missing: false, err: e }
    }
  }
  const watchAsyncStart = (rec, fork, lifeSeq) => {
    if (!fork) return
    const seen = new WeakSet()
    const failAndPersist = (err) => {
      if (disableFailedFork(rec, fork, err, lifeSeq)) {
        saveState()
        notifyChanged(`plugin:start-failed:${rec.id}`)
      }
    }
    const observe = () => {
      if (!isOwnFork(rec.id, rec, fork, lifeSeq)) {
        if (fork._onFiberChange === observe) fork._onFiberChange = null
        return
      }
      if (fork._restartTxnSeq) return
      const p = (!fork._startSettled && fork._pendingStart)
        || (fork.fiber && !fork.fiber._mountSettled && fork.fiber._mountPromise)
        || null
      if (p && !seen.has(p)) {
        seen.add(p)
        const pCtx = fork.ctx
        const pGen = fork.fiber?.generation ?? 0
        Promise.resolve(p).then((res) => {
          if (!isOwnFork(rec.id, rec, fork, lifeSeq) || fork._restartTxnSeq) return
          if ((fork.ctx !== pCtx && !(fork.ctx === null && !res?.stale)) || (fork.fiber && fork.fiber.generation !== pGen && res?.stale)) return
          if ((res && !res.ok && !res.stale) || fork.runtimeState === 'error' || fork.runtimeState === 'quarantined') {
            failAndPersist(fork.lastError || res?.error || 'async-start-failed')
          }
        }).catch(() => {})
      }
      if (!p && (fork.runtimeState === 'error' || fork.runtimeState === 'quarantined')) {
        failAndPersist(fork.lastError || 'async-start-failed')
      }
    }
    fork._onFiberChange = observe
    observe()
  }
  const chkCycle = (id, deps, provides) => {
    const cyc = kernel.detectDependencyCycle([...[...registry.values()].filter((r) => r.id !== id).map((r) => ({ id: r.id, deps: r.deps, provides: r.provides })), { id, deps, provides }], id)
    return cyc ? cyc.join(' -> ') : ''
  }
  const failReload = (rec, error = 'stale-reload') => ({ ok: false, id: rec.id, applied: 'failed', esmRev: rec.esmRev, runtimeState: rec.fork?.runtimeState || 'stopped', error, revision: kernel.revision })
  let persisted = stateFile ? (safeLoadJson(stateFile, { plugins: {} }) || { plugins: {} }) : { plugins: {} }
  if (!persisted.plugins || typeof persisted.plugins !== 'object') persisted.plugins = {}

  const saveState = () => {
    if (!stateFile) return
    const snap = { version: 1, updatedAt: Date.now(), plugins: { ...persisted.plugins } }
    for (const [id, rec] of registry) {
      const entry = {
        enabled: rec.fork ? rec.fork.desiredEnabled : Boolean(rec.desiredEnabled),
        config: rec.fork ? (rec.fork._committedConfig || rec.fork.config) : rec.config,
      }
      if (rec.failedDigest) entry.failedDigest = rec.failedDigest
      snap.plugins[id] = entry
    }
    persisted = snap
    try { atomicWriteJson(stateFile, snap) } catch (e) { log(`PLUGIN-STATE-SAVE-ERR ${_safeErrMsg(e, 'save-failed')}`) }
  }

  const notifyChanged = (reason) => {
    const rev = kernel.bumpRevision(reason)
    try { onChanged({ revision: rev, reason }) } catch {}
    return rev
  }

  const registerBuiltin = (pluginDef, opts = {}) => {
    const id = String(opts.id || pluginDef?.name || '').trim()
    if (!id) throw new Error('builtin plugin requires name/id')
    const iconCheck = validateBuiltinIconSvg(pluginDef?.icon)
    if (!iconCheck.ok) throw new Error(`builtin plugin ${id} missing/invalid icon: ${iconCheck.error}`)
    const saved = persisted.plugins[id]
    const defaultEnabled = opts.defaultEnabled !== false
    const desiredEnabled = typeof saved?.enabled === 'boolean' ? saved.enabled : defaultEnabled
    const config = { ...(pluginDef.defaultConfig || {}), ...(opts.config || {}), ...(saved?.config || {}) }
    const deps = normalizeInject(pluginDef.inject)
    const provides = Array.isArray(pluginDef.provides) ? [...pluginDef.provides] : []

    const rec = {
      id,
      displayName: String(pluginDef.displayName || id),
      description: String(pluginDef.description || ''),
      category: String(pluginDef.category || 'feature'),
      version: String(pluginDef.version || '1.0.0'),
      source: 'builtin',
      filePath: '',
      dirPath: '',
      fileHash: '',
      iconSvg: String(pluginDef.icon).trim(),
      iconRel: '',
      iconMime: 'image/svg+xml',
      iconHash: iconCheck.sha256.slice(0, 12),
      esmRev: 0,
      loaded: true,
      pluginDef,
      fork: null,
      defaultEnabled,
      desiredEnabled,
      config,
      configSchema: validateConfigSchema(pluginDef.configSchema),
      deps,
      provides,
      lastError: '',
      metricsFn: typeof pluginDef.getMetrics === 'function' ? pluginDef.getMetrics : null,
    }
    registry.set(id, rec)

    const fork = kernel.root.plugin(
      { ...pluginDef, name: id },
      config,
      { id, desiredEnabled, autoStart: desiredEnabled },
    )
    kernel.trackFork(fork)
    rec.fork = fork
    if (desiredEnabled) watchAsyncStart(rec, fork, bumpLife(rec))
    return rec
  }

  const discoverExternalFiles = () => {
    const emptyPreserved = new Set()
    if (!extDir) return { extRootReal: '', items: [], rejected: [], authoritative: true, preservedIds: emptyPreserved, preservedPaths: new Set() }
    const extSt = statSafe(extDir)
    if (!extSt.ok) {
      if (extSt.missing) return { extRootReal: '', items: [], rejected: [], authoritative: true, preservedIds: emptyPreserved, preservedPaths: new Set() }
      return { extRootReal: '', items: [], rejected: [{ id: 'plugins-root', error: _safeErrMsg(extSt.err, 'pluginsDir-unreadable') }], authoritative: false, preservedIds: emptyPreserved, preservedPaths: new Set() }
    }
    let extRootReal = ''
    try { extRootReal = chkReg(extDir, true, '', 'pluginsDir') } catch (e) {
      return { extRootReal: '', items: [], rejected: e?.message?.includes('symlink') ? [{ id: 'plugins-root', error: 'pluginsDir must not be a symlink' }] : [{ id: 'plugins-root', error: _safeErrMsg(e, 'pluginsDir-unreadable') }], authoritative: false, preservedIds: emptyPreserved, preservedPaths: new Set() }
    }
    const items = []
    const rejected = []
    const preservedIds = new Set()
    const preservedPaths = new Set()
    let authoritative = true
    let entries
    try { entries = readdirSync(extRootReal) } catch (e) {
      return { extRootReal, items: [], rejected: [{ id: 'plugins-root', error: _safeErrMsg(e, 'readdir-failed') }], authoritative: false, preservedIds, preservedPaths }
    }
    const pointerIds = new Set()
    const pointersDir = join(extRootReal, 'pointers')
    const versionsDir = join(extRootReal, 'versions')
    const pDirSt = statSafe(pointersDir)
    const vDirSt = statSafe(versionsDir)
    if (!pDirSt.ok && !pDirSt.missing) {
      authoritative = false
      rejected.push({ id: 'plugins-pointers', error: _safeErrMsg(pDirSt.err, 'pointers-stat-failed') })
    }
    if (!vDirSt.ok && !vDirSt.missing) {
      authoritative = false
      rejected.push({ id: 'plugins-versions', error: _safeErrMsg(vDirSt.err, 'versions-stat-failed') })
    }
    const versionsReady = vDirSt.ok && !vDirSt.st.isSymbolicLink() && vDirSt.st.isDirectory()
    if (pDirSt.ok && !pDirSt.st.isSymbolicLink() && pDirSt.st.isDirectory()) {
      try {
        for (const pid of readdirSync(pointersDir).sort()) {
          if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(pid)) continue
          const ptrVerRoot = resolve(join(versionsDir, pid))
          const preservePtr = (error) => {
            preservedIds.add(pid)
            preservedPaths.add(ptrVerRoot)
            rejected.push({ id: pid, error })
          }
          const pFile = join(pointersDir, pid, 'current.json')
          const pFileSt = statSafe(pFile)
          if (!pFileSt.ok) {
            if (!pFileSt.missing) {
              authoritative = false
              preservePtr(_safeErrMsg(pFileSt.err, 'pointer-stat-failed'))
            }
            continue
          }
          if (!versionsReady) {
            authoritative = false
            preservePtr(vDirSt.missing ? 'versions directory missing' : 'versions directory invalid')
            continue
          }
          try {
            chkReg(pFile, false, '', 'pointer')
            const ptr = JSON.parse(readFileSync(pFile, 'utf8'))
            if (!ptr || typeof ptr !== 'object' || !/^[0-9a-f]{64}$/i.test(String(ptr.digest || ''))) {
              preservePtr('invalid pointer digest')
              continue
            }
            const verDir = join(versionsDir, pid, ptr.digest)
            const verSt = statSafe(verDir)
            if (!verSt.ok) {
              preservePtr(verSt.missing ? 'pointer target version missing' : _safeErrMsg(verSt.err, 'version-stat-failed'))
              continue
            }
            const realVerDir = chkReg(verDir, true, extRootReal, 'version')
            const manifestPath = join(realVerDir, 'alice-plugin.json')
            const mSt = statSafe(manifestPath)
            if (!mSt.ok && !mSt.missing) { preservePtr(_safeErrMsg(mSt.err, 'manifest-stat-failed')); continue }
            const entryRel = String(ptr.entry || 'index.mjs').replace(/\\/g, '/')
            const entryAbs = resolve(realVerDir, entryRel)
            if (!isInsideDir(realVerDir, entryAbs)) { preservePtr('pointer entry escapes version dir'); continue }
            items.push({
              id: pid,
              filePath: entryAbs,
              dirPath: realVerDir,
              manifestPath: mSt.ok ? resolve(manifestPath) : '',
              pointerEnabled: ptr.enabled === true,
              pointerDigest: String(ptr.digest || ''),
              isPointer: true,
              pointerId: pid,
            })
            pointerIds.add(pid)
          } catch (e) {
            if (e?.code !== 'ENOENT' || existsSync(pFile)) preservePtr(_safeErrMsg(e, 'invalid version pointer'))
            else rejected.push({ id: pid, error: e?.message || 'invalid version pointer' })
          }
        }
      } catch (e) {
        authoritative = false
        rejected.push({ id: 'plugins-pointers', error: _safeErrMsg(e, 'pointers-unreadable') })
      }
    }
    for (const name of entries.sort()) {
      if (name.startsWith('.') || name.startsWith('_') || name === 'pointers' || name === 'versions') continue
      const candId = basename(name).replace(/\.(?:mjs|js)$/i, '')
      if (pointerIds.has(name) || pointerIds.has(candId)) continue
      const full = join(extRootReal, name)
      const fullSt = statSafe(full)
      if (!fullSt.ok) {
        if (!fullSt.missing) { preservedIds.add(candId); preservedPaths.add(resolve(full)); rejected.push({ id: candId, error: _safeErrMsg(fullSt.err, 'lstat-failed') }) }
        continue
      }
      const st = fullSt.st
      if (st.isSymbolicLink()) {
        rejected.push({ id: candId, error: `symlink forbidden: ${name}` })
        continue
      }
      let realFull = ''
      try { realFull = realpathSync(full) } catch (e) {
        if (e?.code !== 'ENOENT') { preservedIds.add(candId); preservedPaths.add(resolve(full)); rejected.push({ id: candId, error: _safeErrMsg(e, 'realpath-failed') }) }
        continue
      }
      if (!isInsideDir(extRootReal, realFull)) {
        rejected.push({ id: candId, error: `path escapes pluginsDir: ${name}` })
        continue
      }
      if (st.isFile() && /\.(?:mjs|js)$/i.test(name)) {
        items.push({ id: candId, filePath: realFull, dirPath: '', manifestPath: '' })
      } else if (st.isDirectory()) {
        const manifestPath = join(realFull, 'alice-plugin.json')
        const idx = join(realFull, 'index.mjs')
        const mSt = statSafe(manifestPath)
        if (!mSt.ok && !mSt.missing) {
          preservedIds.add(name); preservedPaths.add(realFull); rejected.push({ id: name, error: _safeErrMsg(mSt.err, 'manifest-stat-failed') })
          continue
        }
        if (mSt.ok) {
          items.push({ id: name, filePath: resolve(idx), dirPath: realFull, manifestPath: resolve(manifestPath) })
          continue
        }
        const idxRes = statSafe(idx)
        if (!idxRes.ok) {
          if (!idxRes.missing) { preservedIds.add(name); preservedPaths.add(realFull); rejected.push({ id: name, error: _safeErrMsg(idxRes.err, 'lstat-entry-failed') }) }
          continue
        }
        const idxSt = idxRes.st
        if (idxSt.isSymbolicLink() || !idxSt.isFile()) {
          rejected.push({ id: name, error: `symlink entry forbidden: ${name}/index.mjs` })
          continue
        }
        let realIdx = ''
        try { realIdx = realpathSync(idx) } catch (e) {
          if (e?.code !== 'ENOENT') { preservedIds.add(name); preservedPaths.add(realFull); rejected.push({ id: name, error: _safeErrMsg(e, 'realpath-entry-failed') }) }
          continue
        }
        if (!isInsideDir(realFull, realIdx)) {
          rejected.push({ id: name, error: `entry escapes plugin dir: ${name}/index.mjs` })
          continue
        }
        items.push({ id: name, filePath: realIdx, dirPath: realFull, manifestPath: '' })
      }
    }
    return { extRootReal, items, rejected, authoritative, preservedIds, preservedPaths }
  }

  let stageRoot = ''
  let stageSeq = 0
  const loadExternalModule = async (filePath, rev = 1, allowedRootReal = '', dirPath = '') => {
    const realFile = chkReg(filePath, false, allowedRootReal, 'plugin entry')
    let stageDir = ''
    let url = pathToFileURL(realFile).href + `?alice_rev=${rev}&t=${Date.now()}`
    if (dirPath) {
      const realDir = chkReg(dirPath, true, allowedRootReal, 'plugin dir')
      if (!isInsideDir(realDir, realFile)) throw new Error('entry escapes plugin dir')
      if (!stageRoot) {
        stageRoot = mkdtempSync(join(tmpdir(), 'alice-esm-'))
        STAGE_ROOTS.add(stageRoot)
        if (!stageExitHooked) {
          stageExitHooked = true
          process.once('exit', () => { for (const d of STAGE_ROOTS) try { rmSync(d, { recursive: true, force: true }) } catch {} })
        }
      }
      stageDir = join(stageRoot, `${rev}_${++stageSeq}`)
      mkdirSync(stageDir, { recursive: true })
      walkDirSafe(realDir, (rel, src) => {
        const dst = join(stageDir, rel)
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
      })
      url = pathToFileURL(join(stageDir, relative(realDir, realFile))).href
    }
    try {
      const mod = await import(url)
      return mod?.default && typeof mod.default === 'object' ? mod.default : mod
    } catch (err) {
      if (stageDir) { try { rmSync(stageDir, { recursive: true, force: true }) } catch {} }
      throw err
    }
  }

  const mountLoadedExternal = async (rec, extRootReal = '', opts = null) => {
    const expectedFilePath = rec.filePath
    const expectedDirPath = rec.dirPath
    const expectedFileHash = rec.fileHash
    const nextEsmRev = acquireEsmRev(rec)
    const importP = loadExternalModule(expectedFilePath, nextEsmRev, extRootReal, expectedDirPath)
    let def
    if (opts?.expectedLifeSeq !== undefined) {
      importP.catch(() => {})
      if (!rec._lifeWakeups) rec._lifeWakeups = new Set()
      let wakeFn = null
      const cancelP = new Promise((resolve) => {
        wakeFn = () => {
          if (registry.get(rec.id) !== rec || rec.lifecycleSeq !== opts.expectedLifeSeq || !rec.desiredEnabled) {
            resolve(null)
          }
        }
        rec._lifeWakeups.add(wakeFn)
      })
      try {
        def = await Promise.race([importP, cancelP])
      } finally {
        rec._lifeWakeups.delete(wakeFn)
      }
      if (def === null) return null
    } else {
      def = await importP
    }
    if (registry.get(rec.id) !== rec) return null
    if (opts?.expectedLifeSeq !== undefined && (rec.lifecycleSeq !== opts.expectedLifeSeq || !rec.desiredEnabled)) return null
    if (rec.filePath !== expectedFilePath || rec.dirPath !== expectedDirPath || rec.fileHash !== expectedFileHash) return null
    if (rec.loaded && rec.fork) return rec.fork
    if (typeof def?.apply !== 'function' && typeof def !== 'function') {
      throw new Error('external module missing apply(ctx, config)')
    }
    let nextIconSvg = rec.iconSvg || ''
    let nextIconMime = rec.iconMime || ''
    let nextIconHash = rec.iconHash || ''
    if (!rec.iconRel) {
      const iconCheck = validateBuiltinIconSvg(def?.icon)
      if (!iconCheck.ok) throw new Error(`missing-plugin-icon: ${iconCheck.error}`)
      nextIconSvg = String(def.icon).trim()
      nextIconMime = 'image/svg+xml'
      nextIconHash = iconCheck.sha256.slice(0, 12)
    }
    const id = rec.id
    const deps = normalizeInject(def.inject)
    const provides = Array.isArray(def.provides) ? [...def.provides] : []
    const cyc = chkCycle(id, deps, provides)
    if (cyc) throw new Error(`dependency cycle detected: ${cyc}`)
    const saved = persisted.plugins[id]
    const config = { ...(def.defaultConfig || {}), ...(saved?.config || {}), ...(rec.config || {}) }
    const modSchema = def.configSchema !== undefined ? validateConfigSchema(def.configSchema) : null
    kernel.markExternalPlugin?.(id)
    const fork = kernel.root.plugin({ ...def, name: id }, config, { id, desiredEnabled: true, autoStart: false })
    kernel.trackFork(fork)
    rec.loaded = true
    rec.pluginDef = def
    rec.iconSvg = nextIconSvg
    rec.iconMime = nextIconMime
    rec.iconHash = nextIconHash
    rec.displayName = String(rec.displayName || def.displayName || id)
    rec.description = String(rec.description || def.description || `外部扩展 (${basename(rec.filePath)})`)
    rec.version = String(rec.version || def.version || '0.1.0')
    rec.deps = deps
    rec.provides = provides
    rec.config = config
    rec.moduleConfigSchema = modSchema
    rec.configSchema = modSchema || rec.manifestConfigSchema || null
    rec.metricsFn = typeof def.getMetrics === 'function' ? def.getMetrics : null
    rec.fork = fork
    rec.desiredEnabled = true
    const started = fork.start()
    if (registry.get(id) !== rec || kernel.getFork(id) !== fork) {
      fork.dispose()
      untrackOwn(id, fork)
      if (registry.get(id) === rec && rec.fork === fork) rec.fork = kernel.getFork(id)
      return null
    }
    const effSeq = opts?.expectedLifeSeq ?? rec.lifecycleSeq
    if (opts?.expectedLifeSeq !== undefined && (rec.lifecycleSeq !== opts.expectedLifeSeq || !rec.desiredEnabled)) {
      if (!rec.desiredEnabled && (fork.ctx || fork.runtimeState === 'active')) fork.stop({ keepDesired: false })
      rec.lastError = fork.lastError || ''
      return null
    }
    kernel.flush()
    if (!isOwnFork(id, rec, fork, effSeq)) {
      if (registry.get(id) === rec && rec.fork === fork && kernel.getFork(id) !== fork) rec.fork = kernel.getFork(id)
      return null
    }
    if (!started || (fork.runtimeState !== 'active' && fork.runtimeState !== 'blocked')) {
      disableFailedFork(rec, fork, fork.lastError || 'external-start-failed', effSeq)
    } else {
      watchAsyncStart(rec, fork, effSeq)
    }
    rec.lastError = fork.lastError || ''
    return fork
  }

  const rescanExternal = async () => {
    const myScanSeq = ++rescanSeq
    const { extRootReal, items: found, rejected, authoritative = true, preservedIds = new Set(), preservedPaths = new Set() } = discoverExternalFiles()
    const foundIds = new Set()
    const seenCanonicalIds = new Set()
    const added = []
    const updated = []
    const removed = []
    const errors = [...rejected]

    const findExternal = (item, targetPath = item.filePath, candId = item.id) => {
      for (const rec of registry.values()) {
        if (rec.source === 'external' && ((item.dirPath && rec.dirPath === item.dirPath) || rec.filePath === targetPath || rec.filePath === item.filePath)) return rec
      }
      for (const rec of registry.values()) {
        if (rec.source === 'external' && (rec.id === candId || rec.id === item.id)) return rec
      }
      return null
    }
    const markExistingFound = (item, manifestId = '') => {
      const hit = findExternal(item, item.filePath, manifestId || item.id)
      if (hit) foundIds.add(hit.id)
    }

    for (const item of found) {
      if (myScanSeq !== rescanSeq) break
      let targetFilePath = item.filePath
      let manifest = null
      if (item.manifestPath) {
        try {
          manifest = readAndValidateManifest(item.dirPath, item.manifestPath, extRootReal)
          const compat = validatePluginCompatibility(manifest, aliceVersion)
          if (!compat.ok) {
            markExistingFound(item, manifest.id)
            errors.push({ id: manifest.id, error: compat.error })
            log(`PLUGIN-EXT-COMPAT-ERR id=${manifest.id} err=${compat.error}`)
            continue
          }
          targetFilePath = manifest.entryPath
        } catch (err) {
          const msg = _safeErrMsg(err, 'invalid-manifest')
          markExistingFound(item, manifest?.id)
          errors.push({ id: item.id, error: `invalid manifest: ${msg}` })
          log(`PLUGIN-EXT-MANIFEST-ERR id=${item.id} err=${msg}`)
          continue
        }
      }

      if (item.dirPath) {
        const dSt = statSafe(item.dirPath)
        if (!dSt.ok) {
          if (!dSt.missing) { markExistingFound(item, manifest?.id); errors.push({ id: manifest?.id || item.id, error: _safeErrMsg(dSt.err, 'dir-unreadable') }) }
          continue
        }
      }
      const tSt = statSafe(targetFilePath)
      if (!tSt.ok) {
        if (!tSt.missing) { markExistingFound(item, manifest?.id); errors.push({ id: manifest?.id || item.id, error: _safeErrMsg(tSt.err, 'entry-unreadable') }) }
        continue
      }
      const fileHash = item.dirPath ? hashDirSafe(item.dirPath) : hashFileSafe(targetFilePath)
      const id = String(manifest?.id || item.id).trim()
      if (id && seenCanonicalIds.has(id)) {
        errors.push({ id, error: `duplicate plugin source: ${id}` })
        continue
      }
      if (id) seenCanonicalIds.add(id)
      const existing = findExternal(item, targetFilePath, id)
      if (existing) {
        if (existing.isPointer && !item.isPointer && (preservedIds.has(existing.id) || (existing.pointerId && preservedIds.has(existing.pointerId)))) {
          errors.push({ id: existing.id, error: `legacy source cannot override preserved pointer: ${existing.id}` })
          continue
        }
        foundIds.add(existing.id)
        if (myScanSeq < (existing.discoveredScanSeq || 0)) continue
        existing.discoveredScanSeq = myScanSeq
        if (manifest && manifest.id !== existing.id) {
          errors.push({ id: existing.id, error: `manifest id mismatch: ${manifest.id}` })
          log(`PLUGIN-EXT-ID-MISMATCH id=${existing.id} manifestId=${manifest.id}`)
          continue
        }
        const pathChanged = existing.filePath !== targetFilePath || existing.dirPath !== (item.dirPath || '')
        const changed = pathChanged || Boolean(fileHash && fileHash !== existing.fileHash)
        const isEnabled = Boolean(existing.fork ? existing.fork.desiredEnabled : existing.desiredEnabled)
        if (existing.loaded && isEnabled && (changed || existing.codeReloadInFlight > 0)) {
          const r = await reloadPlugin(existing.id, null, {
            candidateFilePath: targetFilePath,
            candidateDirPath: item.dirPath || '',
            candidateManifest: manifest,
            candidateHasManifest: Boolean(item.manifestPath),
            candidateHash: fileHash,
            candidatePointerDigest: item.pointerDigest || '',
            candidateIsPointer: Boolean(item.isPointer),
            candidatePointerId: item.pointerId || '',
          })
          if (r.ok) updated.push(existing.id)
          else errors.push({ id: existing.id, error: r.error })
        } else {
          existing.codeReloadSeq = (existing.codeReloadSeq || 0) + 1
          if (changed && (!existing.loaded || !isEnabled)) {
            if (manifest) {
              const cyc = chkCycle(existing.id, manifest.deps, manifest.provides)
              if (cyc) {
                errors.push({ id: existing.id, error: `dependency cycle detected: ${cyc}` })
                continue
              }
            }
            bumpLife(existing)
            existing.deps = manifest ? manifest.deps : []
            existing.provides = manifest ? manifest.provides : []
            if (!existing.loaded) {
              existing.desiredEnabled = false
            } else {
              existing.fork?.dispose()
              untrackOwn(existing.id, existing.fork)
              existing.fork = null
              existing.loaded = false
              existing.pluginDef = null
              existing.moduleConfigSchema = null
              existing.metricsFn = null
            }
          }
          if (manifest) {
            existing.manifestConfigSchema = manifest.configSchema || null
            existing.configSchema = existing.moduleConfigSchema || existing.manifestConfigSchema || null
            existing.displayName = String(manifest.displayName || existing.displayName)
            existing.description = String(manifest.description || existing.description)
            existing.version = String(manifest.version || existing.version)
            existing.iconRel = manifest.iconRel || ''
            existing.iconMime = manifest.iconMime || ''
            existing.iconHash = manifest.iconHash || ''
            existing.iconSvg = ''
          } else if (!item.manifestPath) {
            existing.manifestConfigSchema = null
            existing.configSchema = existing.moduleConfigSchema || null
          }
          if (changed) {
            const prevDig = existing.pointerDigest || existing.fileHash || ''
            const nextDig = item.pointerDigest || fileHash || ''
            existing.filePath = targetFilePath
            existing.dirPath = item.dirPath || ''
            existing.fileHash = fileHash
            existing.pointerDigest = item.pointerDigest || ''
            if (nextDig !== prevDig) existing.failedDigest = ''
            updated.push(existing.id)
          }
        }
        continue
      }

      if (!id || registry.has(id)) {
        errors.push({ id: id || item.id, error: `duplicate or invalid plugin id: ${id}` })
        continue
      }

      if (manifest) {
        const preCyc = chkCycle(manifest.id, manifest.deps, manifest.provides)
        if (preCyc) {
          errors.push({ id: manifest.id, error: `dependency cycle detected: ${preCyc}` })
          continue
        }
      }

      foundIds.add(id)
      const saved = persisted.plugins[id]
      const effDigest = item.pointerDigest || fileHash || ''
      const suppressed = Boolean(saved?.enabled === false && saved?.failedDigest && saved.failedDigest === effDigest)
      // External plugins default strictly to disabled (NO import/execution during discovery!).
      const desiredEnabled = suppressed ? false : (typeof item.pointerEnabled === 'boolean' ? item.pointerEnabled : (saved?.enabled === true))
      const rec = {
        id,
        displayName: String(manifest?.displayName || id),
        description: String(manifest?.description || `外部扩展 (${basename(targetFilePath)})`),
        category: 'external',
        version: String(manifest?.version || '0.0.0'),
        source: 'external',
        filePath: targetFilePath,
        dirPath: item.dirPath || '',
        fileHash,
        iconSvg: '',
        iconRel: manifest?.iconRel || '',
        iconMime: manifest?.iconMime || '',
        iconHash: manifest?.iconHash || '',
        pointerDigest: item.pointerDigest || '',
        pointerId: item.pointerId || '',
        isPointer: Boolean(item.isPointer),
        failedDigest: saved?.failedDigest || '',
        esmRev: 0,
        loaded: false,
        pluginDef: null,
        fork: null,
        defaultEnabled: false,
        desiredEnabled,
        config: { ...(saved?.config || {}) },
        manifestConfigSchema: manifest?.configSchema || null,
        moduleConfigSchema: null,
        configSchema: manifest?.configSchema || null,
        deps: manifest ? manifest.deps : [],
        provides: manifest ? manifest.provides : [],
        discoveredScanSeq: myScanSeq,
        lastError: '',
        metricsFn: null,
      }
      kernel.markExternalPlugin?.(id)
      registry.set(id, rec)

      if (desiredEnabled) {
        const myLifeSeq = (rec.lifecycleSeq = (rec.lifecycleSeq || 0) + 1)
        try {
          const fork = await mountLoadedExternal(rec, extRootReal, { expectedLifeSeq: myLifeSeq })
          if (fork) {
            if (fork.runtimeState === 'error' || fork.runtimeState === 'quarantined' || !fork.desiredEnabled) {
              errors.push({ id, error: fork.lastError || 'external-start-failed' })
              saveState()
              log(`PLUGIN-EXT-ERR id=${id} err=${fork.lastError || 'external-start-failed'}`)
            } else {
              added.push(id)
              log(`PLUGIN-EXT-LOADED id=${id} sha256=${fileHash.slice(0, 12)}`)
            }
          } else if (registry.get(id) === rec && rec.lifecycleSeq === myLifeSeq && !rec.loaded) {
            rec.desiredEnabled = false
          }
        } catch (err) {
          const msg = _safeErrMsg(err, 'external-mount-failed')
          if (registry.get(id) === rec && rec.lifecycleSeq === myLifeSeq) {
            rec.lastError = msg
            rec.desiredEnabled = false
            const fd = rec.pointerDigest || rec.fileHash || ''
            if (fd) rec.failedDigest = fd
            saveState()
          }
          errors.push({ id, error: msg })
          log(`PLUGIN-EXT-ERR id=${id} err=${msg}`)
        }
      } else {
        added.push(id)
        log(`PLUGIN-EXT-DISCOVERED id=${id} state=stopped sha256=${fileHash.slice(0, 12)}`)
      }
    }

    // 清理磁盘上已删除的外部插件
    const isPreserved = (rec) => {
      if (preservedIds.has(rec.id) || (rec.pointerId && preservedIds.has(rec.pointerId))) return true
      for (const p of preservedPaths) {
        if (rec.dirPath === p || rec.filePath === p) return true
        if (rec.dirPath && isInsideDir(p, rec.dirPath)) return true
        if (rec.filePath && isInsideDir(p, rec.filePath)) return true
      }
      return false
    }
    if (authoritative && myScanSeq === rescanSeq) {
      for (const [id, rec] of [...registry]) {
        if (myScanSeq !== rescanSeq) break
        if (rec.source === 'external' && !foundIds.has(id) && !isPreserved(rec) && (rec.discoveredScanSeq || 0) <= myScanSeq) {
          const oldFork = rec.fork
          rec.fork = null
          rec.loaded = false
          rec.codeReloadSeq = (rec.codeReloadSeq || 0) + 1
          bumpLife(rec)
          registry.delete(id)
          delete persisted.plugins[id]
          untrackOwn(id, oldFork)
          removed.push(id)
          log(`PLUGIN-EXT-REMOVED id=${id}`)
          oldFork?.dispose()
        }
      }
    }

    kernel.flush()
    if (added.length || updated.length || removed.length) {
      saveState()
      notifyChanged('plugins:rescan')
    }
    return { ok: errors.length === 0, added, updated, removed, errors, revision: kernel.revision }
  }

  const startPlugin = (id) => {
    const rec = registry.get(id)
    if (!rec) return mErr(`unknown plugin: ${id}`)
    kernel.clearFault(id)
    rec.failedDigest = ''
    const myLifeSeq = bumpLife(rec)

    // Lazy-import unloaded external plugin ONLY when explicitly started!
    if (rec.source === 'external' && !rec.loaded) {
      rec.desiredEnabled = true
      return (async () => {
        try {
          const extRootReal = extDir && existsSync(extDir) ? realpathSync(extDir) : ''
          const fork = await mountLoadedExternal(rec, extRootReal, { expectedLifeSeq: myLifeSeq })
          if (!fork || !isOwnFork(id, rec, fork, myLifeSeq)) {
            if (registry.get(id) === rec && rec.lifecycleSeq === myLifeSeq && !rec.loaded) {
              rec.desiredEnabled = false
              saveState()
            }
            return { ok: false, id, runtimeState: rec.fork?.runtimeState || 'stopped', error: 'start-cancelled', revision: kernel.revision }
          }
          kernel.flush()
          if (!isOwnFork(id, rec, fork, myLifeSeq)) {
            return { ok: false, id, runtimeState: rec.fork?.runtimeState || 'stopped', error: 'start-cancelled', revision: kernel.revision }
          }
          saveState()
          const rev = notifyChanged(`plugin:start:${id}`)
          return {
            ok: fork.runtimeState === 'active' || fork.runtimeState === 'blocked',
            id,
            runtimeState: fork.runtimeState,
            missingDeps: fork.missingDeps,
            error: fork.lastError || '',
            revision: rev,
          }
        } catch (err) {
          const msg = _safeErrMsg(err, 'external-start-failed')
          if (registry.get(id) === rec && rec.lifecycleSeq === myLifeSeq) {
            rec.lastError = msg
            rec.desiredEnabled = false
            const fd = rec.pointerDigest || rec.fileHash || ''
            if (fd) rec.failedDigest = fd
            saveState()
          }
          return { ok: false, id, runtimeState: 'error', error: msg, revision: kernel.revision }
        }
      })()
    }

    if (!rec.fork) return mErr(`unknown plugin: ${id}`)
    const fork = rec.fork
    const owns = () => isOwnFork(id, rec, fork, myLifeSeq)
    const ok = fork.start()
    if (!owns()) return { ok: false, id, runtimeState: rec.fork?.runtimeState || 'stopped', error: 'start-cancelled', revision: kernel.revision }
    kernel.flush()
    if (!owns()) return { ok: false, id, runtimeState: rec.fork?.runtimeState || 'stopped', error: 'start-cancelled', revision: kernel.revision }
    const startOk = ok && (fork.runtimeState === 'active' || fork.runtimeState === 'blocked')
    if (!startOk) {
      if (!disableFailedFork(rec, fork, fork.lastError || 'start-failed', myLifeSeq)) {
        return { ok: false, id, runtimeState: rec.fork?.runtimeState || 'stopped', error: 'start-cancelled', revision: kernel.revision }
      }
    } else {
      watchAsyncStart(rec, fork, myLifeSeq)
    }
    rec.desiredEnabled = Boolean(fork.desiredEnabled)
    saveState()
    const rev = notifyChanged(`plugin:start:${id}`)
    return { ok: startOk, id, runtimeState: fork.runtimeState, missingDeps: fork.missingDeps, error: fork.lastError || '', revision: rev }
  }

  const stopPlugin = (id) => {
    const rec = registry.get(id)
    if (!rec) return mErr(`unknown plugin: ${id}`)
    bumpLife(rec)
    rec.desiredEnabled = false
    if (rec.fork) rec.fork.stop({ keepDesired: false })
    kernel.flush()
    saveState()
    const rev = notifyChanged(`plugin:stop:${id}`)
    const hint = id === 'console'
      ? '控制台 GUI 插件已停用（主代理仍 Headless 运行）。恢复命令：POST /__alice/plugins/console/start'
      : ''
    return { ok: true, id, runtimeState: rec.fork?.runtimeState || 'stopped', hint, revision: rev }
  }

  const reloadPlugin = async (id, nextConfig = null, opts = null) => {
    const rec = registry.get(id)
    if (!rec) return { ok: false, error: `unknown plugin: ${id}` }

    // Config-only update path: validate + merge secrets safely, never reimport code, never save on failure
    if (nextConfig !== null && nextConfig !== undefined) {
      let merged
      try {
        const rawCur = rec.fork ? (rec.fork._committedConfig || rec.fork.config) : rec.config
        merged = mergeConfig(rawCur, nextConfig, rec.configSchema || null)
      } catch (err) {
        return { ok: false, id, error: _safeErrMsg(err, 'invalid-config'), runtimeState: rec.fork?.runtimeState || 'stopped', revision: kernel.revision }
      }
      kernel.clearFault(id)
      if (rec.source === 'external' && !rec.loaded) {
        rec.config = merged
        saveState()
        const rev = notifyChanged(`plugin:config:${id}`)
        return { ok: true, id, applied: 'saved', esmRev: rec.esmRev, runtimeState: 'stopped', error: '', revision: rev }
      }
      if (!rec.fork) return { ok: false, error: `unknown plugin: ${id}` }
      const startForkCfg = rec.fork
      const upd = await startForkCfg.updateAsync(merged, {
        replace: true,
        onCommit: () => {
          if (isOwnFork(id, rec, startForkCfg)) rec.config = startForkCfg._committedConfig || startForkCfg.config
        },
      })
      if (!upd.ok || !isOwnFork(id, rec, startForkCfg)) {
        if (!upd.ok) settleFailedRestart(rec, startForkCfg, upd.error)
        return failReload(rec, !upd.ok ? (upd.error || 'config-update-failed') : 'stale-reload')
      }
      rec.config = startForkCfg._committedConfig || startForkCfg.config
      kernel.flush()
      saveState()
      const rev = notifyChanged(`plugin:config:${id}`)
      return { ok: true, id, applied: upd.applied, esmRev: rec.esmRev, runtimeState: startForkCfg.runtimeState, error: '', revision: rev }
    }

    const myCodeSeq = (rec.codeReloadSeq = (rec.codeReloadSeq || 0) + 1)
    kernel.clearFault(id)
    const isStoppedExt = rec.source === 'external' && !(rec.fork ? rec.fork.desiredEnabled : rec.desiredEnabled)
    if (!isStoppedExt && !rec.fork) return mErr(`unknown plugin: ${id}`)
    const startFork = rec.fork

    let stagedReload = null
    if (rec.source === 'external') {
      let candFilePath = opts?.candidateFilePath || rec.filePath
      const candDirPath = opts?.candidateDirPath !== undefined ? opts.candidateDirPath : rec.dirPath
      if (candFilePath || candDirPath) {
        let preManifest = null
        let preHasManifest = false
        let preExplicitNoManifest = false
        const extRootReal = extDir && existsSync(extDir) ? realpathSync(extDir) : ''
        const chkM = (m) => {
          if (m.id !== id) return mErr(`manifest id mismatch: ${m.id}`)
          const c = validatePluginCompatibility(m, aliceVersion)
          return c.ok ? null : mErr(c.error)
        }
        if (opts && Object.prototype.hasOwnProperty.call(opts, 'candidateHasManifest')) {
          preHasManifest = Boolean(opts.candidateHasManifest)
          preExplicitNoManifest = !opts.candidateHasManifest
          preManifest = opts.candidateManifest || null
          if (preHasManifest) {
            if (!preManifest || typeof preManifest !== 'object') return mErr('invalid candidate manifest')
            const me = chkM(preManifest); if (me) return me
            if (!preManifest.entryPath || typeof preManifest.entryPath !== 'string') return mErr('candidate manifest missing entryPath')
            if (!existsSync(preManifest.entryPath)) return mErr(`candidate entry not found: ${basename(preManifest.entryPath)}`)
            try {
              const re = chkReg(preManifest.entryPath, false, extRootReal, 'candidate entry')
              if (candDirPath && existsSync(candDirPath) && !isInsideDir(realpathSync.native(candDirPath), re)) return mErr('candidate entry escapes plugin dir')
              candFilePath = re
            } catch (err) {
              return mErr(`candidate entry unusable: ${_safeErrMsg(err, 'entry-unusable')}`)
            }
          } else if (candDirPath && !opts.candidateFilePath) {
            candFilePath = join(candDirPath, 'index.mjs')
          }
        } else if (candDirPath) {
          const candManifestPath = join(candDirPath, 'alice-plugin.json')
          if (existsSync(candManifestPath)) {
            try {
              preManifest = readAndValidateManifest(candDirPath, candManifestPath, extRootReal)
              const me = chkM(preManifest); if (me) return me
              candFilePath = preManifest.entryPath
              preHasManifest = true
            } catch (err) {
              return mErr(`reload import failed (kept previous instance): ${_safeErrMsg(err, 'manifest-error')}`)
            }
          } else {
            preExplicitNoManifest = true
            candFilePath = join(candDirPath, 'index.mjs')
          }
        }
        let realCandDir = ''
        if (candDirPath) {
          try { realCandDir = chkReg(candDirPath, true, extRootReal, 'candidate dir') } catch (err) {
            return mErr(`candidate dir unusable: ${_safeErrMsg(err, 'dir-unusable')}`)
          }
        }
        if (!candFilePath || !existsSync(candFilePath)) return mErr(`candidate entry not found: ${candFilePath ? basename(candFilePath) : '(empty)'}`)
        try { candFilePath = chkReg(candFilePath, false, realCandDir || extRootReal, 'candidate entry') } catch (err) {
          return mErr(`candidate entry unusable: ${_safeErrMsg(err, 'entry-unusable')}`)
        }
        if (candFilePath) {
          const curHash = opts?.candidateHash || (realCandDir ? hashDirSafe(realCandDir) : hashFileSafe(candFilePath))
          if (!curHash) return mErr('candidate hash failed')
          const candPointerDigest = opts && Object.prototype.hasOwnProperty.call(opts, 'candidatePointerDigest')
            ? String(opts.candidatePointerDigest || '')
            : (rec.pointerDigest || '')
          const pathChanged = candFilePath !== rec.filePath || (realCandDir || candDirPath) !== rec.dirPath
          const needsImport = pathChanged || Boolean(curHash && curHash !== rec.fileHash)
          if (isStoppedExt) {
            if (preManifest) {
              const cyc = chkCycle(id, preManifest.deps, preManifest.provides)
              if (cyc) return mErr(`reload rejected (dependency cycle detected): ${cyc}`)
            }
            const nextDeps = preManifest ? preManifest.deps : []
            const nextProvides = preManifest ? preManifest.provides : []
            const nextManSchema = preHasManifest ? (preManifest?.configSchema || null) : (preExplicitNoManifest ? null : rec.manifestConfigSchema)
            const metaChanged = needsImport
              || candPointerDigest !== (rec.pointerDigest || '')
              || !sameArr(nextDeps, rec.deps || [])
              || !sameArr(nextProvides, rec.provides || [])
              || (preExplicitNoManifest && Boolean(rec.manifestConfigSchema))
              || Boolean(preManifest && (
                (preManifest.displayName && String(preManifest.displayName) !== rec.displayName)
                || (preManifest.description && String(preManifest.description) !== rec.description)
                || (preManifest.version && String(preManifest.version) !== rec.version)
                || JSON.stringify(nextManSchema) !== JSON.stringify(rec.manifestConfigSchema || null)
              ))
            if (!metaChanged && rec.loaded && rec.fork) {
              return { ok: true, id, applied: 'saved', esmRev: rec.esmRev, runtimeState: 'stopped', error: '', revision: kernel.revision }
            }
            const prevDig = rec.pointerDigest || rec.fileHash || ''
            const nextDig = candPointerDigest || curHash || ''
            bumpLife(rec)
            const oldFork = rec.fork
            oldFork?.dispose()
            untrackOwn(id, oldFork)
            rec.fork = null
            rec.loaded = false
            rec.pluginDef = null
            rec.moduleConfigSchema = null
            rec.metricsFn = null
            rec.deps = nextDeps
            rec.provides = nextProvides
            rec.manifestConfigSchema = nextManSchema
            rec.configSchema = rec.manifestConfigSchema || null
            if (preManifest) {
              rec.displayName = String(preManifest.displayName || rec.displayName)
              rec.description = String(preManifest.description || rec.description)
              rec.version = String(preManifest.version || rec.version)
              rec.iconRel = preManifest.iconRel || ''
              rec.iconMime = preManifest.iconMime || ''
              rec.iconHash = preManifest.iconHash || ''
              rec.iconSvg = ''
            }
            rec.filePath = candFilePath
            rec.dirPath = realCandDir || candDirPath
            rec.fileHash = curHash
            rec.pointerDigest = candPointerDigest
            if (opts && Object.prototype.hasOwnProperty.call(opts, 'candidateIsPointer')) rec.isPointer = Boolean(opts.candidateIsPointer)
            if (opts && Object.prototype.hasOwnProperty.call(opts, 'candidatePointerId')) rec.pointerId = String(opts.candidatePointerId || '')
            if (nextDig !== prevDig) rec.failedDigest = ''
            saveState()
            const rev = notifyChanged(`plugin:reload:${id}`)
            return { ok: true, id, applied: 'saved', esmRev: rec.esmRev, runtimeState: 'stopped', error: '', revision: rev }
          }
          if (needsImport) {
            try {
              const nextEsmRev = acquireEsmRev(rec)
              const nextDef = await loadExternalModule(candFilePath, nextEsmRev, extRootReal, realCandDir || candDirPath)
              if (!isOwnFork(id, rec, startFork) || rec.codeReloadSeq !== myCodeSeq) {
                return failReload(rec)
              }
              if (typeof nextDef?.apply !== 'function' && typeof nextDef !== 'function') return mErr('reloaded module missing apply(ctx, config)')
              let nextIconSvg = preManifest ? '' : (rec.iconSvg || '')
              let nextIconRel = preManifest ? (preManifest.iconRel || '') : (preExplicitNoManifest ? '' : (rec.iconRel || ''))
              let nextIconMime = preManifest ? (preManifest.iconMime || '') : (preExplicitNoManifest ? '' : (rec.iconMime || ''))
              let nextIconHash = preManifest ? (preManifest.iconHash || '') : (preExplicitNoManifest ? '' : (rec.iconHash || ''))
              if (!nextIconRel) {
                const iconCheck = validateBuiltinIconSvg(nextDef?.icon)
                if (!iconCheck.ok) return mErr(`reload rejected (missing/invalid icon): ${iconCheck.error}`)
                nextIconSvg = String(nextDef.icon).trim()
                nextIconMime = 'image/svg+xml'
                nextIconHash = iconCheck.sha256.slice(0, 12)
              }
              const nextDeps = normalizeInject(nextDef.inject)
              const nextProvides = Array.isArray(nextDef.provides) ? [...nextDef.provides] : []
              const cyc = chkCycle(id, nextDeps, nextProvides)
              if (cyc) return mErr(`reload rejected (dependency cycle detected): ${cyc}`)
              const nextModuleSchema = nextDef.configSchema !== undefined ? validateConfigSchema(nextDef.configSchema) : null
              const nextManifestSchema = preHasManifest ? (preManifest?.configSchema || null) : (preExplicitNoManifest ? null : rec.manifestConfigSchema)
              stagedReload = {
                filePath: candFilePath,
                dirPath: realCandDir || candDirPath,
                pluginDef: nextDef,
                deps: nextDeps,
                provides: nextProvides,
                manifestConfigSchema: nextManifestSchema,
                moduleConfigSchema: nextModuleSchema,
                configSchema: nextModuleSchema || nextManifestSchema || null,
                displayName: String(nextDef.displayName || preManifest?.displayName || rec.displayName),
                description: String(nextDef.description || preManifest?.description || rec.description),
                version: String(nextDef.version || preManifest?.version || rec.version),
                iconSvg: nextIconSvg,
                iconRel: nextIconRel,
                iconMime: nextIconMime,
                iconHash: nextIconHash,
                metricsFn: typeof nextDef.getMetrics === 'function' ? nextDef.getMetrics : null,
                fileHash: curHash,
                pointerDigest: candPointerDigest,
                ...(opts && Object.prototype.hasOwnProperty.call(opts, 'candidateIsPointer') ? { isPointer: Boolean(opts.candidateIsPointer) } : {}),
                ...(opts && Object.prototype.hasOwnProperty.call(opts, 'candidatePointerId') ? { pointerId: String(opts.candidatePointerId || '') } : {}),
              }
            } catch (err) {
              return mErr(`reload import failed (kept previous instance): ${_safeErrMsg(err, 'manifest-error')}`)
            }
          }
        }
      }
    }

    if (!isOwnFork(id, rec, startFork) || rec.codeReloadSeq !== myCodeSeq) {
      return failReload(rec)
    }
    const nextForkDef = stagedReload ? { ...stagedReload.pluginDef, name: id } : null
    let committedMeta = false
    const commitMetadata = () => {
      if (committedMeta || !isOwnFork(id, rec, startFork)) return
      if (nextForkDef && startFork._committedPluginDef !== nextForkDef) return
      committedMeta = true
      if (stagedReload) {
        const prevDig = rec.pointerDigest || rec.fileHash || ''
        const nextDig = stagedReload.pointerDigest || stagedReload.fileHash || ''
        rec.filePath = stagedReload.filePath
        rec.dirPath = stagedReload.dirPath
        rec.fileHash = stagedReload.fileHash
        rec.pointerDigest = stagedReload.pointerDigest
        if ('isPointer' in stagedReload) rec.isPointer = stagedReload.isPointer
        if ('pointerId' in stagedReload) rec.pointerId = stagedReload.pointerId
        if (nextDig !== prevDig) rec.failedDigest = ''
        rec.pluginDef = stagedReload.pluginDef
        rec.displayName = stagedReload.displayName
        rec.description = stagedReload.description
        rec.version = stagedReload.version
        rec.iconSvg = stagedReload.iconSvg
        rec.iconRel = stagedReload.iconRel
        rec.iconMime = stagedReload.iconMime
        rec.iconHash = stagedReload.iconHash
        rec.manifestConfigSchema = stagedReload.manifestConfigSchema
        rec.moduleConfigSchema = stagedReload.moduleConfigSchema
        rec.configSchema = stagedReload.configSchema
        rec.deps = stagedReload.deps
        rec.provides = stagedReload.provides
        rec.metricsFn = stagedReload.metricsFn
      }
      rec.config = startFork._committedConfig || startFork.config
    }
    if (stagedReload) rec.codeReloadInFlight = (rec.codeReloadInFlight || 0) + 1
    let upd
    try {
      upd = await startFork.updateAsync(startFork._committedConfig || startFork.config, {
        forceRestart: true,
        replace: true,
        nextPluginDef: nextForkDef,
        onCommit: commitMetadata,
      })
    } finally {
      if (stagedReload) rec.codeReloadInFlight = Math.max(0, (rec.codeReloadInFlight || 1) - 1)
    }
    if (!upd.ok || !isOwnFork(id, rec, startFork) || (nextForkDef && startFork._committedPluginDef !== nextForkDef)) {
      if (!upd.ok) settleFailedRestart(rec, startFork, upd.error)
      return failReload(rec, !upd.ok ? (upd.error || 'reload-failed') : 'stale-reload')
    }
    commitMetadata()
    rec.config = startFork._committedConfig || startFork.config
    kernel.flush()
    saveState()
    const rev = notifyChanged(`plugin:reload:${id}`)
    return {
      ok: true,
      id,
      applied: upd.applied,
      esmRev: rec.esmRev,
      runtimeState: rec.fork.runtimeState,
      error: rec.fork.lastError || '',
      revision: rev,
    }
  }

  const listPlugins = () => {
    const items = []
    for (const [id, rec] of registry) {
      const fork = rec.fork
      const fault = kernel.getFault(id)
      let metrics = null
      if (rec.metricsFn && fork?.runtimeState === 'active') {
        try { metrics = rec.metricsFn() } catch {}
      }
      items.push({
        id,
        displayName: rec.displayName,
        description: rec.description,
        category: rec.category,
        version: rec.version,
        source: rec.source,
        filePath: '', // Never expose local absolute filesystem paths via API.
        sha256: rec.fileHash || '',
        hasIcon: Boolean(rec.iconHash),
        iconHash: rec.iconHash || '',
        iconUrl: rec.iconHash ? `/__alice/plugins/${encodeURIComponent(id)}/icon?v=${rec.iconHash}` : '',
        loaded: Boolean(rec.loaded),
        esmRev: rec.esmRev,
        desiredEnabled: fork ? Boolean(fork.desiredEnabled) : Boolean(rec.desiredEnabled),
        runtimeState: fork?.runtimeState || 'stopped',
        deps: rec.deps,
        provides: rec.provides,
        missingDeps: fork?.missingDeps || [],
        config: sanitizeConfig(fork ? (fork._committedConfig || fork.config) : rec.config, rec.configSchema || null),
        configSchema: rec.configSchema || null,
        lastError: fork?.lastError || rec.lastError || fault?.lastError || '',
        fault,
        metrics,
        startedAt: fork?.startedAt || 0,
      })
    }
    const orderMap = { flagship: 0, core: 1, gui: 2, feature: 3, external: 4 }
    items.sort((a, b) => (orderMap[a.category] ?? 9) - (orderMap[b.category] ?? 9) || a.id.localeCompare(b.id))
    return items
  }

  const uninstallPlugin = async (id) => {
    const rec = registry.get(id)
    if (!rec) return { ok: true, id, removed: false }
    if (rec.source === 'builtin') return { ok: false, id, error: 'cannot-uninstall-builtin' }
    const myLifeSeq = bumpLife(rec)
    const oldFork = rec.fork
    rec.desiredEnabled = false
    rec.fork = null
    rec.loaded = false
    try { oldFork?.stop?.({ keepDesired: false }) } catch {}
    try { oldFork?.dispose?.() } catch {}
    untrackOwn(id, oldFork)
    if (registry.get(id) === rec && rec.lifecycleSeq === myLifeSeq) {
      registry.delete(id)
      delete persisted.plugins[id]
    }
    kernel.flush()
    saveState()
    const rev = notifyChanged(`plugin:uninstall:${id}`)
    return { ok: true, id, removed: true, revision: rev }
  }

  const iconCache = new Map()
  const getPluginIcon = (id) => {
    const pid = String(id || '').trim()
    const rec = registry.get(pid)
    if (!rec) return null
    if (rec.iconSvg) {
      const hit = iconCache.get(pid)
      if (hit && hit.src === rec.iconSvg) return hit.val
      const buf = Buffer.from(rec.iconSvg, 'utf8')
      const val = { mime: 'image/svg+xml', buf, hash: rec.iconHash || createHash('sha256').update(buf).digest('hex').slice(0, 12) }
      if (iconCache.size < 256) iconCache.set(pid, { src: rec.iconSvg, val })
      return val
    }
    if (rec.dirPath && rec.iconRel) {
      try {
        const st = lstatSync(join(rec.dirPath, rec.iconRel))
        if (!st.isSymbolicLink() && st.isFile()) {
          const sig = `${rec.dirPath}|${rec.iconRel}|${st.mtimeMs}|${st.size}`
          const hit = iconCache.get(pid)
          if (hit && hit.src === sig) return hit.val
          const extRootReal = extDir && existsSync(extDir) ? realpathSync.native(extDir) : ''
          const check = resolveAndValidatePluginIconFile(rec.dirPath, rec.iconRel, extRootReal)
          if (!check.ok) { iconCache.delete(pid); return null }
          const val = { mime: check.mime, buf: check.buf, hash: check.sha256.slice(0, 12) }
          if (iconCache.size < 256) iconCache.set(pid, { src: sig, val })
          return val
        }
      } catch { iconCache.delete(pid) }
    }
    return null
  }

  return {
    extDir,
    registerBuiltin,
    rescanExternal,
    startPlugin,
    stopPlugin,
    reloadPlugin,
    uninstallPlugin,
    listPlugins,
    getPluginIcon,
    getPlugin: (id) => registry.get(id) || null,
  }
}
