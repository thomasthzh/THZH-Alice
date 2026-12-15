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
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { atomicWriteJson, safeLoadJson } from '../state-store.mjs'

const ESM_RELOAD_WARN = 32
const ESM_RELOAD_CAP = 64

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
    const deps = Array.isArray(pluginDef.inject) ? [...pluginDef.inject] : []
    const provides = Array.isArray(pluginDef.provides) ? [...pluginDef.provides] : []

    const rec = {
      id,
      displayName: String(pluginDef.displayName || id),
      description: String(pluginDef.description || ''),
      category: String(pluginDef.category || 'feature'), // 'flagship' | 'gui' | 'feature' | 'external'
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

    // 先创建 Fork（不自动启动，统一由 bootAll 按拓扑顺序激活，也可单步激活）
    const fork = kernel.root.plugin(
      { ...pluginDef, name: id },
      config,
      { id, desiredEnabled },
    )
    // 若用户上次明确禁用过该插件，则立即 stop 并保留 desiredEnabled=false
    if (!desiredEnabled) {
      fork.stop({ keepDesired: false })
    }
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
        out.push({ id: basename(name).replace(/\.(?:mjs|js)$/i, ''), filePath: resolve(full) })
      } else if (st.isDirectory()) {
        const idx = join(full, 'index.mjs')
        if (existsSync(idx)) out.push({ id: name, filePath: resolve(idx) })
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
      const fileHash = hashFileSafe(item.filePath)
      let existing = null
      for (const rec of registry.values()) {
        if (rec.source === 'external' && rec.filePath === item.filePath) {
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

      try {
        const def = await loadExternalModule(item.filePath, 1)
        const id = String(def?.name || item.id).trim()
        if (!id || registry.has(id)) {
          errors.push({ id: id || item.id, error: `duplicate or invalid plugin id: ${id}` })
          continue
        }
        foundIds.add(id)
        const saved = persisted.plugins[id]
        const desiredEnabled = typeof saved?.enabled === 'boolean' ? saved.enabled : true
        const config = { ...(def.defaultConfig || {}), ...(saved?.config || {}) }
        const deps = Array.isArray(def.inject) ? [...def.inject] : []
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
          displayName: String(def.displayName || id),
          description: String(def.description || `外部扩展 (${basename(item.filePath)})`),
          category: 'external',
          version: String(def.version || '0.1.0'),
          source: 'external',
          filePath: item.filePath,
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
        const fork = kernel.root.plugin({ ...def, name: id }, config, { id, desiredEnabled })
        if (!desiredEnabled) fork.stop({ keepDesired: false })
        kernel.trackFork(fork)
        rec.fork = fork
        added.push(id)
        log(`PLUGIN-EXT-LOADED id=${id} file=${basename(item.filePath)}`)
      } catch (err) {
        errors.push({ id: item.id, error: String(err?.message || err) })
        log(`PLUGIN-EXT-ERR id=${item.id} err=${err?.message || err}`)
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
          rec.esmRev++
          rec.fileHash = curHash
          rec.pluginDef = nextDef
          rec.displayName = String(nextDef.displayName || rec.displayName)
          rec.description = String(nextDef.description || rec.description)
          rec.version = String(nextDef.version || rec.version)
          rec.deps = Array.isArray(nextDef.inject) ? [...nextDef.inject] : []
          rec.provides = Array.isArray(nextDef.provides) ? [...nextDef.provides] : []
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
    kernel.flush()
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
        lastError: fork?.lastError || fault?.lastError || '',
        fault,
        metrics,
        startedAt: fork?.startedAt || 0,
      })
    }
    const orderMap = { flagship: 0, gui: 1, feature: 2, external: 3 }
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
