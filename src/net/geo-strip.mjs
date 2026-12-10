/**
 * THZH：上吧爱丽丝！v15.0 — Antigravity 地区拦截自动剥离器 (geo-strip)
 *
 * 原理（对应社区 #1042 抓包实证）：
 *   登录后的 POST /v1internal:loadCodeAssist 响应中，Google 可能按账号维度返回：
 *     "ineligibleTiers": [{ "reasonCode": "UNSUPPORTED_LOCATION", ... }]
 *   客户端检测到 ineligibleTiers 非空会直接整页锁死「Sorry, this account is ineligible」并阻止 onboardUser。
 *   本模块在响应回写给客户端前透明剥除地区/账号拦截项（支持 gzip / deflate / br / plain JSON），
 *   绝不触碰凭据、不改写业务 tier 正常字段，并统计实时拦截剥离遥测。
 */
import zlib from 'node:zlib'

const GEO_BLOCK_REASON_RE = /(?:UNSUPPORTED_LOCATION|LOCATION|REGION|GEO|INELIGIBLE|RESTRICTED|NOT_AVAILABLE)/i

function decompressResp(buf, contentEncoding = '') {
  const enc = String(contentEncoding || '').toLowerCase().trim()
  if (!enc || enc === 'identity') return { buf, enc: '' }
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return { buf: zlib.gunzipSync(buf), enc: 'gzip' }
    if (enc === 'deflate') return { buf: zlib.inflateSync(buf), enc: 'deflate' }
    if (enc === 'br' && typeof zlib.brotliDecompressSync === 'function') return { buf: zlib.brotliDecompressSync(buf), enc: 'br' }
  } catch {}
  return { buf: null, enc }
}

function recompressResp(buf, enc = '') {
  if (!enc) return buf
  try {
    if (enc === 'gzip') return zlib.gzipSync(buf)
    if (enc === 'deflate') return zlib.deflateSync(buf)
    if (enc === 'br' && typeof zlib.brotliCompressSync === 'function') return zlib.brotliCompressSync(buf)
  } catch {}
  return buf
}

/**
 * 剥离 /v1internal:loadCodeAssist 响应里的 ineligibleTiers 地区拦截项。
 * 返回：{ stripped, count, reasons, body, headers }
 */
export function stripLoadCodeAssistGeoBlock(rawBody, respHeaders = {}) {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    return { stripped: false, count: 0, reasons: [], body: rawBody, headers: respHeaders }
  }
  const ce = respHeaders['content-encoding'] || respHeaders['Content-Encoding'] || ''
  const { buf: plain, enc } = decompressResp(rawBody, ce)
  if (!plain || plain.length === 0) {
    return { stripped: false, count: 0, reasons: [], body: rawBody, headers: respHeaders }
  }

  let parsed = null
  try { parsed = JSON.parse(plain.toString('utf8')) } catch {
    return { stripped: false, count: 0, reasons: [], body: rawBody, headers: respHeaders }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { stripped: false, count: 0, reasons: [], body: rawBody, headers: respHeaders }
  }

  const target = parsed.response && typeof parsed.response === 'object' ? parsed.response : parsed
  const inelig = target.ineligibleTiers
  if (!Array.isArray(inelig) || inelig.length === 0) {
    return { stripped: false, count: 0, reasons: [], body: rawBody, headers: respHeaders }
  }

  const reasons = []
  const kept = []
  for (const item of inelig) {
    const code = String(item?.reasonCode || item?.code || '')
    const msg = String(item?.reasonMessage || item?.message || '')
    if (GEO_BLOCK_REASON_RE.test(code) || GEO_BLOCK_REASON_RE.test(msg)) {
      reasons.push(code || 'UNSUPPORTED_LOCATION')
    } else {
      kept.push(item)
    }
  }

  if (reasons.length === 0) {
    return { stripped: false, count: 0, reasons: [], body: rawBody, headers: respHeaders }
  }

  if (kept.length > 0) target.ineligibleTiers = kept
  else delete target.ineligibleTiers

  // 若 currentTier 缺失但 allowedTiers 存在，补全默认可用档位防止客户端空判
  if (!target.currentTier && Array.isArray(target.allowedTiers) && target.allowedTiers.length > 0) {
    const first = target.allowedTiers[0]
    target.currentTier = typeof first === 'string' ? { id: first } : first
  }

  const nextPlain = Buffer.from(JSON.stringify(parsed), 'utf8')
  const nextBody = recompressResp(nextPlain, enc)
  const nextHeaders = { ...respHeaders }
  delete nextHeaders['content-length']
  delete nextHeaders['Content-Length']
  nextHeaders['content-length'] = String(nextBody.length)
  return {
    stripped: true,
    count: reasons.length,
    reasons,
    body: nextBody,
    headers: nextHeaders,
  }
}
