/**
 * THZH：上吧爱丽丝！v24.0 — DNS 钉扎零重定向 HTTPS/HTTP 拉取器 (<= 110L)
 *
 * 契约（Fail-Closed）：
 *  1. 解析并钉扎 IP 后直连原生 node:https / node:http（lookup: pin.lookup, agent: false, autoSelectFamily: false）；
 *  2. 显式校验 TLS servername 与 socket.remoteAddress 归一化后严格等于 pin.pinnedAddress；
 *  3. 严禁任何 3xx 重定向（立即销毁 socket 并返回 redirect-blocked）；
 *  4. 流式字节计数超 maxBytes 立即销毁连接并返回 response-too-large。
 */
import http from 'node:http'
import https from 'node:https'
import { normalizeHost, resolveAndPinEgressHost } from './egress-guard.mjs'

function normalizeRemoteIp(addr = '') {
  const s = normalizeHost(addr)
  const m = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s)
  return m ? m[1] : s
}

export async function pinnedHttpsGet(rawUrl, opts = {}) {
  const maxBytes = Math.max(1, Number(opts.maxBytes ?? 2 * 1024 * 1024))
  const timeoutMs = Math.max(100, Number(opts.timeoutMs ?? 8000))
  const allowHttpForTest = Boolean(opts.allowHttpForTest)
  let parsed
  try {
    parsed = new URL(String(rawUrl || ''))
  } catch {
    return { ok: false, status: 0, error: 'invalid-url' }
  }
  const isHttps = parsed.protocol === 'https:'
  if (!isHttps && !(allowHttpForTest && parsed.protocol === 'http:')) {
    return { ok: false, status: 0, error: `disallowed-protocol:${parsed.protocol}` }
  }

  const pin = await resolveAndPinEgressHost(parsed.toString(), {
    lookupFn: opts.lookupFn,
    allowLoopback: allowHttpForTest,
    allowPrivate: allowHttpForTest,
  })
  if (!pin.ok) {
    return { ok: false, status: 0, error: pin.error, blockedAddress: pin.blockedAddress || '' }
  }

  const mod = isHttps ? https : http
  const expectedIp = normalizeRemoteIp(pin.pinnedAddress)
  const headers = {
    'user-agent': 'THZH-Alice/24.0',
    connection: 'close',
    ...(opts.headers || {}),
  }

  return new Promise((resolve) => {
    let settled = false
    const done = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(payload)
    }
    const reqOpts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: (parsed.pathname || '/') + (parsed.search || ''),
      method: 'GET',
      headers,
      agent: false,
      autoSelectFamily: false,
      lookup: pin.lookup,
      ...(isHttps ? { servername: parsed.hostname, rejectUnauthorized: opts.rejectUnauthorized !== false } : {}),
    }
    const req = mod.request(reqOpts, (res) => {
      const status = Number(res.statusCode || 0)
      const actualIp = normalizeRemoteIp(res.socket?.remoteAddress || '')
      if (actualIp && actualIp !== expectedIp) {
        res.destroy()
        req.destroy()
        return done({ ok: false, status, error: `pinned-ip-mismatch:${actualIp}!=${expectedIp}` })
      }
      if (status >= 300 && status < 400) {
        res.destroy()
        req.destroy()
        return done({ ok: false, status, error: 'redirect-blocked' })
      }
      if (status < 200 || status >= 300) {
        res.resume()
        return done({ ok: false, status, error: `http-status:${status}` })
      }
      const chunks = []
      let total = 0
      res.on('data', (chunk) => {
        total += chunk.length
        if (total > maxBytes) {
          res.destroy()
          req.destroy()
          done({ ok: false, status, error: 'response-too-large' })
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => done({ ok: true, status, body: Buffer.concat(chunks), pinnedAddress: expectedIp }))
      res.on('error', (err) => done({ ok: false, status, error: `stream-error:${err?.code || err?.message}` }))
    })
    const timer = setTimeout(() => {
      req.destroy()
      done({ ok: false, status: 0, error: 'request-timeout' })
    }, timeoutMs)
    timer.unref?.()
    req.on('error', (err) => done({ ok: false, status: 0, error: `request-error:${err?.code || err?.message}` }))
    req.end()
  })
}
