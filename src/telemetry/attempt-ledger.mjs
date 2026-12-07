/**
 * THZH：上吧爱丽丝！v14 — 请求级唯一结算账本 & 四维脱敏观测统计
 *
 * 四个严格解耦的观测维度（绝不把失败尝试、断流、显式拒答混进一个 rescued 计数器）：
 *  1. transport: ok | connect_error | timeout | upstream_http_error | client_cancel
 *  2. protocol:  complete | provider_failed | provider_incomplete | eof_without_terminal | not_started
 *  3. content:   clean | explicit_refusal | thought_refusal | drift_heuristic
 *  4. delivery:  pass1 | pass2_rescued | pass3_failover | failed
 */
import { randomBytes } from 'node:crypto'

export function createRequestId() {
  return 'req_' + Date.now().toString(36) + '_' + randomBytes(4).toString('hex')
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

/**
 * 为单次入站请求建立唯一结算账本（严格幂等：一个请求最多结算一次）
 */
export function createAttemptLedger({ lane, dialect, requestedModel, stream }) {
  const requestId = createRequestId()
  const startedAt = Date.now()
  let settled = false
  const attempts = []
  let contentFlags = {
    explicitRefusal: false,
    thoughtRefusal: false,
    driftHeuristic: false,
  }

  const recordAttempt = ({ stage, servedBy, transport, protocol, httpStatus = 0, reason = '' }) => {
    attempts.push({
      at: Date.now(),
      stage,
      servedBy,
      transport,
      protocol,
      httpStatus,
      reason, // 严格仅存白名单枚举，绝不记录用户原文或思考摘要
    })
    if (reason === 'refusal_event' || reason === 'hard_refusal') contentFlags.explicitRefusal = true
    if (reason === 'thought_refusal') contentFlags.thoughtRefusal = true
    if (reason === 'defensive_drift') contentFlags.driftHeuristic = true
  }

  const settleOnce = ({ stats, transport, protocol, delivery, servedBy, servedModel = '' }) => {
    if (settled) return null
    settled = true

    const content = contentFlags.explicitRefusal ? 'explicit_refusal'
      : contentFlags.thoughtRefusal ? 'thought_refusal'
      : contentFlags.driftHeuristic ? 'drift_heuristic'
      : 'clean'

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

      const lKey = lane || 'unknown'
      if (!q.byLane[lKey]) q.byLane[lKey] = { total: 0, pass1: 0, pass2: 0, pass3: 0, truncated: 0, failed: 0 }
      const bl = q.byLane[lKey]
      bl.total += 1
      if (protocol === 'eof_without_terminal') bl.truncated += 1
      else if (delivery === 'pass1' && transport === 'ok' && (protocol === 'complete' || protocol === 'provider_incomplete')) bl.pass1 += 1
      else if (delivery === 'pass2_rescued' && transport === 'ok') bl.pass2 += 1
      else if (delivery === 'pass3_failover' && transport === 'ok') bl.pass3 += 1
      else if (transport !== 'client_cancel') bl.failed += 1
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
