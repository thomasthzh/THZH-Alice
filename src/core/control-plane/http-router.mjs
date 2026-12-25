/**
 * THZH：上吧爱丽丝！v23.1 — 控制面插件级 HTTP 路由注册表 (HttpRouter)
 *
 * 目标：将原本硬编码在 src/proxy.mjs 的 53+ 条 /__alice/* 路由收口为声明式可卸载注册表：
 *  - 支持精确匹配（exact: true）、前缀匹配（exact: false，如 /__alice/mihomo/）与 :param 动态段；
 *  - 同一 (method, pathPattern) 跨 owner 注册强制抛错，防止插件劫持核心或彼此覆盖；
 *  - route() 返回幂等 dispose()，可直接传入 ctx.effect() 随插件热卸载零残留回收。
 */

import { CapabilityDeniedError } from '../../kernel/cordis.mjs'

export const RESERVED_CORE_PREFIXES = Object.freeze([
  '/__alice/plugins',
  '/__alice/admin',
  '/__alice/config',
  '/__alice/shutdown',
  '/__alice/healthz',
  '/__alice/alive',
  '/__alice/stream',
  '/__alice/tasks',
  '/__alice/stats',
  '/__alice/agents',
  '/__alice/market',
  '/__alice/security',
  '/__alice/reload',
  '/__alice/ops',
  '/__alice/network',
  '/__alice/mihomo',
  '/__alice/sword',
  '/__alice/telemetry',
])

function isReservedCorePath(pathname) {
  if (pathname === '/') return true
  for (const prefix of RESERVED_CORE_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return true
  }
  return false
}

function normalizeMethod(method) {
  return String(method || 'GET').trim().toUpperCase() || 'GET'
}

function normalizePathPattern(pathPattern) {
  const clean = String(pathPattern || '').split('?')[0].trim()
  if (!clean.startsWith('/')) {
    throw new Error(`http-route invalid pathPattern (must start with "/"): ${pathPattern}`)
  }
  return clean
}

function compileParamMatcher(pathPattern) {
  if (!pathPattern.includes(':')) return null
  const paramNames = []
  const escaped = pathPattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':') && seg.length > 1) {
        paramNames.push(seg.slice(1))
        return '([^/]+)'
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')
  return {
    regex: new RegExp(`^${escaped}$`),
    paramNames,
  }
}

function routeKey(method, pathPattern, exact) {
  return `${method}:${exact ? 'E' : 'P'}:${pathPattern}`
}

export function createHttpRouter({ log = () => {} } = {}) {
  /** @type {Map<string, object>} */
  const exactRoutes = new Map()
  /** @type {Map<string, object>} */
  const paramRoutes = new Map()
  /** @type {Map<string, object>} */
  const prefixRoutes = new Map()

  let sortedPrefixes = []

  const rebuildPrefixOrder = () => {
    sortedPrefixes = [...prefixRoutes.values()].sort(
      (a, b) => b.pathPattern.length - a.pathPattern.length || a.pathPattern.localeCompare(b.pathPattern),
    )
  }

  /**
   * 注册一条 HTTP 路由；返回幂等 dispose() 句柄。
   * 同一 (method, pathPattern) 若已被其他 owner 占用则立即抛出冲突错误。
   */
  const route = (method, pathPattern, handler, opts = {}) => {
    if (typeof handler !== 'function') {
      throw new Error('http-route handler must be a function')
    }
    const normMethod = normalizeMethod(method)
    const normPath = normalizePathPattern(pathPattern)
    const exact = opts.exact !== false
    const owner = String(opts.owner || 'kernel').trim() || 'kernel'
    const isExternal = Boolean(opts.isExternal || opts.external)
    const auth = String(opts.auth || 'admin').trim() || 'admin'
    const scope = String(opts.scope || auth).trim() || 'admin'

    if (isExternal) {
      const extPrefix = `/__alice/ext/${owner}/`
      if (isReservedCorePath(normPath) || !normPath.startsWith(extPrefix) || normPath.includes('..')) {
        throw new CapabilityDeniedError(
          `external plugin "${owner}" may only register routes under "${extPrefix}", rejected "${normPath}"`,
        )
      }
    }

    const key = routeKey(normMethod, normPath, exact)

    const paramMatcher = exact ? compileParamMatcher(normPath) : null
    const bucket = !exact ? prefixRoutes : (paramMatcher ? paramRoutes : exactRoutes)

    const existing = bucket.get(key)
    if (existing && existing.owner !== owner) {
      throw new Error(`http-route conflict: ${normMethod} ${normPath} already owned by "${existing.owner}", rejected "${owner}"`)
    }

    const entry = {
      key,
      method: normMethod,
      pathPattern: normPath,
      handler,
      owner,
      auth,
      scope,
      exact,
      paramMatcher,
    }
    bucket.set(key, entry)
    if (!exact) rebuildPrefixOrder()

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (bucket.get(key) === entry) {
        bucket.delete(key)
        if (!exact) rebuildPrefixOrder()
        log(`HTTP-ROUTE-DISPOSED ${normMethod} ${normPath} owner=${owner}`)
      }
    }
  }

  const findExact = (method, pathname) => {
    const direct = exactRoutes.get(routeKey(method, pathname, true))
    if (direct) return direct
    return exactRoutes.get(routeKey('ALL', pathname, true)) || null
  }

  const findParam = (method, pathname) => {
    for (const entry of paramRoutes.values()) {
      if (entry.method !== method && entry.method !== 'ALL') continue
      const m = entry.paramMatcher.regex.exec(pathname)
      if (!m) continue
      const params = Object.create(null)
      for (let i = 0; i < entry.paramMatcher.paramNames.length; i++) {
        try {
          params[entry.paramMatcher.paramNames[i]] = decodeURIComponent(m[i + 1])
        } catch {
          params[entry.paramMatcher.paramNames[i]] = m[i + 1]
        }
      }
      return { entry, params }
    }
    return null
  }

  const findPrefix = (method, pathname) => {
    for (const entry of sortedPrefixes) {
      if (entry.method !== method && entry.method !== 'ALL') continue
      if (pathname.startsWith(entry.pathPattern)) {
        return entry
      }
    }
    return null
  }

  /**
   * 匹配请求路径：优先级为 exact > param > longest prefix。
   * 未命中返回 null。
   */
  const match = (method, pathname) => {
    const normMethod = normalizeMethod(method)
    const cleanPath = String(pathname || '/').split('?')[0] || '/'

    const exactHit = findExact(normMethod, cleanPath)
    if (exactHit) {
      return {
        handler: exactHit.handler,
        params: Object.create(null),
        owner: exactHit.owner,
        auth: exactHit.auth,
        scope: exactHit.scope,
        exact: true,
        pathPattern: exactHit.pathPattern,
      }
    }

    const paramHit = findParam(normMethod, cleanPath)
    if (paramHit) {
      return {
        handler: paramHit.entry.handler,
        params: paramHit.params,
        owner: paramHit.entry.owner,
        auth: paramHit.entry.auth,
        scope: paramHit.entry.scope,
        exact: true,
        pathPattern: paramHit.entry.pathPattern,
      }
    }

    const prefixHit = findPrefix(normMethod, cleanPath)
    if (prefixHit) {
      return {
        handler: prefixHit.handler,
        params: Object.create(null),
        owner: prefixHit.owner,
        auth: prefixHit.auth,
        scope: prefixHit.scope,
        exact: false,
        pathPattern: prefixHit.pathPattern,
      }
    }

    return null
  }

  const listRoutes = () => {
    const out = []
    for (const entry of [...exactRoutes.values(), ...paramRoutes.values(), ...sortedPrefixes]) {
      out.push(Object.freeze({
        method: entry.method,
        pathPattern: entry.pathPattern,
        owner: entry.owner,
        auth: entry.auth,
        scope: entry.scope,
        exact: entry.exact,
      }))
    }
    return out
  }

  const clear = () => {
    exactRoutes.clear()
    paramRoutes.clear()
    prefixRoutes.clear()
    sortedPrefixes = []
  }

  return {
    route,
    match,
    listRoutes,
    clear,
  }
}
