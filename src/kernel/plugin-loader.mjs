/**
 * THZH：上吧爱丽丝！v19.0 — AL-1S 插件加载器与外部扩展热重载管理器 (PluginLoader)
 *
 * 统一管理两类插件：
 *  1. 官方内置插件（flagship: sword-ap「光之剑·穿甲弹」 / gui: console, pet / feature: radar, tokscale, netlink, ops）
 *  2. 用户外部扩展目录（options.pluginsDir || ~/.thzh-alice/plugins/）下的本地 ESM 插件（*.mjs 或 <dir>/index.mjs）
 *
 * 工程硬约束：
 *  - 状态持久化严格落盘至当前实例的 join(stateDir, 'plugins-state.json')，隔离测试绝不污染生产配置；
 *  - 外部 ESM 热重载：配置变更优先走 fork.update() 不重导模块；文件哈希变更时才使用 ?rev=N 缓存破除重导，
 *    并设 32 版告警、64 版主线程热载硬上限防 V8 模块图内存泄漏；
 *  - 停用 GUI 插件（console / pet）绝不影响 /__alice/plugins/* 控制面接口，彻底杜绝控制台自锁！
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { atomicWriteJson, safeLoadJson } from '../state-store.mjs'

const ESM_RELOAD_WARN = 32
const ESM_RELOAD_CAP = 64
const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|private_key|auth|cookie|bearer|credential|key)/i

function sanitizeConfig(obj, depth = 0) {
  if (depth > 4 || obj === null || obj === undefined) return obj
  if (typeof obj !== 'object') return obj
  if (Array.isArray(obj)) return obj.slice(0, 64).map((v) => sanitizeConfig(v, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEY_RE.test(k) && v !== '' && v !== null && v !== undefined) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = sanitizeConfig(v, depth + 1)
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

function readAndValidateManifest(dirPath, manifestPath) {
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!raw || typeof raw !== 'object') throw new Error('alice-plugin.json must be an object')
  for (const reqField of ['id', 'version', 'entry']) {
    if (typeof raw[reqField] !== 'string' || !raw[reqField].trim()) {
      throw new Error(`alice-plugin.json missing required field: ${reqField}`)
    }
  }
  const entryPath = resolve(dirPath, raw.entry)
  const rel = relative(resolve(dirPath), entryPath)
  if (rel.startsWith('..') || resolve(rel) === entryPath) {
    throw new Error(`alice-plugin.json entry escapes plugin directory: ${raw.entry}`)
  }
  if (!existsSync(entryPath)) {
    throw new Error(`alice-plugin.json entry not found: ${raw.entry}`)
  }
  return {
    id: raw.id.trim(),
    version: raw.version.trim(),
    entryPath,
    deps: normalizeInject(raw.inject || raw.deps),
    provides: Array.isArray(raw.provides) ? raw.provides.filter(Boolean).map(String) : [],
    displayName: raw.displayName ? String(raw.displayName) : '',
    description: raw.description ? String(raw.description) : '',
  }
}

function hashFileSafe(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

export function createPluginLoader({ kernel, stateDir, pluginsDir = '', log = () => {}, onChanged = () => {} }) {
  const extDir = pluginsDir !== '' ? pluginsDir : join(homedir(), '.thzh-alice', 'plugins')
  const stateFile = stateDir ? join(stateDir, 'plugins-state.json') : ''

  // id -> Record { id, name, displayName, description, category, version, source, filePath, fileHash, esmRev, pluginDef, fork, defaultEnabled, config, provides, deps, locked }
  const registry = new Map()
  let persisted = stateFile ? (safeLoadJson(stateFile, { plugins: {} }) || { plugins: {} }) : { plugins: {} }
  if (!persisted.plugins || typeof persisted.plugins !== 'object') persisted.plugins = {}

  const saveState = () => {
    if (!stateFile) return
    const snap = { version: 1, updatedAt: Date.now(), plugins: {} }
    for (const [id, rec] of registry) {
      snap.plugins[id] = {
        enabled: rec.fork ? rec.fork.desiredEnabled : rec.defaultEnabled,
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
      category: String(pluginDef.category || 'feature'), // 'flagship' | 'core' | 'gui' | 'feature' | 'external'
      version: String(pluginDef.version || '1.0.0'),
      source: 'builtin',
      filePath: '',
      fileHash: '',
      esmRev: 0,
      pluginDef,
      fork: null,
      defaultEnabled,
      config,
      deps,
      provides,
      metricsFn: typeof pluginDef.getMetrics === 'function' ? pluginDef.getMetrics : null,
    }
    registry.set(id, rec)

    // 禁用插件通过 autoStart: false 直接跳过挂载，绝不瞬态执行 apply()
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
    if (!extDir || !existsSync(extDir)) return []
    const out = []
    let entries = []
    try { entries = readdirSync(extDir) } catch { return [] }
    for (const name of entries.sort()) {
      if (name.startsWith('.') || name.startsWith('_')) continue
      const full = join(extDir, name)
      let st = null
      try { st = statSync(full) } catch { continue }
      if (st.isFile() && /\.(?:mjs|js)$/i.test(name)) {
        out.push({ id: basename(name).replace(/\.(?:mjs|js)$/i, ''), filePath: resolve(full), dirPath: '', manifestPath: '' })
      } else if (st.isDirectory()) {
        const manifestPath = join(full, 'alice-plugin.json')
        const idx = join(full, 'index.mjs')
        if (existsSync(manifestPath)) {
          out.push({ id: name, filePath: resolve(idx), dirPath: resolve(full), manifestPath: resolve(manifestPath) })
        } else if (existsSync(idx)) {
          out.push({ id: name, filePath: resolve(idx), dirPath: resolve(full), manifestPath: '' })
        }
      }
    }
    return out
  }

  const loadExternalModule = async (filePath, rev = 1) => {
    const url = pathToFileURL(filePath).href + `?alice_rev=${rev}&t=${Date.now()}`
    const mod = await import(url)
    return mod?.default && typeof mod.default === 'object' ? mod.default : mod
  }

  const rescanExternal = async () => {
    const found = discoverExternalFiles()
    const foundIds = new Set()
    const added = []
    const updated = []
    const removed = []
    const errors = []

    for (const item of found) {
      let targetFilePath = item.filePath
      let manifest = null
      if (item.manifestPath) {
        try {
          manifest = readAndValidateManifest(item.dirPath, item.manifestPath)
          targetFilePath = manifest.entryPath
        } catch (err) {
          errors.push({ id: item.id, error: `invalid manifest: ${err?.message || err}` })
          log(`PLUGIN-EXT-MANIFEST-ERR id=${item.id} err=${err?.message || err}`)
          continue
        }
      }

      const fileHash = hashFileSafe(targetFilePath)
      let existing = null
      for (const rec of registry.values()) {
        if (rec.source === 'external' && rec.filePath === targetFilePath) {
          existing = rec
          break
        }
      }
      if (existing) {
        foundIds.add(existing.id)
        if (fileHash && fileHash !== existing.fileHash) {
          const r = await reloadPlugin(existing.id)
          if (r.ok) updated.push(existing.id)
          else errors.push({ id: existing.id, error: r.error })
        }
        continue
      }

      if (manifest) {
        if (registry.has(manifest.id)) {
          errors.push({ id: manifest.id, error: `duplicate or invalid plugin id: ${manifest.id}` })
          continue
        }
        const preEntries = [...registry.values()].map((r) => ({ id: r.id, deps: r.deps, provides: r.provides }))
        preEntries.push({ id: manifest.id, deps: manifest.deps, provides: manifest.provides })
        const preCyc = kernel.detectDependencyCycle(preEntries)
        if (preCyc) {
          errors.push({ id: manifest.id, error: `dependency cycle detected: ${preCyc.join(' -> ')}` })
          continue
        }
      }

      try {
        const def = await loadExternalModule(targetFilePath, 1)
        const id = String(manifest?.id || def?.name || item.id).trim()
        if (!id || registry.has(id)) {
          errors.push({ id: id || item.id, error: `duplicate or invalid plugin id: ${id}` })
          continue
        }
        foundIds.add(id)
        const saved = persisted.plugins[id]
        const desiredEnabled = typeof saved?.enabled === 'boolean' ? saved.enabled : true
        const config = { ...(def.defaultConfig || {}), ...(saved?.config || {}) }
        const deps = normalizeInject(def.inject)
        const provides = Array.isArray(def.provides) ? [...def.provides] : []

        // 依赖环预检
        const allEntries = [...registry.values()].map((r) => ({ id: r.id, deps: r.deps, provides: r.provides }))
        allEntries.push({ id, deps, provides })
        const cyc = kernel.detectDependencyCycle(allEntries)
        if (cyc) {
          errors.push({ id, error: `dependency cycle detected: ${cyc.join(' -> ')}` })
          continue
        }

        const rec = {
          id,
          displayName: String(manifest?.displayName || def.displayName || id),
          description: String(manifest?.description || def.description || `外部扩展 (${basename(targetFilePath)})`),
          category: 'external',
          version: String(manifest?.version || def.version || '0.1.0'),
          source: 'external',
          filePath: targetFilePath,
          fileHash,
          esmRev: 1,
          pluginDef: def,
          fork: null,
          defaultEnabled: true,
          config,
          deps,
          provides,
          metricsFn: typeof def.getMetrics === 'function' ? def.getMetrics : null,
        }
        registry.set(id, rec)
        const fork = kernel.root.plugin({ ...def, name: id }, config, { id, desiredEnabled, autoStart: desiredEnabled })
        kernel.trackFork(fork)
        rec.fork = fork
        added.push(id)
        log(`PLUGIN-EXT-LOADED id=${id} file=${basename(targetFilePath)}`)
      } catch (err) {
        errors.push({ id: manifest?.id || item.id, error: String(err?.message || err) })
        log(`PLUGIN-EXT-ERR id=${manifest?.id || item.id} err=${err?.message || err}`)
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
    return { ok: errors.length === 0, extDir, added, updated, removed, errors, revision: kernel.revision }
  }

  const startPlugin = (id) => {
    const rec = registry.get(id)
    if (!rec || !rec.fork) return { ok: false, error: `unknown plugin: ${id}` }
    // 手动重新启动时清除熔断隔离标记，允许恢复
    kernel.clearFault(id)
    const ok = rec.fork.start()
    kernel.flush()
    saveState()
    const rev = notifyChanged(`plugin:start:${id}`)
    return { ok, id, runtimeState: rec.fork.runtimeState, missingDeps: rec.fork.missingDeps, error: rec.fork.lastError || '', revision: rev }
  }

  const stopPlugin = (id) => {
    const rec = registry.get(id)
    if (!rec || !rec.fork) return { ok: false, error: `unknown plugin: ${id}` }
    rec.fork.stop({ keepDesired: false })
    kernel.flush()
    saveState()
    const rev = notifyChanged(`plugin:stop:${id}`)
    const hint = id === 'console'
      ? '控制台 GUI 插件已停用（主代理仍 Headless 运行）。恢复命令：POST /__alice/plugins/console/start'
      : ''
    return { ok: true, id, runtimeState: rec.fork.runtimeState, hint, revision: rev }
  }

  const reloadPlugin = async (id, nextConfig = null) => {
    const rec = registry.get(id)
    if (!rec || !rec.fork) return { ok: false, error: `unknown plugin: ${id}` }
    kernel.clearFault(id)

    if (rec.source === 'external' && rec.filePath && existsSync(rec.filePath)) {
      const curHash = hashFileSafe(rec.filePath)
      const needsImport = curHash && curHash !== rec.fileHash
      if (needsImport) {
        if (rec.esmRev >= ESM_RELOAD_CAP) {
          return { ok: false, error: `ESM 热重载已达安全上限 (${ESM_RELOAD_CAP} 次)，请重启核心释放模块图内存` }
        }
        if (rec.esmRev >= ESM_RELOAD_WARN) {
          log(`PLUGIN-ESM-RELOAD-WARN id=${id} rev=${rec.esmRev}/${ESM_RELOAD_CAP}`)
        }
        try {
          const nextDef = await loadExternalModule(rec.filePath, rec.esmRev + 1)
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
          // 编译/导入失败保留旧实例继续运行！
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
        filePath: rec.filePath || '',
        esmRev: rec.esmRev,
        desiredEnabled: Boolean(fork?.desiredEnabled),
        runtimeState: fork?.runtimeState || 'stopped',
        deps: rec.deps,
        provides: rec.provides,
        missingDeps: fork?.missingDeps || [],
        config: sanitizeConfig(fork ? fork.config : rec.config),
        lastError: fork?.lastError || fault?.lastError || '',
        fault,
        metrics,
        startedAt: fork?.startedAt || 0,
      })
    }
    const orderMap = { flagship: 0, core: 1, gui: 2, feature: 3, external: 4 }
    items.sort((a, b) => (orderMap[a.category] ?? 9) - (orderMap[b.category] ?? 9) || a.id.localeCompare(b.id))
    return items
  }

  return {
    extDir,
    registerBuiltin,
    rescanExternal,
    startPlugin,
    stopPlugin,
    reloadPlugin,
    listPlugins,
    getPlugin: (id) => registry.get(id) || null,
  }
}
