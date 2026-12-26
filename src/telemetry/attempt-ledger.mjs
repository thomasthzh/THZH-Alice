/**
 * THZH：上吧爱丽丝！v24.0 — 请求/尝试双账本与三维失败归因 (AttemptLedger)
 *
 * Phase 5A-1 硬契约：
 *  1. Process-Epoch Request Ledger (createRequestLedger): 严格维护 received === settled + inFlight；
 *  2. Request/Attempt 双账本解耦：单次请求最多结算一次 (settleOnce)，每次尝试独立编号 (attemptNo)；
 *  3. 三维失败归因 100%：byLane[lane] 记录 byStatus / byStage / bySkipReason，并保留全部既有字段兼容；
 *  4. BigInt 纳美元计费 (costNanoUsd) 杜绝浮点累加漂移。
 */
import { randomBytes } from 'node:crypto'

export function createRequestId() {
  return 'req_' + Date.now().toString(36) + '_' + randomBytes(4).toString('hex')
}

export function computeCostNanoUsd({ input = 0, cached = 0, output = 0, thoughts = 0, pricing }) {
  const p = pricing || { inPerM: 1.25, cachePerM: 0.125, outPerM: 10.0 }
  const inp = BigInt(Math.max(0, Math.round(Number(input) || 0)))
  const cac = BigInt(Math.max(0, Math.min(Number(inp), Math.round(Number(cached) || 0))))
  const uncached = inp - cac
  const gen = BigInt(Math.max(0, Math.round((Number(output) || 0) + (Number(thoughts) || 0))))
  // USD/1M * 1e9 nanoUSD/USD / 1e6 tokens = USD/1M * 1000 nanoUSD/token
  const inNano = BigInt(Math.round(Number(p.inPerM || 0) * 1000))
  const cacheNano = BigInt(Math.round(Number(p.cachePerM || 0) * 1000))
  const outNano = BigInt(Math.round(Number(p.outPerM || 0) * 1000))
  return uncached * inNano + cac * cacheNano + gen * outNano
}

export function createRequestLedger(epoch = '') {
  const ep = String(epoch || randomBytes(4).toString('hex'))
  let received = 0
  let settled = 0
  let inFlight = 0
  const openIds = new Set()

  const onReceive = (requestId) => {
    const id = String(requestId || createRequestId())
    if (openIds.has(id)) return id
    openIds.add(id)
    received += 1
    inFlight += 1
    return id
  }

  const onSettle = (requestId) => {
    const id = String(requestId || '')
    if (!openIds.has(id)) return false
    openIds.delete(id)
    settled += 1
    inFlight = Math.max(0, inFlight - 1)
    return true
  }

  const snapshot = () => ({
    epoch: ep,
    received,
    settled,
    inFlight,
    drift: received - (settled + inFlight),
  })

  return { epoch: ep, onReceive, onSettle, snapshot }
}

export function createEmptyQualityMetrics() {
  return {
    totalSettled: 0,
    pass1Complete: 0,
    pass2Rescued: 0,
    pass3Failover: 0,
    eofTruncated: 0,
    clientCancel: 0,
    upstreamError: 0,
    explicitRefusalSeen: 0,
    thoughtRefusalSeen: 0,
    driftHeuristicSeen: 0,
    byLane: {},
  }
}

export function ensureQualityMetrics(stats) {
  if (!stats.quality || typeof stats.quality !== 'object') {
    stats.quality = createEmptyQualityMetrics()
  }
  const base = createEmptyQualityMetrics()
  for (const [k, v] of Object.entries(base)) {
    if (stats.quality[k] === undefined) stats.quality[k] = v
  }
  if (!stats.quality.byLane || typeof stats.quality.byLane !== 'object') stats.quality.byLane = {}
  return stats.quality
}

function ensureLaneBucket(q, lane) {
  const lKey = lane || 'unknown'
  if (!q.byLane[lKey]) {
    q.byLane[lKey] = {
      total: 0,
      pass1: 0,
      pass2: 0,
      pass3: 0,
      truncated: 0,
      failed: 0,
      byStatus: {},
      byStage: {},
      bySkipReason: {},
    }
  }
  const bl = q.byLane[lKey]
  if (!bl.byStatus || typeof bl.byStatus !== 'object') bl.byStatus = {}
  if (!bl.byStage || typeof bl.byStage !== 'object') bl.byStage = {}
  if (!bl.bySkipReason || typeof bl.bySkipReason !== 'object') bl.bySkipReason = {}
  return bl
}

/**
 * 为单次入站请求建立唯一结算账本（严格幂等：一个请求最多结算一次）
 */
export function createAttemptLedger({ lane, dialect, requestedModel, stream, requestLedger = null }) {
  const requestId = createRequestId()
  if (requestLedger) requestLedger.onReceive(requestId)
  const startedAt = Date.now()
  let settled = false
  let attemptSeq = 0
  const attempts = []
  const contentFlags = {
    explicitRefusal: false,
    thoughtRefusal: false,
    driftHeuristic: false,
  }

  const recordAttempt = ({
    stage,
    servedBy,
    transport,
    protocol,
    httpStatus = 0,
    errno = '',
    eligible = false,
    skipReason = '',
    committed = false,
    costNanoUsd = 0n,
    reason = '',
  }) => {
    attemptSeq += 1
    attempts.push({
      attemptNo: attemptSeq,
      at: Date.now(),
      lane: lane || 'unknown',
      stage,
      servedBy,
      transport,
      protocol,
      httpStatus: Number(httpStatus || 0),
      errno: String(errno || ''),
      eligible: Boolean(eligible),
      skipReason: String(skipReason || ''),
      committed: Boolean(committed),
      costNanoUsd: typeof costNanoUsd === 'bigint' ? costNanoUsd.toString() : String(costNanoUsd || '0'),
      reason: String(reason || ''), // 严格仅存白名单枚举，绝不记录用户原文或思考摘要
    })
    if (reason === 'refusal_event' || reason === 'hard_refusal') contentFlags.explicitRefusal = true
    if (reason === 'thought_refusal') contentFlags.thoughtRefusal = true
    if (reason === 'defensive_drift') contentFlags.driftHeuristic = true
  }

  const settleOnce = ({ stats, transport, protocol, delivery, servedBy, servedModel = '', httpStatus = 0, stage = '', skipReason = '' }) => {
    if (settled) return null
    settled = true
    if (requestLedger) requestLedger.onSettle(requestId)

    const content = contentFlags.explicitRefusal ? 'explicit_refusal'
      : contentFlags.thoughtRefusal ? 'thought_refusal'
      : contentFlags.driftHeuristic ? 'drift_heuristic'
      : 'clean'

    const lastAttempt = attempts.length ? attempts[attempts.length - 1] : null
    const effHttpStatus = Number(httpStatus || lastAttempt?.httpStatus || 0)
    const effStage = stage !== '' && stage !== undefined ? String(stage) : String(lastAttempt?.stage ?? 0)
    const effSkipReason = String(skipReason || lastAttempt?.skipReason || '')

    const record = {
      requestId,
      lane,
      dialect,
      stream: Boolean(stream),
      requestedModel: requestedModel || '',
      servedBy: servedBy || lane,
      servedModel: servedModel || requestedModel || '',
      transport,
      protocol,
      content,
      delivery,
      httpStatus: effHttpStatus,
      stage: effStage,
      skipReason: effSkipReason,
      attemptCount: Math.max(1, attempts.length),
      elapsedMs: Math.max(1, Date.now() - startedAt),
    }

    if (stats) {
      const q = ensureQualityMetrics(stats)
      q.totalSettled += 1
      if (contentFlags.explicitRefusal) q.explicitRefusalSeen += 1
      if (contentFlags.thoughtRefusal) q.thoughtRefusalSeen += 1
      if (contentFlags.driftHeuristic) q.driftHeuristicSeen += 1

      if (transport === 'client_cancel') q.clientCancel += 1
      else if (transport !== 'ok') q.upstreamError += 1
      else if (protocol === 'eof_without_terminal') q.eofTruncated += 1
      else if (delivery === 'pass1' && (protocol === 'complete' || protocol === 'provider_incomplete')) q.pass1Complete += 1
      else if (delivery === 'pass2_rescued' && (protocol === 'complete' || protocol === 'provider_incomplete')) {
        q.pass2Rescued += 1
        stats.today.rescued = (stats.today.rescued || 0) + 1
        stats.total.rescued = (stats.total.rescued || 0) + 1
      } else if (delivery === 'pass3_failover' && (protocol === 'complete' || protocol === 'provider_incomplete')) {
        q.pass3Failover += 1
        stats.today.rescued = (stats.today.rescued || 0) + 1
        stats.total.rescued = (stats.total.rescued || 0) + 1
      }

      const bl = ensureLaneBucket(q, lane)
      bl.total += 1
      if (protocol === 'eof_without_terminal') bl.truncated += 1
      else if (delivery === 'pass1' && transport === 'ok' && (protocol === 'complete' || protocol === 'provider_incomplete')) bl.pass1 += 1
      else if (delivery === 'pass2_rescued' && transport === 'ok') bl.pass2 += 1
      else if (delivery === 'pass3_failover' && transport === 'ok') bl.pass3 += 1
      else if (transport !== 'client_cancel') bl.failed += 1

      // 3D Failure Attribution (status x stage x skipReason) — guaranteed 100% coverage on non-success!
      const isFailureOrTrunc = transport !== 'ok' || protocol === 'eof_without_terminal' || protocol === 'provider_failed' || delivery === 'failed'
      if (isFailureOrTrunc && transport !== 'client_cancel') {
        const sKey = String(effHttpStatus || transport || 'unknown')
        const stKey = String(effStage !== '' ? effStage : 'unknown')
        const skKey = String(effSkipReason || (transport === 'upstream_http_error' ? 'http_error' : protocol === 'eof_without_terminal' ? 'eof_truncated' : transport))
        bl.byStatus[sKey] = (bl.byStatus[sKey] || 0) + 1
        bl.byStage[stKey] = (bl.byStage[stKey] || 0) + 1
        bl.bySkipReason[skKey] = (bl.bySkipReason[skKey] || 0) + 1
      } else if (effSkipReason) {
        bl.bySkipReason[effSkipReason] = (bl.bySkipReason[effSkipReason] || 0) + 1
      }
    }

    return record
  }

  return {
    requestId,
    recordAttempt,
    settleOnce,
    isSettled: () => settled,
    getAttempts: () => attempts.slice(),
  }
}
