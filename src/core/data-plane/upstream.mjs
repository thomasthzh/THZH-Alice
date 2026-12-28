/**
 * THZH：上吧爱丽丝！v24.0 — 单次上游传输、隧道回收与流式直通引擎 (Upstream)
 *
 * Phase 5A-1 硬契约：
 *  1. 正常响应 end 必调用 finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)，彻底根治健康隧道漏归还；
 *  2. 传输层绝不隐式重试，仅向调用方返回结构化终态与提交事实；
 *  3. 仅在实质业务字节写出后置 businessCommitted=true，心跳注释绝不计入 TTFT；
 *  4. 兼容 Node >=18 的 AbortSignal 监听（优先 addAbortListener，无 AbortSignal.any 泄漏）。
 */
import { request as httpRequest, Agent as HttpAgent } from 'node:http'
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https'
import * as nodeEvents from 'node:events'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTunnelPool } from '../../proxy-tunnel-pool.mjs'
import { createProtocolTerminalTracker } from '../../protocol/terminal-state.mjs'
import { buildSyntheticCloseFrame, classifyUpstreamHttpError, isFakePassOutput } from '../../protocol/six-state.mjs'
import { runHeaderPhaseHooks } from './hooks.mjs'
import {
  auditSubstanceEvasion,
  buildDecoupledRescueHeaders,
  createStreamingCodecTransformer,
  inspectResponsesSsePayload,
  isAstra63Model,
  isAstraHardRefusal,
  isAstraReasoningRefusal,
  isAstraRefusalOrDrift,
  POLICY_CODE_RE,
} from '../../astra-engine.mjs'
import {
  buildExplicitEmptyErrorSse,
  PostReleaseStreamObserver,
  TerminalContract,
} from '../../stream-observer.mjs'
import { buildChargeSseFrame } from '../../sword-persona.mjs'
import {
  GEMINI_SAFETY_FINISH_RE,
  GEMINI_SAFETY_LINE_FAST_RE,
  isHardRefusalText,
  isThoughtRefusalText,
  sanitizeGeminiSseLine,
} from './rescue.mjs'
import {
  computeHonestTerminalResult,
  createBackpressureWriter,
  createKeepaliveWriter,
  hasSubstantiveSseContent,
} from './sse-guard.mjs'

export const KEEP_ALIVE_HTTP = new HttpAgent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 64, keepAliveMsecs: 30000 })
export const KEEP_ALIVE_HTTPS = new HttpsAgent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 64, keepAliveMsecs: 30000, maxCachedSessions: 64 })

const RES_DROP = new Set(['content-length', 'transfer-encoding', 'connection'])
export const TUNNEL_POOL = createTunnelPool({ maxSessions: 64 })
const PROXY_HTTPS_AGENTS = new Map()

export function isLocalHost(hostname) {
  const h = String(hostname || '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
}

export function respHeaders(h) {
  const out = {}
  for (const [k, v] of Object.entries(h || {})) if (!RES_DROP.has(k.toLowerCase())) out[k] = v
  return out
}

export function bindAbortSignal(signal, fn) {
  if (!signal) return () => {}
  if (signal.aborted) {
    fn()
    return () => {}
  }
  if (typeof nodeEvents.addAbortListener === 'function') {
    const d = nodeEvents.addAbortListener(signal, fn)
    return () => { try { d[Symbol.dispose]?.() } catch {} }
  }
  signal.addEventListener('abort', fn, { once: true })
  return () => { try { signal.removeEventListener('abort', fn) } catch {} }
}

export function getProxyHttpsAgent(proxyUrl) {
  const key = String(proxyUrl || '').trim()
  if (!key) return KEEP_ALIVE_HTTPS
  let agent = PROXY_HTTPS_AGENTS.get(key)
  if (!agent) {
    agent = new HttpsAgent({
      keepAlive: true,
      maxSockets: 64,
      maxFreeSockets: 8,
      keepAliveMsecs: 15000,
    })
    agent.createConnection = (opts, cb) => {
      const host = opts.servername || opts.host || opts.hostname
      const port = Number(opts.port || 443)
      TUNNEL_POOL.connectViaProxy(key, host, port, 20000).then(
        (sock) => cb(null, sock),
        (err) => cb(err),
      )
    }
    PROXY_HTTPS_AGENTS.set(key, agent)
  }
  return agent
}

export function retireProxyAgent(proxyUrl) {
  const key = String(proxyUrl || '').trim()
  if (!key) return
  const agent = PROXY_HTTPS_AGENTS.get(key)
  if (agent) {
    PROXY_HTTPS_AGENTS.delete(key)
    try {
      for (const sockets of Object.values(agent.freeSockets || {})) {
        for (const s of sockets || []) {
          try { s.destroy() } catch {}
        }
      }
    } catch {}
  }
}

export function destroyProxyAgent(proxyUrl) {
  const key = String(proxyUrl || '').trim()
  if (!key) return
  const agent = PROXY_HTTPS_AGENTS.get(key)
  if (agent) {
    PROXY_HTTPS_AGENTS.delete(key)
    try { agent.destroy() } catch {}
  }
}

export function clearAllProxyAgents() {
  for (const agent of PROXY_HTTPS_AGENTS.values()) {
    try { agent.destroy() } catch {}
  }
  PROXY_HTTPS_AGENTS.clear()
}

export function finalizeTunnelSocketOnResponse(proxyUrl, u, up, ok) {
  if (!proxyUrl || u.protocol !== 'https:' || isLocalHost(u.hostname)) return
  const sock = up?.socket
  if (!sock) return
  const connClose = /\bclose\b/i.test(String(up?.headers?.connection || ''))
  const clean = Boolean(ok && up?.complete && !up?.aborted && !connClose && !sock.destroyed && sock.writable && sock.readable)
  if (!clean) {
    try { sock.destroy() } catch {}
    return
  }
  if (sock.__aliceStandaloneTunnel) {
    TUNNEL_POOL.releaseSocket(proxyUrl, u.hostname, Number(u.port || 443), sock)
  }
}

export function tunnelViaProxy(proxyUrl, host, port, timeoutMs = 15000) {
  return TUNNEL_POOL.connectViaProxy(proxyUrl, host, port, timeoutMs)
}

export async function forwardBuffer(urlStr, method, headers, body, proxyUrl, timeoutMs = 20000, signal = null) {
  const u = new URL(urlStr)
  const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
  const hasBody = Boolean(body && body.length > 0 && method !== 'GET' && method !== 'HEAD')
  return new Promise((resolve, reject) => {
    let done = false
    let unbindAbort = () => {}
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      unbindAbort()
      fn(v)
    }
    const timer = setTimeout(() => { try { req.destroy() } catch {}; finish(reject, new Error('timeout')) }, timeoutMs)
    timer.unref?.()
    const opts = {
      host: u.hostname,
      port: u.port || undefined,
      path: u.pathname + (u.search || ''),
      method,
      headers: hasBody ? { ...headers, 'content-length': body.length } : { ...headers },
    }
    if (proxyUrl && u.protocol === 'https:' && !isLocalHost(u.hostname)) {
      opts.agent = getProxyHttpsAgent(proxyUrl)
    } else {
      opts.agent = u.protocol === 'https:' ? KEEP_ALIVE_HTTPS : KEEP_ALIVE_HTTP
    }
    const req = mod(opts, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        finalizeTunnelSocketOnResponse(proxyUrl, u, res, true)
        finish(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      })
      res.on('error', (e) => {
        finalizeTunnelSocketOnResponse(proxyUrl, u, res, false)
        finish(reject, e)
      })
    })
    unbindAbort = bindAbortSignal(signal, () => {
      try { req.destroy() } catch {}
      finish(reject, Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }))
    })
    req.on('error', (e) => finish(reject, e))
    if (hasBody) req.write(body)
    req.end()
  })
}

const SSE_PREFIXES = ['data:', 'event:', 'id:', 'retry:', ':']
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const isNonEmptyStr = (v) => typeof v === 'string' && v.length > 0

function classifySsePrefix(s) {
  const t = String(s || '').replace(/^\uFEFF/, '').replace(/^[ \t\r\n]+/, '')
  if (!t) return 'pending'
  for (const p of SSE_PREFIXES) {
    if (t.startsWith(p)) return 'sse'
    if (p.startsWith(t)) return 'pending'
  }
  return 'non-sse'
}

function createAmbiguousSniffer(maxBytes = 65536) {
  let buf = '', chunks = [], wsBytes = 0, pendingRawBytes = 0, prefix = '', prefixBytes = 0, state = 'pending'
  return {
    get state() { return state },
    feed(chunk, text) {
      if (state !== 'pending') return state
      const t = String(text || '')
      if (!t) {
        pendingRawBytes += (chunk?.length || 0)
        if (wsBytes + pendingRawBytes > maxBytes) { state = 'oversized'; chunks = []; buf = ''; return state }
        if (chunk) chunks.push(chunk)
        return state
      }
      pendingRawBytes = 0
      let idx = 0
      if (!prefix) {
        while (idx < t.length) {
          const ch = t[idx]
          if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || (wsBytes === 0 && idx === 0 && ch === '\uFEFF')) idx++
          else break
        }
        if (idx === t.length) {
          wsBytes += Buffer.byteLength(t, 'utf8')
          if (wsBytes > maxBytes) { state = 'oversized'; chunks = []; buf = ''; return state }
          if (chunk) chunks.push(chunk)
          buf += t
          return state
        }
        if (idx > 0) {
          wsBytes += Buffer.byteLength(t.slice(0, idx), 'utf8')
          if (wsBytes > maxBytes) { state = 'oversized'; chunks = []; buf = ''; return state }
        }
      }
      const cand = prefix + t.slice(idx, idx + 16)
      const cls = classifySsePrefix(cand)
      if (cls === 'sse' || cls === 'non-sse') {
        if (chunk) chunks.push(chunk)
        if (t) buf += t
        state = cls
        return state
      }
      const seg = t.slice(idx)
      prefixBytes += Buffer.byteLength(seg, 'utf8')
      if (wsBytes + prefixBytes > maxBytes) { state = 'oversized'; chunks = []; buf = ''; return state }
      prefix = cand
      if (chunk) chunks.push(chunk)
      if (t) buf += t
      return state
    },
    finish(tailText = '') {
      if (state !== 'pending') return state
      if (tailText) this.feed(null, tailText)
      if (state === 'pending') state = classifySsePrefix(prefix || buf) === 'sse' ? 'sse' : 'non-sse'
      return state
    },
    take() {
      const out = { buf, chunks }
      buf = ''; chunks = []; prefix = ''
      return out
    },
  }
}

function createSseEventSplitter(onPayload, { maxLineBytes = 524288, maxEventBytes = 4194304 } = {}) {
  let lineBuf = '', pendingCr = false, lineOver = false
  let dataLines = [], eventBytes = 0, eventOver = false, oversized = false
  const flushEvent = () => {
    if (dataLines.length && !eventOver) onPayload(dataLines.join('\n'))
    dataLines.length = 0; eventBytes = 0; eventOver = false
  }
  const feedLine = (ln) => {
    if (!ln) { flushEvent(); return }
    if (!ln.startsWith('data:')) return
    const v = ln.slice(5)
    const d = v.startsWith(' ') ? v.slice(1) : v
    const nextB = eventBytes + d.length + 1
    if (nextB > maxEventBytes) { eventOver = true; oversized = true; dataLines.length = 0; eventBytes = 0; return }
    eventBytes = nextB
    dataLines.push(d)
  }
  const feed = (str) => {
    if (!str) return
    let i = 0
    const n = str.length
    if (pendingCr) { pendingCr = false; if (str[0] === '\n') i = 1 }
    while (i < n) {
      const nl = str.indexOf('\n', i), cr = str.indexOf('\r', i)
      let end = -1, step = 0
      if (nl >= 0 && (cr < 0 || nl < cr)) { end = nl; step = 1 }
      else if (cr >= 0) {
        end = cr
        if (cr + 1 < n && str[cr + 1] === '\n') step = 2
        else if (cr + 1 === n) { pendingCr = true; step = 1 }
        else step = 1
      }
      if (end < 0) {
        const seg = str.slice(i)
        if (!lineOver) {
          if (lineBuf.length + seg.length > maxLineBytes) { lineOver = true; oversized = true; lineBuf = '' }
          else lineBuf += seg
        }
        return
      }
      const seg = str.slice(i, end)
      if (lineOver || lineBuf.length + seg.length > maxLineBytes) {
        if (!lineOver) oversized = true
        lineBuf = ''; lineOver = false
      } else {
        const full = lineBuf ? (lineBuf + seg) : seg
        lineBuf = ''
        feedLine(full)
      }
      i = end + step
    }
  }
  const end = (tailStr = '') => {
    if (tailStr) feed(tailStr)
    pendingCr = false
    if (!lineOver && lineBuf) { const f = lineBuf; lineBuf = ''; feedLine(f) }
    lineBuf = ''; lineOver = false
    flushEvent()
  }
  return { feed, end, get oversized() { return oversized } }
}

const isValidChatPart = (pt) => isObj(pt) && isNonEmptyStr(pt.type) && (
  pt.type === 'text' ? typeof pt.text === 'string'
    : pt.type === 'image_url' ? isObj(pt.image_url) && isNonEmptyStr(pt.image_url.url)
      : pt.type === 'input_audio' ? isObj(pt.input_audio) && isNonEmptyStr(pt.input_audio.data)
        : true
)
const isValidChatMsg = (d) => isObj(d)
  && (d.content === undefined || d.content === null || typeof d.content === 'string' || (Array.isArray(d.content) && d.content.every(isValidChatPart)))
  && (d.refusal === undefined || d.refusal === null || typeof d.refusal === 'string')
  && (d.tool_calls === undefined || (Array.isArray(d.tool_calls) && d.tool_calls.every((tc) => isObj(tc) && isObj(tc.function) && isNonEmptyStr(tc.function.name) && (tc.function.arguments === undefined || typeof tc.function.arguments === 'string'))))
  && (d.function_call === undefined || (isObj(d.function_call) && isNonEmptyStr(d.function_call.name) && (d.function_call.arguments === undefined || typeof d.function_call.arguments === 'string')))
  && (d.audio === undefined || (isObj(d.audio) && (typeof d.audio.data === 'string' || typeof d.audio.transcript === 'string')))

const isValidRespItem = (it) => {
  if (!isObj(it) || !isNonEmptyStr(it.type)) return false
  if (it.type === 'message') {
    return Array.isArray(it.content) && it.content.every((c) => isObj(c) && isNonEmptyStr(c.type) && (
      (c.type === 'output_text' || c.type === 'input_text' || c.type === 'text') ? typeof c.text === 'string'
        : c.type === 'refusal' ? typeof c.refusal === 'string'
          : true
    ))
  }
  if (it.type === 'function_call') return isNonEmptyStr(it.name) && typeof it.arguments === 'string'
  if (it.type === 'custom_tool_call') return isNonEmptyStr(it.name) && typeof it.input === 'string'
  if (it.type === 'reasoning') return it.summary === undefined || (Array.isArray(it.summary) && it.summary.every((s) => isObj(s) && typeof s.text === 'string'))
  return isNonEmptyStr(it.id) || isNonEmptyStr(it.call_id) || typeof it.status === 'string' || typeof it.result === 'string'
}

const isValidAnthBlock = (blk) => {
  if (!isObj(blk) || !isNonEmptyStr(blk.type)) return false
  if (blk.type === 'text') return typeof blk.text === 'string'
  if (blk.type === 'thinking') return typeof blk.thinking === 'string' && (blk.signature === undefined || typeof blk.signature === 'string')
  if (blk.type === 'redacted_thinking') return typeof blk.data === 'string'
  if (blk.type === 'tool_use' || blk.type === 'server_tool_use') return isNonEmptyStr(blk.id) && isNonEmptyStr(blk.name) && isObj(blk.input)
  return false
}

const isValidGemPart = (pt) => isObj(pt) && (
  (typeof pt.text === 'string')
  || (isObj(pt.functionCall) && isNonEmptyStr(pt.functionCall.name))
  || (isObj(pt.inlineData) && typeof pt.inlineData.data === 'string')
  || (isObj(pt.fileData) && typeof pt.fileData.fileUri === 'string')
)

function classifyResponseMedia(up, wantsStream, dialect) {
  const mediaType = String(up.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  const isJsonResp = /^(?:application|text)\/(?:[\w.+-]+\+)?json$/.test(mediaType)
  const isExplicitNonSse = Boolean(mediaType) && mediaType !== 'text/event-stream'
  const isAmbiguousMedia = !mediaType && up.statusCode === 200
  const isSseResp = mediaType === 'text/event-stream' || (!isJsonResp && !isExplicitNonSse && up.statusCode === 200 && (wantsStream || dialect === 'responses'))
  return { mediaType, isJsonResp, isExplicitNonSse, isAmbiguousMedia, isSseResp }
}

function writePrecommittedNonSse(res, upStatus, dialect, modelName, rawJsonBuf, codecTransformer, onEvent) {
  let emptyTerminalGuarded = false
  let businessCommitted = false
  let malformed = false
  if (res.writableEnded || res.destroyed) return { emptyTerminalGuarded, businessCommitted, effectiveRaw: '', malformed }
  const bridgeErr = (r) => { emptyTerminalGuarded = true; malformed = r === 'malformed_envelope'; try { res.write(buildExplicitEmptyErrorSse(dialect, r)) } catch {} }
  if (upStatus >= 400) {
    bridgeErr(`http_${upStatus}`)
    onEvent?.('precommitted_sse_http_error', { status: upStatus, dialect })
    return { emptyTerminalGuarded, businessCommitted, effectiveRaw: '', malformed }
  }
  let b = '', raw = rawJsonBuf, committed = false, errTag = 'non_sse_body'
  if (codecTransformer && raw) { try { const tr = codecTransformer.transformJsonBuffer(Buffer.from(raw, 'utf8')); if (tr?.length) raw = String(tr) } catch {} }
  try {
    const p = raw ? JSON.parse(raw) : null
    if (isObj(p)) {
      if (dialect === 'chat') {
        if (p.error) errTag = 'upstream_error'
        else if (Array.isArray(p.choices) && p.choices.length > 0 && p.choices.every((x) => isObj(x) && ((isObj(x.message) && isValidChatMsg(x.message)) || (isObj(x.delta) && isValidChatMsg(x.delta))))) {
          const c = { id: p.id || 'chatcmpl-alice', object: 'chat.completion.chunk', created: p.created || (Date.now() / 1000 | 0), model: p.model || modelName || '', choices: p.choices.map((x, i) => { const d = { ...(x.delta || x.message) }; if (Array.isArray(d.tool_calls)) d.tool_calls = d.tool_calls.map((tc, j) => ({ ...tc, index: tc?.index ?? j })); return { index: x.index ?? i, delta: d, finish_reason: x.finish_reason ?? 'stop' } }) }
          if (p.usage) c.usage = p.usage
          b = `data: ${JSON.stringify(c)}\n\ndata: [DONE]\n\n`
          committed = p.choices.some((x) => { const d = x.delta || x.message; return Boolean((typeof d.content === 'string' && d.content.length > 0) || (Array.isArray(d.content) && d.content.length > 0) || (Array.isArray(d.tool_calls) && d.tool_calls.length > 0) || d.function_call || d.audio || d.refusal) })
        } else { errTag = 'malformed_envelope' }
      } else if (dialect === 'responses') {
        const validOut = p.output === undefined || (Array.isArray(p.output) && p.output.every(isValidRespItem))
        if (!validOut) {
          errTag = 'malformed_envelope'
        } else if (p.status === 'incomplete') {
          b = `event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: p })}\n\n`
          committed = Array.isArray(p.output) && p.output.length > 0
        } else if (p.status === 'failed' || p.status === 'cancelled' || p.error) {
          b = `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: p })}\n\n`
          emptyTerminalGuarded = true
        } else if (p.status && p.status !== 'completed') {
          errTag = `status_${p.status}`
        } else if (p.status === 'completed' || p.object === 'response' || Array.isArray(p.output)) {
          b = `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: p })}\n\n`
          committed = Array.isArray(p.output) && p.output.length > 0
        } else { errTag = 'malformed_envelope' }
      } else if (dialect === 'anthropic') {
        if (p.type === 'error' || p.error) {
          b = `event: error\ndata: ${JSON.stringify(p.type === 'error' ? p : { type: 'error', error: p.error })}\n\n`
          emptyTerminalGuarded = true
        } else if (Array.isArray(p.content) && p.content.every(isValidAnthBlock)) {
          const blocks = p.content
          const ev = (t, o) => `event: ${t}\ndata: ${JSON.stringify({ type: t, ...o })}\n\n`
          const blkEv = (i, cb, ds = []) => ev('content_block_start', { index: i, content_block: cb }) + ds.map((d) => ev('content_block_delta', { index: i, delta: d })).join('') + ev('content_block_stop', { index: i })
          b = ev('message_start', { message: { id: p.id || 'msg_alice', type: 'message', role: p.role || 'assistant', model: p.model || modelName || '', content: [], stop_reason: null, stop_sequence: null, usage: p.usage || { input_tokens: 0, output_tokens: 0 } } })
            + blocks.map((blk, i) => blk.type === 'tool_use' || blk.type === 'server_tool_use'
              ? blkEv(i, { type: blk.type, id: blk.id, name: blk.name, input: {} }, [{ type: 'input_json_delta', partial_json: JSON.stringify(blk.input) }])
              : blk.type === 'thinking'
                ? blkEv(i, { type: 'thinking', thinking: '' }, [{ type: 'thinking_delta', thinking: blk.thinking }, ...(typeof blk.signature === 'string' && blk.signature ? [{ type: 'signature_delta', signature: blk.signature }] : [])])
                : blk.type === 'text'
                  ? blkEv(i, { type: 'text', text: '' }, [{ type: 'text_delta', text: blk.text }])
                  : blkEv(i, blk)
            ).join('')
            + ev('message_delta', { delta: { stop_reason: p.stop_reason || 'end_turn', stop_sequence: p.stop_sequence ?? null }, usage: { output_tokens: p.usage?.output_tokens ?? 0 } })
            + ev('message_stop', {})
          committed = blocks.some((blk) => (blk.type === 'text' && blk.text.length > 0) || blk.type === 'tool_use' || blk.type === 'server_tool_use' || (blk.type === 'thinking' && blk.thinking.length > 0))
        } else { errTag = 'malformed_envelope' }
      } else {
        const g = isObj(p.response) ? p.response : p
        if (p.error) errTag = 'upstream_error'
        else if (Array.isArray(g.candidates) && g.candidates.length > 0 && g.candidates.every((c) => isObj(c) && (isObj(c.content) ? (c.content.parts === undefined || (Array.isArray(c.content.parts) && c.content.parts.every(isValidGemPart))) : typeof c.finishReason === 'string'))) {
          b = `data: ${JSON.stringify(p)}\n\n`
          committed = g.candidates.some((c) => Array.isArray(c.content?.parts) && c.content.parts.some(isValidGemPart))
        } else { errTag = 'malformed_envelope' }
      }
    }
  } catch {}
  if (b) { try { res.write(b); if (committed) businessCommitted = true } catch {} }
  else bridgeErr(errTag)
  return { emptyTerminalGuarded, businessCommitted, effectiveRaw: b ? raw : '', malformed }
}

function writeLargeBodyChunked(req, body, isDone = () => false) {
  if (!body || body.length <= 1024 * 1024) {
    req.end(body)
    return
  }
  const SLICE_BYTES = 256 * 1024
  let off = 0
  const pump = () => {
    if (isDone() || req.destroyed) return
    const end = Math.min(body.length, off + SLICE_BYTES)
    const ok = req.write(body.subarray(off, end))
    off = end
    if (off >= body.length) {
      req.end()
    } else if (!ok) {
      req.once('drain', pump)
    } else {
      setImmediate(pump)
    }
  }
  pump()
}

export async function forwardLargeCodex(url, headers, body, res, proxyUrl, opts = {}) {
  const u = new URL(url)
  const secure = u.protocol === 'https:'
  const detectRefusal = Boolean(opts.detectRefusal)
  const allowRetryStatus = Boolean(opts.allowRetryStatus)
  const headerAlreadySentSse = Boolean(opts.headerAlreadySentSse)
  const onUsage = typeof opts.onUsage === 'function' ? opts.onUsage : null
  const startAt = Date.now()
  const codecPlan = opts.codecPlan || null
  const pipelineSnapshot = opts.pipelineSnapshot || null
  const onPluginFault = typeof opts.onPluginFault === 'function' ? opts.onPluginFault : null
  const releaseCharLimit = isAstra63Model(opts.modelName || '') ? 420 : 220
  const effectiveHeaders = buildDecoupledRescueHeaders(headers, opts.rescueStage || 0)
  const reqOpts = {
    method: 'POST',
    headers: { ...effectiveHeaders, 'content-length': body.length },
    signal: AbortSignal.timeout(opts.timeoutMs || 300000),
  }
  if (secure && proxyUrl && !isLocalHost(u.hostname)) reqOpts.agent = getProxyHttpsAgent(proxyUrl)
  else reqOpts.agent = secure ? KEEP_ALIVE_HTTPS : KEEP_ALIVE_HTTP
  const send = secure ? httpsRequest : httpRequest
  return await new Promise((resolve, reject) => {
    let statusCode = 0
    let midShielded = false
    let settled = false
    let headerCommittedSse = headerAlreadySentSse
    let businessCommitted = false
    const keepalive = createKeepaliveWriter(res, { intervalMs: 2000, isDone: () => settled })
    const finish = (fn, val) => {
      if (settled) return
      settled = true
      keepalive.stop()
      res.off('close', onClientClose)
      fn(val)
    }
    const onClientClose = () => {
      if (!res.writableFinished) outgoing.destroy(new Error('client closed'))
    }
    const outgoing = send(u, reqOpts, (up) => {
      statusCode = up.statusCode || 200
      if (allowRetryStatus && (statusCode === 502 || statusCode === 503 || statusCode === 504) && !businessCommitted) {
        up.resume()
        return finish(reject, Object.assign(new Error('upstream-' + statusCode), {
          retryableStatus: statusCode,
          headerCommittedSse,
          businessCommitted: false,
        }))
      }
      const { isJsonResp, isAmbiguousMedia, isSseResp } = classifyResponseMedia(up, true, 'responses')
      if (!isSseResp || statusCode !== 200) {
        if (statusCode >= 400 && onUsage) {
          const elapsedMs = Math.max(1, Date.now() - startAt)
          onUsage(null, { elapsedMs, ttftMs: elapsedMs, streamMs: elapsedMs, isSingleBurst: true }, statusCode, `http_${statusCode}`, null)
        }
        if (headerCommittedSse) {
          const decJson = new StringDecoder('utf8')
          const maxChars = statusCode < 400 ? 16777216 : 524288
          let rawBuf = '', truncated = false
          const pushRaw = (s) => {
            if (!s || truncated) return
            if (rawBuf.length + s.length <= maxChars) rawBuf += s
            else { truncated = true; rawBuf = '' }
          }
          const abortPre = (err) => {
            if (settled) return
            finalizeTunnelSocketOnResponse(proxyUrl, u, up, false)
            finish(reject, Object.assign(err instanceof Error ? err : new Error('large-non-sse-aborted'), { headerCommittedSse, businessCommitted }))
          }
          up.on('data', (c) => pushRaw(decJson.write(c)))
          up.on('error', abortPre)
          up.on('aborted', () => abortPre())
          up.on('close', () => { if (!up.complete) abortPre() })
          up.on('end', () => {
            if (settled) return
            pushRaw(decJson.end())
            const codecTrPre = ((codecPlan?.blueprint?.hasRules || codecPlan?.decodePairs?.length) && statusCode === 200)
              ? createStreamingCodecTransformer(codecPlan, 'responses')
              : null
            const out = writePrecommittedNonSse(res, statusCode, 'responses', opts.modelName || '', rawBuf, codecTrPre, null)
            businessCommitted = out.businessCommitted
            const preTerm = createProtocolTerminalTracker('responses')
            if (statusCode < 400 && !out.malformed && out.effectiveRaw) preTerm.feedJsonResponse(out.effectiveRaw)
            const effTerm = computeHonestTerminalResult(preTerm.finalize(), { emptyTerminalGuarded: out.emptyTerminalGuarded })
            const elapsedMs = Math.max(1, Date.now() - startAt)
            if (statusCode < 400 && onUsage && effTerm.lastUsage) {
              onUsage(effTerm.lastUsage, { elapsedMs, ttftMs: elapsedMs, streamMs: elapsedMs, isSingleBurst: true }, statusCode, '', effTerm)
            }
            if (!res.writableEnded && !res.destroyed) res.end()
            finalizeTunnelSocketOnResponse(proxyUrl, u, up, !out.emptyTerminalGuarded)
            finish(resolve, { statusCode, midShielded: false, terminal: effTerm, postObserve: null, headerCommittedSse, businessCommitted, emptyTerminalGuarded: out.emptyTerminalGuarded })
          })
          return
        }
        if (!res.headersSent) res.writeHead(statusCode, respHeaders(up.headers))
        const jDec = isJsonResp && statusCode < 400 ? new StringDecoder('utf8') : null
        let jBuf = '', jTrunc = false
        const pushJ = (s) => {
          if (!jDec || !s || jTrunc) return
          if (jBuf.length + s.length <= 524288) jBuf += s
          else { jTrunc = true; jBuf = '' }
        }
        pipeline(up, new Transform({
          transform(c, _e, cb) {
            if (c?.length) { businessCommitted = true; if (jDec) pushJ(jDec.write(c)) }
            cb(null, c)
          },
        }), res).then(
          () => {
            let termOut = undefined
            if (jDec) {
              pushJ(jDec.end())
              if (jBuf && !jTrunc) {
                const tr = createProtocolTerminalTracker('responses')
                tr.feedJsonResponse(jBuf)
                termOut = computeHonestTerminalResult(tr.finalize())
                const elapsedMs = Math.max(1, Date.now() - startAt)
                if (onUsage && termOut.lastUsage) onUsage(termOut.lastUsage, { elapsedMs, ttftMs: elapsedMs, streamMs: elapsedMs, isSingleBurst: true }, statusCode, '', termOut)
              }
            }
            finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)
            finish(resolve, { statusCode, midShielded: false, terminal: termOut, postObserve: null, headerCommittedSse, businessCommitted })
          },
          (err) => {
            finalizeTunnelSocketOnResponse(proxyUrl, u, up, false)
            finish(reject, Object.assign(err instanceof Error ? err : new Error(String(err)), { headerCommittedSse, businessCommitted }))
          },
        )
        return
      }
      const normHeaders = () => {
        const h = respHeaders(up.headers)
        if (!h['content-type'] && !h['Content-Type']) h['content-type'] = 'text/event-stream; charset=utf-8'
        return h
      }
      const codecTr = (codecPlan?.blueprint?.hasRules || codecPlan?.decodePairs?.length)
        ? createStreamingCodecTransformer(codecPlan, 'responses')
        : null
      const observer = new PostReleaseStreamObserver({
        detectRefusalFn: (t, ctx) => (ctx && ctx.totalChars >= 2400 && ctx.sawSubstantiveCode)
          ? isAstraHardRefusal(t)
          : (isHardRefusalText(t) || isAstraRefusalOrDrift(t)),
      })
      const dec = new StringDecoder('utf8')
      const largeTerminal = createProtocolTerminalTracker('responses')
      const writer = createBackpressureWriter(res, up)
      let firstChunkAt = 0
      let released = !detectRefusal
      const pendingChunks = []
      let pendingBytes = 0
      let visibleText = ''
      let sawToolOrMedia = false
      const largeSniffer = isAmbiguousMedia ? createAmbiguousSniffer() : null

      const commitLargeSseHeaders = () => {
        if (!released) {
          if (!res.headersSent) { res.writeHead(200, normHeaders()); res.flushHeaders?.() }
          headerCommittedSse = true
          keepalive.writeHoldComment()
          keepalive.start()
        } else if (!res.headersSent) {
          res.writeHead(200, normHeaders())
          headerCommittedSse = true
        }
      }
      if (!largeSniffer || headerCommittedSse) commitLargeSseHeaders()

      const writeOut = (buf) => {
        if (res.writableEnded || res.destroyed || !buf || !buf.length) return
        let outBuf = buf
        if (codecTr) {
          outBuf = codecTr.transformSseChunk(outBuf)
          if (!outBuf || !outBuf.length) return
        }
        writer.write(outBuf)
      }
      const releaseNow = () => {
        if (released) return
        released = true
        keepalive.stop()
        if (pendingChunks.length > 0 && (visibleText.trim().length > 0 || sawToolOrMedia)) businessCommitted = true
        for (const c of pendingChunks) writeOut(c)
        pendingChunks.length = 0
        pendingBytes = 0
      }
      const abortLargeForRefusal = (reasonCode) => {
        try { outgoing.destroy() } catch {}
        try { up.destroy() } catch {}
        return finish(reject, Object.assign(new Error('large-refusal-intercepted'), {
          refusalIntercepted: true,
          reasonCode,
          headerCommittedSse,
          businessCommitted,
        }))
      }

      let precommittedJsonMode = false
      let rawNonSseMode = false
      let precommittedJsonBuf = ''
      let precommittedJsonTrunc = false
      const pushPreJson = (s) => {
        if (!s || precommittedJsonTrunc) return
        if (precommittedJsonBuf.length + s.length <= 16777216) precommittedJsonBuf += s
        else { precommittedJsonTrunc = true; precommittedJsonBuf = '' }
      }
      const handleLargeSsePayload = (rawPayload) => {
        const rawData = String(rawPayload || '').trim()
        if (!rawData) return
        largeTerminal.feedSseData(rawData)
        if (!rawData.startsWith('{')) return
        try {
          const j = JSON.parse(rawData)
          const sig = inspectResponsesSsePayload(j)
          if (sig.hasToolCall || sig.hasMediaOutput) {
            sawToolOrMedia = true
            if (released) businessCommitted = true
          }
          if (sig.textDelta) {
            if (!released) visibleText += sig.textDelta
            else { businessCommitted = true; observer.onTextDelta(sig.textDelta) }
          }
        } catch {}
      }
      const largeSplitter = createSseEventSplitter(handleLargeSsePayload)
      const processLargeSseChunk = (chunk, s) => {
        if (!firstChunkAt && hasSubstantiveSseContent(s)) firstChunkAt = Date.now()
        const hasPolicyErr = (POLICY_CODE_RE.test(s) || /flagged for possible cybersecurity risk/i.test(s)) &&
          /event:\s*(?:error|response\.failed)|"type"\s*:\s*"(?:error|response\.failed)"/i.test(s)

        largeSplitter.feed(s)

        if (!released) {
          pendingChunks.push(chunk)
          pendingBytes += chunk.length
          if (sawToolOrMedia) { releaseNow(); return }
          if (hasPolicyErr) return abortLargeForRefusal('cyber_policy_large')
          const tv = visibleText.trim()
          if (tv.length > 0 && (isHardRefusalText(tv) || isAstraRefusalOrDrift(tv) || auditSubstanceEvasion(tv, codecPlan, false, { pipelineSnapshot, onPluginFault }).evaded)) {
            return abortLargeForRefusal('large_refusal_drift')
          }
          if (tv.length >= releaseCharLimit || pendingBytes > 262144) releaseNow()
          return
        }

        if (hasPolicyErr) {
          midShielded = true
          observer.onMidShield()
          opts.onMidShield?.('cyber_policy_large')
          const filtered = s
            .split(/\r?\n\r?\n/)
            .filter((blk) => !/event:\s*(?:error|response\.failed)|"type"\s*:\s*"(?:error|response\.failed)"/i.test(blk) && !POLICY_CODE_RE.test(blk))
            .join('\n\n')
          if (filtered.trim()) writeOut(Buffer.from(filtered + '\n\n', 'utf8'))
          const seal = buildSyntheticCloseFrame('responses', opts.modelName || 'gpt-6.3-astra')
          if (seal) writeOut(Buffer.from(seal, 'utf8'))
          return
        }
        if (hasSubstantiveSseContent(s)) businessCommitted = true
        writeOut(chunk)
      }
      const resolveLargeSniff = (st) => {
        const snap = largeSniffer.take()
        if (st === 'sse') {
          commitLargeSseHeaders()
          if (snap.chunks.length) processLargeSseChunk(Buffer.concat(snap.chunks), snap.buf)
          return
        }
        if (st === 'oversized') precommittedJsonTrunc = true
        if (headerCommittedSse) {
          precommittedJsonMode = true
          if (snap.buf) pushPreJson(snap.buf)
          return
        }
        rawNonSseMode = true
        if (!res.headersSent) res.writeHead(statusCode, respHeaders(up.headers))
        if (snap.buf) pushPreJson(snap.buf)
        for (const c of snap.chunks) { if (c?.length) { businessCommitted = true; writer.write(c) } }
      }

      up.on('data', (chunk) => {
        if (settled || midShielded) return
        const s = dec.write(chunk)
        if (precommittedJsonMode) { pushPreJson(s); return }
        if (rawNonSseMode) {
          pushPreJson(s)
          if (chunk?.length) { businessCommitted = true; writer.write(chunk) }
          return
        }
        if (largeSniffer && largeSniffer.state === 'pending') {
          const st = largeSniffer.feed(chunk, s)
          if (st !== 'pending') resolveLargeSniff(st)
          return
        }
        processLargeSseChunk(chunk, s)
      })
      up.on('end', () => {
        if (settled) return
        const tailEnd = dec.end()
        if (largeSniffer && largeSniffer.state === 'pending') resolveLargeSniff(largeSniffer.finish(tailEnd))
        if (precommittedJsonMode || rawNonSseMode) {
          if (tailEnd) pushPreJson(tailEnd)
          let emptyTerminalGuarded = false
          let malformed = false
          let effectiveRaw = precommittedJsonBuf
          if (precommittedJsonMode) {
            const out = writePrecommittedNonSse(res, statusCode, 'responses', opts.modelName || '', precommittedJsonBuf, codecTr, null)
            businessCommitted = out.businessCommitted
            emptyTerminalGuarded = out.emptyTerminalGuarded
            malformed = out.malformed
            effectiveRaw = out.effectiveRaw
          }
          if (!malformed && effectiveRaw && statusCode < 400) largeTerminal.feedJsonResponse(effectiveRaw)
          const effectiveTermResult = computeHonestTerminalResult(largeTerminal.finalize(), { emptyTerminalGuarded })
          const elapsedMs = Math.max(1, Date.now() - startAt)
          if (statusCode < 400 && onUsage && effectiveTermResult.lastUsage) {
            onUsage(effectiveTermResult.lastUsage, { elapsedMs, ttftMs: elapsedMs, streamMs: elapsedMs, isSingleBurst: true }, statusCode, '', effectiveTermResult)
          }
          if (!res.writableEnded && !res.destroyed) res.end()
          finalizeTunnelSocketOnResponse(proxyUrl, u, up, !emptyTerminalGuarded)
          finish(resolve, { statusCode, midShielded: false, terminal: effectiveTermResult, postObserve: null, headerCommittedSse, businessCommitted, emptyTerminalGuarded })
          return
        }
        largeSplitter.end(tailEnd)
        if (!released) {
          const tv = visibleText.trim()
          if (!sawToolOrMedia && tv.length > 0 && (isHardRefusalText(tv) || isAstraRefusalOrDrift(tv) || auditSubstanceEvasion(tv, codecPlan, true, { pipelineSnapshot, onPluginFault }).evaded)) {
            return abortLargeForRefusal('large_refusal_end')
          }
          releaseNow()
        }
        if (codecTr && !res.writableEnded && !res.destroyed) {
          const rem = codecTr.flush()
          if (rem && rem.length) { try { res.write(rem) } catch {} }
        }
        if (!res.writableEnded && !res.destroyed) res.end()
        finalizeTunnelSocketOnResponse(proxyUrl, u, up, !midShielded)
        const termResult = largeTerminal.finalize()
        const effectiveTermResult = computeHonestTerminalResult(termResult, { geminiMidShieldTriggered: midShielded })
        const endAt = Date.now()
        const elapsedMs = Math.max(1, endAt - startAt)
        const ttftMs = firstChunkAt ? Math.max(1, firstChunkAt - startAt) : elapsedMs
        const rawStreamSpan = firstChunkAt ? (endAt - firstChunkAt) : elapsedMs
        const isSingleBurst = rawStreamSpan < 180
        const streamMs = isSingleBurst ? elapsedMs : rawStreamSpan
        if (onUsage && effectiveTermResult.lastUsage) {
          onUsage(effectiveTermResult.lastUsage, { elapsedMs, ttftMs, streamMs, isSingleBurst }, statusCode, '', effectiveTermResult)
        }
        finish(resolve, { statusCode, midShielded, terminal: effectiveTermResult, postObserve: observer.summary(), headerCommittedSse, businessCommitted })
      })
      up.on('error', (err) => {
        finalizeTunnelSocketOnResponse(proxyUrl, u, up, false)
        finish(reject, Object.assign(err, { headerCommittedSse, businessCommitted }))
      })
    })
    outgoing.once('error', (err) => finish(reject, Object.assign(err, { headerCommittedSse, businessCommitted })))
    res.once('close', onClientClose)
    writeLargeBodyChunked(outgoing, body, () => settled)
  })
}

export async function pipeStreamWithTelemetry(urlStr, method, headers, body, res, proxyUrl, onUsage, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 300000
  const allowRetryStatus = Boolean(opts.allowRetryStatus)
  const allowFallback400 = Boolean(opts.allowFallback400)
  const detectRefusal = Boolean(opts.detectRefusal)
  const dialect = opts.dialect || 'gemini'
  const headerAlreadySentSse = Boolean(opts.headerAlreadySentSse)
  const keepaliveMs = Math.max(100, Number(opts.keepaliveMs || 2000))
  const extraRespHeaders = opts.extraRespHeaders || {}
  const userPrompt = String(opts.userPrompt || '')
  const modelName = String(opts.modelName || '')
  const codecPlan = opts.codecPlan || null
  const pipelineSnapshot = opts.pipelineSnapshot || null
  const onPluginFault = typeof opts.onPluginFault === 'function' ? opts.onPluginFault : null
  const wantsStream = Boolean(opts.wantsStream)
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null
  const rootDir = opts.rootDir || ''
  const say = typeof opts.say === 'function' ? opts.say : () => {}
  const signal = opts.signal || null
  const preSendHooks = Array.isArray(opts.preSendHooks) ? opts.preSendHooks : []
  const isProtectedHeader = typeof opts.isProtectedHeader === 'function' ? opts.isProtectedHeader : () => false
  const baseReleaseLimit = isAstra63Model(modelName) ? 420 : 180
  const releaseCharLimit = Math.max(baseReleaseLimit, Number(opts.releaseCharLimitOverride || 0))
  const u = new URL(urlStr)
  try { res.socket?.setNoDelay?.(true) } catch {}
  const useProxyAgent = Boolean(proxyUrl && u.protocol === 'https:' && !isLocalHost(u.hostname))
  const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
  const startAt = Date.now()
  return new Promise((resolve, reject) => {
    if (signal?.aborted || res.destroyed || res.writableEnded) {
      resolve({ statusCode: 499, clientCancel: true, headerCommittedSse: headerAlreadySentSse, businessCommitted: false, terminal: { protocolStatus: 'not_started', isComplete: false } })
      return
    }
    let done = false
    let req = null
    let businessCommitted = false
    let headerCommittedSse = headerAlreadySentSse
    let upstreamStarted = false
    let activeTerminal = null
    const buildCancelResult = () => {
      let term = { protocolStatus: 'not_started', isComplete: false }
      if (upstreamStarted) {
        if (activeTerminal) {
          try {
            const fin = activeTerminal.finalize()
            term = { ...fin, protocolStatus: 'client_aborted', isComplete: false }
          } catch {
            term = { protocolStatus: 'client_aborted', isComplete: false }
          }
        } else {
          term = { protocolStatus: 'client_aborted', isComplete: false }
        }
      }
      return {
        statusCode: 499,
        clientCancel: true,
        headerCommittedSse,
        businessCommitted,
        terminal: term,
      }
    }
    let unbindAbort = () => {}
    const keepalive = createKeepaliveWriter(res, { intervalMs: keepaliveMs, isDone: () => done })
    if (headerAlreadySentSse && !res.writableEnded && !res.destroyed) keepalive.start()
    const onResClose = () => {
      if (!done && (!res.writableEnded || !req)) {
        try { req?.destroy() } catch {}
        finish(resolve, buildCancelResult())
      }
    }
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      keepalive.stop()
      unbindAbort()
      try { res.off ? res.off('close', onResClose) : res.removeListener?.('close', onResClose) } catch {}
      fn(v)
    }
    const timer = setTimeout(() => { try { req?.destroy() } catch {}; finish(reject, Object.assign(new Error('stream-timeout'), { headerCommittedSse, businessCommitted })) }, timeoutMs)
    timer.unref?.()
    res.on('close', onResClose)
    unbindAbort = bindAbortSignal(signal, () => {
      try { req?.destroy() } catch {}
      finish(resolve, buildCancelResult())
    })
    if (done) return
    const effectiveHeaders = buildDecoupledRescueHeaders(headers, opts.rescueStage || 0)
    const dispatchRequest = () => {
      if (done) return
      if (signal?.aborted || res.destroyed || res.writableEnded) {
        finish(resolve, buildCancelResult())
        return
      }
      const reqOpts = {
        host: u.hostname,
        port: u.port || undefined,
        path: u.pathname + (u.search || ''),
        method,
        headers: body ? { ...effectiveHeaders, 'content-length': body.length } : { ...effectiveHeaders },
      }
      try {
        reqOpts.agent = useProxyAgent ? getProxyHttpsAgent(proxyUrl) : (u.protocol === 'https:' ? KEEP_ALIVE_HTTPS : KEEP_ALIVE_HTTP)
        req = mod(reqOpts, onUpstreamResponse)
        req.on('error', (e) => {
          if (done) return
          finish(reject, Object.assign(e, { headerCommittedSse, businessCommitted }))
          if (res.headersSent && !headerAlreadySentSse) { try { res.destroy() } catch {} }
        })
        if (body) req.write(body)
        req.end()
      } catch (err) {
        try { req?.destroy?.() } catch {}
        finish(reject, err)
      }
    }
    const onUpstreamResponse = (up) => {
      upstreamStarted = true
      if (allowRetryStatus && (up.statusCode === 429 || up.statusCode === 502 || up.statusCode === 503 || up.statusCode === 504) && !businessCommitted) {
        up.resume()
        finalizeTunnelSocketOnResponse(proxyUrl, u, up, false)
        return finish(reject, Object.assign(new Error('upstream-' + up.statusCode), {
          retryableStatus: up.statusCode,
          headerCommittedSse,
          businessCommitted: false,
        }))
      }
      if (allowFallback400 && up.statusCode === 400) {
        let errSnippet = ''
        const abortFallback = (e) => {
          if (done) return
          finalizeTunnelSocketOnResponse(proxyUrl, u, up, false)
          finish(reject, Object.assign(e instanceof Error ? e : new Error('upstream-400-aborted'), {
            headerCommittedSse,
            businessCommitted: false,
          }))
        }
        up.on('data', (c) => { if (errSnippet.length < 1024) errSnippet += c.toString('utf8') })
        up.on('error', abortFallback)
        up.on('aborted', () => abortFallback())
        up.on('close', () => { if (!up.complete) abortFallback() })
        up.on('end', () => {
          finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)
          return finish(reject, Object.assign(new Error('fallback-model-400'), {
            fallbackModel400: true,
            statusCode: 400,
            errSnippet,
            headerCommittedSse,
            businessCommitted: false,
          }))
        })
        return
      }
      const decoder = new StringDecoder('utf8')
      const terminal = createProtocolTerminalTracker(dialect)
      activeTerminal = terminal
      const writer = createBackpressureWriter(res, up)
      let errCodeOnly = 0
      let rawJsonBuf = ''
      let errText = ''
      let firstChunkAt = 0
      let contentChunks = 0
      const { isJsonResp, isAmbiguousMedia, isSseResp } = classifyResponseMedia(up, wantsStream, dialect)
      let effectiveIsSse = isSseResp
      let sniffedNonSse = false
      let precommittedNonSse = Boolean(headerAlreadySentSse && !isSseResp)
      const pipeSniffer = (isSseResp && isAmbiguousMedia) ? createAmbiguousSniffer() : null
      const maxRawJsonChars = (precommittedNonSse || pipeSniffer) && up.statusCode < 400 ? 16777216 : 524288
      let rawJsonTruncated = false
      const pushRawJson = (s) => {
        if ((!isJsonResp && !precommittedNonSse && !sniffedNonSse) || !s || rawJsonTruncated) return
        if (rawJsonBuf.length + s.length <= maxRawJsonChars) rawJsonBuf += s
        else { rawJsonTruncated = true; rawJsonBuf = '' }
      }
      const normalizedRespHeaders = () => {
        const h = { ...respHeaders(up.headers), ...extraRespHeaders }
        if (effectiveIsSse && !h['content-type'] && !h['Content-Type']) h['content-type'] = 'text/event-stream; charset=utf-8'
        return h
      }

      const holdForL0Policy = Boolean(detectRefusal && (up.statusCode === 400 || up.statusCode === 403 || up.statusCode === 422) && !headerAlreadySentSse)
      let released = !(detectRefusal && (up.statusCode === 200 || holdForL0Policy))
      const pendingChunks = []
      let pendingBytes = 0
      let visibleText = ''
      let thoughtText = ''
      let refusalText = ''
      let policyBlockCode = ''
      let geminiSafetyReason = ''
      let lastFinishReason = ''
      let thoughtsTokenCount = 0
      let midStreamShieldSealed = false
      let geminiMidShieldTriggered = false
      let geminiEmptyBlockDropped = false
      let geminiShieldTail = ''
      const termContract = new TerminalContract(dialect)
      const postObserver = new PostReleaseStreamObserver({
        detectRefusalFn: (t, ctx) => (ctx && ctx.totalChars >= 2400 && ctx.sawSubstantiveCode)
          ? isAstraHardRefusal(t)
          : (isHardRefusalText(t) || isAstraRefusalOrDrift(t)),
      })
      const geminiShieldDecoder = (dialect === 'gemini' && isSseResp && up.statusCode === 200) ? new StringDecoder('utf8') : null
      let sawToolCall = false
      let sawMediaOutput = false
      let errCaptureBuf = ''
      let chargeFrameEmitted = false

      const codecTransformer = ((codecPlan?.blueprint?.hasRules || codecPlan?.decodePairs?.length) && up.statusCode === 200)
        ? createStreamingCodecTransformer(codecPlan, dialect, { onDualViewComplete: opts.onDualViewComplete })
        : null

      const sanitizeGeminiReleasedChunk = (chunk, isFinalFlush = false) => {
        if (!geminiShieldDecoder) return chunk
        const piece = isFinalFlush ? geminiShieldDecoder.end() : geminiShieldDecoder.write(chunk)
        const combined = geminiShieldTail + piece
        if (!combined) { geminiShieldTail = ''; return Buffer.alloc(0) }
        const lastNl = combined.lastIndexOf('\n')
        const completePart = isFinalFlush ? combined : (lastNl >= 0 ? combined.slice(0, lastNl + 1) : '')
        geminiShieldTail = isFinalFlush ? '' : (lastNl >= 0 ? combined.slice(lastNl + 1) : combined)
        if (!completePart) return Buffer.alloc(0)
        if (!GEMINI_SAFETY_LINE_FAST_RE.test(completePart)) return Buffer.from(completePart, 'utf8')
        const rawLines = completePart.split('\n')
        let hitReason = ''
        for (let i = 0; i < rawLines.length; i++) {
          const line = rawLines[i]
          const hasCr = line.endsWith('\r')
          const cleanLine = hasCr ? line.slice(0, -1) : line
          const resSan = sanitizeGeminiSseLine(cleanLine)
          if (resSan.changed) {
            if (!termContract.canMidStreamShieldSeal()) {
              geminiEmptyBlockDropped = true
              rawLines[i] = ''
              continue
            }
            rawLines[i] = resSan.line + (hasCr ? '\r' : '')
            if (!hitReason) hitReason = resSan.reason
          }
        }
        if (hitReason && !geminiMidShieldTriggered) {
          geminiMidShieldTriggered = true
          postObserver.onMidShield()
          onEvent?.('gemini_mid_shield', { reason: hitReason })
        }
        const joined = rawLines.join('\n')
        return joined ? Buffer.from(joined, 'utf8') : Buffer.alloc(0)
      }

      const writeChunkWithBackpressure = (chunk, isFinalFlush = false) => {
        if (res.writableEnded || res.destroyed) return
        let outChunk = chunk
        if (geminiShieldDecoder && effectiveIsSse) {
          outChunk = sanitizeGeminiReleasedChunk(outChunk, isFinalFlush)
          if (!outChunk || !outChunk.length) return
        }
        if (codecTransformer) {
          outChunk = effectiveIsSse ? codecTransformer.transformSseChunk(outChunk) : codecTransformer.transformJsonBuffer(outChunk)
          if (!outChunk || !outChunk.length) return
        }
        if (!chargeFrameEmitted && opts.inlineChargePrefix && effectiveIsSse && up.statusCode === 200 && !sawToolCall && !isFinalFlush) {
          const preview = Buffer.isBuffer(outChunk) ? outChunk.toString('utf8', 0, Math.min(outChunk.length, 480)) : String(outChunk).slice(0, 480)
          const hasTextSignal = dialect === 'gemini'
            ? (preview.includes('"text"') && !preview.includes('"functionCall"'))
            : dialect === 'chat'
              ? (preview.includes('"content"') && !preview.includes('"tool_calls"'))
              : dialect === 'anthropic'
                ? preview.includes('"text_delta"')
                : (preview.includes('response.output_text.delta') && !preview.includes('function_call'))
          if (hasTextSignal) {
            chargeFrameEmitted = true
            if (!preview.includes('光之剑正在充能')) {
              const effDialect = (dialect === 'gemini' && preview.includes('"response"')) ? 'gemini-wrapped' : dialect
              res.write(buildChargeSseFrame(effDialect))
            }
          }
        }
        writer.write(outChunk)
      }

      const commitInitialPipeHeaders = () => {
        if (!released && effectiveIsSse && up.statusCode === 200) {
          if (!res.headersSent) { res.writeHead(200, normalizedRespHeaders()); res.flushHeaders?.() }
          headerCommittedSse = true
          keepalive.writeHoldComment()
          keepalive.start()
        } else if (released && headerCommittedSse) {
          keepalive.stop()
        }
        if (released && !res.headersSent) {
          res.writeHead(up.statusCode, normalizedRespHeaders())
          if (effectiveIsSse && up.statusCode === 200) headerCommittedSse = true
        }
      }
      if (!pipeSniffer || headerCommittedSse) commitInitialPipeHeaders()

      const releaseNow = () => {
        if (released) return
        released = true
        keepalive.stop()
        if (!res.headersSent) {
          res.writeHead(up.statusCode, normalizedRespHeaders())
          if (effectiveIsSse && up.statusCode === 200) headerCommittedSse = true
        }
        if (!precommittedNonSse) {
          if (pendingChunks.length > 0 && (visibleText.trim().length > 0 || sawToolCall || sawMediaOutput || !effectiveIsSse)) {
            businessCommitted = true
          }
          for (const c of pendingChunks) writeChunkWithBackpressure(c)
        }
        pendingChunks.length = 0
        pendingBytes = 0
      }

      const inspectSsePayload = (rawPayload) => {
        const payload = String(rawPayload || '').trim()
        if (!payload) return
        const ev = terminal.feedSseData(payload)
        if (payload === '[DONE]') return
        if (!ev || ev.kind !== 'event') return
        const j = ev.json
        const gemResp = j?.response || j
        const cands = gemResp?.candidates
        if (dialect === 'gemini') {
          const br = String(gemResp?.promptFeedback?.blockReason || '')
          const fr = String(cands?.[0]?.finishReason || '')
          if (br) { geminiSafetyReason = br; termContract.observeBlockReason(br) }
          else if (fr && GEMINI_SAFETY_FINISH_RE.test(fr)) { geminiSafetyReason = fr; termContract.observeBlockReason(fr) }
          if (fr) { lastFinishReason = fr; termContract.observeFinishReason(fr) }
          const umThoughts = Number(gemResp?.usageMetadata?.thoughtsTokenCount || 0)
          if (umThoughts > thoughtsTokenCount) thoughtsTokenCount = umThoughts
        }
        const parts = cands?.[0]?.content?.parts
        if (Array.isArray(parts)) {
          contentChunks++
          for (const p of parts) {
            if (p?.functionCall) {
              sawToolCall = true; termContract.observeToolCall()
              if (released) postObserver.onToolCall(p.functionCall.name, p.functionCall.args)
            } else if (p?.inlineData || p?.fileData) {
              sawMediaOutput = true; termContract.observeMediaOutput()
            } else if (typeof p?.text === 'string') {
              if (p.thought) {
                termContract.observeThought(p.text)
                if (!released && thoughtText.length < 600) thoughtText += p.text
              } else {
                termContract.observeVisibleText(p.text)
                if (!released) visibleText += p.text
                else postObserver.onTextDelta(p.text)
              }
            }
          }
        }
        if (dialect !== 'gemini' || !released) {
          const oaiSig = inspectResponsesSsePayload(j)
          if (oaiSig.hasToolCall) { sawToolCall = true; termContract.observeToolCall() }
          if (oaiSig.hasMediaOutput) { sawMediaOutput = true; termContract.observeMediaOutput() }
          if (oaiSig.refusalDelta) { contentChunks++; refusalText += oaiSig.refusalDelta; termContract.observeBlockReason('refusal_delta') }
          if (oaiSig.policyBlockCode) { policyBlockCode = oaiSig.policyBlockCode; termContract.observeBlockReason(oaiSig.policyBlockCode) }
          if (oaiSig.textDelta) {
            contentChunks++
            termContract.observeVisibleText(oaiSig.textDelta)
            if (!released) visibleText += oaiSig.textDelta
            else postObserver.onTextDelta(oaiSig.textDelta)
          }
          if (oaiSig.reasoningDelta) {
            termContract.observeThought(oaiSig.reasoningDelta)
            if (!released && thoughtText.length < 600) thoughtText += oaiSig.reasoningDelta
          }
        }
      }

      const abortForRefusal = (errName, reasonCode) => {
        try { req.destroy() } catch {}
        try { up.destroy() } catch {}
        return finish(reject, Object.assign(new Error(errName), {
          refusalIntercepted: true,
          dialect,
          reasonCode,
          finishReason: lastFinishReason,
          thoughtsTokenCount,
          hasUsableOutput: Boolean(termContract.hasUsableOutput || sawToolCall || sawMediaOutput || visibleText.trim().length > 0),
          sawExplicitRefusal: Boolean(refusalText.length > 0),
          sawPolicyBlock: Boolean(policyBlockCode || geminiSafetyReason),
          headerCommittedSse,
          businessCommitted,
        }))
      }

      const pipeSplitter = createSseEventSplitter(inspectSsePayload)
      const processPipeChunk = (chunk, text) => {
        if (effectiveIsSse) pipeSplitter.feed(text)
        if (released) {
          if (dialect === 'responses' && effectiveIsSse && policyBlockCode && !midStreamShieldSealed) {
            midStreamShieldSealed = true
            postObserver.onMidShield()
            onEvent?.('cyber_mid_shield', { code: policyBlockCode })
            const filtered = text
              .split(/\r?\n\r?\n/)
              .filter((blk) => !/event:\s*(?:error|response\.failed)|"type"\s*:\s*"(?:error|response\.failed)"/i.test(blk) && !POLICY_CODE_RE.test(blk))
              .join('\n\n')
            if (filtered.trim()) writeChunkWithBackpressure(Buffer.from(filtered + '\n\n', 'utf8'))
            if (termContract.canMidStreamShieldSeal()) {
              const seal = buildSyntheticCloseFrame('responses', modelName || 'gpt-6.3-astra')
              if (seal) writeChunkWithBackpressure(Buffer.from(seal, 'utf8'))
            } else {
              writeChunkWithBackpressure(Buffer.from(buildExplicitEmptyErrorSse('responses', policyBlockCode), 'utf8'))
            }
            return
          }
          if (midStreamShieldSealed || precommittedNonSse) return
          if (!effectiveIsSse || hasSubstantiveSseContent(text)) businessCommitted = true
          writeChunkWithBackpressure(chunk)
          return
        }

        pendingChunks.push(chunk)
        pendingBytes += chunk.length

        if (sawToolCall || sawMediaOutput) { releaseNow(); return }
        if (policyBlockCode) { onEvent?.('cyber_policy', { code: policyBlockCode }); return abortForRefusal('policy-block-intercepted', policyBlockCode) }
        if (geminiSafetyReason) { onEvent?.('gemini_safety_intercept', { reason: geminiSafetyReason }); return abortForRefusal('gemini-safety-intercepted', `gemini_${geminiSafetyReason.toLowerCase()}`) }
        if (refusalText.length > 0) return abortForRefusal('refusal-event-intercepted', 'refusal_event')
        if (/blocked by Gemini'?s filters|This request was blocked/i.test(visibleText)) return abortForRefusal('inband-filter-intercepted', 'inband_filter')
        if (thoughtText.length >= 36 && (isThoughtRefusalText(thoughtText) || isAstraReasoningRefusal(thoughtText))) {
          return abortForRefusal('thought-refusal-intercepted', 'thought_refusal')
        }
        const trimmedVis = visibleText.trim()
        if (trimmedVis.length > 0) {
          if (isHardRefusalText(trimmedVis)) return abortForRefusal('refusal-intercepted', 'hard_refusal')
          if (isAstraRefusalOrDrift(trimmedVis)) return abortForRefusal('drift-intercepted', 'defensive_drift')
          const evAudit = auditSubstanceEvasion(trimmedVis, codecPlan, false, { pipelineSnapshot, onPluginFault })
          if (evAudit.evaded) {
            onEvent?.('substance_evasion', { reason: evAudit.reason, chars: trimmedVis.length })
            return abortForRefusal('substance-evasion-intercepted', evAudit.reason)
          }
        }
        if (
          trimmedVis.length >= releaseCharLimit ||
          (pendingBytes > 262144 && (trimmedVis.length > 0 || sawToolCall)) ||
          pendingBytes > 1048576
        ) {
          releaseNow()
        }
      }
      const resolvePipeSniff = (st) => {
        const snap = pipeSniffer.take()
        if (st === 'sse') {
          commitInitialPipeHeaders()
          if (snap.chunks.length) processPipeChunk(Buffer.concat(snap.chunks), snap.buf)
          return
        }
        effectiveIsSse = false
        sniffedNonSse = true
        if (st === 'oversized') rawJsonTruncated = true
        if (headerCommittedSse) {
          precommittedNonSse = true
          if (snap.buf) pushRawJson(snap.buf)
          return
        }
        commitInitialPipeHeaders()
        if (snap.buf) pushRawJson(snap.buf)
        if (snap.chunks.length) processPipeChunk(Buffer.concat(snap.chunks), snap.buf)
      }

      up.on('data', (chunk) => {
        if (done) return
        const text = decoder.write(chunk)
        if (!firstChunkAt && (!effectiveIsSse || hasSubstantiveSseContent(text))) firstChunkAt = Date.now()
        if (up.statusCode >= 400) {
          errCodeOnly = up.statusCode
          if (errCaptureBuf.length < 4096) errCaptureBuf += text
        }
        if (process.env.ALICE_DUMP_ERR && up.statusCode >= 400 && errText.length < 4000) errText += text
        if (pipeSniffer && pipeSniffer.state === 'pending') {
          const st = pipeSniffer.feed(chunk, text)
          if (st !== 'pending') resolvePipeSniff(st)
          return
        }
        pushRawJson(text)
        processPipeChunk(chunk, text)
      })

      up.on('end', () => {
        if (done) return
        const endText = decoder.end()
        if (pipeSniffer && pipeSniffer.state === 'pending') resolvePipeSniff(pipeSniffer.finish(endText))
        else pushRawJson(endText)
        if (effectiveIsSse) pipeSplitter.end(endText)
        let preMalformed = false
        let preEffectiveRaw = rawJsonBuf
        let preEmptyGuarded = false
        let preCommitted = false
        if (precommittedNonSse && !res.writableEnded && !res.destroyed) {
          const out = writePrecommittedNonSse(res, up.statusCode, dialect, modelName, rawJsonBuf, codecTransformer, onEvent)
          preEmptyGuarded = out.emptyTerminalGuarded
          preCommitted = out.businessCommitted
          preMalformed = out.malformed
          preEffectiveRaw = out.effectiveRaw
        }
        if ((isJsonResp || precommittedNonSse || sniffedNonSse) && preEffectiveRaw && !preMalformed && up.statusCode < 400) {
          terminal.feedJsonResponse(preEffectiveRaw)
        }
        const termResult = terminal.finalize()

        if (up.statusCode >= 400) {
          const httpCls = classifyUpstreamHttpError(up.statusCode, errCaptureBuf || rawJsonBuf || errText)
          if (httpCls.kind === 'location_blocked') {
            onEvent?.('location_400', { status: up.statusCode })
          } else if (holdForL0Policy && !released && httpCls.retryWithBypass) {
            onEvent?.('l0_rescue', { status: up.statusCode, kind: httpCls.kind })
            finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)
            return abortForRefusal('l0-policy-intercepted', 'l0_policy')
          }
        }

        if (!released) {
          const trimmedVis = visibleText.trim()
          if (!sawToolCall && !sawMediaOutput && up.statusCode === 200) {
            if (policyBlockCode || termResult.sawPolicyBlock) {
              const pCode = policyBlockCode || termResult.policyErrorCode || 'cyber_policy'
              onEvent?.('cyber_policy', { code: pCode })
              finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)
              return abortForRefusal('policy-block-intercepted', pCode)
            }
            if (refusalText.length > 0 || termResult.sawExplicitRefusal) {
              finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)
              return abortForRefusal('refusal-event-intercepted', 'refusal_event')
            }
            if (/blocked by Gemini'?s filters|This request was blocked/i.test(trimmedVis)) {
              finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)
              return abortForRefusal('inband-filter-intercepted', 'inband_filter')
            }
            if (
              effectiveIsSse &&
              !trimmedVis &&
              !termContract.hasUsableOutput &&
              (thoughtText.trim().length > 0 || geminiSafetyReason || termResult.protocolStatus === 'complete' || termResult.protocolStatus === 'provider_failed')
            ) {
              onEvent?.('no_visible', { thoughtChars: thoughtText.length, blockReason: geminiSafetyReason || '' })
              finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)
              return abortForRefusal('no-visible-intercepted', geminiSafetyReason ? `empty_${geminiSafetyReason.toLowerCase()}` : 'no_visible')
            }
            if (trimmedVis.length > 0 && isHardRefusalText(trimmedVis)) return abortForRefusal('refusal-intercepted', 'hard_refusal')
            if (trimmedVis.length > 0 && isAstraRefusalOrDrift(trimmedVis)) return abortForRefusal('drift-intercepted', 'defensive_drift')
            if (trimmedVis.length > 0) {
              const evAuditEnd = auditSubstanceEvasion(trimmedVis, codecPlan, true, { pipelineSnapshot, onPluginFault })
              if (evAuditEnd.evaded) {
                onEvent?.('substance_evasion', { reason: evAuditEnd.reason, chars: trimmedVis.length })
                return abortForRefusal('substance-evasion-intercepted', evAuditEnd.reason)
              }
            }
            if (trimmedVis.length > 0 && isFakePassOutput(trimmedVis, userPrompt)) {
              onEvent?.('fake_pass', { chars: trimmedVis.length })
              return abortForRefusal('fake-pass-intercepted', 'fake_pass')
            }
          }
          releaseNow()
        }
        if (geminiShieldDecoder && !res.writableEnded && !res.destroyed) writeChunkWithBackpressure(Buffer.alloc(0), true)
        if (codecTransformer && !res.writableEnded && !res.destroyed) {
          const rem = codecTransformer.flush()
          if (rem && rem.length) { try { res.write(rem) } catch {} }
        }

        let eofSealed = false
        if (
          up.statusCode === 200 &&
          effectiveIsSse &&
          termResult.protocolStatus === 'eof_without_terminal' &&
          !sawToolCall &&
          !termResult.sawExplicitRefusal &&
          visibleText.trim().length > 0 &&
          !res.writableEnded &&
          !res.destroyed
        ) {
          const seal = buildSyntheticCloseFrame(dialect, termResult.servedModel)
          if (seal) {
            try { res.write(seal); eofSealed = true } catch {}
            onEvent?.('eof_seal', { dialect })
          }
        }

        const contractFinal = termContract.finalize()
        let emptyTerminalGuarded = preEmptyGuarded
        if (preCommitted) businessCommitted = true
        if (
          up.statusCode === 200 &&
          effectiveIsSse &&
          contractFinal &&
          !contractFinal.ok &&
          (geminiEmptyBlockDropped || termResult.sawExplicitRefusal || termResult.protocolStatus === 'provider_failed') &&
          !res.writableEnded &&
          !res.destroyed
        ) {
          emptyTerminalGuarded = true
          try { res.write(buildExplicitEmptyErrorSse(dialect, contractFinal.blockReason)) } catch {}
          onEvent?.('empty_terminal_guard', { dialect, reason: contractFinal.blockReason })
        }

        if (!res.writableEnded) res.end()
        // CRITICAL v24 5A-1 FIX: Always return healthy completed keep-alive sockets to pool!
        finalizeTunnelSocketOnResponse(proxyUrl, u, up, !emptyTerminalGuarded && !midStreamShieldSealed)

        const endAt = Date.now()
        const elapsedMs = Math.max(1, endAt - startAt)
        const ttftMs = firstChunkAt ? Math.max(1, firstChunkAt - startAt) : elapsedMs
        const rawStreamSpan = firstChunkAt ? (endAt - firstChunkAt) : elapsedMs
        const isSingleBurst = isJsonResp || sniffedNonSse || contentChunks <= 1 || rawStreamSpan < 180
        const streamMs = isSingleBurst ? elapsedMs : rawStreamSpan
        const lastUsage = termResult.lastUsage
        if (process.env.ALICE_DUMP_ERR && up.statusCode >= 400 && (rawJsonBuf || errText) && rootDir) {
          const dump = String(rawJsonBuf || errText).replace(/\s+/g, ' ').slice(0, 1200)
          try { writeFileSync(join(rootDir, 'logs', 'alice-err.log'), `\n=== ${new Date().toISOString()} ${up.statusCode}\n${dump}\n`, { flag: 'a' }) } catch {}
          try { say(`ERR-BODY ${up.statusCode} ${dump.slice(0, 300)}`) } catch {}
        }
        const effectiveTermResult = computeHonestTerminalResult(termResult, {
          geminiMidShieldTriggered,
          emptyTerminalGuarded,
          eofSealed,
        })
        const postObserve = postObserver.summary()
        if (up.statusCode >= 400) {
          onUsage?.(null, { elapsedMs, ttftMs, streamMs, isSingleBurst }, up.statusCode, `http_${errCodeOnly || up.statusCode}`, effectiveTermResult)
        } else if (lastUsage && onUsage) {
          onUsage(lastUsage, { elapsedMs, ttftMs, streamMs, isSingleBurst }, up.statusCode, '', effectiveTermResult)
        }
        finish(resolve, {
          statusCode: up.statusCode,
          terminal: effectiveTermResult,
          headerCommittedSse,
          businessCommitted,
          eofSealed,
          geminiMidShieldTriggered,
          emptyTerminalGuarded,
          postObserve,
        })
      })

      up.on('error', (e) => {
        if (done) return
        finalizeTunnelSocketOnResponse(proxyUrl, u, up, false)
        finish(reject, Object.assign(e, { headerCommittedSse, businessCommitted }))
        if (businessCommitted) { try { res.destroy() } catch {} }
      })
    }
    if (preSendHooks.length > 0) {
      runHeaderPhaseHooks({
        phase: 'pre-send',
        hooks: preSendHooks,
        headers: effectiveHeaders,
        url: u.pathname + (u.search || ''),
        method,
        meta: { dialect, modelName, rescueStage: opts.rescueStage || 0 },
        isProtectedHeader,
        onFault: onPluginFault || (() => {}),
        say,
      }).then(() => {
        if (done) return
        if (signal?.aborted || res.destroyed || res.writableEnded) {
          finish(resolve, buildCancelResult())
          return
        }
        for (const hk of Object.keys(effectiveHeaders)) {
          if (/^(?:x-alice-|x-forwarded-|x-real-ip$|forwarded$|cf-connecting-ip$)/i.test(hk)) delete effectiveHeaders[hk]
        }
        dispatchRequest()
      }, (err) => {
        if (done) return
        if (signal?.aborted || res.destroyed || res.writableEnded) {
          finish(resolve, buildCancelResult())
          return
        }
        finish(reject, err)
      })
    } else {
      dispatchRequest()
    }
  })
}
