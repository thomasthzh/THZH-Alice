/**
 * THZH：上吧爱丽丝！v14 — 后台单采样服务与进程树视图投影器
 *
 * 架构亮点：
 *  1. HTTP 热路径绝不拉起多份 PowerShell/lsof：单采样器统一采样完整进程监听表（含内部服务），
 *     normal 与 includeInternal=true 只是同一份快照的零开销内存投影！
 *  2. 按 PID 聚合监听端口（processGroups），清晰呈现同进程共享多端口（如 :50100 + :18899），
 *     并明确标注 0.0.0.0 / :: 局域网暴露风险（lanExposed）。
 *  3. 按需活跃采样：仅在有 SSE 订阅者或近 30s 内被读取时后台采样，空闲自动停摆零 CPU 唤醒。
 */
import { scanListeningServices } from '../platform.mjs'

/**
 * 将平铺端口列表聚合为 PID 维度的进程组视图，同时兼容原扁平 services 数组
 */
export function projectOpsView(rawAllServices, includeInternal = false) {
  const all = Array.isArray(rawAllServices) ? rawAllServices : []
  const hiddenCount = all.filter((s) => s.category === 'internal').length
  const visible = includeInternal ? all : all.filter((s) => s.category !== 'internal')

  const byPid = new Map()
  for (const s of visible) {
    if (!byPid.has(s.pid)) {
      const bind = String(s.bind || '127.0.0.1')
      byPid.set(s.pid, {
        pid: s.pid,
        name: s.name,
        startTime: s.startTime || '',
        stackId: s.stackId || 'other',
        stack: s.stack || 'Service',
        stackColor: s.stackColor || '#a8a29e',
        category: s.category || 'project',
        categoryLabel: s.categoryLabel || '项目服务',
        self: Boolean(s.self),
        cwd: s.cwd || '',
        title: s.title || s.name,
        memMB: Number(s.memMB || 0),
        ports: [],
        lanExposed: false,
        primaryUrl: s.url || `http://127.0.0.1:${s.port}`,
      })
    }
    const g = byPid.get(s.pid)
    const bind = String(s.bind || '127.0.0.1')
    const lan = bind === '0.0.0.0' || bind === '::' || bind === '*'
    if (lan) g.lanExposed = true
    g.ports.push({
      port: s.port,
      bind,
      lanExposed: lan,
      url: s.url || `http://127.0.0.1:${s.port}`,
    })
  }

  const processGroups = [...byPid.values()].map((g) => ({
    ...g,
    ports: g.ports.sort((a, b) => a.port - b.port),
    listenerPorts: g.ports.map((p) => p.port).sort((a, b) => a - b),
    listenerCount: g.ports.length,
  }))

  return {
    services: visible,
    processGroups,
    internalHidden: hiddenCount,
    includeInternal,
  }
}

export function createOpsSampler({ alicePort = 50100, onDelta, hasSubscribers }) {
  let rawAll = []
  let sampledAt = 0
  let revision = 0
  let inflight = null
  let lastSig = ''
  let lastOpsViewAt = 0
  let timer = null

  const runSample = async (force = false) => {
    if (!force && sampledAt > 0 && Date.now() - sampledAt < 15000) {
      return rawAll
    }
    if (!inflight) {
      inflight = scanListeningServices(alicePort, { includeInternal: true })
        .then((list) => {
          rawAll = Array.isArray(list) ? list : []
          sampledAt = Date.now()
          const sig = rawAll.map((s) => `${s.pid}:${s.port}:${s.category}`).join('|')
          if (sig !== lastSig) {
            lastSig = sig
            revision++
            onDelta?.({ revision, ...projectOpsView(rawAll, false) })
          }
          return rawAll
        })
        .catch(() => rawAll)
        .finally(() => { inflight = null })
    }
    return inflight
  }

  // 仅当用户真正在近 25s 内主动访问过 Ops 视图 (getSnapshot) 且有活跃 SSE 订阅者时才后台增量刷新；
  // 严禁在 runSample 内重置 lastOpsViewAt，彻底杜绝无人查看时每 20s 死循环拉起子进程！
  timer = setInterval(() => {
    const opsRecentlyViewed = lastOpsViewAt > 0 && (Date.now() - lastOpsViewAt < 25000)
    const activeSub = typeof hasSubscribers === 'function' ? hasSubscribers() : false
    if (opsRecentlyViewed && activeSub) {
      runSample(false)
    }
  }, 20000)
  timer.unref?.()

  return {
    async getSnapshot({ force = false, includeInternal = false } = {}) {
      lastOpsViewAt = Date.now()
      await runSample(force)
      return { ok: true, revision, sampledAt, ...projectOpsView(rawAll, includeInternal) }
    },
    async ensureReady() {
      if (sampledAt === 0) await runSample(false)
      return rawAll
    },
    getCachedAll() {
      return rawAll
    },
    invalidate() {
      sampledAt = 0
    },
    close() {
      if (timer) { clearInterval(timer); timer = null }
    },
  }
}
