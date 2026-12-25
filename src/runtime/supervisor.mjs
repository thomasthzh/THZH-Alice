/**
 * THZH：上吧爱丽丝！v24.0 — 单轨纯 Node 零断连热升级监管器 (UpgradeSupervisor)
 *
 * Phase 5A-3 唯一权威入口（严禁新建 Rust 双轨 supervisor.rs）：
 *  1. 持有唯一稳定公网/本地监听端口与代际表 { epoch, pid, port, version, active, draining, state }；
 *  2. 全量 HTTP/SSE 采用原生 req.pipe/upRes.pipe 有界流式背压转发（物理诚实：不缓冲整包，不虚标跨进程零复制）；
 *  3. promoteGeneration() 持单写者 cutoverLock：候选健康探测就绪后原子切换 activeEpoch，
 *     旧代立即停接新单并自然排空（active > 0 时绝不强杀！），候选失败自动回切旧代；
 *  4. 原子落盘 upgrade-receipt.json，记录代际切换、回滚与排空证据。
 */
import { createServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { atomicWriteJson } from '../state-store.mjs'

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

/**
 * 首次纳管旧版忙实例时落盘明确维护预约，绝不强杀在途长流。
 */
export function recordPendingLegacyUpgrade(stateDir, legacyInfo = {}) {
  if (!stateDir) return null
  const receipt = {
    mode: 'pending_legacy_maintenance',
    scheduledAt: new Date().toISOString(),
    legacyVersion: String(legacyInfo.version || 'unknown'),
    legacyPid: Number(legacyInfo.pid || 0),
    legacyActive: legacyInfo.active === undefined ? null : Number(legacyInfo.active),
    note: 'Pre-v24 busy instance cannot adopt TCP sockets retroactively; upgrade scheduled for idle maintenance window.',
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
  log = () => {},
} = {}) {
  const generations = new Map() // epoch -> { epoch, pid, port, version, active, draining, state, startedAt, drainedAt, closeFn, drainWaiters }
  let nextEpoch = 0
  let activeEpoch = 0
  let previousEpoch = 0
  let cutoverInFlight = false
  let lastReceipt = null
  let totalProxied = 0
  let droppedOnCutover = 0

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
    const receipt = {
      schemaVersion: '1.0.0',
      mode: 'supervisor',
      status,
      activeEpoch,
      activeVersion: generations.get(activeEpoch)?.version || '',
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

  const notifyDrainComplete = (gen) => {
    if (!gen || gen.state === 'stopped') return
    gen.drainedAt = Date.now()
    gen.state = 'stopped'
    gen.draining = false
    if (gen.warnTimer) { clearTimeout(gen.warnTimer); gen.warnTimer = null }
    try {
      const res = gen.closeFn?.()
      if (res && typeof res.catch === 'function') res.catch(() => {})
    } catch {}
    const waiters = gen.drainWaiters.splice(0)
    for (const w of waiters) w(true)
    persistReceipt('drained', { drainedEpoch: gen.epoch, drainedAt: gen.drainedAt })
    log(`SUPERVISOR-DRAINED epoch=${gen.epoch} version=${gen.version}`)
  }

  const scheduleDrain = (gen) => {
    if (!gen) return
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
      }
    }

    res.once('finish', release)
    res.once('close', release)

    const headers = { ...req.headers }
    headers['x-alice-supervisor-epoch'] = String(gen.epoch)
    const upReq = httpRequest({
      host: '127.0.0.1',
      port: gen.port,
      path: req.url || '/',
      method: req.method || 'GET',
      headers,
    }, (upRes) => {
      const respHeaders = { ...upRes.headers }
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

    req.once('aborted', () => {
      try { upReq.destroy() } catch {}
      release()
    })
    req.pipe(upReq)
  })

  const start = () => new Promise((resolve, reject) => {
    publicServer.once('error', reject)
    publicServer.listen(listenPort, listenHost, () => {
      const addr = publicServer.address()
      resolve({ host: listenHost, port: typeof addr === 'object' && addr ? addr.port : listenPort })
    })
  })

  /**
   * Single-writer atomic cutover to a candidate generation.
   * Rejects overlapping promotions; rolls back cleanly if health check fails; never kills draining streams.
   */
  const promoteGeneration = async ({
    version = '0.0.0',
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
      }

      const epoch = ++nextEpoch
      const gen = {
        epoch,
        pid: Number(pid || process.pid),
        port: Number(port),
        version: String(version || '0.0.0'),
        active: 0,
        draining: false,
        state: 'active',
        startedAt: Date.now(),
        drainedAt: 0,
        closeFn,
        drainWaiters: [],
        warnTimer: null,
      }
      generations.set(epoch, gen)

      const oldGen = generations.get(activeEpoch) || null
      previousEpoch = activeEpoch
      activeEpoch = epoch
      const switchedAt = Date.now()
      persistReceipt('promoted', { switchedAt, candidateVersion: gen.version })
      log(`SUPERVISOR-PROMOTED epoch=${epoch} version=${gen.version} port=${gen.port} prev=${previousEpoch}`)

      if (oldGen) {
        scheduleDrain(oldGen)
      }
      return { ok: true, epoch, previousEpoch, activeEpoch, version: gen.version, switchedAt }
    } finally {
      cutoverInFlight = false
    }
  }

  const waitForDrain = (epoch, timeoutMs = 10000) => {
    const gen = generations.get(Number(epoch))
    if (!gen || gen.state === 'stopped' || gen.active === 0) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(gen.active === 0), timeoutMs)
      timer.unref?.()
      gen.drainWaiters.push((ok) => { clearTimeout(timer); resolve(ok) })
    })
  }

  const getStatus = () => {
    let totalActive = 0
    for (const g of generations.values()) totalActive += g.active
    return {
      ok: true,
      mode: 'supervisor',
      activeEpoch,
      previousEpoch,
      active: totalActive,
      totalProxied,
      droppedOnCutover,
      generations: serializeGenerations(),
      receipt: lastReceipt,
    }
  }

  const close = () => new Promise((resolve) => {
    for (const g of generations.values()) {
      if (g.warnTimer) { clearTimeout(g.warnTimer); g.warnTimer = null }
      try { g.closeFn?.() } catch {}
      g.state = 'stopped'
      for (const w of g.drainWaiters.splice(0)) w(false)
    }
    try { publicServer.closeAllConnections?.() } catch {}
    publicServer.close(() => resolve())
  })

  return {
    server: publicServer,
    start,
    promoteGeneration,
    waitForDrain,
    getStatus,
    address: () => publicServer.address(),
    close,
  }
}
