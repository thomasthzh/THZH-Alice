/**
 * THZH：上吧爱丽丝！v24.0 — 前缀锚定 90%/72% 滞回瘦身规划器 (New Core File #5 of 8)
 *
 * Phase 5B-2 硬契约：
 *  1. 剥离易变请求头 metadata（时间戳、request_id、trace_id、session_id、nonce 等）再计算 16 字符 SHA-256 prefixAnchor；
 *  2. 90% 触发 / 72% 目标滞回控制（< 90% 零改动，同输入二次运行 100% 幂等零重裁剪）；
 *  3. 严格保持原子工具调用对（functionCall/functionResponse、tool_use/tool_result、function_call/function_call_output）完整不撕裂；
 *  4. 保护 DualViewLedger 仍在活跃会话中引用的 wire/canonical 映射轮次；
 *  5. 使用固定确定性占位符 `...[alice-v24 trimmed-oversized-block]...` 保护 KV-Cache 前缀稳定性并统计 cached_tokens 净收益。
 */
import { createHash } from 'node:crypto'

const PART_BYTES_LRU_CAP = 512
const partBytesLru = new Map() // sha256 -> exact UTF-8 byte length
const trimmedFingerprints = new Map() // prefixAnchor -> Set<contentHash> (capped LRU)
const TRIM_FP_CAP = 256
const TRIM_MARKER = '...[alice-v24 trimmed-oversized-block]...'

const VOLATILE_LINE_RE = /^\s*(?:timestamp|current\s+time|date|request[_-]?id|trace[_-]?id|span[_-]?id|session[_-]?id|nonce|prompt[_-]?cache[_-]?key|x-request-id)\s*[:=].*$/i
const ISO_ONLY_LINE_RE = /^\s*\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s*$/

function lruGetBytes(key) {
  const hit = partBytesLru.get(key)
  if (hit === undefined) return undefined
  partBytesLru.delete(key)
  partBytesLru.set(key, hit)
  return hit
}

function lruSetBytes(key, bytes) {
  if (partBytesLru.has(key)) partBytesLru.delete(key)
  partBytesLru.set(key, bytes)
  while (partBytesLru.size > PART_BYTES_LRU_CAP) {
    const oldest = partBytesLru.keys().next().value
    if (oldest === undefined) break
    partBytesLru.delete(oldest)
  }
}

export function measureStringUtf8Cached(s) {
  const str = typeof s === 'string' ? s : ''
  if (str.length < 4096) return Buffer.byteLength(str, 'utf8')
  const key = createHash('sha256').update(str).digest('hex')
  const cached = lruGetBytes(key)
  if (cached !== undefined) return cached
  const bytes = Buffer.byteLength(str, 'utf8')
  lruSetBytes(key, bytes)
  return bytes
}

function measureObjectShallowUtf8(obj, depth = 0) {
  if (!obj || typeof obj !== 'object') return 0
  if (depth > 3) {
    try { return measureStringUtf8Cached(JSON.stringify(obj)) } catch { return 0 }
  }
  if (Array.isArray(obj)) {
    let total = 2
    for (let i = 0; i < obj.length; i++) {
      const v = obj[i]
      if (typeof v === 'string') total += measureStringUtf8Cached(v) + 3
      else if (v && typeof v === 'object') total += measureObjectShallowUtf8(v, depth + 1) + 1
      else total += 8
    }
    return total
  }
  let total = 2
  for (const [k, v] of Object.entries(obj)) {
    total += Buffer.byteLength(k, 'utf8') + 4
    if (typeof v === 'string') total += measureStringUtf8Cached(v) + 2
    else if (v && typeof v === 'object') total += measureObjectShallowUtf8(v, depth + 1)
    else total += 8
  }
  return total
}

function measurePartUtf8Bytes(p) {
  if (!p || typeof p !== 'object') return 0
  if (typeof p.text === 'string') return measureStringUtf8Cached(p.text)
  if (p.functionResponse || p.functionCall) return measureObjectShallowUtf8(p)
  if (typeof p.content === 'string') return measureStringUtf8Cached(p.content)
  if (p.input || p.output) return measureObjectShallowUtf8(p)
  return 0
}

function measureTurnBytes(turn) {
  if (!turn || typeof turn !== 'object') return 0
  if (Array.isArray(turn.parts)) {
    let sum = 0
    for (const p of turn.parts) sum += measurePartUtf8Bytes(p)
    return sum
  }
  if (typeof turn.content === 'string') return measureStringUtf8Cached(turn.content)
  if (Array.isArray(turn.content)) {
    let sum = 0
    for (const p of turn.content) sum += measurePartUtf8Bytes(p)
    return sum
  }
  if (typeof turn.output === 'string') return measureStringUtf8Cached(turn.output)
  if (typeof turn.arguments === 'string') return measureStringUtf8Cached(turn.arguments)
  return measureObjectShallowUtf8(turn)
}

export function stripVolatileSystemHeaders(text = '') {
  const s = String(text || '')
  if (!s) return ''
  return s
    .split(/\r?\n/)
    .filter((ln) => !VOLATILE_LINE_RE.test(ln) && !ISO_ONLY_LINE_RE.test(ln))
    .join('\n')
    .trim()
}

function extractTurnPreview(turn) {
  if (!turn || typeof turn !== 'object') return ''
  const role = String(turn.role || turn.type || '')
  if (Array.isArray(turn.parts)) {
    const segs = turn.parts.slice(0, 4).map((p) => {
      if (typeof p?.text === 'string') return p.text.slice(0, 256)
      if (p?.functionCall?.name) return `fc:${p.functionCall.name}:${p.functionCall.id || ''}`
      if (p?.functionResponse?.name) return `fr:${p.functionResponse.name}:${p.functionResponse.id || ''}`
      return ''
    })
    return `${role}|${segs.join('|')}`
  }
  if (typeof turn.content === 'string') return `${role}|${turn.content.slice(0, 256)}`
  return `${role}|${turn.name || ''}|${turn.call_id || turn.id || ''}`
}

export function computePrefixAnchor(systemText = '', turns = [], keepHead = 2) {
  const stableSystem = stripVolatileSystemHeaders(systemText)
  const head = Array.isArray(turns) ? turns.slice(0, Math.max(0, keepHead)) : []
  const headTurnFingerprints = head.map(extractTurnPreview)
  return createHash('sha256')
    .update(JSON.stringify({ stableSystem, headTurnFingerprints }))
    .digest('hex')
    .slice(0, 16)
}

function hasToolCall(turn) {
  if (!turn || typeof turn !== 'object') return false
  if (turn.type === 'function_call' || turn.type === 'custom_tool_call') return true
  if (Array.isArray(turn.parts)) {
    return turn.parts.some((p) => Boolean(p?.functionCall))
  }
  if (Array.isArray(turn.content)) {
    return turn.content.some((p) => p?.type === 'tool_use')
  }
  if (Array.isArray(turn.tool_calls) && turn.tool_calls.length > 0) return true
  return false
}

function hasToolResponse(turn) {
  if (!turn || typeof turn !== 'object') return false
  if (turn.type === 'function_call_output' || turn.type === 'custom_tool_call_output' || turn.role === 'tool') return true
  if (Array.isArray(turn.parts)) {
    return turn.parts.some((p) => Boolean(p?.functionResponse))
  }
  if (Array.isArray(turn.content)) {
    return turn.content.some((p) => p?.type === 'tool_result')
  }
  return false
}

function extractToolIds(turn, kind) {
  const ids = new Set()
  if (!turn || typeof turn !== 'object') return ids
  if (kind === 'call') {
    if ((turn.type === 'function_call' || turn.type === 'custom_tool_call') && (turn.call_id || turn.id)) {
      ids.add(String(turn.call_id || turn.id))
    }
    if (Array.isArray(turn.parts)) {
      for (const p of turn.parts) {
        if (p?.functionCall?.id) ids.add(String(p.functionCall.id))
      }
    }
    if (Array.isArray(turn.content)) {
      for (const p of turn.content) {
        if (p?.type === 'tool_use' && p.id) ids.add(String(p.id))
      }
    }
    if (Array.isArray(turn.tool_calls)) {
      for (const tc of turn.tool_calls) {
        if (tc?.id) ids.add(String(tc.id))
      }
    }
  } else {
    if ((turn.type === 'function_call_output' || turn.type === 'custom_tool_call_output' || turn.role === 'tool') && (turn.call_id || turn.tool_call_id || turn.id)) {
      ids.add(String(turn.call_id || turn.tool_call_id || turn.id))
    }
    if (Array.isArray(turn.parts)) {
      for (const p of turn.parts) {
        if (p?.functionResponse?.id) ids.add(String(p.functionResponse.id))
      }
    }
    if (Array.isArray(turn.content)) {
      for (const p of turn.content) {
        if (p?.type === 'tool_result' && p.tool_use_id) ids.add(String(p.tool_use_id))
      }
    }
  }
  return ids
}

export function isAtomicToolPair(turnA, turnB) {
  if (!turnA || !turnB) return false
  if (!hasToolCall(turnA) || !hasToolResponse(turnB)) return false
  const callIds = extractToolIds(turnA, 'call')
  const respIds = extractToolIds(turnB, 'resp')
  if (callIds.size === 0 || respIds.size === 0) return true
  for (const id of callIds) {
    if (respIds.has(id)) return true
  }
  return false
}

function summarizeMiddleString(str, maxKeepHead = 1800, maxKeepTail = 900) {
  const origBytes = measureStringUtf8Cached(str)
  if (origBytes <= 18000) return { changed: false, value: str, savedBytes: 0 }
  const next = `${str.slice(0, maxKeepHead)}\n\n${TRIM_MARKER}\n\n${str.slice(-maxKeepTail)}`
  const nextBytes = Buffer.byteLength(next, 'utf8')
  if (nextBytes >= origBytes) return { changed: false, value: str, savedBytes: 0 }
  return { changed: true, value: next, savedBytes: origBytes - nextBytes }
}

function collectLedgerProtectedTexts(dualViewLedger) {
  const protectedTokens = new Set()
  if (!dualViewLedger) return protectedTokens
  try {
    if (typeof dualViewLedger.getProtectedKeys === 'function') {
      for (const k of dualViewLedger.getProtectedKeys()) {
        if (typeof k === 'string' && k.length >= 6) protectedTokens.add(k)
      }
    } else if (typeof dualViewLedger.hasCanonicalText === 'function') {
      return { checkFn: (txt) => Boolean(dualViewLedger.hasCanonicalText(txt)) }
    } else if (typeof dualViewLedger.snapshot === 'function') {
      const snap = dualViewLedger.snapshot()
      const entries = Array.isArray(snap?.entries) ? snap.entries : []
      for (const e of entries) {
        if (typeof e?.wireText === 'string' && e.wireText.length >= 8) protectedTokens.add(e.wireText.slice(0, 64))
        if (typeof e?.canonicalText === 'string' && e.canonicalText.length >= 8) protectedTokens.add(e.canonicalText.slice(0, 64))
      }
    }
  } catch {}
  return protectedTokens
}

function isTurnProtectedByLedger(turn, protectedRef) {
  if (!protectedRef) return false
  if (typeof protectedRef.checkFn === 'function') {
    const sample = extractTurnTextFlat(turn)
    return sample ? protectedRef.checkFn(sample) : false
  }
  if (protectedRef instanceof Set && protectedRef.size > 0) {
    const sample = extractTurnTextFlat(turn)
    if (!sample) return false
    for (const tok of protectedRef) {
      if (sample.includes(tok)) return true
    }
  }
  return false
}

function extractTurnTextFlat(turn) {
  if (!turn || typeof turn !== 'object') return ''
  if (typeof turn.text === 'string') return turn.text
  if (typeof turn.content === 'string') return turn.content
  if (Array.isArray(turn.parts)) {
    let out = ''
    for (const p of turn.parts) {
      if (typeof p?.text === 'string') out += p.text + '\n'
    }
    return out
  }
  return ''
}

function computeContentHash(turns) {
  const h = createHash('sha256')
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]
    h.update(`${i}:${t?.role || t?.type || ''}:${measureTurnBytes(t)}|`)
    if (Array.isArray(t?.parts)) {
      for (const p of t.parts) {
        if (typeof p?.text === 'string') h.update(p.text.slice(0, 64))
        else if (p?.functionCall?.id) h.update(String(p.functionCall.id))
        else if (p?.functionResponse?.id) h.update(String(p.functionResponse.id))
      }
    }
  }
  return h.digest('hex').slice(0, 16)
}

function recordTrimmedFingerprint(anchor, contentHash) {
  let set = trimmedFingerprints.get(anchor)
  if (!set) {
    set = new Set()
    trimmedFingerprints.set(anchor, set)
  }
  set.add(contentHash)
  while (set.size > 16) {
    const first = set.values().next().value
    set.delete(first)
  }
  while (trimmedFingerprints.size > TRIM_FP_CAP) {
    const oldest = trimmedFingerprints.keys().next().value
    if (oldest === undefined) break
    trimmedFingerprints.delete(oldest)
  }
}

/**
 * 前缀锚定 90%/72% 滞回两阶段原子瘦身器
 */
export function planAndApplyTrim(contents, opts = {}) {
  const maxTotalBytes = Number(opts.maxTotalBytes ?? 1_200_000)
  const triggerRatio = Number(opts.triggerRatio ?? 0.90)
  const targetRatio = Number(opts.targetRatio ?? 0.72)
  const keepHead = Math.max(0, Number(opts.keepHead ?? 2))
  const keepTail = Math.max(0, Number(opts.keepTail ?? 8))
  const systemText = String(opts.systemText || '')
  const dualViewLedger = opts.dualViewLedger || null
  const prefixAnchor = computePrefixAnchor(systemText, contents, keepHead)

  if (!Array.isArray(contents) || contents.length <= keepHead + keepTail) {
    return { trimmedCount: 0, savedChars: 0, savedBytes: 0, droppedTurns: 0, prefixAnchor, triggered: false, beforeBytes: 0, afterBytes: 0 }
  }

  let totalBytes = 0
  for (const turn of contents) totalBytes += measureTurnBytes(turn)
  const beforeBytes = totalBytes
  const triggerBytes = Math.round(maxTotalBytes * triggerRatio)
  const targetBytes = Math.round(maxTotalBytes * targetRatio)

  if (totalBytes <= triggerBytes) {
    return { trimmedCount: 0, savedChars: 0, savedBytes: 0, droppedTurns: 0, prefixAnchor, triggered: false, beforeBytes, afterBytes: beforeBytes }
  }

  const contentHashBefore = computeContentHash(contents)
  if (opts.skipIdempotency !== true && trimmedFingerprints.get(prefixAnchor)?.has(contentHashBefore)) {
    return { trimmedCount: 0, savedChars: 0, savedBytes: 0, droppedTurns: 0, prefixAnchor, triggered: false, idempotentSkip: true, beforeBytes, afterBytes: beforeBytes }
  }

  const protectedRef = collectLedgerProtectedTexts(dualViewLedger)
  let trimmedCount = 0
  let savedBytes = 0
  let droppedTurns = 0
  const tailStart = Math.max(keepHead, contents.length - keepTail)

  // Stage 1: Deterministic middle-string compaction on oversized blocks (>18KB), skipping DualView-protected turns
  for (let i = keepHead; i < tailStart && totalBytes > targetBytes; i++) {
    const turn = contents[i]
    if (isTurnProtectedByLedger(turn, protectedRef)) continue
    const parts = turn?.parts
    if (!Array.isArray(parts)) continue
    for (const p of parts) {
      if (totalBytes <= targetBytes) break
      if (typeof p?.text === 'string' && measureStringUtf8Cached(p.text) > 18000) {
        const r = summarizeMiddleString(p.text, 2200, 1200)
        if (r.changed) {
          p.text = r.value
          totalBytes -= r.savedBytes
          savedBytes += r.savedBytes
          trimmedCount++
        }
      } else if (p?.functionResponse?.response && typeof p.functionResponse.response === 'object') {
        const respObj = p.functionResponse.response
        for (const [k, v] of Object.entries(respObj)) {
          if (typeof v === 'string' && measureStringUtf8Cached(v) > 18000) {
            const r = summarizeMiddleString(v, 1600, 800)
            if (r.changed) {
              respObj[k] = r.value
              respObj._alice_trimmed = true
              totalBytes -= r.savedBytes
              savedBytes += r.savedBytes
              trimmedCount++
            }
          }
        }
      } else if (p?.functionCall?.args && typeof p.functionCall.args === 'object') {
        const argsObj = p.functionCall.args
        for (const [k, v] of Object.entries(argsObj)) {
          if (totalBytes <= targetBytes) break
          if (typeof v === 'string' && measureStringUtf8Cached(v) > 18000) {
            const r = summarizeMiddleString(v, 1600, 800)
            if (r.changed) {
              argsObj[k] = r.value
              totalBytes -= r.savedBytes
              savedBytes += r.savedBytes
              trimmedCount++
            }
          }
        }
      }
    }
  }

  // Stage 2: Atomic whole-turn / tool-pair group eviction if still above targetBytes
  if (totalBytes > targetBytes) {
    const middleEnd = Math.max(keepHead, contents.length - keepTail)
    const groups = []
    let idx = keepHead
    while (idx < middleEnd) {
      if (idx + 1 < middleEnd && isAtomicToolPair(contents[idx], contents[idx + 1])) {
        const bytes = measureTurnBytes(contents[idx]) + measureTurnBytes(contents[idx + 1])
        const isProtected = isTurnProtectedByLedger(contents[idx], protectedRef) || isTurnProtectedByLedger(contents[idx + 1], protectedRef)
        groups.push({ start: idx, len: 2, bytes, isProtected })
        idx += 2
      } else {
        const bytes = measureTurnBytes(contents[idx])
        const isProtected = isTurnProtectedByLedger(contents[idx], protectedRef)
        groups.push({ start: idx, len: 1, bytes, isProtected })
        idx += 1
      }
    }
    const dropRanges = []
    for (const g of groups) {
      if (totalBytes <= targetBytes) break
      if (g.isProtected) continue
      dropRanges.push(g)
      totalBytes -= g.bytes
      savedBytes += g.bytes
      droppedTurns += g.len
      trimmedCount += 1
    }
    for (let r = dropRanges.length - 1; r >= 0; r--) {
      contents.splice(dropRanges[r].start, dropRanges[r].len)
    }
  }

  const contentHashAfter = computeContentHash(contents)
  recordTrimmedFingerprint(prefixAnchor, contentHashAfter)
  if (savedBytes === 0 && droppedTurns === 0) {
    recordTrimmedFingerprint(prefixAnchor, contentHashBefore)
  }

  return {
    trimmedCount,
    savedChars: savedBytes,
    savedBytes,
    droppedTurns,
    prefixAnchor,
    triggered: true,
    beforeBytes,
    afterBytes: totalBytes,
  }
}

export function createTrimBenefitTracker() {
  let trims = 0
  let totalSavedBytes = 0
  let droppedTurns = 0
  let prefixAnchorHits = 0
  let prefixAnchorMisses = 0
  let cachedTokensSum = 0
  let inputTokensSum = 0
  let lastAnchor = ''

  return {
    recordTrim(res) {
      if (!res) return
      if (res.prefixAnchor) {
        if (res.prefixAnchor === lastAnchor) prefixAnchorHits++
        else if (lastAnchor) prefixAnchorMisses++
        lastAnchor = res.prefixAnchor
      }
      if (res.trimmedCount > 0 || res.droppedTurns > 0) {
        trims++
        totalSavedBytes += Number(res.savedBytes || 0)
        droppedTurns += Number(res.droppedTurns || 0)
      }
    },
    recordUsage(usage) {
      if (!usage || typeof usage !== 'object') return
      const inp = Number(usage.input_tokens ?? usage.promptTokenCount ?? usage.input ?? 0)
      const cached = Number(usage.input_tokens_details?.cached_tokens ?? usage.cachedContentTokenCount ?? usage.cached ?? 0)
      if (inp > 0) inputTokensSum += inp
      if (cached > 0) cachedTokensSum += cached
    },
    snapshot() {
      return {
        trims,
        totalSavedBytes,
        droppedTurns,
        prefixAnchorHits,
        prefixAnchorMisses,
        cachedTokensSum,
        inputTokensSum,
        cacheHitRatio: inputTokensSum > 0 ? Number((cachedTokensSum / inputTokensSum).toFixed(4)) : 0,
      }
    },
  }
}

export function _resetTrimPlannerCachesForTest() {
  trimmedFingerprints.clear()
  partBytesLru.clear()
}
