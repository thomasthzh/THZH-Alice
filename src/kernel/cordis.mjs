/**
 * THZH：上吧爱丽丝！v19.0 — AL-1S 零依赖 Cordis 语义兼容微内核 (Control Plane)
 *
 * 与活体 gpt-6.3-astra Round 1 & Round 2 Red-Team 联合设计的响应式 IoC 插件内核：
 *  1. 核心对象模型：Kernel / Context / Fork / Fiber
 *     - 严格状态机：PENDING → ACTIVE → DISPOSING → DEAD（销毁先置态再 LIFO 逆序回收，彻底阻断重入！）
 *     - 意愿态与运行态分离：desiredEnabled 与 runtimeState ('active'|'blocked'|'stopped'|'quarantined'|'error') 严格解耦；
 *       依赖消失仅令下游转 blocked 而不改 desiredEnabled，依赖恢复时按拓扑自动重挂，手动停用者绝不复活！
 *  2. 响应式依赖注入：
 *     - ctx.provide(name, value)：登记 { owner, value, version }，注销严格校验 owner 与 version；
 *     - ctx.inject(deps, cb)：建立反向索引 Map<name, Set<Fiber>> + 版本向量对比 + queueMicrotask 批调度，
 *       支持循环依赖检测与异步挂载 generation 防过期提交。
 *  3. 单插件故障隔离（Fault Quarantine）：
 *     - 故障账本独立于 Fork；apply() 抛错立刻回滚全部已注册 effect；
 *     - 滑动窗口（60s 内累计 3 次故障）自动熔断隔离该插件并 dispose()，绝不拖垮主代理与提供者！
 */

export const LIFECYCLE = Object.freeze({
  PENDING: 'PENDING',
  ACTIVE: 'ACTIVE',
  DISPOSING: 'DISPOSING',
  DEAD: 'DEAD',
})

export class CapabilityDeniedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CapabilityDeniedError'
    this.code = 'CAPABILITY_DENIED'
  }
}

const FAULT_WINDOW_MS = 60_000
const FAULT_MAX_HITS = 3
const MAX_RECONCILE_ROUNDS = 16
// Module-private kernel handle map: prevents plugins from inspecting ctx.kernel._services or bypassing sealed guards.
const _kernelMap = new WeakMap()
const kOf = (obj) => _kernelMap.get(obj)

const redactPaths = (s) => String(s || '').replace(/(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp)\/)[^\s"'`,;)]+/g, '<path>')
export function safeErrMsg(err, fallback = 'unknown-error') {
  if (err === null || err === undefined) return fallback
  if (typeof err === 'string') return redactPaths(err) || fallback
  try {
    if (typeof err === 'object' && 'message' in err && err.message !== undefined && err.message !== null) {
      const m = redactPaths(err.message)
      if (m) return m
    }
  } catch {}
  try {
    const s = redactPaths(err)
    if (s) return s
  } catch {}
  try {
    return Object.prototype.toString.call(err) || fallback
  } catch {
    return fallback
  }
}
const _safeErrMsg = safeErrMsg

class EventBus {
  constructor(reportError) {
    this._handlers = new Map()
    this._report = reportError
  }

  on(event, fn) {
    let set = this._handlers.get(event)
    if (!set) {
      set = new Set()
      this._handlers.set(event, set)
    }
    set.add(fn)
    return () => {
      set.delete(fn)
      if (set.size === 0) this._handlers.delete(event)
    }
  }

  emit(event, ...args) {
    const set = this._handlers.get(event)
    if (!set || set.size === 0) return
    // 快照遍历避免监听器内 dispose 导致迭代错位
    for (const fn of [...set]) {
      try {
        fn(...args)
      } catch (e) {
        this._report?.('event:' + event, e)
      }
    }
  }

  listenerCount(event) {
    if (event) return this._handlers.get(event)?.size || 0
    let total = 0
    for (const set of this._handlers.values()) total += set.size
    return total
  }
}

export class Context {
  constructor(kernel, opts = {}) {
    _kernelMap.set(this, kernel)
    this.parent = opts.parent || null
    this.id = opts.id || `ctx_${++kernel._ctxSeq}`
    this.pluginId = opts.pluginId || this.parent?.pluginId || 'kernel'
    this._pluginGen = kernel._getPluginGen(this.pluginId)
    this.state = LIFECYCLE.ACTIVE
    this._cleanups = []
    this._children = new Set()
    this._provided = new Set()
  }

  get revision() {
    return kOf(this).revision
  }

  get cleanupCount() {
    return this._cleanups.length
  }

  _assertActive(op) {
    if (this.state !== LIFECYCLE.ACTIVE) {
      throw new Error(`Context(${this.id}) is ${this.state}, cannot call ${op}`)
    }
  }

  /** 注册一个副作用；返回值若为函数则在 dispose() 时按 LIFO 逆序执行 */
  effect(fn) {
    this._assertActive('effect')
    const cleanup = fn()
    return typeof cleanup === 'function' ? this.onDispose(cleanup) : () => {}
  }

  _invokeCleanup(fn, phase = 'dispose') {
    const k = kOf(this)
    const pid = this.pluginId
    const g = this._pluginGen
    try {
      const r = fn()
      if (r && typeof r.then === 'function') {
        Promise.resolve(r).catch((e) => { if (k._getPluginGen(pid) === g) k._reportFault(pid, e, phase) })
      }
    } catch (e) {
      if (k._getPluginGen(pid) === g) k._reportFault(pid, e, phase)
    }
  }

  /** 注册幂等销毁回调（LIFO 逆序执行） */
  onDispose(fn) {
    if (typeof fn !== 'function') return () => {}
    if (this.state !== LIFECYCLE.ACTIVE) {
      this._invokeCleanup(fn)
      return () => {}
    }
    let done = false
    const wrapped = () => {
      if (done) return
      done = true
      this._invokeCleanup(fn)
    }
    this._cleanups.push(wrapped)
    return () => {
      if (done) return
      const idx = this._cleanups.indexOf(wrapped)
      if (idx >= 0) this._cleanups.splice(idx, 1)
      wrapped()
    }
  }

  _callManaged(fn, phase, args) {
    const k = kOf(this)
    const pid = this.pluginId
    const g = this._pluginGen
    if (this.state !== LIFECYCLE.ACTIVE || k._getPluginGen(pid) !== g) return
    try {
      const r = args ? fn(...args) : fn()
      if (r && typeof r.then === 'function') {
        Promise.resolve(r).catch((e) => { if (this.state === LIFECYCLE.ACTIVE && k._getPluginGen(pid) === g) k.recordPluginFault(pid, e, phase) })
      }
    } catch (e) {
      if (this.state === LIFECYCLE.ACTIVE && k._getPluginGen(pid) === g) k.recordPluginFault(pid, e, phase)
    }
  }

  /** 订阅内核事件（dispose 时自动退订，零泄漏） */
  on(event, fn) {
    this._assertActive('on')
    return this.effect(() => kOf(this)._bus.on(event, (...args) => this._callManaged(fn, `event:${event}`, args)))
  }

  emit(event, ...args) {
    kOf(this)._bus.emit(event, ...args)
  }

  /** 托管定时器：dispose 时自动 clearInterval / clearTimeout */
  setInterval(fn, ms) {
    this._assertActive('setInterval')
    return this.effect(() => {
      const t = setInterval(() => this._callManaged(fn, 'timer:interval'), ms)
      t.unref?.()
      return () => clearInterval(t)
    })
  }

  setTimeout(fn, ms) {
    this._assertActive('setTimeout')
    let done = false
    let dispose = () => {}
    const t = setTimeout(() => {
      if (!done) { done = true; dispose() }
      this._callManaged(fn, 'timer:timeout')
    }, ms)
    t.unref?.()
    dispose = this.onDispose(() => { done = true; clearTimeout(t) })
    return dispose
  }

  /** 向内核提供命名服务（登记 owner 与单调 version，支持 sealed 防篡改；销毁时校验所有权后自动注销并恢复下层栈） */
  provide(name, value, opts = {}) {
    this._assertActive('provide')
    const svcName = String(name || '').trim()
    if (!svcName) throw new Error('provide(name): service name required')
    const record = kOf(this)._registerService(svcName, value, this, opts)
    this._provided.add(svcName)
    return this.onDispose(() => {
      this._provided.delete(svcName)
      kOf(this)._unregisterService(svcName, this, record.version)
    })
  }

  /** 读取当前已激活的服务（若不存在返回 undefined） */
  get(name) {
    return kOf(this)._resolveServiceForContext(this, name)
  }

  has(name) {
    return kOf(this).hasService(name)
  }

  /**
   * 声明式响应式依赖注入：
   *  - 若 deps 全部就绪则调度挂载子 Context，并把解析好的服务对象挂载到子 Context 的代理视图或作为第二参数传入；
   *  - 若任一 required 依赖被注销或升级版本，自动先 dispose 旧子 Context，依赖全部再次就绪后自动重挂；
   *  - optional 依赖不阻塞激活，变更时仅原地更新代理视图而不销毁主 Fiber。
   */
  inject(deps, callback, opts = {}) {
    this._assertActive('inject')
    let depList = []
    let optionalList = Array.isArray(opts.optional) ? opts.optional.filter(Boolean).map(String) : []
    if (Array.isArray(deps)) {
      depList = deps.filter(Boolean).map(String)
    } else if (deps && typeof deps === 'object') {
      depList = Array.isArray(deps.required) ? deps.required.filter(Boolean).map(String) : []
      if (Array.isArray(deps.optional)) {
        optionalList = [...new Set([...optionalList, ...deps.optional.filter(Boolean).map(String)])]
      }
    } else if (deps) {
      depList = [String(deps)].filter(Boolean)
    }
    const fiber = new Fiber(kOf(this), this, depList, callback, {
      optional: optionalList,
      onOptionalChange: typeof opts.onOptionalChange === 'function' ? opts.onOptionalChange : null,
    })
    kOf(this)._registerFiber(fiber)
    fiber._detachParent = this.onDispose(() => fiber.dispose())
    return fiber
  }

  /** 在当前作用域挂载一个子插件，返回 Fork 句柄（支持 dispose / update / meta.autoStart） */
  plugin(pluginDef, config = {}, meta = {}) {
    this._assertActive('plugin')
    const fork = new Fork(kOf(this), this, pluginDef, config, meta)
    fork._detachParent = this.onDispose(() => fork.dispose())
    if (meta.autoStart !== false) {
      fork.start()
    }
    return fork
  }

  /** 创建托管子作用域 */
  createChild(opts = {}) {
    this._assertActive('createChild')
    const child = new Context(kOf(this), {
      parent: this,
      pluginId: opts.pluginId || this.pluginId,
      id: opts.id,
    })
    this._children.add(child)
    child._detachParent = this.onDispose(() => {
      this._children.delete(child)
      child.dispose()
    })
    return child
  }

  /** LIFO 逆序执行全部清理器与子域销毁，幂等且阻断重入 */
  dispose() {
    if (this.state !== LIFECYCLE.ACTIVE) return
    this.state = LIFECYCLE.DISPOSING
    const detach = this._detachParent
    this._detachParent = null
    if (this.parent) this.parent._children.delete(this)
    while (this._cleanups.length > 0) {
      const fn = this._cleanups.pop()
      this._invokeCleanup(fn)
    }
    this._children.clear()
    this._provided.clear()
    this.state = LIFECYCLE.DEAD
    if (detach) { try { detach() } catch {} }
  }
}

function _raceDispose(ctx, ret, staleErr, markSettled, onOk, onErr) {
  let handled = false
  let settle = null
  const dp = new Promise((r) => { settle = r })
  ctx.onDispose(() => { if (!handled) settle?.({ ok: false, error: staleErr, stale: true }) })
  const raw = Promise.resolve(ret).then(
    () => { handled = true; markSettled(mp); return onOk() },
    (e) => { handled = true; markSettled(mp); return onErr(e) },
  )
  const mp = Promise.race([raw, dp]).then((r) => { markSettled(mp); return r })
  return mp
}

export class Fiber {
  constructor(kernel, parentCtx, deps, callback, opts = {}) {
    _kernelMap.set(this, kernel)
    this.parentCtx = parentCtx
    this.pluginId = parentCtx.pluginId
    this.deps = deps
    const depSet = new Set(deps)
    this.optionalDeps = Array.isArray(opts.optional)
      ? [...new Set(opts.optional.filter(Boolean).map(String))].filter((d) => !depSet.has(d))
      : []
    this._trackedDeps = [...this.deps, ...this.optionalDeps]
    this._onOptionalChange = typeof opts.onOptionalChange === 'function' ? opts.onOptionalChange : null
    this.callback = callback
    this.state = LIFECYCLE.PENDING
    this.subCtx = null
    this.subCtxProxy = null
    this._liveServices = null
    this.boundVersions = null
    this.boundOptVersions = null
    this.generation = 0
    this.missingDeps = [...deps]
  }

  _collectDepSnapshot(resolveVals = true, scopeCtx = this.parentCtx) {
    const missing = []
    const versions = []
    const optVersions = []
    const services = Object.create(null)
    for (const name of this.deps) {
      const rec = kOf(this)._getActiveServiceRec(name)
      if (!rec) {
        missing.push(name)
      } else {
        versions.push(rec.version)
        if (resolveVals) services[name] = kOf(this)._resolveServiceForContext(this.parentCtx, name, scopeCtx)
      }
    }
    for (const name of this.optionalDeps) {
      const rec = kOf(this)._getActiveServiceRec(name)
      if (rec) {
        optVersions.push(rec.version)
        if (resolveVals) services[name] = kOf(this)._resolveServiceForContext(this.parentCtx, name, scopeCtx)
      } else {
        optVersions.push(0)
      }
    }
    return { ready: missing.length === 0, missing, versions, optVersions, services }
  }

  _sameArray(prev, next) {
    if (!prev || prev.length !== next.length) return false
    for (let i = 0; i < next.length; i++) {
      if (prev[i] !== next[i]) return false
    }
    return true
  }

  _sameVersions(nextVersions) {
    return this._sameArray(this.boundVersions, nextVersions)
  }

  _syncLiveServices(nextServices) {
    if (!this._liveServices) return
    for (const k of Object.keys(this._liveServices)) {
      if (!(k in nextServices)) delete this._liveServices[k]
    }
    for (const [k, v] of Object.entries(nextServices)) {
      this._liveServices[k] = v
    }
  }

  reconcile() {
    if (this.state === LIFECYCLE.DEAD || this.parentCtx.state !== LIFECYCLE.ACTIVE) return
    // 若所属插件已进入故障隔离态，不再重挂
    if (kOf(this).isQuarantined(this.pluginId)) {
      const g = this.generation
      this._teardownSub()
      if (this.state !== LIFECYCLE.DEAD && this.generation === g && !this.subCtx) this.state = LIFECYCLE.PENDING
      return
    }
    const snap = this._collectDepSnapshot(false)
    if (this.state === LIFECYCLE.DEAD || this.parentCtx.state !== LIFECYCLE.ACTIVE) return
    this.missingDeps = snap.missing
    if (!snap.ready) {
      const g = this.generation
      if (this.subCtx) this._teardownSub()
      if (this.state !== LIFECYCLE.DEAD && this.generation === g && !this.subCtx) this.state = LIFECYCLE.PENDING
      return
    }
    if (this.subCtx && this._sameVersions(snap.versions)) {
      if (!this._sameArray(this.boundOptVersions, snap.optVersions)) {
        const origSubCtx = this.subCtx
        const origGen = this.generation
        // 可选依赖变更：仅原地更新快照/代理，不销毁主 Fiber！
        let optSnap = null
        try {
          optSnap = this._collectDepSnapshot(true, origSubCtx)
        } catch (err) {
          if (this.state !== LIFECYCLE.DEAD && this.subCtx === origSubCtx && this.generation === origGen && origSubCtx.state === LIFECYCLE.ACTIVE) {
            kOf(this).recordPluginFault(this.pluginId, err, 'fiber:optional-resolve')
          }
          return
        }
        if (this.state === LIFECYCLE.DEAD || this.parentCtx.state !== LIFECYCLE.ACTIVE || this.subCtx !== origSubCtx || this.generation !== origGen || origSubCtx.state !== LIFECYCLE.ACTIVE || kOf(this).isQuarantined(this.pluginId)) return
        const vSnap = this._collectDepSnapshot(false)
        if (this.state === LIFECYCLE.DEAD || this.parentCtx.state !== LIFECYCLE.ACTIVE || this.subCtx !== origSubCtx || this.generation !== origGen || origSubCtx.state !== LIFECYCLE.ACTIVE) return
        if (!optSnap.ready || !vSnap.ready || !this._sameVersions(optSnap.versions) || !this._sameVersions(vSnap.versions) || !this._sameArray(optSnap.optVersions, vSnap.optVersions) || !this._sameArray(snap.optVersions, vSnap.optVersions)) {
          kOf(this)._dirtyFibers.add(this)
          kOf(this)._scheduleReconcile()
          return
        }
        this._syncLiveServices(optSnap.services)
        this.boundOptVersions = vSnap.optVersions
        if (this._onOptionalChange && this.subCtx === origSubCtx && this.generation === origGen) {
          origSubCtx._callManaged(this._onOptionalChange, 'fiber:optional-change', [this.subCtxProxy, this._liveServices])
        }
      }
      return
    }

    // 先完整销毁旧子作用域，再按最新依赖版本重建
    const genBefore = this.generation
    this._teardownSub()
    if (this.state === LIFECYCLE.DEAD || this.parentCtx.state !== LIFECYCLE.ACTIVE || this.generation !== genBefore) return
    if (kOf(this).isQuarantined(this.pluginId)) {
      this.state = LIFECYCLE.PENDING
      return
    }
    const child = new Context(kOf(this), {
      parent: this.parentCtx,
      pluginId: this.pluginId,
      id: `${this.pluginId}:fiber:${genBefore + 1}`,
    })
    let committedChild = false
    let postSnap
    let verifySnap
    let gen = genBefore
    try {
      try {
        postSnap = this._collectDepSnapshot(true, child)
      } catch (err) {
        if (this.state === LIFECYCLE.DEAD || this.parentCtx.state !== LIFECYCLE.ACTIVE || this.generation !== genBefore) return
        this._lastError = _safeErrMsg(err, 'fiber-dep-resolve-failed')
        this._failed = true
        this.state = LIFECYCLE.PENDING
        try { this._onStateChange?.() } catch {}
        kOf(this).recordPluginFault(this.pluginId, err, 'fiber:resolve')
        try { this._onStateChange?.() } catch {}
        return
      }
      if (this.state === LIFECYCLE.DEAD || this.parentCtx.state !== LIFECYCLE.ACTIVE || this.generation !== genBefore) return
      if (kOf(this).isQuarantined(this.pluginId)) {
        this.state = LIFECYCLE.PENDING
        return
      }
      this.missingDeps = postSnap.missing
      if (!postSnap.ready) {
        this.state = LIFECYCLE.PENDING
        return
      }
      verifySnap = this._collectDepSnapshot(false)
      if (this.state === LIFECYCLE.DEAD || this.parentCtx.state !== LIFECYCLE.ACTIVE || this.generation !== genBefore) return
      if (!verifySnap.ready || !this._sameArray(postSnap.versions, verifySnap.versions) || !this._sameArray(postSnap.optVersions, verifySnap.optVersions)) {
        this.missingDeps = verifySnap.missing
        this.state = LIFECYCLE.PENDING
        if (verifySnap.ready) {
          kOf(this)._dirtyFibers.add(this)
          kOf(this)._scheduleReconcile()
        }
        return
      }
      gen = ++this.generation
      committedChild = true
    } finally {
      if (!committedChild) { try { child.dispose() } catch {} }
    }
    const liveServices = Object.create(null)
    Object.assign(liveServices, postSnap.services)
    // 把声明的 required 与 optional 依赖投影到子 Context，支持可选服务原地热同步
    // 注意：方法必须绑定到真实 target，避免 Proxy receiver 导致 WeakMap 私有内核句柄失配
    const ctxProxy = new Proxy(child, {
      get(target, prop) {
        if (typeof prop === 'string' && prop in liveServices) return liveServices[prop]
        const val = Reflect.get(target, prop, target)
        return typeof val === 'function' ? val.bind(target) : val
      },
    })
    this.subCtx = child
    this.subCtxProxy = ctxProxy
    this._liveServices = liveServices
    this.boundVersions = postSnap.versions
    this.boundOptVersions = postSnap.optVersions
    this.state = LIFECYCLE.ACTIVE
    this._lastError = ''
    this._failed = false
    this._mountPromise = null
    this._mountSettled = true
    try { this._onStateChange?.() } catch {}
    child.onDispose(() => {
      if (this.subCtx === child) {
        this.generation++
        this.subCtx = null
        this.subCtxProxy = null
        this._liveServices = null
        this.boundVersions = null
        this.boundOptVersions = null
        if (this.state === LIFECYCLE.ACTIVE) {
          this.state = LIFECYCLE.PENDING
          try { this._onStateChange?.() } catch {}
        }
      }
    })
    try {
      const ret = this.callback(ctxProxy, liveServices)
      if (ret && typeof ret.then === 'function') {
        const mp = _raceDispose(
          child,
          ret,
          'stale-mount',
          (p) => { if (this._mountPromise === p) this._mountSettled = true },
          () => {
            if (gen !== this.generation || this.state === LIFECYCLE.DEAD || this.subCtx !== child || child.state !== LIFECYCLE.ACTIVE) {
              child.dispose()
              return { ok: false, error: 'stale-mount', stale: true }
            }
            return { ok: true, error: '' }
          },
          (err) => {
            const msg = _safeErrMsg(err, 'fiber-apply-failed')
            if (gen !== this.generation || this.state === LIFECYCLE.DEAD || this.subCtx !== child || child.state !== LIFECYCLE.ACTIVE) {
              child.dispose()
              return { ok: false, error: msg, stale: true }
            }
            this._teardownSub()
            if (gen !== this.generation || this.state === LIFECYCLE.DEAD) {
              return { ok: false, error: msg, stale: true }
            }
            this._lastError = msg
            this._failed = true
            this.state = LIFECYCLE.PENDING
            try { this._onStateChange?.() } catch {}
            kOf(this).recordPluginFault(this.pluginId, err, 'fiber:async-apply')
            try { this._onStateChange?.() } catch {}
            return { ok: false, error: msg }
          },
        )
        if (gen !== this.generation || this.state === LIFECYCLE.DEAD || child.state !== LIFECYCLE.ACTIVE) {
          child.dispose()
          return
        }
        this._mountSettled = false
        this._mountPromise = mp
        try { this._onStateChange?.() } catch {}
      } else if (gen !== this.generation || this.state === LIFECYCLE.DEAD || child.state !== LIFECYCLE.ACTIVE) {
        child.dispose()
      }
    } catch (err) {
      if (gen !== this.generation || this.state === LIFECYCLE.DEAD) {
        child.dispose()
        return
      }
      // 事务边界：子插件回调失败仅回滚自身子作用域，绝不拖垮服务提供者！
      this._teardownSub()
      if (gen !== this.generation || this.state === LIFECYCLE.DEAD) {
        return
      }
      this._lastError = _safeErrMsg(err, 'fiber-apply-failed')
      this._failed = true
      this.state = LIFECYCLE.PENDING
      try { this._onStateChange?.() } catch {}
      kOf(this).recordPluginFault(this.pluginId, err, 'fiber:apply')
      try { this._onStateChange?.() } catch {}
    }
  }

  _teardownSub() {
    this._mountPromise = null
    this._mountSettled = true
    if (this.subCtx) {
      const old = this.subCtx
      this.subCtx = null
      this.subCtxProxy = null
      this._liveServices = null
      this.boundVersions = null
      this.boundOptVersions = null
      old.dispose()
      try { this._onStateChange?.() } catch {}
    }
  }

  dispose() {
    if (this.state === LIFECYCLE.DEAD) return
    this.state = LIFECYCLE.DEAD
    this.generation++
    const detach = this._detachParent
    this._detachParent = null
    this._teardownSub()
    kOf(this)._unregisterFiber(this)
    if (detach) { try { detach() } catch {} }
  }
}

function _cloneConfig(val, seen = new WeakMap()) {
  if (!val || typeof val !== 'object') return val
  if (seen.has(val)) return seen.get(val)
  if (Array.isArray(val)) {
    const out = []
    seen.set(val, out)
    for (let i = 0; i < val.length; i++) out[i] = _cloneConfig(val[i], seen)
    return out
  }
  const proto = Object.getPrototypeOf(val)
  if (proto === Object.prototype || proto === null) {
    const out = proto === null ? Object.create(null) : {}
    seen.set(val, out)
    for (const k of Object.keys(val)) out[k] = _cloneConfig(val[k], seen)
    return out
  }
  return val
}

export class Fork {
  constructor(kernel, parentCtx, pluginDef, config = {}, meta = {}) {
    _kernelMap.set(this, kernel)
    this.parentCtx = parentCtx
    this.pluginDef = pluginDef
    this._committedPluginDef = pluginDef
    this.pluginId = String(meta.id || pluginDef?.name || `plugin_${++kernel._ctxSeq}`)
    this.config = config && typeof config === 'object' ? _cloneConfig(config) : {}
    this._committedConfig = _cloneConfig(this.config)
    this.meta = meta
    this.ctx = null
    this.fiber = null
    this.desiredEnabled = meta.desiredEnabled !== false
    this.runtimeState = 'stopped' // 'active' | 'blocked' | 'stopped' | 'quarantined' | 'error'
    this.lastError = ''
    this.startedAt = 0
    this.disposed = false
    this._detachParent = null
    this._updateSeq = 0
    this._lifecycleSeq = 0
    this._settleWakeups = new Set()
    this._pendingStart = null
    this._startSettled = true
    this._restartTxnSeq = 0
  }

  _wakeSettleWaiters() {
    if (!this._settleWakeups.size) return
    for (const fn of [...this._settleWakeups]) { try { fn() } catch {} }
  }

  _clearRestartTxn(seq) {
    if (this._restartTxnSeq !== seq) return
    this._restartTxnSeq = 0
    try { this._onFiberChange?.() } catch {}
  }

  _isDeadStart() {
    return !this.ctx
      || this.ctx.state !== LIFECYCLE.ACTIVE
      || this.runtimeState === 'stopped'
      || Boolean(this.fiber && this.fiber.missingDeps.length === 0 && (!this.fiber.subCtx || this.fiber.subCtx.state !== LIFECYCLE.ACTIVE))
  }

  _pendingMount() {
    return Boolean((this._pendingStart && !this._startSettled) || (this.fiber?._mountPromise && !this.fiber._mountSettled))
  }

  _hasStartFailure() {
    return this._isDeadStart() || this.runtimeState === 'error' || this.runtimeState === 'quarantined' || Boolean(this.fiber?._failed || this.fiber?._lastError)
  }

  _commitCfg(cfg) {
    this.config = _cloneConfig(cfg)
    this._committedConfig = _cloneConfig(cfg)
  }

  _commitDefCfg(def, cfg) {
    this.pluginDef = def
    this._committedPluginDef = def
    this._commitCfg(cfg)
  }

  _failStart(err, tag) {
    this.lastError = _safeErrMsg(err, 'fork-apply-failed')
    this.runtimeState = 'error'
    kOf(this).recordPluginFault(this.pluginId, err, tag)
    if (kOf(this).isQuarantined(this.pluginId)) this.runtimeState = 'quarantined'
  }

  _captureLive(seq) {
    const ac = this.ctx, af = this.fiber, ag = af?.generation ?? 0, as = af?.subCtx || null
    return {
      target: af?.subCtxProxy || ac,
      isFresh: () => !this.disposed && this._updateSeq === seq && this.ctx === ac && ac.state === LIFECYCLE.ACTIVE && this.fiber === af && (!af || (af.generation === ag && af.subCtx === as && as?.state === LIFECYCLE.ACTIVE)),
    }
  }

  async _settleRecovery(recSeq, ownsRec) {
    try {
      const tms = this._recoverTimeoutMs ?? 2000
      const deadlineMs = tms > 0 ? Date.now() + tms : 0
      let recRes = await this._settleStart(ownsRec, new WeakSet(), 0, deadlineMs)
      for (let w = 0; w < 16 && ownsRec() && !recRes?.timedOut && this._pendingMount(); w++) {
        if (deadlineMs > 0 && Date.now() >= deadlineMs) { recRes = { ok: false, error: 'settle-timeout', timedOut: true }; break }
        recRes = await this._settleStart(ownsRec, new WeakSet(), 0, deadlineMs)
      }
      if (ownsRec()) {
        if (recRes?.timedOut || this._pendingMount()) {
          this.stop({ keepDesired: true, _keepSeq: true })
          if (!this.disposed && this._updateSeq === recSeq && this.ctx === null) {
            this.lastError = 'unsettled-recovery'
            this.runtimeState = 'error'
          }
        } else {
          this._syncStateFromFiber()
        }
      }
    } finally {
      this._clearRestartTxn(recSeq)
    }
  }

  async _recoverAsync(prevDef, prevConfig) {
    if (this.disposed || !this.desiredEnabled || kOf(this).isQuarantined(this.pluginId)) return true
    const recSeq = this._nextUpdateSeq()
    this._restartTxnSeq = recSeq
    let delegated = false
    try {
      this.stop({ keepDesired: true, _keepSeq: true })
      if (this.disposed || this._updateSeq !== recSeq) return false
      const recOk = this.start({ _keepSeq: true, _def: prevDef, _cfg: prevConfig })
      if (this.disposed || this._updateSeq !== recSeq) return false
      const recCtx = this.ctx
      const recFiber = this.fiber
      const ownsRec = () => !this.disposed && this._updateSeq === recSeq && this.fiber === recFiber && (this.ctx === recCtx || this.ctx === null)
      kOf(this).flush()
      if (ownsRec() && recOk) {
        delegated = true
        await this._settleRecovery(recSeq, ownsRec)
      } else if (ownsRec()) {
        this._syncStateFromFiber()
      }
      return true
    } finally {
      if (!delegated) this._clearRestartTxn(recSeq)
    }
  }

  _nextUpdateSeq() {
    const s = ++this._updateSeq
    this._wakeSettleWaiters()
    return s
  }

  _checkGraphCycle(def) {
    const deps = this._depsOf(def)
    const provides = Array.isArray(def?.provides) ? def.provides : []
    const graphEntries = []
    let seenSelf = false
    for (const f of kOf(this)._forks.values()) {
      if (f.pluginId === this.pluginId) {
        seenSelf = true
        graphEntries.push({ id: this.pluginId, provides, deps })
      } else {
        const fDef = f._committedPluginDef || f.pluginDef
        graphEntries.push({
          id: f.pluginId,
          provides: Array.isArray(fDef?.provides) ? fDef.provides : [],
          deps: f._depsOf(fDef),
        })
      }
    }
    if (!seenSelf) graphEntries.push({ id: this.pluginId, provides, deps })
    return kOf(this).detectDependencyCycle(graphEntries, this.pluginId)
  }

  _hasUnsettledStart() {
    return this._restartTxnSeq !== 0 || this._pendingMount()
  }

  _depsOf(def) {
    const raw = def?.inject
    if (Array.isArray(raw)) return raw.filter(Boolean).map(String)
    if (raw && typeof raw === 'object') {
      return Array.isArray(raw.required) ? raw.required.filter(Boolean).map(String) : []
    }
    return []
  }

  _optionalDepsOf(def) {
    const raw = def?.inject
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.optional)) {
      const reqSet = new Set(this._depsOf(def))
      return [...new Set(raw.optional.filter(Boolean).map(String))].filter((d) => !reqSet.has(d))
    }
    return []
  }

  get injectDeps() {
    return this._depsOf(this._committedPluginDef || this.pluginDef)
  }

  get injectOptionalDeps() {
    return this._optionalDepsOf(this._committedPluginDef || this.pluginDef)
  }

  get missingDeps() {
    if (this.fiber) return [...this.fiber.missingDeps]
    return this.injectDeps.filter((d) => !kOf(this).hasService(d))
  }

  start({ _keepSeq = false, _def = null, _cfg = null } = {}) {
    if (this.disposed) return false
    if (kOf(this).isQuarantined(this.pluginId)) {
      this.runtimeState = 'quarantined'
      return false
    }
    const healthyFiber = !this.fiber || (this.fiber.state === LIFECYCLE.ACTIVE && this.fiber.subCtx && this.fiber.subCtx.state === LIFECYCLE.ACTIVE) || this.fiber.missingDeps.length > 0
    if (this.ctx && this.ctx.state === LIFECYCLE.ACTIVE && healthyFiber) return true
    if (this.ctx && this.ctx.state === LIFECYCLE.ACTIVE && !healthyFiber) {
      const preSeq = ++this._lifecycleSeq
      const oldFiber = this.fiber
      const oldCtx = this.ctx
      this.fiber = null
      this.ctx = null
      if (oldFiber) { try { oldFiber.dispose() } catch {} }
      if (oldCtx) oldCtx.dispose()
      if (this.disposed || this._lifecycleSeq !== preSeq || this.ctx || this.fiber) {
        return Boolean(this.ctx && this.ctx.state === LIFECYCLE.ACTIVE)
      }
    }
    this._lifecycleSeq++
    if (!_keepSeq) {
      this._nextUpdateSeq()
      this._restartTxnSeq = 0
      if (this._committedPluginDef) this.pluginDef = this._committedPluginDef
      if (this._committedConfig) this.config = _cloneConfig(this._committedConfig)
    }
    const startSeq = this._updateSeq
    this.desiredEnabled = true
    this.lastError = ''

    const runDef = _def || this._committedPluginDef || this.pluginDef
    const runCfg = _cfg ? _cloneConfig(_cfg) : _cloneConfig(this._committedConfig)
    const applyFn = typeof runDef === 'function' ? runDef : runDef?.apply
    if (typeof applyFn !== 'function') {
      this.lastError = 'plugin missing apply(ctx, config) function'
      this.runtimeState = 'error'
      return false
    }

    const deps = this._depsOf(runDef)
    const optionalDeps = this._optionalDepsOf(runDef)

    // 挂载前对全量已跟踪 Fork 跑依赖环检测（涵盖自环与多节点传递环）
    const cyc = this._checkGraphCycle(runDef)
    if (cyc) {
      this.lastError = `circular dependency detected for ${this.pluginId}: ${cyc.join(' -> ')}`
      this.runtimeState = 'blocked'
      return false
    }

    const ctx = new Context(kOf(this), {
      parent: this.parentCtx,
      pluginId: this.pluginId,
      id: `fork:${this.pluginId}`,
    })
    const stillOwnStart = () => !this.disposed && this._updateSeq === startSeq && this.ctx === ctx && ctx.state === LIFECYCLE.ACTIVE
    const markDeadIfOwn = () => { if (this.ctx === ctx && this.runtimeState !== 'error' && this.runtimeState !== 'quarantined') this.runtimeState = 'stopped' }
    this._pendingStart = null
    this._startSettled = true
    this.ctx = ctx
    ctx.onDispose(() => { markDeadIfOwn(); this._wakeSettleWaiters() })

    if (deps.length > 0 || optionalDeps.length > 0) {
      this.fiber = ctx.inject(
        deps,
        (injectedCtx) => applyFn(injectedCtx, _cloneConfig(this._restartTxnSeq === startSeq ? runCfg : this._committedConfig)),
        { optional: optionalDeps },
      )
      if (!stillOwnStart()) {
        ctx.dispose()
        markDeadIfOwn()
        return false
      }
      this.fiber._onStateChange = () => { this._wakeSettleWaiters(); this._syncStateFromFiber(); try { this._onFiberChange?.() } catch {} }
      this.startedAt = Date.now()
      this._syncStateFromFiber()
      return true
    }

    try {
      const ret = applyFn(ctx, _cloneConfig(runCfg))
      if (ret && typeof ret.then === 'function') {
        const ps = _raceDispose(
          ctx,
          ret,
          'stale-start',
          (p) => { if (this._pendingStart === p) this._startSettled = true },
          () => {
            if (this.ctx !== ctx || ctx.state !== LIFECYCLE.ACTIVE || this.disposed) {
              ctx.dispose()
              return { ok: false, error: 'stale-start', stale: true }
            }
            return { ok: true, error: '' }
          },
          (err) => {
            const msg = _safeErrMsg(err, 'fork-apply-failed')
            if (this.ctx !== ctx || ctx.state !== LIFECYCLE.ACTIVE || this.disposed) {
              ctx.dispose()
              return { ok: false, error: msg, stale: true }
            }
            this.ctx = null
            ctx.dispose()
            if (this.disposed || this._updateSeq !== startSeq || this.ctx !== null) {
              return { ok: false, error: msg, stale: true }
            }
            this._failStart(err, 'fork:async-apply')
            return { ok: false, error: msg }
          },
        )
        if (!stillOwnStart()) {
          ctx.dispose()
          markDeadIfOwn()
          return false
        }
        this.startedAt = Date.now()
        this.runtimeState = 'active'
        this._startSettled = false
        this._pendingStart = ps
      } else {
        if (!stillOwnStart()) {
          ctx.dispose()
          markDeadIfOwn()
          return false
        }
        this.startedAt = Date.now()
        this.runtimeState = 'active'
      }
      kOf(this).bumpRevision(`plugin:start:${this.pluginId}`)
      return true
    } catch (err) {
      const wasOwner = stillOwnStart()
      if (wasOwner) this.ctx = null
      ctx.dispose()
      if (!wasOwner || this.disposed || this._updateSeq !== startSeq || this.ctx !== null) return false
      this._failStart(err, 'fork:apply')
      return false
    }
  }

  _syncStateFromFiber() {
    if (kOf(this).isQuarantined(this.pluginId)) {
      this.runtimeState = 'quarantined'
      return
    }
    if (!this.desiredEnabled || !this.ctx || this.ctx.state !== LIFECYCLE.ACTIVE) {
      if (this.runtimeState !== 'error' && this.runtimeState !== 'quarantined') this.runtimeState = 'stopped'
      return
    }
    if (this.fiber) {
      if (this.fiber.state === LIFECYCLE.ACTIVE && this.fiber.subCtx && this.fiber.subCtx.state === LIFECYCLE.ACTIVE) {
        this.runtimeState = 'active'
      } else if (this.fiber._failed || this.fiber._lastError) {
        this.lastError = this.fiber._lastError || 'fiber-apply-failed'
        this.runtimeState = 'error'
      } else if (this.fiber.missingDeps.length === 0 && (!this.fiber.subCtx || this.fiber.subCtx.state !== LIFECYCLE.ACTIVE)) {
        this.runtimeState = 'stopped'
      } else {
        this.runtimeState = 'blocked'
      }
    } else {
      this.runtimeState = 'active'
    }
  }

  async _settleStart(owns, seen = new WeakSet(), timeoutMs = 0, deadlineMs = 0) {
    const endAt = deadlineMs > 0 ? deadlineMs : (timeoutMs > 0 ? Date.now() + timeoutMs : 0)
    const awaitOwned = (p) => {
      if (!owns()) return Promise.resolve({ ok: false, stale: true, error: 'stale-restart' })
      if (endAt > 0 && Date.now() >= endAt) return Promise.resolve({ ok: false, error: 'settle-timeout', timedOut: true })
      return new Promise((resolve) => {
        let done = false
        let timer = null
        const finish = (v) => {
          if (done) return
          done = true
          if (timer) { clearTimeout(timer); timer = null }
          this._settleWakeups.delete(wake)
          resolve(v)
        }
        const wake = () => { if (!owns()) finish({ ok: false, stale: true, error: 'stale-restart' }) }
        this._settleWakeups.add(wake)
        if (endAt > 0) {
          timer = setTimeout(() => finish({ ok: false, error: 'settle-timeout', timedOut: true }), Math.max(0, endAt - Date.now()))
          timer.unref?.()
        }
        Promise.resolve(p).then(
          (v) => finish(v),
          (e) => finish({ ok: false, error: _safeErrMsg(e, 'start-failed') }),
        )
      })
    }
    let res = null
    let awaitedAny = false
    for (let i = 0; i < 16; i++) {
      if (!owns()) return { ok: false, stale: true, error: 'stale-restart' }
      kOf(this).flush()
      const p = this._pendingStart || this.fiber?._mountPromise || null
      if (!p || seen.has(p)) {
        if (!awaitedAny) break
        await Promise.resolve()
        if (!owns()) return { ok: false, stale: true, error: 'stale-restart' }
        kOf(this).flush()
        const pAfter = this._pendingStart || this.fiber?._mountPromise || null
        if (!pAfter || seen.has(pAfter)) break
        seen.add(pAfter)
        res = await awaitOwned(pAfter)
        if (res?.timedOut) break
        continue
      }
      awaitedAny = true
      seen.add(p)
      res = await awaitOwned(p)
      if (res?.timedOut) break
    }
    if (owns()) {
      kOf(this).flush()
      this._syncStateFromFiber()
    }
    return res
  }

  /** 配置变更热更新：若插件实现 onConfigUpdate 则原地更新不拆下游 Fiber；否则销毁旧上下文重建 */
  update(nextConfig = {}) {
    if (this.disposed) return false
    const prevDef = this._committedPluginDef || this.pluginDef
    const prevConfig = _cloneConfig(this._committedConfig)
    const stagedConfig = _cloneConfig({ ...prevConfig, ...(nextConfig || {}) })
    const seq = this._nextUpdateSeq()
    if (
      this.desiredEnabled
      && this.ctx
      && this.ctx.state === LIFECYCLE.ACTIVE
      && this.runtimeState === 'active'
      && !this._hasUnsettledStart()
      && typeof prevDef?.onConfigUpdate === 'function'
    ) {
      const { target, isFresh } = this._captureLive(seq)
      try {
        const ret = prevDef.onConfigUpdate(_cloneConfig(stagedConfig), _cloneConfig(prevConfig), target)
        if (ret && typeof ret.then === 'function') {
          Promise.resolve(ret).then(
            () => {
              if (!isFresh()) return
              this._commitCfg(stagedConfig)
              this.lastError = ''
              kOf(this).bumpRevision(`plugin:config:${this.pluginId}`)
            },
            (err) => {
              if (!isFresh()) return
              this.config = _cloneConfig(prevConfig)
              this.lastError = _safeErrMsg(err, 'config-update-failed')
              kOf(this).recordPluginFault(this.pluginId, err, 'fork:async-config-update')
            },
          )
          if (!isFresh()) return false
          return true
        }
        if (!isFresh()) return false
        this._commitCfg(stagedConfig)
        this.lastError = ''
        kOf(this).bumpRevision(`plugin:config:${this.pluginId}`)
        return true
      } catch (err) {
        if (!isFresh()) return false
        this.config = _cloneConfig(prevConfig)
        this.lastError = _safeErrMsg(err, 'config-update-failed')
        kOf(this).recordPluginFault(this.pluginId, err, 'fork:config-update')
        return false
      }
    }
    const wasDesired = this.desiredEnabled
    if (!wasDesired && !this.ctx && !this.fiber) {
      this._commitCfg(stagedConfig)
      return true
    }
    const restartSeq = seq
    this._restartTxnSeq = restartSeq
    let handedToAsync = false
    const runSyncRecovery = () => {
      if (this.disposed || !this.desiredEnabled || kOf(this).isQuarantined(this.pluginId)) return
      const recSeq = this._nextUpdateSeq()
      this._restartTxnSeq = recSeq
      let recHandedToAsync = false
      try {
        this.stop({ keepDesired: true, _keepSeq: true })
        if (this.disposed || this._updateSeq !== recSeq) return
        const recOk = this.start({ _keepSeq: true, _def: prevDef, _cfg: prevConfig })
        if (this.disposed || this._updateSeq !== recSeq) return
        const recCtx = this.ctx
        const recFiber = this.fiber
        const ownsRec = () => !this.disposed && this._updateSeq === recSeq && this.fiber === recFiber && (this.ctx === recCtx || this.ctx === null)
        if (recOk) {
          kOf(this).flush()
          if (!ownsRec()) return
          if (this._pendingMount()) {
            recHandedToAsync = true
            void this._settleRecovery(recSeq, ownsRec)
            return
          }
          this._syncStateFromFiber()
        }
      } finally {
        if (!recHandedToAsync) this._clearRestartTxn(recSeq)
      }
    }
    try {
      this.stop({ keepDesired: true, _keepSeq: true })
      if (this.disposed || this._updateSeq !== restartSeq) return false
      if (!wasDesired) {
        this._commitCfg(stagedConfig)
        return true
      }
      const ok = this.start({ _keepSeq: true, _def: prevDef, _cfg: stagedConfig })
      if (this.disposed || this._updateSeq !== restartSeq) return false
      const startedCtx = this.ctx
      const startedFiber = this.fiber
      const ownsRestart = () => !this.disposed && this._updateSeq === restartSeq && this.fiber === startedFiber && (this.ctx === startedCtx || this.ctx === null)
      if (!ok) {
        runSyncRecovery()
        return false
      }
      kOf(this).flush()
      if (!ownsRestart()) return false
      if (this._pendingStart || this.fiber?._mountPromise) {
        handedToAsync = true
        const tms = this._startTimeoutMs ?? this._recoverTimeoutMs ?? 5000
        const deadlineMs = tms > 0 ? Date.now() + tms : 0
        ;(async () => {
          try {
            let startRes = await this._settleStart(ownsRestart, new WeakSet(), 0, deadlineMs)
            if (!ownsRestart()) return
            for (let w = 0; w < 16 && !startRes?.timedOut && this._pendingMount(); w++) {
              if (deadlineMs > 0 && Date.now() >= deadlineMs) { startRes = { ok: false, error: 'settle-timeout', timedOut: true }; break }
              startRes = await this._settleStart(ownsRestart, new WeakSet(), 0, deadlineMs)
              if (!ownsRestart()) return
            }
            this._syncStateFromFiber()
            const nonStaleFail = Boolean(startRes && !startRes.ok && !startRes.stale)
            const unsettled = this._pendingMount()
            const failed = nonStaleFail || unsettled || this._hasStartFailure()
            if (failed) {
              await this._recoverAsync(prevDef, prevConfig)
            } else {
              this._commitDefCfg(prevDef, stagedConfig)
            }
          } finally {
            this._clearRestartTxn(restartSeq)
          }
        })()
        return true
      }
      this._syncStateFromFiber()
      const syncFailed = this._hasStartFailure()
      if (syncFailed) {
        if (!ownsRestart()) return false
        runSyncRecovery()
        return false
      }
      if (!ownsRestart()) return false
      this._commitDefCfg(prevDef, stagedConfig)
      return true
    } finally {
      if (!handedToAsync) this._clearRestartTxn(restartSeq)
    }
  }

  async updateAsync(nextConfig = {}, { forceRestart = false, replace = false, nextPluginDef = null, onCommit = null } = {}) {
    const fail = (error) => ({ ok: false, applied: 'failed', error })
    if (this.disposed) return fail('fork-disposed')
    const prevConfig = _cloneConfig(this._committedConfig)
    const stagedConfig = replace ? _cloneConfig(nextConfig || {}) : _cloneConfig({ ...prevConfig, ...(nextConfig || {}) })
    const prevDef = this._committedPluginDef || this.pluginDef
    const stagedDef = nextPluginDef || prevDef
    const seq = this._nextUpdateSeq()
    const canLive = !forceRestart
      && !nextPluginDef
      && this.desiredEnabled
      && this.ctx
      && this.ctx.state === LIFECYCLE.ACTIVE
      && this.runtimeState === 'active'
      && !this._hasUnsettledStart()
      && typeof prevDef?.onConfigUpdate === 'function'
    if (canLive) {
      const { target, isFresh } = this._captureLive(seq)
      try {
        const liveRet = prevDef.onConfigUpdate(_cloneConfig(stagedConfig), _cloneConfig(prevConfig), target)
        const liveThen = (liveRet && (typeof liveRet === 'object' || typeof liveRet === 'function')) ? liveRet.then : null
        const isThenable = typeof liveThen === 'function'
        if (!isFresh()) {
          if (isThenable) {
            try { Promise.resolve(liveThen.call(liveRet, () => {}, () => {})).catch(() => {}) } catch {}
          }
          return fail('stale-config-update')
        }
        if (isThenable) {
          const outcome = await new Promise((resolve) => {
            let settled = false
            const done = (v) => { if (settled) return; settled = true; this._settleWakeups.delete(wake); resolve(v) }
            const wake = () => { if (!isFresh()) done({ stale: true }) }
            this._settleWakeups.add(wake)
            const settleErr = (err) => done({ stale: false, hasErr: true, err })
            try {
              Promise.resolve(liveThen.call(liveRet, () => done({ stale: false }), settleErr)).catch(settleErr)
            } catch (err) {
              settleErr(err)
            }
            if (!isFresh()) wake()
          })
          if (outcome.stale || !isFresh()) return fail('stale-config-update')
          if (outcome.hasErr) throw outcome.err
        }
        if (!isFresh()) return fail('stale-config-update')
        this._commitCfg(stagedConfig)
        this.lastError = ''
        if (typeof onCommit === 'function') { try { onCommit() } catch {} }
        kOf(this).bumpRevision(`plugin:config:${this.pluginId}`)
        return { ok: true, applied: 'live', error: '' }
      } catch (err) {
        if (!isFresh()) return fail('stale-config-update')
        this.config = _cloneConfig(prevConfig)
        this.lastError = _safeErrMsg(err, 'config-update-failed')
        kOf(this).recordPluginFault(this.pluginId, err, 'fork:async-config-update')
        return fail(this.lastError)
      }
    }
    const wasDesired = this.desiredEnabled
    if (!wasDesired) {
      if (nextPluginDef) {
        const savedCyc = this._checkGraphCycle(stagedDef)
        if (savedCyc) {
          this.lastError = `circular dependency detected for ${this.pluginId}: ${savedCyc.join(' -> ')}`
          return fail(this.lastError)
        }
        this.pluginDef = stagedDef
        this._committedPluginDef = stagedDef
      }
      this._commitCfg(stagedConfig)
      this.lastError = ''
      if (typeof onCommit === 'function') { try { onCommit() } catch {} }
      return { ok: true, applied: 'saved', error: '' }
    }
    const restartSeq = seq
    this._restartTxnSeq = restartSeq
    try {
      this.stop({ keepDesired: true, _keepSeq: true })
      if (this.disposed || this._updateSeq !== restartSeq) return fail('stale-restart')
      const ok = this.start({ _keepSeq: true, _def: stagedDef, _cfg: stagedConfig })
      if (this.disposed || this._updateSeq !== restartSeq) return fail('stale-restart')
      const startedCtx = this.ctx
      const startedFiber = this.fiber
      const ownsRestart = () => !this.disposed && this._updateSeq === restartSeq && this.fiber === startedFiber && (this.ctx === startedCtx || this.ctx === null)
      kOf(this).flush()
      if (!ownsRestart()) return fail('stale-restart')
      this._syncStateFromFiber()
      const tms = this._startTimeoutMs ?? this._recoverTimeoutMs ?? 5000
      const deadlineMs = tms > 0 ? Date.now() + tms : 0
      let startRes = ok ? await this._settleStart(ownsRestart, new WeakSet(), 0, deadlineMs) : null
      if (!ownsRestart()) return fail('stale-restart')
      for (let w = 0; w < 16 && ok && !startRes?.timedOut && this._pendingMount(); w++) {
        if (deadlineMs > 0 && Date.now() >= deadlineMs) { startRes = { ok: false, error: 'settle-timeout', timedOut: true }; break }
        startRes = await this._settleStart(ownsRestart, new WeakSet(), 0, deadlineMs)
        if (!ownsRestart()) return fail('stale-restart')
      }
      this._syncStateFromFiber()
      const nonStaleFail = Boolean(startRes && !startRes.ok && !startRes.stale)
      const unsettled = ok && this._pendingMount()
      const deadStart = this._isDeadStart()
      const preFail = !ok || nonStaleFail || unsettled || this._hasStartFailure()
      const commitCyc = (!preFail && nextPluginDef) ? this._checkGraphCycle(stagedDef) : null
      if (commitCyc) {
        this.lastError = `circular dependency detected for ${this.pluginId}: ${commitCyc.join(' -> ')}`
        this.runtimeState = 'blocked'
      }
      const errMsg = (commitCyc ? this.lastError : '') || (nonStaleFail ? startRes.error : '') || (unsettled ? 'unsettled-restart' : '') || (deadStart ? (startRes?.error || 'start-disposed') : '') || this.fiber?._lastError || this.lastError || (this.fiber?._failed ? 'fiber-apply-failed' : '')
      const failed = preFail || Boolean(commitCyc)
      if (failed) {
        if (!ownsRestart()) return fail('stale-restart')
        const recDone = await this._recoverAsync(prevDef, prevConfig)
        if (!recDone) return fail('stale-restart')
        return fail(errMsg || 'restart-failed')
      }
      if (!ownsRestart()) return fail('stale-restart')
      this._commitDefCfg(stagedDef, stagedConfig)
      this._clearRestartTxn(restartSeq)
      if (typeof onCommit === 'function') { try { onCommit() } catch {} }
      return { ok: true, applied: 'restart', error: '' }
    } finally {
      this._clearRestartTxn(restartSeq)
    }
  }

  stop({ keepDesired = false, _keepSeq = false } = {}) {
    const stopLifeSeq = ++this._lifecycleSeq
    if (!_keepSeq) {
      this._nextUpdateSeq()
      this._restartTxnSeq = 0
    } else {
      this._wakeSettleWaiters()
    }
    this._pendingStart = null
    this._startSettled = true
    if (!keepDesired) {
      this.desiredEnabled = false
      if (this._committedPluginDef) this.pluginDef = this._committedPluginDef
      if (this._committedConfig) this.config = _cloneConfig(this._committedConfig)
    }
    const oldFiber = this.fiber
    const oldCtx = this.ctx
    this.fiber = null
    this.ctx = null
    if (oldFiber) {
      try { oldFiber.dispose() } catch {}
    }
    if (oldCtx) {
      oldCtx.dispose()
    }
    if (this._lifecycleSeq === stopLifeSeq && this.ctx === null && !kOf(this).isQuarantined(this.pluginId)) {
      this.runtimeState = 'stopped'
    }
    if (this._lifecycleSeq === stopLifeSeq && this.ctx === null) {
      kOf(this).bumpRevision(`plugin:stop:${this.pluginId}`)
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    const detach = this._detachParent
    this._detachParent = null
    this.stop({ keepDesired: false })
    if (detach) { try { detach() } catch {} }
  }
}

export class Kernel {
  constructor(opts = {}) {
    this._ctxSeq = 0
    this._svcVersionSeq = 0
    this._revision = 0
    this._services = new Map()      // name -> Array<{ owner, value, version, sealed }> (stack, top = active)
    this._depIndex = new Map()      // name -> Set<Fiber>
    this._dirtyFibers = new Set()
    this._reconcileScheduled = false
    this._reconcileMutations = null
    this._forks = new Map()         // pluginId -> Fork
    this._externalIds = new Set()   // external pluginIds requiring scoped http routes
    this._faults = new Map()        // pluginId -> { timestamps: number[], count: number, lastError: string, lastPhase: string, quarantined: boolean, quarantinedAt: number }
    this._pluginGen = new Map()     // pluginId -> monotonic generation preventing stale async fault attribution
    this._onLog = typeof opts.log === 'function' ? opts.log : () => {}
    this._bus = new EventBus((phase, err) => this._reportFault('kernel', err, phase))
    this.root = new Context(this, { id: 'root', pluginId: 'kernel' })
  }

  markExternalPlugin(pluginId) {
    if (pluginId) this._externalIds.add(String(pluginId))
  }

  isExternalPlugin(pluginId) {
    return this._externalIds.has(String(pluginId))
  }

  _scopeHttpForPlugin(pluginId, httpRouter) {
    if (!httpRouter || !this.isExternalPlugin(pluginId)) return httpRouter
    return Object.freeze({
      route: (method, pathPattern, handler, opts = {}) => httpRouter.route(method, pathPattern, handler, {
        ...opts,
        owner: pluginId,
        isExternal: true,
      }),
      match: () => null,
      listRoutes: () => [],
    })
  }

  _scopeUiForPlugin(pluginId, ui) {
    if (!ui || !this.isExternalPlugin(pluginId)) return ui
    if (typeof ui.scopeForPlugin === 'function') {
      return ui.scopeForPlugin(pluginId, { isExternal: true })
    }
    return ui
  }

  _resolveServiceForContext(ctx, name, scopeCtx = ctx) {
    const rec = this._getActiveServiceRec(name)
    if (!rec) return undefined
    const pid = ctx?.pluginId || 'kernel'
    if (name === 'http') return this._scopeHttpForPlugin(pid, rec.value)
    if (name === 'ui') return this._scopeUiForPlugin(pid, rec.value)
    if (name === 'storage' && typeof rec.value?.forPlugin === 'function') {
      const h = rec.value.forPlugin(ctx, scopeCtx)
      if (scopeCtx && scopeCtx !== ctx && h && typeof h === 'object') {
        const w = {}
        for (const [k, v] of Object.entries(h)) {
          w[k] = typeof v === 'function' ? async (...a) => {
            if (scopeCtx.state !== LIFECYCLE.ACTIVE) throw Object.assign(new Error('STORAGE_DISPOSED'), { code: 'STORAGE_DISPOSED' })
            return v(...a)
          } : v
        }
        return Object.freeze(w)
      }
      return h
    }
    return rec.value
  }

  getStats() {
    const fiberSet = new Set()
    for (const set of this._depIndex.values()) {
      for (const f of set) fiberSet.add(f)
    }
    return {
      services: this._services.size,
      fibers: fiberSet.size,
      dirtyFibers: this._dirtyFibers.size,
      forks: this._forks.size,
      rootCleanups: this.root.cleanupCount,
      listeners: this.listenerCount(),
    }
  }

  get revision() {
    return this._revision
  }

  bumpRevision(reason = '') {
    this._revision++
    this._bus.emit('kernel:changed', { revision: this._revision, reason })
    return this._revision
  }

  _getActiveServiceRec(name) {
    const stack = this._services.get(name)
    if (!stack || stack.length === 0) return null
    return stack[stack.length - 1]
  }

  getService(name) {
    return this._getActiveServiceRec(name)?.value
  }

  hasService(name) {
    const stack = this._services.get(name)
    return Boolean(stack && stack.length > 0)
  }

  listServices() {
    const out = []
    for (const [name, stack] of this._services) {
      if (!stack || stack.length === 0) continue
      const rec = stack[stack.length - 1]
      out.push({ name, owner: rec.owner.pluginId, version: rec.version, sealed: Boolean(rec.sealed), depth: stack.length })
    }
    return out
  }

  _getPluginGen(pluginId) {
    return this._pluginGen.get(pluginId) || 0
  }

  _noteMutation(pid, name, kind = 'provide') {
    if (!this._reconcileMutations || !pid || pid === 'kernel') return
    let rec = this._reconcileMutations.get(pid)
    if (!rec) { rec = { n: 0, stalledN: 0, provides: new Map(), maxProvide: 0 }; this._reconcileMutations.set(pid, rec) }
    rec.n++
    if (this._inStalledRound) rec.stalledN++
    if (kind === 'provide') {
      const pc = (rec.provides.get(name) || 0) + 1
      rec.provides.set(name, pc)
      if (pc > rec.maxProvide) rec.maxProvide = pc
    }
  }

  _registerService(name, value, ownerCtx, opts = {}) {
    let stack = this._services.get(name)
    const cur = stack && stack.length > 0 ? stack[stack.length - 1] : null
    if (cur && cur.sealed && ownerCtx.pluginId !== 'kernel' && cur.owner !== ownerCtx) {
      throw new CapabilityDeniedError(
        `Cannot override sealed service "${name}" owned by "${cur.owner.pluginId}" from plugin "${ownerCtx.pluginId}"`,
      )
    }
    const version = ++this._svcVersionSeq
    const rec = { owner: ownerCtx, value, version, sealed: Boolean(opts.sealed) }
    if (!stack) {
      stack = []
      this._services.set(name, stack)
    }
    stack.push(rec)
    this._noteMutation(ownerCtx.pluginId, name, 'provide')
    this._markDepDirty(name)
    this.bumpRevision(`service:provide:${name}`)
    return rec
  }

  _unregisterService(name, ownerCtx, version) {
    const stack = this._services.get(name)
    if (!stack || stack.length === 0) return
    const idx = stack.findIndex((r) => r.owner === ownerCtx && r.version === version)
    if (idx < 0) return
    const wasTop = idx === stack.length - 1
    stack.splice(idx, 1)
    if (stack.length === 0) {
      this._services.delete(name)
    }
    if (wasTop) {
      this._noteMutation(ownerCtx.pluginId, name, 'revoke')
      // Reverse-dependency teardown: eagerly tear down active consumers when last provider is removed
      if (stack.length === 0) {
        const waiters = this._depIndex.get(name)
        if (waiters && waiters.size > 0) {
          for (const fiber of [...waiters]) {
            if (this._services.has(name)) break
            const dIdx = fiber.deps?.indexOf?.(name) ?? -1
            if (dIdx >= 0 && fiber.state === LIFECYCLE.ACTIVE && fiber.boundVersions?.[dIdx] === version) {
              const g = ++fiber.generation
              fiber._teardownSub()
              if (fiber.state !== LIFECYCLE.DEAD && fiber.generation === g && !fiber.subCtx) fiber.state = LIFECYCLE.PENDING
            }
          }
        }
      }
      this._markDepDirty(name)
      this.bumpRevision(stack.length > 0 ? `service:restore:${name}` : `service:revoke:${name}`)
    }
  }

  _registerFiber(fiber) {
    for (const d of fiber._trackedDeps) {
      let set = this._depIndex.get(d)
      if (!set) {
        set = new Set()
        this._depIndex.set(d, set)
      }
      set.add(fiber)
    }
    this._dirtyFibers.add(fiber)
    this._scheduleReconcile()
  }

  _unregisterFiber(fiber) {
    for (const d of fiber._trackedDeps) {
      const set = this._depIndex.get(d)
      if (set) {
        set.delete(fiber)
        if (set.size === 0) this._depIndex.delete(d)
      }
    }
    this._dirtyFibers.delete(fiber)
  }

  _markDepDirty(serviceName) {
    const set = this._depIndex.get(serviceName)
    if (!set || set.size === 0) return
    for (const fiber of set) {
      this._dirtyFibers.add(fiber)
    }
    this._scheduleReconcile()
  }

  _scheduleReconcile() {
    if (this._reconcileScheduled) return
    this._reconcileScheduled = true
    queueMicrotask(() => {
      this._reconcileScheduled = false
      this.flush()
    })
  }

  /** 统计断开某插件服务对非自身订阅者的影响半径（用于震荡环最小爆破半径破环） */
  _estimateBlastRadius(pluginId) {
    const affected = new Set()
    for (const [svcName, stack] of this._services) {
      if (!stack || stack.length === 0) continue
      const top = stack[stack.length - 1]
      if (top.owner.pluginId !== pluginId) continue
      const waiters = this._depIndex.get(svcName)
      if (!waiters) continue
      for (const f of waiters) {
        if (f.pluginId && f.pluginId !== pluginId) affected.add(f.pluginId)
      }
    }
    return affected.size
  }

  /** 将指定插件以 reconcile oscillation cycle 定向熔断隔离 */
  _quarantineOscillator(pid) {
    const err = new Error('reconcile oscillation cycle')
    const rec = this.recordPluginFault(pid, err, 'reconcile:oscillation')
    if (!rec.quarantined) {
      rec.quarantined = true
      rec.quarantinedAt = Date.now()
      this._onLog(`KERNEL-QUARANTINE plugin=${pid} reason=reconcile-oscillation`)
      const fork = this._forks.get(pid)
      if (fork) {
        fork.runtimeState = 'quarantined'
        fork.lastError = err.message
        fork.stop({ keepDesired: true })
        fork.runtimeState = 'quarantined'
      }
      this.bumpRevision(`plugin:quarantine:${pid}`)
    }
    for (const fiber of [...this._dirtyFibers]) {
      if (fiber.pluginId === pid) {
        try { fiber.dispose() } catch {}
      }
    }
  }

  /** 同步冲刷全部待协调 Fiber；若超过最大轮次则仅按变异计数定向熔断震荡源，保护无辜只读订阅者干净收敛 */
  flush() {
    const prevMutations = this._reconcileMutations
    const prevStalled = this._inStalledRound
    const mutations = prevMutations || new Map()
    this._reconcileMutations = mutations
    const seen = new Map()
    let totalRounds = 0
    let oscStreak = 0
    const runBatch = (max, skip = null) => {
      for (let r = 0; this._dirtyFibers.size > 0 && r < max; r++) {
        totalRounds++
        let roundProgressed = false
        this._inStalledRound = oscStreak > 0
        const batch = [...this._dirtyFibers]
        this._dirtyFibers.clear()
        for (const fiber of batch) {
          if (skip?.has(fiber.pluginId)) continue
          const prevCount = seen.get(fiber) || 0
          if (prevCount === 0 && (mutations.get(fiber.pluginId)?.maxProvide || 0) < 2) roundProgressed = true
          seen.set(fiber, prevCount + 1)
          try {
            fiber.reconcile()
          } catch (err) {
            fiber._lastError = _safeErrMsg(err, 'fiber-reconcile-failed')
            fiber._failed = true
            this.recordPluginFault(fiber.pluginId, err, 'fiber:reconcile')
          }
        }
        for (const fork of this._forks.values()) fork._syncStateFromFiber()
        oscStreak = roundProgressed ? 0 : (oscStreak + 1)
      }
    }
    const hasRecurring = (pid) => [...seen.entries()].some(([f, c]) => f.pluginId === pid && c >= 2)
    const getCandidates = () => {
      const alive = [...mutations.entries()].filter(([pid]) => pid && pid !== 'kernel' && !this.isQuarantined(pid))
      const primary = alive.filter(([pid, rec]) => rec.stalledN >= 2 || (rec.maxProvide >= 2 && hasRecurring(pid)))
      const pick = primary.length > 0 ? primary : alive.filter(([pid, rec]) => rec.n >= 2 && hasRecurring(pid))
      return pick
        .sort((a, b) => (this._estimateBlastRadius(a[0]) - this._estimateBlastRadius(b[0])) || (b[1].stalledN - a[1].stalledN) || (b[1].n - a[1].n))
        .map(([pid, rec]) => [pid, rec.n])
    }
    try {
      while (this._dirtyFibers.size > 0 && totalRounds < 256 && oscStreak < MAX_RECONCILE_ROUNDS) {
        runBatch(1)
      }
      if (this._dirtyFibers.size === 0) return
      if (oscStreak < MAX_RECONCILE_ROUNDS) {
        this._scheduleReconcile()
        return
      }
      const candidates = getCandidates()

      this._onLog(
        `KERNEL-RECONCILE-LIMIT exceeded rounds=${totalRounds} pending=${this._dirtyFibers.size} candidates=${candidates.map(([p, c]) => `${p}:${c}`).join(',') || 'none'}`,
      )

      if (candidates.length === 0) {
        for (const fiber of [...this._dirtyFibers]) this._dirtyFibers.delete(fiber)
        return
      }

      const quarantined = new Set()
      // 按最小爆破半径逐个破环并尝试有界收尾协调（最多 4 轮），直到系统收敛或候选用尽
      for (const [pid] of candidates) {
        if (this._dirtyFibers.size === 0) break
        if (quarantined.has(pid)) continue
        quarantined.add(pid)
        this._quarantineOscillator(pid)
        runBatch(4, quarantined)
        if (this._dirtyFibers.size === 0) break
      }

      if (this._dirtyFibers.size > 0) {
        for (const fiber of [...this._dirtyFibers]) {
          if (quarantined.has(fiber.pluginId)) {
            try { fiber.dispose() } catch {}
          } else {
            this._dirtyFibers.delete(fiber)
          }
        }
      }
    } finally {
      this._inStalledRound = prevStalled
      this._reconcileMutations = prevMutations
    }
  }

  trackFork(fork) {
    const prev = this._forks.get(fork.pluginId)
    if (prev && prev !== fork) {
      const nextG = this._getPluginGen(fork.pluginId) + 1
      this._pluginGen.set(fork.pluginId, nextG)
      if (fork.ctx) fork.ctx._pluginGen = nextG
      if (fork.fiber?.subCtx) fork.fiber.subCtx._pluginGen = nextG
    }
    this._forks.set(fork.pluginId, fork)
  }

  untrackFork(pluginId) {
    this._pluginGen.set(pluginId, this._getPluginGen(pluginId) + 1)
    this._forks.delete(pluginId)
    this._externalIds.delete(pluginId)
    this._faults.delete(pluginId)
    for (const fiber of [...this._dirtyFibers]) {
      if (fiber.pluginId === pluginId) this._dirtyFibers.delete(fiber)
    }
    this.flush()
  }

  getFork(pluginId) {
    return this._forks.get(pluginId) || null
  }

  /** 检测当前注册插件集合中是否存在服务提供/依赖环（支持 targetId 定向检测，跳过无关环） */
  detectDependencyCycle(entries = [], targetId = '') {
    const providers = new Map()
    for (const e of entries) {
      for (const p of (e.provides || [])) providers.set(p, e.id)
    }
    const entryMap = new Map(entries.map((e) => [e.id, e]))
    if (targetId) {
      const onPath = new Set([targetId])
      const dead = new Set()
      const dfsTarget = (id, path) => {
        if (dead.has(id)) return null
        const e = entryMap.get(id)
        for (const dep of (e?.deps || [])) {
          const provId = providers.get(dep)
          if (!provId) continue
          if (provId === targetId) return [...path, targetId]
          if (onPath.has(provId) || dead.has(provId)) continue
          onPath.add(provId)
          const cyc = dfsTarget(provId, [...path, provId])
          onPath.delete(provId)
          if (cyc) return cyc
        }
        dead.add(id)
        return null
      }
      return entryMap.has(targetId) ? dfsTarget(targetId, [targetId]) : null
    }
    const visiting = new Set()
    const visited = new Set()
    const dfs = (id, path) => {
      if (visiting.has(id)) return [...path.slice(Math.max(0, path.indexOf(id))), id]
      if (visited.has(id)) return null
      visiting.add(id)
      const e = entryMap.get(id)
      for (const dep of (e?.deps || [])) {
        const provId = providers.get(dep)
        if (provId && provId !== id) {
          const cyc = dfs(provId, [...path, id])
          if (cyc) return cyc
        } else if (provId === id) {
          return [id, id]
        }
      }
      visiting.delete(id)
      visited.add(id)
      return null
    }
    for (const e of entries) {
      const cyc = dfs(e.id, [])
      if (cyc) return cyc
    }
    return null
  }

  _reportFault(pluginId, err, phase = 'runtime') {
    this._onLog(`KERNEL-FAULT plugin=${pluginId} phase=${phase} err=${_safeErrMsg(err, 'unknown-error')}`)
  }

  /** 单插件故障记录与自动熔断隔离（60s 窗口内 >=3 次故障自动隔离该插件并回收资源！） */
  recordPluginFault(pluginId, err, phase = 'runtime') {
    const id = String(pluginId || 'unknown')
    const now = Date.now()
    let rec = this._faults.get(id)
    if (!rec) {
      rec = { timestamps: [], count: 0, lastError: '', lastPhase: '', quarantined: false, quarantinedAt: 0 }
      this._faults.set(id, rec)
    }
    rec.timestamps = rec.timestamps.filter((ts) => now - ts <= FAULT_WINDOW_MS)
    rec.timestamps.push(now)
    rec.count++
    rec.lastError = _safeErrMsg(err, 'unknown error').slice(0, 320)
    rec.lastPhase = phase
    this._reportFault(id, err, phase)

    if (id !== 'kernel' && rec.timestamps.length >= FAULT_MAX_HITS && !rec.quarantined) {
      rec.quarantined = true
      rec.quarantinedAt = now
      this._onLog(`KERNEL-QUARANTINE plugin=${id} hits=${rec.timestamps.length}/${FAULT_WINDOW_MS}ms err=${rec.lastError}`)
      const fork = this._forks.get(id)
      if (fork) {
        fork.runtimeState = 'quarantined'
        fork.lastError = rec.lastError
        fork.stop({ keepDesired: true })
        fork.runtimeState = 'quarantined'
      }
      this.bumpRevision(`plugin:quarantine:${id}`)
    }
    return rec
  }

  isQuarantined(pluginId) {
    return Boolean(this._faults.get(pluginId)?.quarantined)
  }

  clearFault(pluginId) {
    this._faults.delete(pluginId)
  }

  getFault(pluginId) {
    const rec = this._faults.get(pluginId)
    if (!rec) return null
    return {
      count: rec.count,
      recentHits: rec.timestamps.filter((ts) => Date.now() - ts <= FAULT_WINDOW_MS).length,
      lastError: rec.lastError,
      lastPhase: rec.lastPhase,
      quarantined: rec.quarantined,
      quarantinedAt: rec.quarantinedAt,
    }
  }

  listenerCount(event) {
    return this._bus.listenerCount(event)
  }

  dispose() {
    this.root.dispose()
    this._services.clear()
    this._depIndex.clear()
    this._dirtyFibers.clear()
    this._forks.clear()
  }
}

export function createAliceKernel(opts = {}) {
  return new Kernel(opts)
}
