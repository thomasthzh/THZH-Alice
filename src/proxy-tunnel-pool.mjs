/**
 * THZH：上吧爱丽丝！v24.0 — 租约化 HTTP CONNECT + 8 槽 TLS 会话票据池（ConnectTunnelPool）
 *
 * Phase 5B-1 升级：
 *  1. 严格拆分指标：physicalDials（真实冷拨号）vs idleHits（空闲池命中）vs tlsResumed（票据复用）vs totalAcquires；
 *     avgConnectMs 仅统计 physicalDials，绝不被 idleHits 污染！
 *  2. 每主机 8 槽 FIFO TLS Session Ticket 队列（RFC 8446 §C.4 一次性消费）；
 *  3. 握手前 close 快速失败（proxy-connect-closed-before-handshake），彻底消除 15s 挂死；
 *  4. WeakMap<Socket, Lease> + per-proxy epoch 隔离：路由切换后旧世代在途 socket 归还时自动销毁，绝不串线回池！
 */
import { request as httpRequest } from 'node:http'
import tls from 'node:tls'
import { URL } from 'node:url'

export function createTunnelPool(opts = {}) {
  const maxSessions = Math.max(8, Number(opts.maxSessions || 64))
  const maxTicketsPerHost = Math.max(1, Number(opts.maxTicketsPerHost || 8))
  const sessionTtlMs = Math.max(30_000, Number(opts.sessionTtlMs || 15 * 60 * 1000))
  const maxIdlePerKey = Math.max(1, Number(opts.maxIdlePerKey || 8))
  const idleTimeoutMs = Math.max(1_000, Number(opts.idleTimeoutMs || 25_000))

  const sessionQueues = new Map() // key -> Array<{ session: Buffer, savedAt: number }>
  const idlePools = new Map() // key -> Array<{ socket, savedAt, timer, onClose, onError, epoch, globalEpoch }>
  const byHost = new Map() // host:port -> { connects, coldConnects, reused, socketReused, errors, avgConnectMs }
  const proxyEpochs = new Map() // proxyHost -> integer
  const socketLeases = new WeakMap() // socket -> { key, hostKey, proxyHost, epoch, globalEpoch, acquiredAt }
  let globalEpoch = 0

  const stats = {
    totalAcquires: 0,
    physicalDials: 0,
    idleHits: 0,
    tlsResumed: 0,
    sessionStored: 0,
    staleEpochDestroyed: 0,
    preHandshakeClosed: 0,
    errors: 0,
    avgConnectMs: 0,
  }

  const getProxyEpoch = (proxyHost) => proxyEpochs.get(proxyHost) || 0

  const getHostStats = (hostKey) => {
    let rec = byHost.get(hostKey)
    if (!rec) {
      rec = { connects: 0, coldConnects: 0, reused: 0, socketReused: 0, errors: 0, avgConnectMs: 0 }
      byHost.set(hostKey, rec)
    }
    return rec
  }

  const makeKey = (proxyUrl, targetHost, targetPort = 443) => {
    const pu = new URL(proxyUrl)
    return {
      pu,
      proxyHost: pu.host,
      hostKey: `${targetHost}:${targetPort}`,
      key: `${pu.host}|${targetHost}:${targetPort}`,
    }
  }

  const countIdleSockets = () => {
    let n = 0
    for (const q of idlePools.values()) n += q.length
    return n
  }

  const countCachedTickets = () => {
    let n = 0
    for (const q of sessionQueues.values()) n += q.length
    return n
  }

  const detachIdleEntry = (entry) => {
    clearTimeout(entry.timer)
    try { entry.socket.off?.('close', entry.onClose) } catch {}
    try { entry.socket.off?.('error', entry.onError) } catch {}
    try { entry.socket.off?.('end', entry.onEnd) } catch {}
  }

  const takeIdleSocket = (key, hostKey, proxyHost) => {
    const q = idlePools.get(key)
    if (!q || q.length === 0) return null
    const now = Date.now()
    const curEpoch = getProxyEpoch(proxyHost)
    while (q.length > 0) {
      const entry = q.pop()
      detachIdleEntry(entry)
      const s = entry.socket
      const stale = entry.epoch !== curEpoch || entry.globalEpoch !== globalEpoch
      if (!s || s.destroyed || !s.writable || !s.readable || stale || (now - entry.savedAt > idleTimeoutMs)) {
        if (stale) stats.staleEpochDestroyed++
        try { s?.destroy?.() } catch {}
        continue
      }
      if (q.length === 0) idlePools.delete(key)
      socketLeases.set(s, { key, hostKey, proxyHost, epoch: curEpoch, globalEpoch, acquiredAt: now })
      stats.totalAcquires++
      stats.idleHits++
      const hs = getHostStats(hostKey)
      hs.connects++
      hs.socketReused++
      return s
    }
    idlePools.delete(key)
    return null
  }

  const releaseSocket = (proxyUrl, targetHost, targetPort = 443, socket = null) => {
    if (!proxyUrl || !targetHost || !socket) return false
    if (socket.destroyed || !socket.writable || !socket.readable) {
      try { socket.destroy?.() } catch {}
      return false
    }
    let keyInfo
    try { keyInfo = makeKey(proxyUrl, targetHost, targetPort) } catch {
      try { socket.destroy?.() } catch {}
      return false
    }
    const { key, proxyHost } = keyInfo
    const curEpoch = getProxyEpoch(proxyHost)
    const lease = socketLeases.get(socket)
    if (lease && (lease.epoch !== curEpoch || lease.globalEpoch !== globalEpoch)) {
      stats.staleEpochDestroyed++
      try { socket.destroy?.() } catch {}
      return false
    }
    let q = idlePools.get(key)
    if (!q) {
      q = []
      idlePools.set(key, q)
    }
    if (q.length >= maxIdlePerKey) {
      try { socket.destroy?.() } catch {}
      return false
    }
    const entry = {
      socket,
      savedAt: Date.now(),
      epoch: curEpoch,
      globalEpoch,
      timer: null,
      onClose: null,
      onError: null,
      onEnd: null,
    }
    const evict = () => {
      detachIdleEntry(entry)
      const list = idlePools.get(key)
      if (list) {
        const idx = list.indexOf(entry)
        if (idx >= 0) list.splice(idx, 1)
        if (list.length === 0) idlePools.delete(key)
      }
      try { socket.destroy?.() } catch {}
    }
    entry.onClose = () => {
      detachIdleEntry(entry)
      const list = idlePools.get(key)
      if (list) {
        const idx = list.indexOf(entry)
        if (idx >= 0) list.splice(idx, 1)
        if (list.length === 0) idlePools.delete(key)
      }
    }
    entry.onError = evict
    entry.onEnd = evict
    entry.timer = setTimeout(evict, idleTimeoutMs)
    entry.timer.unref?.()
    socket.once?.('close', entry.onClose)
    socket.once?.('error', entry.onError)
    socket.once?.('end', entry.onEnd)
    q.push(entry)
    return true
  }

  const clearPoolEntries = (predicate = null) => {
    for (const [k, q] of idlePools) {
      if (predicate && !predicate(k)) continue
      for (const entry of q) {
        detachIdleEntry(entry)
        try { entry.socket.destroy?.() } catch {}
      }
      idlePools.delete(k)
    }
    for (const k of [...sessionQueues.keys()]) {
      if (!predicate || predicate(k)) sessionQueues.delete(k)
    }
  }

  const bumpEpoch = (proxyUrl) => {
    if (!proxyUrl) return 0
    let proxyHost = ''
    try { proxyHost = new URL(proxyUrl).host } catch { return 0 }
    const next = getProxyEpoch(proxyHost) + 1
    proxyEpochs.set(proxyHost, next)
    const prefix = `${proxyHost}|`
    clearPoolEntries((k) => k.startsWith(prefix))
    return next
  }

  const clearByProxy = (proxyUrl) => {
    bumpEpoch(proxyUrl)
  }

  const popCachedSession = (key) => {
    const q = sessionQueues.get(key)
    if (!q || q.length === 0) return undefined
    const now = Date.now()
    while (q.length > 0) {
      const rec = q.shift()
      if (now - rec.savedAt <= sessionTtlMs) {
        if (q.length === 0) sessionQueues.delete(key)
        return rec.session
      }
    }
    sessionQueues.delete(key)
    return undefined
  }

  const pushSession = (key, buf) => {
    if (!Buffer.isBuffer(buf) || buf.length === 0) return
    let q = sessionQueues.get(key)
    if (!q) {
      q = []
      sessionQueues.set(key, q)
    } else {
      // Refresh LRU insertion order
      sessionQueues.delete(key)
      sessionQueues.set(key, q)
    }
    q.push({ session: buf, savedAt: Date.now() })
    while (q.length > maxTicketsPerHost) q.shift()
    stats.sessionStored++
    while (sessionQueues.size > maxSessions) {
      const oldest = sessionQueues.keys().next().value
      if (!oldest) break
      sessionQueues.delete(oldest)
    }
  }

  const connectViaProxy = (proxyUrl, targetHost, targetPort = 443, timeoutMs = 15000) => {
    const { pu, proxyHost, hostKey, key } = makeKey(proxyUrl, targetHost, targetPort)
    const idleSock = takeIdleSocket(key, hostKey, proxyHost)
    if (idleSock) return Promise.resolve(idleSock)

    const headers = { Host: `${targetHost}:${targetPort}` }
    if (pu.username || pu.password) {
      const cred = Buffer.from(`${decodeURIComponent(pu.username)}:${decodeURIComponent(pu.password)}`).toString('base64')
      headers['Proxy-Authorization'] = `Basic ${cred}`
    }
    const cachedSession = popCachedSession(key)
    const dialEpoch = getProxyEpoch(proxyHost)
    const dialGlobalEpoch = globalEpoch
    const t0 = Date.now()

    return new Promise((resolve, reject) => {
      let settled = false
      let rawSock = null
      let tlsSock = null
      let detachPreClose = () => {}

      const cleanup = () => {
        detachPreClose()
        try { req.destroy() } catch {}
        try { tlsSock?.destroy() } catch {}
        try { rawSock?.destroy() } catch {}
      }
      const fin = (fn, v) => {
        if (settled) return false
        settled = true
        clearTimeout(timer)
        fn(v)
        return true
      }
      const finError = (err) => {
        if (!settled) {
          stats.errors++
          getHostStats(hostKey).errors++
        }
        cleanup()
        fin(reject, err)
      }
      const timer = setTimeout(() => {
        finError(new Error('proxy-connect-timeout'))
      }, timeoutMs)
      timer.unref?.()

      const req = httpRequest({
        host: pu.hostname,
        port: Number(pu.port || 80),
        method: 'CONNECT',
        path: `${targetHost}:${targetPort}`,
        headers,
      })
      req.on('connect', (res, socket) => {
        if (settled) { try { socket.destroy() } catch {}; return }
        rawSock = socket
        if (res.statusCode !== 200) {
          return finError(new Error(`proxy-connect-${res.statusCode}`))
        }
        try {
          socket.setNoDelay(true)
          socket.setKeepAlive(true, 15000)
        } catch {}

        const onPreClose = () => {
          if (settled) return
          stats.preHandshakeClosed++
          finError(new Error('proxy-connect-closed-before-handshake'))
        }
        tlsSock = tls.connect({
          socket,
          servername: targetHost,
          ...(cachedSession ? { session: cachedSession } : {}),
        })
        socket.once('close', onPreClose)
        tlsSock.once('close', onPreClose)
        detachPreClose = () => {
          try { socket.off('close', onPreClose) } catch {}
          try { tlsSock?.off('close', onPreClose) } catch {}
        }

        tlsSock.on('session', (sess) => pushSession(key, sess))
        tlsSock.once('secureConnect', () => {
          detachPreClose()
          if (settled) { try { tlsSock.destroy() } catch {}; return }
          const ms = Date.now() - t0
          const reused = Boolean(tlsSock.isSessionReused?.())
          stats.totalAcquires++
          stats.physicalDials++
          if (reused) stats.tlsResumed++
          const hs = getHostStats(hostKey)
          hs.connects++
          hs.coldConnects++
          if (reused) hs.reused++
          hs.avgConnectMs = hs.coldConnects === 1 ? ms : Math.round(hs.avgConnectMs * 0.8 + ms * 0.2)
          stats.avgConnectMs = stats.physicalDials === 1 ? ms : Math.round(stats.avgConnectMs * 0.8 + ms * 0.2)
          socketLeases.set(tlsSock, { key, hostKey, proxyHost, epoch: dialEpoch, globalEpoch: dialGlobalEpoch, acquiredAt: Date.now() })
          fin(resolve, tlsSock)
        })
        tlsSock.once('error', (e) => {
          if (cachedSession) sessionQueues.delete(key)
          finError(e)
        })
      })
      req.on('error', (e) => {
        finError(e)
      })
      req.end()
    })
  }

  return {
    connectViaProxy,
    releaseSocket,
    bumpEpoch,
    clearByProxy,
    clear: () => {
      globalEpoch++
      for (const k of proxyEpochs.keys()) proxyEpochs.set(k, getProxyEpoch(k) + 1)
      clearPoolEntries(null)
    },
    getStats: () => {
      const hosts = {}
      for (const [k, v] of byHost) hosts[k] = { ...v }
      return {
        // Phase 5B separated metrics
        ...stats,
        // Backward-compatible aliases
        totalConnects: stats.physicalDials + stats.idleHits,
        coldConnects: stats.physicalDials,
        socketReused: stats.idleHits,
        sessionReused: stats.tlsResumed,
        cachedHosts: sessionQueues.size,
        cachedTickets: countCachedTickets(),
        idleSockets: countIdleSockets(),
        byHost: hosts,
      }
    },
  }
}
