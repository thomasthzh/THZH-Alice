/**
 * THZH：上吧爱丽丝！v24.0 — 单轨纯 Node 零断连热升级监管器 (UpgradeSupervisor)
 *
 *  1. 持有唯一稳定公网/本地监听端口与代际表 { epoch, pid, port, version, active, draining, state }；
 *  2. 全量 HTTP/SSE/WS Upgrade 采用原生 req.pipe/upRes.pipe & socket.pipe 有界流式背压转发；
 *  3. promoteGeneration() 持单写者 cutoverLock：健康探测就绪后原子切换 activeEpoch，
 *     旧代停接新单并自然排空（active > 0 绝不强杀），排空后保留 60s 温备支持 atomic rollbackTo()；
 *  4. 原子落盘 upgrade-receipt.json v2.0.0（含 version / commitSha / bundleSha256）。
 */
import net from 'node:net'
import { createServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { atomicWriteJson } from '../state-store.mjs'

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
])

export function stripHopByHopHeaders(rawHeaders = {}, preserveUpgrade = false) {
  const connTokens = new Set()
  const rawConn = rawHeaders.connection || rawHeaders.Connection
  if (rawConn) {
    for (const part of String(rawConn).split(',')) {
      const tok = part.trim().toLowerCase()
      if (tok) connTokens.add(tok)
    }
  }
  const out = {}
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue
    const lk = k.toLowerCase()
    if (preserveUpgrade && (lk === 'upgrade' || lk === 'connection')) {
      out[k] = v
      continue
    }
    if (HOP_BY_HOP_HEADERS.has(lk) || connTokens.has(lk)) continue
    out[k] = v
  }
  return out
}

function probeCandidateHealth(port, healthPath = '/__alice/healthz', timeoutMs = 5000) {
  const deadline = Date.now() + Math.max(300, timeoutMs)
  const attempt = () => new Promise((resolve) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: healthPath,
      method: 'GET',
      timeout: 800,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ ok: false, status: res.statusCode })
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          resolve({ ok: Boolean(j?.ok), info: j })
        } catch {
          resolve({ ok: false, error: 'invalid-health-json' })
        }
      })
    })
    req.on('error', (err) => resolve({ ok: false, error: err?.code || err?.message }))
    req.on('timeout', () => { try { req.destroy() } catch {}; resolve({ ok: false, error: 'timeout' }) })
    req.end()
  })

  return (async () => {
    while (Date.now() < deadline) {
      const r = await attempt()
      if (r.ok) return r
      await new Promise((r2) => setTimeout(r2, 80))
    }
    return { ok: false, error: 'health-check-timeout' }
  })()
}

export function recordPendingLegacyUpgrade(stateDir, legacyInfo = {}) {
  if (!stateDir) return null
  const receipt = {
    schemaVersion: '2.0.0',
    mode: 'pending_legacy_maintenance',
    scheduledAt: new Date().toISOString(),
    legacyVersion: String(legacyInfo.version || 'unknown'),
    legacyPid: Number(legacyInfo.pid || 0),
    legacyActive: legacyInfo.active === undefined || legacyInfo.active === null ? null : Number(legacyInfo.active),
    note: 'Pre-v24 busy or unknown instance cannot adopt TCP sockets retroactively; upgrade deferred to idle maintenance window.',
  }
  atomicWriteJson(join(stateDir, 'upgrade-receipt.json'), receipt)
  return receipt
}

export function createUpgradeSupervisor({
  listenHost = '127.0.0.1',
  listenPort = 0,
  stateDir = '',
  healthTimeoutMs = 5000,
  drainWarnMs = 30000,
  warmStandbyMs = 60_000,
  commitSha = '',
  bundleSha256 = '',
  log = () => {},
} = {}) {
  const generations = new Map()
  let nextEpoch = 0
  let activeEpoch = 0
  let previousEpoch = 0
  let cutoverInFlight = false
  let lastReceipt = null
  let totalProxied = 0
  let droppedOnCutover = 0
  let pendingCloseResolve = null

  const receiptPath = stateDir ? join(stateDir, 'upgrade-receipt.json') : ''

  const serializeGenerations = () => [...generations.values()].map((g) => ({
    epoch: g.epoch,
    pid: g.pid,
    port: g.port,
    version: g.version,
    active: g.active,
    draining: g.draining,
    state: g.state,
    startedAt: g.startedAt,
    drainedAt: g.drainedAt || 0,
  }))

  const persistReceipt = (status, extra = {}) => {
    const activeGen = generations.get(activeEpoch)
    const ver = activeGen?.version || '24.0.0'
    const receipt = {
      schemaVersion: '2.0.0',
      mode: 'supervisor',
      status,
      version: ver,
      commitSha: String(extra.commitSha ?? commitSha ?? ''),
      bundleSha256: String(extra.bundleSha256 ?? bundleSha256 ?? ''),
      activeEpoch,
      activeVersion: activeGen?.version || '',
      previousEpoch,
      updatedAt: new Date().toISOString(),
      totalProxied,
      droppedOnCutover,
      generations: serializeGenerations(),
      ...extra,
    }
    lastReceipt = receipt
    if (receiptPath) {
      try { atomicWriteJson(receiptPath, receipt) } catch (e) { log(`SUPERVISOR-RECEIPT-ERR ${e?.message || e}`) }
    }
    return receipt
  }

  const getTotalActive = () => {
    let total = 0
    for (const g of generations.values()) total += g.active
    return total
  }

  const finalizeStop = (gen) => {
    if (!gen || gen.state === 'stopped') return
    if (gen.warnTimer) { clearTimeout(gen.warnTimer); gen.warnTimer = null }
    if (gen.standbyTimer) { clearTimeout(gen.standbyTimer); gen.standbyTimer = null }
    gen.state = 'stopped'
    gen.draining = false
    try {
      const res = gen.closeFn?.()
      if (res && typeof res.catch === 'function') res.catch(() => {})
    } catch {}
    const waiters = gen.drainWaiters.splice(0)
    for (const w of waiters) w(true)
  }

  const maybeFinishPendingClose = () => {
    if (pendingCloseResolve && getTotalActive() === 0) {
      const done = pendingCloseResolve
      pendingCloseResolve = null
      for (const g of generations.values()) finalizeStop(g)
      publicServer.closeIdleConnections?.()
      publicServer.close(() => done())
    }
  }

  const notifyDrainComplete = (gen) => {
    if (!gen || gen.state === 'stopped' || gen.state === 'standby') return
    gen.drainedAt = Date.now()
    gen.draining = false
    if (gen.warnTimer) { clearTimeout(gen.warnTimer); gen.warnTimer = null }
    const waiters = gen.drainWaiters.splice(0)
    for (const w of waiters) w(true)

    if (!pendingCloseResolve && gen.epoch !== activeEpoch && warmStandbyMs > 0) {
      gen.state = 'standby'
      if (gen.standbyTimer) clearTimeout(gen.standbyTimer)
      gen.standbyTimer = setTimeout(() => {
        if (gen.state === 'standby' && gen.epoch !== activeEpoch && gen.active === 0) {
          finalizeStop(gen)
          log(`SUPERVISOR-STANDBY-REAPED epoch=${gen.epoch} version=${gen.version}`)
        }
      }, warmStandbyMs)
      gen.standbyTimer.unref?.()
      persistReceipt('drained', { drainedEpoch: gen.epoch, drainedAt: gen.drainedAt, standby: true })
      log(`SUPERVISOR-STANDBY epoch=${gen.epoch} version=${gen.version} ttlMs=${warmStandbyMs}`)
    } else {
      finalizeStop(gen)
      persistReceipt('drained', { drainedEpoch: gen.epoch, drainedAt: gen.drainedAt })
      log(`SUPERVISOR-DRAINED epoch=${gen.epoch} version=${gen.version}`)
    }
    maybeFinishPendingClose()
  }

  const scheduleDrain = (gen) => {
    if (!gen) return
    if (gen.standbyTimer) { clearTimeout(gen.standbyTimer); gen.standbyTimer = null }
    gen.draining = true
    gen.state = 'draining'
    if (gen.active === 0) {
      notifyDrainComplete(gen)
      return
    }
    if (drainWarnMs > 0 && !gen.warnTimer) {
      gen.warnTimer = setTimeout(() => {
        if (gen.state === 'draining' && gen.active > 0) {
          log(`SUPERVISOR-DRAIN-WARN epoch=${gen.epoch} stillActive=${gen.active} (NOT force-killing)`)
        }
      }, drainWarnMs)
      gen.warnTimer.unref?.()
    }
  }

  const publicServer = createServer((req, res) => {
    const gen = generations.get(activeEpoch)
    if (!gen || gen.state === 'stopped') {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'supervisor-no-active-generation' }))
      return
    }

    totalProxied++
    gen.active++
    let decremented = false
    const release = () => {
      if (decremented) return
      decremented = true
      gen.active = Math.max(0, gen.active - 1)
      if (gen.draining && gen.active === 0) {
        notifyDrainComplete(gen)
      } else {
        maybeFinishPendingClose()
      }
    }

    res.once('finish', release)
    res.once('close', release)

    const headers = stripHopByHopHeaders(req.headers, false)
    headers['x-alice-supervisor-epoch'] = String(gen.epoch)
    const upReq = httpRequest({
      host: '127.0.0.1',
      port: gen.port,
      path: req.url || '/',
      method: req.method || 'GET',
      headers,
    }, (upRes) => {
      const respHeaders = stripHopByHopHeaders(upRes.headers, false)
      if (!respHeaders['x-alice-generation-epoch']) {
        respHeaders['x-alice-generation-epoch'] = String(gen.epoch)
      }
      if (!res.headersSent) {
        res.writeHead(upRes.statusCode || 502, respHeaders)
      }
      upRes.pipe(res)
    })

    upReq.on('error', (err) => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'supervisor-upstream-error', code: err?.code || '' }))
      } else if (!res.writableEnded) {
        droppedOnCutover++
        try { res.end() } catch {}
      }
      release()
    })

    req.once('close', () => {
      if (!req.complete) {
        try { upReq.destroy() } catch {}
        release()
      }
    })
    req.pipe(upReq)
  })

  // WebSocket / Upgrade bidirectional TCP pipe with native backpressure
  publicServer.on('upgrade', (req, clientSocket, head) => {
    const gen = generations.get(activeEpoch)
    if (!gen || gen.state === 'stopped') {
      try { clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n') } catch {}
      try { clientSocket.destroy() } catch {}
      return
    }

    totalProxied++
    gen.active++
    let decremented = false
    const release = () => {
      if (decremented) return
      decremented = true
      gen.active = Math.max(0, gen.active - 1)
      if (gen.draining && gen.active === 0) {
        notifyDrainComplete(gen)
      } else {
        maybeFinishPendingClose()
      }
    }

    const upSocket = net.connect(gen.port, '127.0.0.1')
    upSocket.setNoDelay?.(true)
    clientSocket.setNoDelay?.(true)

    let connected = false
    let failed = false
    const teardown = (isCutoverError = false) => {
      if (!failed && isCutoverError && gen.draining) droppedOnCutover++
      failed = true
      try { clientSocket.destroy() } catch {}
      try { upSocket.destroy() } catch {}
      release()
    }

    upSocket.once('connect', () => {
      connected = true
      const headers = stripHopByHopHeaders(req.headers, true)
      headers.connection = 'Upgrade'
      headers.upgrade = headers.upgrade || req.headers.upgrade || 'websocket'
      headers['x-alice-supervisor-epoch'] = String(gen.epoch)
      const lines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/1.1`]
      for (const [k, v] of Object.entries(headers)) {
        if (Array.isArray(v)) {
          for (const item of v) lines.push(`${k}: ${item}`)
        } else {
          lines.push(`${k}: ${v}`)
        }
      }
      lines.push('', '')
      try {
        upSocket.write(lines.join('\r\n'))
        if (head && head.length > 0) upSocket.write(head)
      } catch {
        return teardown(true)
      }
      clientSocket.pipe(upSocket)
      upSocket.pipe(clientSocket)
    })

    upSocket.on('error', () => {
      if (!connected && !clientSocket.destroyed) {
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') } catch {}
      }
      teardown(true)
    })
    clientSocket.on('error', () => teardown(false))
    clientSocket.once('end', () => { try { upSocket.end() } catch {} })
    upSocket.once('end', () => { try { clientSocket.end() } catch {} })
    clientSocket.once('close', () => {
      try { upSocket.destroy() } catch {}
      release()
    })
    upSocket.once('close', () => {
      try { clientSocket.end() } catch {}
      release()
    })
  })

  const start = () => new Promise((resolve, reject) => {
    publicServer.once('error', reject)
    publicServer.listen(listenPort, listenHost, () => {
      const addr = publicServer.address()
      resolve({ host: listenHost, port: typeof addr === 'object' && addr ? addr.port : listenPort })
    })
  })

  const promoteGeneration = async ({
    version = '24.0.0',
    port,
    pid = process.pid,
    closeFn = null,
    healthPath = '/__alice/healthz',
    skipHealthCheck = false,
  }) => {
    if (cutoverInFlight) {
      return { ok: false, error: 'cutover_in_progress', activeEpoch }
    }
    if (!Number.isInteger(Number(port)) || Number(port) <= 0) {
      return { ok: false, error: 'invalid_candidate_port', activeEpoch }
    }
    cutoverInFlight = true
    try {
      let probeInfo = null
      if (!skipHealthCheck) {
        const probe = await probeCandidateHealth(Number(port), healthPath, healthTimeoutMs)
        if (!probe.ok) {
          try { closeFn?.() } catch {}
          persistReceipt('rollback', {
            rejectedVersion: String(version),
            rejectedPort: Number(port),
            reason: probe.error || `http_${probe.status || 0}`,
          })
          return { ok: false, rolledBack: true, reason: probe.error || `http_${probe.status || 0}`, activeEpoch }
        }
        probeInfo = probe.info || null
      }

      const epoch = ++nextEpoch
      const gen = {
        epoch,
        pid: Number(pid || process.pid),
        port: Number(port),
        version: String(version || probeInfo?.version || '24.0.0'),
        active: 0,
        draining: false,
        state: 'active',
        startedAt: Date.now(),
        drainedAt: 0,
        closeFn,
        drainWaiters: [],
        warnTimer: null,
        standbyTimer: null,
      }
      generations.set(epoch, gen)

      const oldGen = generations.get(activeEpoch) || null
      previousEpoch = activeEpoch
      activeEpoch = epoch
      const switchedAt = Date.now()
      persistReceipt('promoted', {
        switchedAt,
        candidateVersion: gen.version,
        commitSha: probeInfo?.commitSha || commitSha || '',
        bundleSha256: probeInfo?.bundleSha256 || bundleSha256 || '',
      })
      log(`SUPERVISOR-PROMOTED epoch=${epoch} version=${gen.version} port=${gen.port} prev=${previousEpoch}`)

      if (oldGen) {
        scheduleDrain(oldGen)
      }
      return { ok: true, epoch, previousEpoch, activeEpoch, version: gen.version, switchedAt }
    } finally {
      cutoverInFlight = false
    }
  }

  const rollbackTo = async (targetEpoch = previousEpoch, { healthPath = '/__alice/healthz', skipHealthCheck = false } = {}) => {
    if (cutoverInFlight) {
      return { ok: false, error: 'cutover_in_progress', activeEpoch }
    }
    const target = generations.get(Number(targetEpoch))
    if (!target || target.state === 'stopped') {
      return { ok: false, error: 'rollback-target-unavailable', activeEpoch }
    }
    if (target.epoch === activeEpoch) {
      return { ok: true, alreadyActive: true, activeEpoch, previousEpoch, version: target.version }
    }
    cutoverInFlight = true
    try {
      if (!skipHealthCheck) {
        const probe = await probeCandidateHealth(target.port, healthPath, healthTimeoutMs)
        if (!probe.ok) {
          return { ok: false, error: 'rollback-target-unhealthy', reason: probe.error || `http_${probe.status || 0}`, activeEpoch }
        }
      }
      if (target.standbyTimer) { clearTimeout(target.standbyTimer); target.standbyTimer = null }
      if (target.warnTimer) { clearTimeout(target.warnTimer); target.warnTimer = null }
      const oldGen = generations.get(activeEpoch) || null
      previousEpoch = activeEpoch
      activeEpoch = target.epoch
      target.state = 'active'
      target.draining = false
      const rolledBackAt = Date.now()
      persistReceipt('rolled_back', { rolledBackAt, targetEpoch: target.epoch })
      log(`SUPERVISOR-ROLLED-BACK epoch=${target.epoch} version=${target.version} prev=${previousEpoch}`)
      if (oldGen) scheduleDrain(oldGen)
      return { ok: true, activeEpoch, previousEpoch, version: target.version, rolledBackAt }
    } finally {
      cutoverInFlight = false
    }
  }

  const waitForDrain = (epoch, timeoutMs = 10000) => {
    const gen = generations.get(Number(epoch))
    if (!gen || gen.state === 'stopped' || gen.state === 'standby' || gen.active === 0) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(gen.active === 0), timeoutMs)
      timer.unref?.()
      gen.drainWaiters.push((ok) => { clearTimeout(timer); resolve(ok) })
    })
  }

  const getStatus = () => ({
    ok: true,
    mode: 'supervisor',
    activeEpoch,
    previousEpoch,
    active: getTotalActive(),
    totalProxied,
    droppedOnCutover,
    generations: serializeGenerations(),
    receipt: lastReceipt,
  })

  const close = ({ force = false } = {}) => new Promise((resolve) => {
    for (const g of generations.values()) {
      if (g.warnTimer) { clearTimeout(g.warnTimer); g.warnTimer = null }
      if (g.standbyTimer) { clearTimeout(g.standbyTimer); g.standbyTimer = null }
    }
    const totalActive = getTotalActive()
    publicServer.closeIdleConnections?.()
    if (force || totalActive === 0) {
      for (const g of generations.values()) finalizeStop(g)
      if (force) {
        try { publicServer.closeAllConnections?.() } catch {}
      }
      publicServer.close(() => resolve())
      return
    }
    log(`SUPERVISOR-CLOSE-DRAINING active=${totalActive} (NOT force-killing)`)
    pendingCloseResolve = resolve
    for (const g of generations.values()) {
      if (g.active > 0) {
        g.draining = true
        g.state = 'draining'
      } else {
        finalizeStop(g)
      }
    }
  })

  return {
    server: publicServer,
    start,
    promoteGeneration,
    rollbackTo,
    waitForDrain,
    getStatus,
    address: () => publicServer.address(),
    close,
  }
}
