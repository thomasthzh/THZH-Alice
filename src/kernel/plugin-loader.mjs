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
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { atomicWriteJson, safeLoadJson } from '../state-store.mjs'

const ESM_RELOAD_WARN = 32
const ESM_RELOAD_CAP = 64
const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|private_key|auth|cookie|bearer|credential|key)/i

function isInsideDir(baseReal, targetReal) {
  const rel = relative(baseReal, targetReal)
  return Boolean(rel) && !rel.startsWith('..') && resolve(rel) !== targetReal
}

export function sanitizeConfig(obj, seen = new WeakSet()) {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj
  if (seen.has(obj)) return '[Circular]'
  seen.add(obj)
  if (Array.isArray(obj)) {
    return obj.slice(0, 64).map((v) => sanitizeConfig(v, seen))
  }
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEY_RE.test(k) && v !== '' && v !== null && v !== undefined) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = sanitizeConfig(v, seen)
    }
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

function readAndValidateManifest(dirPath, manifestPath, extRootReal = '') {
  const dirSt = lstatSync(dirPath)
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new Error(`plugin directory must not be a symlink: ${basename(dirPath)}`)
  }
  const realDir = realpathSync(dirPath)
  if (extRootReal && !isInsideDir(extRootReal, realDir)) {
    throw new Error(`plugin directory escapes plugins root: ${basename(dirPath)}`)
  }
  const mSt = lstatSync(manifestPath)
  if (mSt.isSymbolicLink() || !mSt.isFile()) {
    throw new Error('alice-plugin.json must be a regular non-symlink file')
  }
  const realManifest = realpathSync(manifestPath)
  if (!isInsideDir(realDir, realManifest)) {
    throw new Error('alice-plugin.json escapes plugin directory')
  }
  const raw = JSON.parse(readFileSync(realManifest, 'utf8'))
  if (!raw || typeof raw !== 'object') throw new Error('alice-plugin.json must be an object')
  for (const reqField of ['id', 'version', 'entry']) {
    if (typeof raw[reqField] !== 'string' || !raw[reqField].trim()) {
      throw new Error(`alice-plugin.json missing required field: ${reqField}`)
    }
  }
  const candidateEntry = resolve(realDir, raw.entry)
  if (!isInsideDir(realDir, candidateEntry)) {
    throw new Error(`alice-plugin.json entry escapes plugin directory: ${raw.entry}`)
  }
  if (!existsSync(candidateEntry)) {
    throw new Error(`alice-plugin.json entry not found: ${raw.entry}`)
  }
  const entrySt = lstatSync(candidateEntry)
  if (entrySt.isSymbolicLink() || !entrySt.isFile()) {
    throw new Error(`alice-plugin.json entry must be a regular non-symlink file: ${raw.entry}`)
  }
  const realEntry = realpathSync(candidateEntry)
  if (!isInsideDir(realDir, realEntry)) {
    throw new Error(`alice-plugin.json entry escapes plugin directory: ${raw.entry}`)
  }
  return {
    id: raw.id.trim(),
    version: raw.version.trim(),
    entryPath: realEntry,
    deps: normalizeInject(raw.inject || raw.deps),
    provides: Array.isArray(raw.provides) ? raw.provides.filter(Boolean).map(String) : [],
    displayName: raw.displayName ? String(raw.displayName) : '',
    description: raw.description ? String(raw.description) : '',
  }
}

export function hashFileSafe(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex')
  } catch {
    return ''
  }
}

export function hashDirSafe(dirPath) {
  try {
    const realBase = realpathSync(dirPath)
    const parts = []
    const walk = (cur) => {
      for (const name of readdirSync(cur).sort()) {
        if (name === '.DS_Store' || name === 'Thumbs.db') continue
        const full = join(cur, name)
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        const realFull = realpathSync(full)
        if (!isInsideDir(realBase, realFull)) continue
        if (st.isDirectory()) walk(full)
        else if (st.isFile()) {
          const rel = relative(realBase, realFull).replace(/\\/g, '/')
          parts.push(`${rel}:${hashFileSafe(realFull)}\n`)
        }
      }
    }
    walk(realBase)
    return createHash('sha256').update(parts.join(''), 'utf8').digest('hex')
  } catch {
    return ''
  }
}

export function createPluginLoader({ kernel, stateDir, pluginsDir = '', log = () => {}, onChanged = () => {} }) {
  const extDir = pluginsDir !== '' ? pluginsDir : join(homedir(), '.thzh-alice', 'plugins')
  const stateFile = stateDir ? join(stateDir, 'plugins-state.json') : ''

  // id -> Record
  const registry = new Map()
  let persisted = stateFile ? (safeLoadJson(stateFile, { plugins: {} }) || { plugins: {} }) : { plugins: {} }
  if (!persisted.plugins || typeof persisted.plugins !== 'object') persisted.plugins = {}

  const saveState = () => {
    if (!stateFile) return
    const snap = { version: 1, updatedAt: Date.now(), plugins: {} }
    for (const [id, rec] of registry) {
      snap.plugins[id] = {
        enabled: rec.fork ? rec.fork.desiredEnabled : Boolean(rec.desiredEnabled),
        config: rec.fork ? rec.fork.config : rec.config,
      }
    }
    persisted = snap
    try { atomicWriteJson(stateFile, snap) } catch (e) { log(`PLUGIN-STATE-SAVE-ERR ${e?.message || e}`) }
  }

  const notifyChanged = (reason) => {
    const rev = kernel.bumpRevision(reason)
    try { onChanged({ revision: rev, reason }) } catch {}
    return rev
  }

  const registerBuiltin = (pluginDef, opts = {}) => {
    const id = String(opts.id || pluginDef?.name || '').trim()
    if (!id) throw new Error('builtin plugin requires name/id')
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
      esmRev: 0,
      loaded: true,
      pluginDef,
      fork: null,
      defaultEnabled,
      desiredEnabled,
      config,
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
    return rec
  }

  const discoverExternalFiles = () => {
    if (!extDir || !existsSync(extDir)) return { extRootReal: '', items: [], rejected: [] }
    let extRootReal = ''
    try {
      const rootSt = lstatSync(extDir)
      if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
        return { extRootReal: '', items: [], rejected: [{ id: 'plugins-root', error: 'pluginsDir must not be a symlink' }] }
      }
      extRootReal = realpathSync(extDir)
    } catch {
      return { extRootReal: '', items: [], rejected: [] }
    }
    const items = []
    const rejected = []
    const entries = (() => { try { return readdirSync(extRootReal) } catch { return [] } })()
    const pointerIds = new Set()
    const pointersDir = join(extRootReal, 'pointers')
    const versionsDir = join(extRootReal, 'versions')
    if (existsSync(pointersDir) && existsSync(versionsDir)) {
      try {
        const pRootSt = lstatSync(pointersDir)
        const vRootSt = lstatSync(versionsDir)
        if (!pRootSt.isSymbolicLink() && pRootSt.isDirectory() && !vRootSt.isSymbolicLink() && vRootSt.isDirectory()) {
          for (const pid of readdirSync(pointersDir).sort()) {
            if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(pid)) continue
            const pFile = join(pointersDir, pid, 'current.json')
            if (!existsSync(pFile)) continue
            try {
              const pfSt = lstatSync(pFile)
              if (pfSt.isSymbolicLink() || !pfSt.isFile()) { rejected.push({ id: pid, error: 'pointer symlink forbidden' }); continue }
              const ptr = JSON.parse(readFileSync(pFile, 'utf8'))
              if (!ptr || !/^[0-9a-f]{64}$/i.test(String(ptr.digest || ''))) continue
              const verDir = join(versionsDir, pid, ptr.digest)
              if (!existsSync(verDir)) continue
              const vdSt = lstatSync(verDir)
              if (vdSt.isSymbolicLink() || !vdSt.isDirectory()) { rejected.push({ id: pid, error: 'version symlink forbidden' }); continue }
              const realVerDir = realpathSync(verDir)
              if (!isInsideDir(extRootReal, realVerDir)) { rejected.push({ id: pid, error: 'version escapes pluginsDir' }); continue }
              const manifestPath = join(realVerDir, 'alice-plugin.json')
              const entryRel = String(ptr.entry || 'index.mjs').replace(/\\/g, '/')
              items.push({
                id: pid,
                filePath: resolve(realVerDir, entryRel),
                dirPath: realVerDir,
                manifestPath: existsSync(manifestPath) ? resolve(manifestPath) : '',
                pointerEnabled: ptr.enabled === true,
              })
              pointerIds.add(pid)
            } catch {
              rejected.push({ id: pid, error: 'invalid version pointer' })
            }
          }
        }
      } catch {}
    }
    for (const name of entries.sort()) {
      if (name.startsWith('.') || name.startsWith('_') || name === 'pointers' || name === 'versions' || pointerIds.has(name)) continue
      const full = join(extRootReal, name)
      let st = null
      try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) {
        rejected.push({ id: basename(name).replace(/\.(?:mjs|js)$/i, ''), error: `symlink forbidden: ${name}` })
        continue
      }
      let realFull = ''
      try { realFull = realpathSync(full) } catch { continue }
      if (!isInsideDir(extRootReal, realFull)) {
        rejected.push({ id: basename(name).replace(/\.(?:mjs|js)$/i, ''), error: `path escapes pluginsDir: ${name}` })
        continue
      }
      if (st.isFile() && /\.(?:mjs|js)$/i.test(name)) {
        items.push({ id: basename(name).replace(/\.(?:mjs|js)$/i, ''), filePath: realFull, dirPath: '', manifestPath: '' })
      } else if (st.isDirectory()) {
        const manifestPath = join(realFull, 'alice-plugin.json')
        const idx = join(realFull, 'index.mjs')
        if (existsSync(manifestPath)) {
          items.push({ id: name, filePath: resolve(idx), dirPath: realFull, manifestPath: resolve(manifestPath) })
        } else if (existsSync(idx)) {
          let idxSt = null
          try { idxSt = lstatSync(idx) } catch { continue }
          if (idxSt.isSymbolicLink() || !idxSt.isFile()) {
            rejected.push({ id: name, error: `symlink entry forbidden: ${name}/index.mjs` })
            continue
          }
          const realIdx = realpathSync(idx)
          if (!isInsideDir(realFull, realIdx)) {
            rejected.push({ id: name, error: `entry escapes plugin dir: ${name}/index.mjs` })
            continue
          }
          items.push({ id: name, filePath: realIdx, dirPath: realFull, manifestPath: '' })
        }
      }
    }
    return { extRootReal, items, rejected }
  }

  const loadExternalModule = async (filePath, rev = 1, allowedRootReal = '') => {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('refused to import symlink or non-regular file')
    }
    const realFile = realpathSync(filePath)
    if (allowedRootReal && !isInsideDir(allowedRootReal, realFile)) {
      throw new Error('refused to import file escaping plugins root')
    }
    const url = pathToFileURL(realFile).href + `?alice_rev=${rev}&t=${Date.now()}`
    const mod = await import(url)
    return mod?.default && typeof mod.default === 'object' ? mod.default : mod
  }

  const mountLoadedExternal = async (rec, extRootReal = '') => {
    const def = await loadExternalModule(rec.filePath, Math.max(1, rec.esmRev + 1), extRootReal)
    if (typeof def?.apply !== 'function' && typeof def !== 'function') {
      throw new Error('external module missing apply(ctx, config)')
    }
    const id = rec.id
    const deps = normalizeInject(def.inject)
    const provides = Array.isArray(def.provides) ? [...def.provides] : []
    const allEntries = [...registry.values()]
      .filter((r) => r.id !== id)
      .map((r) => ({ id: r.id, deps: r.deps, provides: r.provides }))
    allEntries.push({ id, deps, provides })
    const cyc = kernel.detectDependencyCycle(allEntries)
    if (cyc) {
      throw new Error(`dependency cycle detected: ${cyc.join(' -> ')}`)
    }
    const saved = persisted.plugins[id]
    const config = { ...(def.defaultConfig || {}), ...(saved?.config || {}), ...(rec.config || {}) }
    rec.esmRev = Math.max(1, rec.esmRev + 1)
    rec.loaded = true
    rec.pluginDef = def
    rec.displayName = String(rec.displayName || def.displayName || id)
    rec.description = String(rec.description || def.description || `外部扩展 (${basename(rec.filePath)})`)
    rec.version = String(rec.version || def.version || '0.1.0')
    rec.deps = deps
    rec.provides = provides
    rec.config = config
    rec.metricsFn = typeof def.getMetrics === 'function' ? def.getMetrics : null
    kernel.markExternalPlugin?.(id)
    const fork = kernel.root.plugin({ ...def, name: id }, config, { id, desiredEnabled: true, autoStart: true })
    kernel.trackFork(fork)
    rec.fork = fork
    rec.desiredEnabled = true
    rec.lastError = fork.lastError || ''
    return fork
  }

  const rescanExternal = async () => {
    const { extRootReal, items: found, rejected } = discoverExternalFiles()
    const foundIds = new Set()
    const added = []
    const updated = []
    const removed = []
    const errors = [...rejected]

    for (const item of found) {
      let targetFilePath = item.filePath
      let manifest = null
      if (item.manifestPath) {
        try {
          manifest = readAndValidateManifest(item.dirPath, item.manifestPath, extRootReal)
          targetFilePath = manifest.entryPath
        } catch (err) {
          errors.push({ id: item.id, error: `invalid manifest: ${err?.message || err}` })
          log(`PLUGIN-EXT-MANIFEST-ERR id=${item.id} err=${err?.message || err}`)
          continue
        }
      }

      const fileHash = item.dirPath ? hashDirSafe(item.dirPath) : hashFileSafe(targetFilePath)
      const id = String(manifest?.id || item.id).trim()
      let existing = null
      for (const rec of registry.values()) {
        if (rec.source === 'external' && (rec.filePath === targetFilePath || rec.id === id)) {
          existing = rec
          break
        }
      }
      if (existing) {
        foundIds.add(existing.id)
        if (fileHash && fileHash !== existing.fileHash) {
          if (existing.loaded && existing.fork?.desiredEnabled) {
            const r = await reloadPlugin(existing.id)
            if (r.ok) updated.push(existing.id)
            else errors.push({ id: existing.id, error: r.error })
          } else {
            existing.fileHash = fileHash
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
        const preEntries = [...registry.values()].map((r) => ({ id: r.id, deps: r.deps, provides: r.provides }))
        preEntries.push({ id: manifest.id, deps: manifest.deps, provides: manifest.provides })
        const preCyc = kernel.detectDependencyCycle(preEntries)
        if (preCyc) {
          errors.push({ id: manifest.id, error: `dependency cycle detected: ${preCyc.join(' -> ')}` })
          continue
        }
      }

      foundIds.add(id)
      const saved = persisted.plugins[id]
      // External plugins default strictly to disabled (NO import/execution during discovery!).
      const desiredEnabled = typeof item.pointerEnabled === 'boolean' ? item.pointerEnabled : (saved?.enabled === true)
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
        esmRev: 0,
        loaded: false,
        pluginDef: null,
        fork: null,
        defaultEnabled: false,
        desiredEnabled,
        config: { ...(saved?.config || {}) },
        deps: manifest ? manifest.deps : [],
        provides: manifest ? manifest.provides : [],
        lastError: '',
        metricsFn: null,
      }
      kernel.markExternalPlugin?.(id)
      registry.set(id, rec)

      if (desiredEnabled) {
        try {
          await mountLoadedExternal(rec, extRootReal)
          added.push(id)
          log(`PLUGIN-EXT-LOADED id=${id} sha256=${fileHash.slice(0, 12)}`)
        } catch (err) {
          rec.lastError = String(err?.message || err)
          rec.desiredEnabled = false
          errors.push({ id, error: rec.lastError })
          log(`PLUGIN-EXT-ERR id=${id} err=${rec.lastError}`)
        }
      } else {
        added.push(id)
        log(`PLUGIN-EXT-DISCOVERED id=${id} state=stopped sha256=${fileHash.slice(0, 12)}`)
      }
    }

    // 清理磁盘上已删除的外部插件
    for (const [id, rec] of [...registry]) {
      if (rec.source === 'external' && !foundIds.has(id)) {
        rec.fork?.dispose()
        kernel.untrackFork(id)
        registry.delete(id)
        removed.push(id)
        log(`PLUGIN-EXT-REMOVED id=${id}`)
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
    if (!rec) return { ok: false, error: `unknown plugin: ${id}` }
    kernel.clearFault(id)

    // Lazy-import unloaded external plugin ONLY when explicitly started!
    if (rec.source === 'external' && !rec.loaded) {
      return (async () => {
        try {
          const extRootReal = extDir && existsSync(extDir) ? realpathSync(extDir) : ''
          const fork = await mountLoadedExternal(rec, extRootReal)
          kernel.flush()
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
          rec.lastError = String(err?.message || err)
          rec.desiredEnabled = false
          return { ok: false, id, runtimeState: 'error', error: rec.lastError, revision: kernel.revision }
        }
      })()
    }

    if (!rec.fork) return { ok: false, error: `unknown plugin: ${id}` }
    const ok = rec.fork.start()
    rec.desiredEnabled = Boolean(rec.fork.desiredEnabled)
    kernel.flush()
    saveState()
    const rev = notifyChanged(`plugin:start:${id}`)
    return { ok, id, runtimeState: rec.fork.runtimeState, missingDeps: rec.fork.missingDeps, error: rec.fork.lastError || '', revision: rev }
  }

  const stopPlugin = (id) => {
    const rec = registry.get(id)
    if (!rec) return { ok: false, error: `unknown plugin: ${id}` }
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

  const reloadPlugin = async (id, nextConfig = null) => {
    const rec = registry.get(id)
    if (!rec) return { ok: false, error: `unknown plugin: ${id}` }
    kernel.clearFault(id)

    if (rec.source === 'external' && !rec.loaded) {
      if (nextConfig && typeof nextConfig === 'object') {
        rec.config = { ...rec.config, ...nextConfig }
        saveState()
      }
      return { ok: true, id, esmRev: rec.esmRev, runtimeState: 'stopped', error: '', revision: kernel.revision }
    }
    if (!rec.fork) return { ok: false, error: `unknown plugin: ${id}` }

    if (rec.source === 'external' && rec.filePath && existsSync(rec.filePath)) {
      const curHash = rec.dirPath ? hashDirSafe(rec.dirPath) : hashFileSafe(rec.filePath)
      const needsImport = curHash && curHash !== rec.fileHash
      if (needsImport) {
        if (rec.esmRev >= ESM_RELOAD_CAP) {
          return { ok: false, error: `ESM 热重载已达安全上限 (${ESM_RELOAD_CAP} 次)，请重启核心释放模块图内存` }
        }
        if (rec.esmRev >= ESM_RELOAD_WARN) {
          log(`PLUGIN-ESM-RELOAD-WARN id=${id} rev=${rec.esmRev}/${ESM_RELOAD_CAP}`)
        }
        try {
          const extRootReal = extDir && existsSync(extDir) ? realpathSync(extDir) : ''
          const nextDef = await loadExternalModule(rec.filePath, rec.esmRev + 1, extRootReal)
          if (typeof nextDef?.apply !== 'function' && typeof nextDef !== 'function') {
            return { ok: false, error: 'reloaded module missing apply(ctx, config)' }
          }
          const nextDeps = normalizeInject(nextDef.inject)
          const nextProvides = Array.isArray(nextDef.provides) ? [...nextDef.provides] : []
          const allEntries = [...registry.values()].map((r) => (
            r.id === id
              ? { id, deps: nextDeps, provides: nextProvides }
              : { id: r.id, deps: r.deps, provides: r.provides }
          ))
          const cyc = kernel.detectDependencyCycle(allEntries)
          if (cyc) {
            return { ok: false, error: `reload rejected (dependency cycle detected): ${cyc.join(' -> ')}` }
          }
          rec.esmRev++
          rec.fileHash = curHash
          rec.pluginDef = nextDef
          rec.displayName = String(nextDef.displayName || rec.displayName)
          rec.description = String(nextDef.description || rec.description)
          rec.version = String(nextDef.version || rec.version)
          rec.deps = nextDeps
          rec.provides = nextProvides
          rec.fork.pluginDef = { ...nextDef, name: id }
        } catch (err) {
          return { ok: false, error: `reload import failed (kept previous instance): ${err?.message || err}` }
        }
      }
    }

    const ok = rec.fork.update(nextConfig || rec.fork.config)
    kernel.flush()
    saveState()
    const rev = notifyChanged(`plugin:reload:${id}`)
    return {
      ok,
      id,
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
        loaded: Boolean(rec.loaded),
        esmRev: rec.esmRev,
        desiredEnabled: fork ? Boolean(fork.desiredEnabled) : Boolean(rec.desiredEnabled),
        runtimeState: fork?.runtimeState || 'stopped',
        deps: rec.deps,
        provides: rec.provides,
        missingDeps: fork?.missingDeps || [],
        config: sanitizeConfig(fork ? fork.config : rec.config),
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
    rec.desiredEnabled = false
    try { rec.fork?.stop?.({ keepDesired: false }) } catch {}
    try { rec.fork?.dispose?.() } catch {}
    kernel.untrackFork(id)
    registry.delete(id)
    kernel.flush()
    saveState()
    const rev = notifyChanged(`plugin:uninstall:${id}`)
    return { ok: true, id, removed: true, revision: rev }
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
    getPlugin: (id) => registry.get(id) || null,
  }
}
