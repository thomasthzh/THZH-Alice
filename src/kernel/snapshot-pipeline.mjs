/**
 * THZH：上吧爱丽丝！v19.0 — RCU 不可变数据面快照管线 (PipelineSnapshot)
 *
 * 与活体 gpt-6.3-astra 联合设计的控制面/数据面分离引擎：
 *  - 控制面（Cordis 插件）可任意热加载、卸载、注册第 13/14 条自定义 FST 轨道或拒答分类器；
 *  - 数据面热路径（SSE 流式帧、64 MiB 大包改写）完全不碰动态依赖查找，直接 acquire() 冻结快照指针；
 *  - 热更新采用微任务合批编译 + 原子切换 current + 旧快照引用计数排空（refs===0 时才释放资源），
 *    确保在途 SSE 流 0 断连、0 半帧切裂；编译失败自动保留旧快照不降级！
 */
import { compileFstBlueprint } from '../streaming-fst.mjs'
import { buildWorkerTrackSpec, compileDeclarativeTrack } from './track-spec.mjs'

export function createSnapshotPipeline(opts = {}) {
  const onLog = typeof opts.log === 'function' ? opts.log : () => {}
  const onSwap = typeof opts.onSwap === 'function' ? opts.onSwap : null

  const tracks = new Map()      // id -> TrackEntry
  const detectors = new Map()   // id -> DetectorEntry
  const requestHooks = new Map() // id -> HookEntry

  let registrySeq = 0
  let compileCount = 0
  let compileErrors = 0
  let lastCompileError = ''
  let dirtyQueued = false
  let disposed = false
  let current = null
  const retiredSet = new Set()

  const buildSnapshotData = () => {
    const sortedTracks = [...tracks.values()]
      .filter((t) => t.enabled !== false)
      .sort((a, b) => (a.priority - b.priority) || a.id.localeCompare(b.id))
      .map((t) => {
        let blueprint = t.blueprint || null
        if (!blueprint && ((t.decodePairs && t.decodePairs.length > 0) || (t.macros && Object.keys(t.macros).length > 0))) {
          blueprint = compileFstBlueprint(t.decodePairs || [], t.macros || {}, t.fstOptions || { cleanCjkSpaces: false })
        }
        return Object.freeze({
          id: t.id,
          owner: t.owner || 'kernel',
          kind: t.kind || t.id,
          priority: t.priority,
          match: t.match,
          buildPlan: t.buildPlan,
          decodePairs: Object.freeze([...(t.decodePairs || [])]),
          blueprint,
          builtinSword: Boolean(t.builtinSword),
          disabledKinds: t.disabledKinds ? Object.freeze([...t.disabledKinds]) : null,
          workerSpecEntry: t.workerSpecEntry || null,
        })
      })

    const sortedDetectors = [...detectors.values()]
      .sort((a, b) => (a.priority - b.priority) || a.id.localeCompare(b.id))
      .map((d) => Object.freeze({
        id: d.id,
        owner: d.owner || 'kernel',
        priority: d.priority,
        detect: d.detect,
      }))

    const sortedHooks = [...requestHooks.values()]
      .sort((a, b) => (a.priority - b.priority) || a.id.localeCompare(b.id))
      .map((h) => Object.freeze({
        id: h.id,
        owner: h.owner || 'kernel',
        priority: h.priority,
        phase: h.phase || 'pre-route',
        run: h.run,
      }))

    const version = ++compileCount
    const { workerEligible, workerSpec } = buildWorkerTrackSpec(version, sortedTracks)
    const preRouteHooks = Object.freeze(sortedHooks.filter((h) => h.phase === 'pre-route'))
    const preSendHooks = Object.freeze(sortedHooks.filter((h) => h.phase === 'pre-send'))
    const postResponseHooks = Object.freeze(sortedHooks.filter((h) => h.phase === 'post-response'))

    return Object.freeze({
      version,
      registrySeq,
      compiledAt: Date.now(),
      tracks: Object.freeze(sortedTracks),
      detectors: Object.freeze(sortedDetectors),
      requestHooks: Object.freeze(sortedHooks),
      preRouteHooks,
      preSendHooks,
      postResponseHooks,
      workerEligible,
      workerSpec,
    })
  }

  const collect = (holder) => {
    if (!holder || !holder.retired || holder.refs > 0 || holder.freed) return
    holder.freed = true
    retiredSet.delete(holder)
  }

  const compileNow = () => {
    dirtyQueued = false
    if (disposed) return false
    try {
      const data = buildSnapshotData()
      const prev = current
      current = { data, refs: 0, firstAcquiredAt: 0, retired: false, freed: false }
      if (prev) {
        prev.retired = true
        if (prev.refs > 0) retiredSet.add(prev)
        collect(prev)
      }
      lastCompileError = ''
      onSwap?.(data)
      return true
    } catch (err) {
      compileErrors++
      lastCompileError = String(err?.message || err)
      onLog(`SNAPSHOT-COMPILE-FAIL (kept prev rev=${current?.data?.version || 0}) err=${lastCompileError}`)
      return false
    }
  }

  const markDirty = () => {
    if (disposed) return
    registrySeq++
    if (dirtyQueued) return
    dirtyQueued = true
    queueMicrotask(() => {
      if (dirtyQueued && !disposed) compileNow()
    })
  }

  // 启动即编译初始空快照，确保任意时刻 current 非空
  compileNow()

  const registerTrack = (entry) => {
    if (!entry || !entry.id) {
      throw new Error('registerTrack requires { id, spec } or { id, match, buildPlan }')
    }
    const id = String(entry.id)
    let compiled = null
    if (entry.spec) {
      compiled = compileDeclarativeTrack(entry)
    } else if (typeof entry.match !== 'function' || typeof entry.buildPlan !== 'function') {
      throw new Error('registerTrack requires { id, match(text, opts), buildPlan(text, opts) }')
    }
    const normalized = {
      id,
      owner: String(entry.owner || 'plugin'),
      kind: String(entry.kind || id),
      priority: Number.isFinite(entry.priority) ? Number(entry.priority) : 100,
      match: compiled ? compiled.match : entry.match,
      buildPlan: compiled ? compiled.buildPlan : entry.buildPlan,
      decodePairs: compiled ? compiled.decodePairs : (Array.isArray(entry.decodePairs) ? entry.decodePairs : []),
      macros: entry.macros || null,
      fstOptions: entry.fstOptions || null,
      blueprint: compiled ? compiled.blueprint : (entry.blueprint || null),
      enabled: entry.enabled !== false,
      builtinSword: Boolean(entry.builtinSword),
      disabledKinds: Array.isArray(entry.disabledKinds) ? [...entry.disabledKinds] : null,
      workerSpecEntry: compiled ? compiled.workerSpecEntry : null,
    }
    tracks.set(id, normalized)
    markDirty()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (tracks.get(id) === normalized) {
        tracks.delete(id)
        markDirty()
      }
    }
  }

  const registerRefusalDetector = (entry) => {
    if (!entry || !entry.id || typeof entry.detect !== 'function') {
      throw new Error('registerRefusalDetector requires { id, detect(text) }')
    }
    const id = String(entry.id)
    const normalized = {
      id,
      owner: String(entry.owner || 'plugin'),
      priority: Number.isFinite(entry.priority) ? Number(entry.priority) : 100,
      detect: entry.detect,
    }
    detectors.set(id, normalized)
    markDirty()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (detectors.get(id) === normalized) {
        detectors.delete(id)
        markDirty()
      }
    }
  }

  const registerRequestHook = (entry) => {
    if (!entry || !entry.id || typeof entry.run !== 'function') {
      throw new Error('registerRequestHook requires { id, run(reqCtx) }')
    }
    const id = String(entry.id)
    const normalized = {
      id,
      owner: String(entry.owner || 'plugin'),
      priority: Number.isFinite(entry.priority) ? Number(entry.priority) : 100,
      phase: String(entry.phase || 'pre-route'),
      run: entry.run,
    }
    requestHooks.set(id, normalized)
    markDirty()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (requestHooks.get(id) === normalized) {
        requestHooks.delete(id)
        markDirty()
      }
    }
  }

  /** 数据面热路径借出当前不可变快照（严格 O(1) 无阻塞读取，必须在 finally 中调用 release() 以支持旧快照零泄漏排空！） */
  const acquire = () => {
    const holder = current
    if (!holder) {
      return { snapshot: null, acquiredAt: Date.now(), release() {} }
    }
    const acquiredAt = Date.now()
    if (holder.refs === 0 || holder.firstAcquiredAt === 0) {
      holder.firstAcquiredAt = acquiredAt
    }
    holder.refs++
    let released = false
    return {
      snapshot: holder.data,
      acquiredAt,
      release() {
        if (released) return
        released = true
        holder.refs = Math.max(0, holder.refs - 1)
        if (holder.refs === 0) holder.firstAcquiredAt = 0
        collect(holder)
      },
    }
  }

  /** 同步零分配读取当前最新冻结快照（严格 O(1) 无阻塞，适用于不跨 await 的短周期同步调用） */
  const peek = () => (current ? current.data : null)

  const getStats = () => {
    const now = Date.now()
    let oldestRefAgeMs = 0
    if (current && current.refs > 0 && current.firstAcquiredAt > 0) {
      oldestRefAgeMs = Math.max(0, now - current.firstAcquiredAt)
    }
    for (const h of retiredSet) {
      if (h.refs > 0 && h.firstAcquiredAt > 0) {
        const age = now - h.firstAcquiredAt
        if (age > oldestRefAgeMs) oldestRefAgeMs = age
      }
    }
    return {
      version: current?.data?.version || 0,
      registrySeq,
      activeRefs: current?.refs || 0,
      retiredPending: retiredSet.size,
      oldestRefAgeMs,
      compileCount,
      compileErrors,
      lastCompileError,
      trackCount: tracks.size,
      detectorCount: detectors.size,
      hookCount: requestHooks.size,
    }
  }

  return {
    registerTrack,
    registerRefusalDetector,
    registerRequestHook,
    compileNow,
    acquire,
    peek,
    getStats,
    dispose() {
      disposed = true
      dirtyQueued = false
      current = null
      tracks.clear()
      detectors.clear()
      requestHooks.clear()
      retiredSet.clear()
    },
  }
}
