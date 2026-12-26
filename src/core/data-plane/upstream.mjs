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
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTunnelPool } from '../../proxy-tunnel-pool.mjs'
import { createProtocolTerminalTracker } from '../../protocol/terminal-state.mjs'
import { buildSyntheticCloseFrame, classifyUpstreamHttpError, isFakePassOutput } from '../../protocol/six-state.mjs'
import { clampSseTail } from '../../transport/body-limits.mjs'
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
      const ct = String(up.headers['content-type'] || '').toLowerCase()
      const isSse = ct.includes('text/event-stream') || (!ct && statusCode === 200)
      if (!isSse || statusCode !== 200) {
        if (statusCode >= 400 && onUsage) {
          const elapsedMs = Math.max(1, Date.now() - startAt)
          onUsage(null, { elapsedMs, ttftMs: elapsedMs, streamMs: elapsedMs, isSingleBurst: true }, statusCode, `http_${statusCode}`, null)
        }
        if (!res.headersSent) res.writeHead(statusCode, respHeaders(up.headers))
        pipeline(up, res).then(
          () => {
            finalizeTunnelSocketOnResponse(proxyUrl, u, up, true)
            finish(resolve, { statusCode, midShielded: false, postObserve: null, headerCommittedSse, businessCommitted: true })
          },
          (err) => {
            finalizeTunnelSocketOnResponse(proxyUrl, u, up, false)
            finish(reject, err)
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
      let sseTail = ''
      let released = !detectRefusal
      const pendingChunks = []
      let pendingBytes = 0
      let visibleText = ''
      let sawToolOrMedia = false

      if (!released) {
        if (!res.headersSent) { res.writeHead(200, normHeaders()); res.flushHeaders?.() }
        headerCommittedSse = true
        keepalive.writeHoldComment()
        keepalive.start()
      } else if (!res.headersSent) {
        res.writeHead(200, normHeaders())
        headerCommittedSse = true
      }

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

      up.on('data', (chunk) => {
        if (settled || midShielded) return
        const s = dec.write(chunk)
        if (!firstChunkAt && hasSubstantiveSseContent(s)) firstChunkAt = Date.now()
        const hasPolicyErr = (POLICY_CODE_RE.test(s) || /flagged for possible cybersecurity risk/i.test(s)) &&
          /event:\s*(?:error|response\.failed)|"type"\s*:\s*"(?:error|response\.failed)"/i.test(s)

        if (s.includes('output_text.delta') || s.includes('function_call') || s.includes('tool_call') || s.includes('image_generation_call') || s.includes('response.completed') || s.includes('response.failed') || s.includes('"usage"')) {
          const lines = (sseTail + s).split('\n')
          sseTail = clampSseTail(lines.pop() || '')
          for (const ln of lines) {
            if (!ln.startsWith('data:')) continue
            const rawData = ln.slice(5).trim()
            if (rawData) largeTerminal.feedSseData(rawData)
            try {
              const j = JSON.parse(rawData)
              const sig = inspectResponsesSsePayload(j)
              if (sig.hasToolCall || sig.hasMediaOutput) sawToolOrMedia = true
              if (sig.textDelta) {
                if (!released) visibleText += sig.textDelta
                else observer.onTextDelta(sig.textDelta)
              }
            } catch {}
          }
        }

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
      })
      up.on('end', () => {
        if (settled) return
        const flushedTail = sseTail + dec.end()
        if (flushedTail) {
          for (const ln of flushedTail.split('\n')) {
            if (!ln.startsWith('data:')) continue
            const rawData = ln.slice(5).trim()
            if (rawData) largeTerminal.feedSseData(rawData)
          }
        }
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
  const baseReleaseLimit = isAstra63Model(modelName) ? 420 : 180
  const releaseCharLimit = Math.max(baseReleaseLimit, Number(opts.releaseCharLimitOverride || 0))
  const u = new URL(urlStr)
  try { res.socket?.setNoDelay?.(true) } catch {}
  const useProxyAgent = Boolean(proxyUrl && u.protocol === 'https:' && !isLocalHost(u.hostname))
  const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
  const startAt = Date.now()
  return new Promise((resolve, reject) => {
    let done = false
    let unbindAbort = () => {}
    const keepalive = createKeepaliveWriter(res, { intervalMs: keepaliveMs, isDone: () => done })
    if (headerAlreadySentSse && !res.writableEnded && !res.destroyed) keepalive.start()
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      keepalive.stop()
      unbindAbort()
      fn(v)
    }
    const timer = setTimeout(() => { try { req.destroy() } catch {}; finish(reject, new Error('stream-timeout')) }, timeoutMs)
    timer.unref?.()
    const effectiveHeaders = buildDecoupledRescueHeaders(headers, opts.rescueStage || 0)
    const reqOpts = {
      host: u.hostname,
      port: u.port || undefined,
      path: u.pathname + (u.search || ''),
      method,
      headers: body ? { ...effectiveHeaders, 'content-length': body.length } : { ...effectiveHeaders },
    }
    reqOpts.agent = useProxyAgent ? getProxyHttpsAgent(proxyUrl) : (u.protocol === 'https:' ? KEEP_ALIVE_HTTPS : KEEP_ALIVE_HTTP)

    const req = mod(reqOpts, (up) => {
      let businessCommitted = false
      let headerCommittedSse = headerAlreadySentSse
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
        up.on('data', (c) => { if (errSnippet.length < 1024) errSnippet += c.toString('utf8') })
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
      const writer = createBackpressureWriter(res, up)
      let tail = ''
      let errCodeOnly = 0
      let rawJsonBuf = ''
      let errText = ''
      let firstChunkAt = 0
      let contentChunks = 0
      const ct = String(up.headers['content-type'] || '')
      const isJsonResp = /application\/json/i.test(ct)
      const isSseResp = /text\/event-stream/i.test(ct) || (!isJsonResp && up.statusCode === 200 && (wantsStream || dialect === 'responses'))
      const normalizedRespHeaders = () => {
        const h = { ...respHeaders(up.headers), ...extraRespHeaders }
        if (isSseResp && !h['content-type'] && !h['Content-Type']) h['content-type'] = 'text/event-stream; charset=utf-8'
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
        if (geminiShieldDecoder) {
          outChunk = sanitizeGeminiReleasedChunk(outChunk, isFinalFlush)
          if (!outChunk || !outChunk.length) return
        }
        if (codecTransformer) {
          outChunk = isSseResp ? codecTransformer.transformSseChunk(outChunk) : codecTransformer.transformJsonBuffer(outChunk)
          if (!outChunk || !outChunk.length) return
        }
        if (!chargeFrameEmitted && opts.inlineChargePrefix && isSseResp && up.statusCode === 200 && !sawToolCall && !isFinalFlush) {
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

      if (!released && isSseResp && up.statusCode === 200) {
        if (!res.headersSent) { res.writeHead(200, normalizedRespHeaders()); res.flushHeaders?.() }
        headerCommittedSse = true
        keepalive.writeHoldComment()
        keepalive.start()
      } else if (released && headerCommittedSse) {
        keepalive.stop()
      }

      const releaseNow = () => {
        if (released) return
        released = true
        keepalive.stop()
        if (!res.headersSent) res.writeHead(up.statusCode, normalizedRespHeaders())
        if (pendingChunks.length > 0 && (visibleText.trim().length > 0 || sawToolCall || sawMediaOutput || !isSseResp)) {
          businessCommitted = true
        }
        for (const c of pendingChunks) writeChunkWithBackpressure(c)
        pendingChunks.length = 0
        pendingBytes = 0
      }

      if (released && !res.headersSent) res.writeHead(up.statusCode, normalizedRespHeaders())

      const inspectLine = (line) => {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) return
        const payload = trimmed.slice(5).trim()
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
          if (fr) termContract.observeFinishReason(fr)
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
          reasonCode,
          headerCommittedSse,
          businessCommitted,
        }))
      }

      up.on('data', (chunk) => {
        if (done) return
        const text = decoder.write(chunk)
        if (!firstChunkAt && (!isSseResp || hasSubstantiveSseContent(text))) firstChunkAt = Date.now()
        if (up.statusCode >= 400) {
          errCodeOnly = up.statusCode
          if (errCaptureBuf.length < 4096) errCaptureBuf += text
        }
        if (process.env.ALICE_DUMP_ERR && up.statusCode >= 400 && errText.length < 4000) errText += text
        if (isJsonResp && rawJsonBuf.length < 524288) rawJsonBuf += text
        const lines = (tail + text).split('\n')
        tail = clampSseTail(lines.pop() || '')
        for (const line of lines) inspectLine(line)

        if (released) {
          if (dialect === 'responses' && isSseResp && policyBlockCode && !midStreamShieldSealed) {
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
          if (midStreamShieldSealed) return
          if (!isSseResp || hasSubstantiveSseContent(text)) businessCommitted = true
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
      })

      up.on('end', () => {
        if (done) return
        const flushed = tail + decoder.end()
        if (flushed) { for (const line of flushed.split('\n')) inspectLine(line) }
        if (isJsonResp && rawJsonBuf) terminal.feedJsonResponse(rawJsonBuf)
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
              isSseResp &&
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
          isSseResp &&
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
        let emptyTerminalGuarded = false
        if (
          up.statusCode === 200 &&
          isSseResp &&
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
        const isSingleBurst = isJsonResp || contentChunks <= 1 || rawStreamSpan < 180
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
    })
    unbindAbort = bindAbortSignal(signal, () => {
      try { req.destroy() } catch {}
      finish(resolve, { statusCode: 499, clientCancel: true, terminal: { protocolStatus: 'not_started', isComplete: false } })
    })
    res.on('close', () => {
      if (!done && !res.writableEnded) {
        try { req.destroy() } catch {}
        finish(resolve, { statusCode: 499, clientCancel: true, terminal: { protocolStatus: 'not_started', isComplete: false } })
      }
    })
    req.on('error', (e) => {
      if (done) return
      finish(reject, e)
      if (res.headersSent && !headerAlreadySentSse) { try { res.destroy() } catch {} }
    })
    if (body) req.write(body)
    req.end()
  })
}
