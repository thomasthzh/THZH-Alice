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
    this.state = LIFECYCLE.ACTIVE
    this._cleanups = []
    this._children = new Set()
    this._provided = new Set()
  }

  get revision() {
    return kOf(this).revision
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
    if (typeof cleanup === 'function') {
      if (this.state !== LIFECYCLE.ACTIVE) {
        try { cleanup() } catch (e) { kOf(this)._reportFault(this.pluginId, e) }
        return () => {}
      }
      let done = false
      const wrapped = () => {
        if (done) return
        done = true
        cleanup()
      }
      this._cleanups.push(wrapped)
      return () => {
        if (done) return
        const idx = this._cleanups.indexOf(wrapped)
        if (idx >= 0) this._cleanups.splice(idx, 1)
        wrapped()
      }
    }
    return () => {}
  }

  /** 注册幂等销毁回调（LIFO 逆序执行） */
  onDispose(fn) {
    if (typeof fn !== 'function') return () => {}
    if (this.state !== LIFECYCLE.ACTIVE) {
      try { fn() } catch (e) { kOf(this)._reportFault(this.pluginId, e) }
      return () => {}
    }
    let done = false
    const wrapped = () => {
      if (done) return
      done = true
      fn()
    }
    this._cleanups.push(wrapped)
    return () => {
      if (done) return
      const idx = this._cleanups.indexOf(wrapped)
      if (idx >= 0) this._cleanups.splice(idx, 1)
      wrapped()
    }
  }

  /** 订阅内核事件（dispose 时自动退订，零泄漏） */
  on(event, fn) {
    this._assertActive('on')
    return this.effect(() => kOf(this)._bus.on(event, (...args) => {
      try {
        fn(...args)
      } catch (e) {
        kOf(this).recordPluginFault(this.pluginId, e, `event:${event}`)
      }
    }))
  }

  emit(event, ...args) {
    kOf(this)._bus.emit(event, ...args)
  }

  /** 托管定时器：dispose 时自动 clearInterval / clearTimeout */
  setInterval(fn, ms) {
    this._assertActive('setInterval')
    return this.effect(() => {
      const t = setInterval(() => {
        try { fn() } catch (e) { kOf(this).recordPluginFault(this.pluginId, e, 'timer:interval') }
      }, ms)
      t.unref?.()
      return () => clearInterval(t)
    })
  }

  setTimeout(fn, ms) {
    this._assertActive('setTimeout')
    return this.effect(() => {
      const t = setTimeout(() => {
        try { fn() } catch (e) { kOf(this).recordPluginFault(this.pluginId, e, 'timer:timeout') }
      }, ms)
      t.unref?.()
      return () => clearTimeout(t)
    })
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
    return kOf(this).getService(name)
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
    this.onDispose(() => fiber.dispose())
    return fiber
  }

  /** 在当前作用域挂载一个子插件，返回 Fork 句柄（支持 dispose / update / meta.autoStart） */
  plugin(pluginDef, config = {}, meta = {}) {
    this._assertActive('plugin')
    const fork = new Fork(kOf(this), this, pluginDef, config, meta)
    this.onDispose(() => fork.dispose())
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
    this.onDispose(() => {
      this._children.delete(child)
      child.dispose()
    })
    return child
  }

  /** LIFO 逆序执行全部清理器与子域销毁，幂等且阻断重入 */
  dispose() {
    if (this.state !== LIFECYCLE.ACTIVE) return
    this.state = LIFECYCLE.DISPOSING
    while (this._cleanups.length > 0) {
      const fn = this._cleanups.pop()
      try {
        fn()
      } catch (e) {
        kOf(this)._reportFault(this.pluginId, e)
      }
    }
    this._children.clear()
    this._provided.clear()
    this.state = LIFECYCLE.DEAD
  }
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

  _collectDepSnapshot() {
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
        services[name] = name === 'http' && typeof kOf(this)._scopeHttpForPlugin === 'function'
          ? kOf(this)._scopeHttpForPlugin(this.pluginId, rec.value)
          : rec.value
      }
    }
    for (const name of this.optionalDeps) {
      const rec = kOf(this)._getActiveServiceRec(name)
      if (rec) {
        optVersions.push(rec.version)
        services[name] = name === 'http' && typeof kOf(this)._scopeHttpForPlugin === 'function'
          ? kOf(this)._scopeHttpForPlugin(this.pluginId, rec.value)
          : rec.value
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
      this._teardownSub()
      this.state = LIFECYCLE.PENDING
      return
    }
    const snap = this._collectDepSnapshot()
    this.missingDeps = snap.missing
    if (!snap.ready) {
      if (this.subCtx) this._teardownSub()
      this.state = LIFECYCLE.PENDING
      return
    }
    if (this.subCtx && this._sameVersions(snap.versions)) {
      if (!this._sameArray(this.boundOptVersions, snap.optVersions)) {
        // 可选依赖变更：仅原地更新快照/代理，不销毁主 Fiber！
        this._syncLiveServices(snap.services)
        this.boundOptVersions = snap.optVersions
        if (this._onOptionalChange) {
          try { this._onOptionalChange(this.subCtxProxy, this._liveServices) } catch (err) {
            kOf(this).recordPluginFault(this.pluginId, err, 'fiber:optional-change')
          }
        }
      }
      return
    }

    // 先完整销毁旧子作用域，再按最新依赖版本重建
    this._teardownSub()
    const gen = ++this.generation
    const child = new Context(kOf(this), {
      parent: this.parentCtx,
      pluginId: this.pluginId,
      id: `${this.pluginId}:fiber:${gen}`,
    })
    const liveServices = Object.create(null)
    Object.assign(liveServices, snap.services)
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
    this.boundVersions = snap.versions
    this.boundOptVersions = snap.optVersions
    this.state = LIFECYCLE.ACTIVE
    try {
      const ret = this.callback(ctxProxy, liveServices)
      if (ret && typeof ret.then === 'function') {
        ret.then(
          () => {
            if (gen !== this.generation || child.state !== LIFECYCLE.ACTIVE) child.dispose()
          },
          (err) => {
            if (gen === this.generation) this._teardownSub()
            this.state = LIFECYCLE.PENDING
            kOf(this).recordPluginFault(this.pluginId, err, 'fiber:async-apply')
          },
        )
      }
    } catch (err) {
      // 事务边界：子插件回调失败仅回滚自身子作用域，绝不拖垮服务提供者！
      this._teardownSub()
      this.state = LIFECYCLE.PENDING
      kOf(this).recordPluginFault(this.pluginId, err, 'fiber:apply')
    }
  }

  _teardownSub() {
    if (this.subCtx) {
      const old = this.subCtx
      this.subCtx = null
      this.subCtxProxy = null
      this._liveServices = null
      this.boundVersions = null
      this.boundOptVersions = null
      old.dispose()
    }
  }

  dispose() {
    if (this.state === LIFECYCLE.DEAD) return
    this.state = LIFECYCLE.DEAD
    this.generation++
    this._teardownSub()
    kOf(this)._unregisterFiber(this)
  }
}

export class Fork {
  constructor(kernel, parentCtx, pluginDef, config = {}, meta = {}) {
    _kernelMap.set(this, kernel)
    this.parentCtx = parentCtx
    this.pluginDef = pluginDef
    this.pluginId = String(meta.id || pluginDef?.name || `plugin_${++kernel._ctxSeq}`)
    this.config = config && typeof config === 'object' ? { ...config } : {}
    this.meta = meta
    this.ctx = null
    this.fiber = null
    this.desiredEnabled = meta.desiredEnabled !== false
    this.runtimeState = 'stopped' // 'active' | 'blocked' | 'stopped' | 'quarantined' | 'error'
    this.lastError = ''
    this.startedAt = 0
    this.disposed = false
  }

  get injectDeps() {
    const raw = this.pluginDef?.inject
    if (Array.isArray(raw)) return raw.filter(Boolean).map(String)
    if (raw && typeof raw === 'object') {
      return Array.isArray(raw.required) ? raw.required.filter(Boolean).map(String) : []
    }
    return []
  }

  get injectOptionalDeps() {
    const raw = this.pluginDef?.inject
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.optional)) {
      const reqSet = new Set(this.injectDeps)
      return [...new Set(raw.optional.filter(Boolean).map(String))].filter((d) => !reqSet.has(d))
    }
    return []
  }

  get missingDeps() {
    if (this.fiber) return [...this.fiber.missingDeps]
    return this.injectDeps.filter((d) => !kOf(this).hasService(d))
  }

  start() {
    if (this.disposed) return false
    if (kOf(this).isQuarantined(this.pluginId)) {
      this.runtimeState = 'quarantined'
      return false
    }
    if (this.ctx && this.ctx.state === LIFECYCLE.ACTIVE) return true
    this.desiredEnabled = true
    this.lastError = ''

    const applyFn = typeof this.pluginDef === 'function' ? this.pluginDef : this.pluginDef?.apply
    if (typeof applyFn !== 'function') {
      this.lastError = 'plugin missing apply(ctx, config) function'
      this.runtimeState = 'error'
      return false
    }

    const deps = this.injectDeps
    const optionalDeps = this.injectOptionalDeps
    const provides = Array.isArray(this.pluginDef?.provides) ? this.pluginDef.provides : []

    // 挂载前对全量已跟踪 Fork 跑依赖环检测（涵盖自环与多节点传递环）
    const graphEntries = []
    let seenSelf = false
    for (const f of kOf(this)._forks.values()) {
      if (f.pluginId === this.pluginId) {
        seenSelf = true
        graphEntries.push({ id: this.pluginId, provides, deps })
      } else {
        graphEntries.push({
          id: f.pluginId,
          provides: Array.isArray(f.pluginDef?.provides) ? f.pluginDef.provides : [],
          deps: f.injectDeps,
        })
      }
    }
    if (!seenSelf) graphEntries.push({ id: this.pluginId, provides, deps })
    const cyc = kOf(this).detectDependencyCycle(graphEntries)
    if (cyc && cyc.includes(this.pluginId)) {
      this.lastError = `circular dependency detected for ${this.pluginId}: ${cyc.join(' -> ')}`
      this.runtimeState = 'blocked'
      return false
    }

    const ctx = new Context(kOf(this), {
      parent: this.parentCtx,
      pluginId: this.pluginId,
      id: `fork:${this.pluginId}`,
    })
    this.ctx = ctx

    if (deps.length > 0 || optionalDeps.length > 0) {
      this.fiber = ctx.inject(deps, (injectedCtx) => applyFn(injectedCtx, this.config), { optional: optionalDeps })
      this.startedAt = Date.now()
      this._syncStateFromFiber()
      return true
    }

    try {
      const ret = applyFn(ctx, this.config)
      this.startedAt = Date.now()
      this.runtimeState = 'active'
      if (ret && typeof ret.then === 'function') {
        ret.catch((err) => {
          this.lastError = String(err?.message || err)
          ctx.dispose()
          if (this.ctx === ctx) this.ctx = null
          this.runtimeState = kOf(this).isQuarantined(this.pluginId) ? 'quarantined' : 'error'
          kOf(this).recordPluginFault(this.pluginId, err, 'fork:async-apply')
        })
      }
      kOf(this).bumpRevision(`plugin:start:${this.pluginId}`)
      return true
    } catch (err) {
      this.lastError = String(err?.message || err)
      ctx.dispose()
      this.ctx = null
      kOf(this).recordPluginFault(this.pluginId, err, 'fork:apply')
      this.runtimeState = kOf(this).isQuarantined(this.pluginId) ? 'quarantined' : 'error'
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
      this.runtimeState = this.fiber.state === LIFECYCLE.ACTIVE ? 'active' : 'blocked'
    } else {
      this.runtimeState = 'active'
    }
  }

  /** 配置变更热更新：若插件实现 onConfigUpdate 则原地更新不拆下游 Fiber；否则销毁旧上下文重建 */
  update(nextConfig = {}) {
    const prevConfig = { ...this.config }
    this.config = { ...this.config, ...(nextConfig || {}) }
    if (
      this.desiredEnabled
      && this.ctx
      && this.ctx.state === LIFECYCLE.ACTIVE
      && this.runtimeState === 'active'
      && typeof this.pluginDef?.onConfigUpdate === 'function'
    ) {
      try {
        const ret = this.pluginDef.onConfigUpdate(this.config, prevConfig, this.fiber?.subCtxProxy || this.ctx)
        if (ret && typeof ret.then === 'function') {
          ret.catch((err) => {
            this.lastError = String(err?.message || err)
            kOf(this).recordPluginFault(this.pluginId, err, 'fork:async-config-update')
          })
        }
        this.lastError = ''
        kOf(this).bumpRevision(`plugin:config:${this.pluginId}`)
        return true
      } catch (err) {
        this.lastError = String(err?.message || err)
        kOf(this).recordPluginFault(this.pluginId, err, 'fork:config-update')
        return false
      }
    }
    const wasDesired = this.desiredEnabled
    this.stop({ keepDesired: true })
    if (wasDesired) return this.start()
    return true
  }

  stop({ keepDesired = false } = {}) {
    if (!keepDesired) this.desiredEnabled = false
    if (this.fiber) {
      try { this.fiber.dispose() } catch {}
      this.fiber = null
    }
    if (this.ctx) {
      const old = this.ctx
      this.ctx = null
      old.dispose()
    }
    if (!kOf(this).isQuarantined(this.pluginId)) {
      this.runtimeState = 'stopped'
    }
    kOf(this).bumpRevision(`plugin:stop:${this.pluginId}`)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.stop({ keepDesired: false })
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
    if (this._reconcileMutations && ownerCtx.pluginId && ownerCtx.pluginId !== 'kernel') {
      this._reconcileMutations.set(ownerCtx.pluginId, (this._reconcileMutations.get(ownerCtx.pluginId) || 0) + 1)
    }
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
      if (this._reconcileMutations && ownerCtx.pluginId && ownerCtx.pluginId !== 'kernel') {
        this._reconcileMutations.set(ownerCtx.pluginId, (this._reconcileMutations.get(ownerCtx.pluginId) || 0) + 1)
      }
      // Reverse-dependency teardown: eagerly tear down active consumers when last provider is removed
      if (stack.length === 0) {
        const waiters = this._depIndex.get(name)
        if (waiters && waiters.size > 0) {
          for (const fiber of [...waiters]) {
            if (fiber.deps?.includes?.(name) && fiber.state === LIFECYCLE.ACTIVE) {
              fiber.generation++
              fiber._teardownSub()
              fiber.state = LIFECYCLE.PENDING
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
    const mutations = prevMutations || new Map()
    this._reconcileMutations = mutations
    try {
      let rounds = 0
      while (this._dirtyFibers.size > 0 && rounds < MAX_RECONCILE_ROUNDS) {
        rounds++
        const batch = [...this._dirtyFibers]
        this._dirtyFibers.clear()
        for (const fiber of batch) {
          fiber.reconcile()
        }
        for (const fork of this._forks.values()) {
          fork._syncStateFromFiber()
        }
      }
      if (this._dirtyFibers.size > 0) {
        // 仅筛选本次调和周期内高频变异服务（count >= 2）的震荡源，绝不误伤只读 bystander
        const candidates = [...mutations.entries()]
          .filter(([pid, count]) => pid && pid !== 'kernel' && count >= 2 && !this.isQuarantined(pid))
        candidates.sort((a, b) => {
          const blastDiff = this._estimateBlastRadius(a[0]) - this._estimateBlastRadius(b[0])
          if (blastDiff !== 0) return blastDiff
          return b[1] - a[1]
        })

        this._onLog(
          `KERNEL-RECONCILE-LIMIT exceeded rounds=${MAX_RECONCILE_ROUNDS} pending=${this._dirtyFibers.size} candidates=${candidates.map(([p, c]) => `${p}:${c}`).join(',') || 'none'}`,
        )

        if (candidates.length === 0) {
          // 兜底：无高频服务变异记录时仅摘除残留 dirty fiber 防止死循环，绝不误隔离未变异插件
          for (const fiber of [...this._dirtyFibers]) {
            try { fiber.dispose() } catch {}
          }
          return
        }

        const quarantined = new Set()
        // 按最小爆破半径逐个破环并尝试有界收尾协调（最多 4 轮），直到系统收敛或候选用尽
        for (const [pid] of candidates) {
          if (this._dirtyFibers.size === 0) break
          if (quarantined.has(pid)) continue
          quarantined.add(pid)
          this._quarantineOscillator(pid)
          let settleRounds = 0
          while (this._dirtyFibers.size > 0 && settleRounds < 4) {
            settleRounds++
            const settleBatch = [...this._dirtyFibers]
            this._dirtyFibers.clear()
            for (const fiber of settleBatch) {
              if (quarantined.has(fiber.pluginId)) continue
              fiber.reconcile()
            }
            for (const fork of this._forks.values()) {
              fork._syncStateFromFiber()
            }
          }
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
      }
    } finally {
      this._reconcileMutations = prevMutations
    }
  }

  trackFork(fork) {
    this._forks.set(fork.pluginId, fork)
  }

  untrackFork(pluginId) {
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

  /** 检测当前注册插件集合中是否存在服务提供/依赖环 */
  detectDependencyCycle(entries = []) {
    const providers = new Map()
    for (const e of entries) {
      for (const p of (e.provides || [])) providers.set(p, e.id)
    }
    const visiting = new Set()
    const visited = new Set()
    const entryMap = new Map(entries.map((e) => [e.id, e]))
    const dfs = (id, path) => {
      if (visiting.has(id)) return [...path, id]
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
    this._onLog(`KERNEL-FAULT plugin=${pluginId} phase=${phase} err=${String(err?.message || err)}`)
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
    rec.lastError = String(err?.message || err || 'unknown error').slice(0, 320)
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
