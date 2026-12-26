/**
 * THZH-Alice Watching v2.0 — Loopback-Only Protocol v2 IPC Client (`ipc-client.mjs`)
 *
 * Strictly enforces P0-01, P0-02 & P0-07:
 *  - Connects ONLY to `127.0.0.1:<port>` (rejects any non-loopback host).
 *  - Supports Protocol v2 request signature headers (Ed25519 signing when desktop admin keypair is configured)
 *    with canonical signing string matching PROTOCOL_V2.md §3.
 *  - Tracks every active HTTP request so `abortAll()` immediately destroys sockets on Cordis `stop()` (zero leaks).
 *  - Sanitizes device/machine outputs and NEVER logs private keys, signatures, QR URIs, nonces, or request bodies.
 */
import { createHash, randomBytes, sign as cryptoSign } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const MAX_RESPONSE_BYTES = 1024 * 1024 // 1 MiB cap

/**
 * Read-only loopback local-admin token reader (<ALICE_WATCHING_HOME || ~/.alice-watching>/admin.token).
 * Rejects symlinks; NEVER logs token material.
 */
export function readLocalAdminAuth({ dataDir = '', env = process.env } = {}) {
  try {
    const baseDir = String(dataDir || env?.ALICE_WATCHING_HOME || '').trim() || join(homedir(), '.alice-watching')
    const tokPath = join(baseDir, 'admin.token')
    if (!existsSync(tokPath)) return null
    const st = lstatSync(tokPath)
    if (st.isSymbolicLink() || !st.isFile()) return null
    const tok = readFileSync(tokPath, 'utf8').trim()
    if (!tok || tok.length > 512) return null
    return { ipcHeaderName: 'X-AW-Local-Admin', ipcHeaderValue: tok }
  } catch {
    return null
  }
}

export function assertLoopbackHost(host = '127.0.0.1') {
  const clean = String(host || '127.0.0.1').trim()
  if (clean !== '127.0.0.1' && clean !== '::1') {
    throw new Error(`non_loopback_forbidden: ${clean}`)
  }
  return clean
}

export function buildCanonicalPathAndQuery(rawPath = '/') {
  const str = String(rawPath || '/')
  const qIdx = str.indexOf('?')
  if (qIdx < 0) return str || '/'
  const pathname = str.slice(0, qIdx) || '/'
  const search = str.slice(qIdx + 1)
  if (!search) return pathname
  const params = new URLSearchParams(search)
  const pairs = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  if (pairs.length === 0) return pathname
  const canonicalQuery = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  return `${pathname}?${canonicalQuery}`
}

export function computeBodySha256(bodyBuf) {
  if (!bodyBuf || bodyBuf.length === 0) return EMPTY_BODY_SHA256
  return createHash('sha256').update(bodyBuf).digest('hex')
}

export function buildCanonicalSigningString({ method, pathAndQuery, timestampSec, nonce, bodySha256 }) {
  return [
    'alicewatch-req-v2',
    String(method || 'GET').toUpperCase(),
    buildCanonicalPathAndQuery(pathAndQuery),
    String(timestampSec),
    String(nonce),
    String(bodySha256 || EMPTY_BODY_SHA256),
  ].join('\n')
}

export function signRequestHeaders({ method, pathAndQuery, bodyBuf, deviceId, privateKey, nowSec }) {
  if (!deviceId || !privateKey) return {}
  const ts = Number.isInteger(nowSec) ? nowSec : Math.floor(Date.now() / 1000)
  const nonce = randomBytes(16).toString('base64url')
  const bodySha256 = computeBodySha256(bodyBuf)
  const msg = buildCanonicalSigningString({
    method,
    pathAndQuery,
    timestampSec: ts,
    nonce,
    bodySha256,
  })
  const sig = cryptoSign(null, Buffer.from(msg, 'utf8'), privateKey).toString('base64url')
  return {
    'X-AW-Device-Id': String(deviceId),
    'X-AW-Timestamp': String(ts),
    'X-AW-Nonce': nonce,
    'X-AW-Body-SHA256': bodySha256,
    'X-AW-Signature': sig,
  }
}

export function sanitizeDeviceList(rawDevices) {
  const list = Array.isArray(rawDevices) ? rawDevices : []
  return list.map((d) => ({
    deviceId: String(d?.deviceId || ''),
    deviceName: String(d?.deviceName || ''),
    platform: String(d?.platform || 'unknown'),
    keyAlg: String(d?.keyAlg || ''),
    pairedAtMs: Number(d?.pairedAtMs || 0),
    lastSeenAtMs: Number(d?.lastSeenAtMs || 0),
    revokedAtMs: d?.revokedAtMs === null || d?.revokedAtMs === undefined ? null : Number(d.revokedAtMs),
    acl: d?.acl && typeof d.acl === 'object'
      ? {
          agents: Array.isArray(d.acl.agents) ? d.acl.agents.map(String) : [],
          allowWrite: Boolean(d.acl.allowWrite),
          allowApprove: Boolean(d.acl.allowApprove),
          allowDeviceAdmin: Boolean(d.acl.allowDeviceAdmin),
        }
      : null,
  }))
}

export function createWatchingIpcClient({
  host = '127.0.0.1',
  port = 47821,
  timeoutMs = 3000,
  getAuth = null,
  watchingDataDir = '',
  requestImpl = httpRequest,
} = {}) {
  const safeHost = assertLoopbackHost(host)
  const targetPort = Number(port) || 47821
  const inflight = new Set()
  let closed = false

  const resolveAuth = () => {
    const explicit = typeof getAuth === 'function' ? getAuth() : null
    if (explicit) return explicit
    return readLocalAdminAuth({ dataDir: watchingDataDir })
  }

  const send = (method, pathAndQuery, bodyObj = undefined, extraHeaders = {}) => {
    if (closed) {
      return Promise.resolve({ ok: false, status: 0, error: 'ipc_client_closed', data: null })
    }
    return new Promise((resolve) => {
      const m = String(method || 'GET').toUpperCase()
      const hasBody = bodyObj !== undefined && bodyObj !== null
      const bodyBuf = hasBody ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0)

      const auth = resolveAuth()
      const signedHeaders = auth?.deviceId && auth?.privateKey
        ? signRequestHeaders({
            method: m,
            pathAndQuery,
            bodyBuf,
            deviceId: auth.deviceId,
            privateKey: auth.privateKey,
          })
        : {}

      const adminHeaders = {}
      if (auth?.ipcHeaderName && auth?.ipcHeaderValue) {
        adminHeaders[auth.ipcHeaderName] = auth.ipcHeaderValue
      } else if (auth?.localAdminToken) {
        adminHeaders['X-AW-Local-Admin'] = auth.localAdminToken
      }

      const headers = {
        accept: 'application/json',
        host: `${safeHost}:${targetPort}`,
        ...(hasBody ? { 'content-type': 'application/json', 'content-length': String(bodyBuf.byteLength) } : {}),
        ...signedHeaders,
        ...adminHeaders,
        ...extraHeaders,
      }

      let settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        inflight.delete(cancelReq)
        resolve(result)
      }

      let req = null
      const cancelReq = () => {
        try { req?.destroy() } catch {}
        finish({ ok: false, status: 0, error: 'aborted', data: null })
      }
      inflight.add(cancelReq)

      const timer = setTimeout(() => {
        try { req?.destroy() } catch {}
        finish({ ok: false, status: 0, error: 'timeout', data: null })
      }, Math.max(200, Number(timeoutMs) || 3000))
      timer.unref?.()

      try {
        req = requestImpl(
          {
            hostname: safeHost,
            port: targetPort,
            path: pathAndQuery,
            method: m,
            headers,
          },
          (res) => {
            const chunks = []
            let total = 0
            res.on('data', (chunk) => {
              total += chunk.length
              if (total > MAX_RESPONSE_BYTES) {
                try { req.destroy() } catch {}
                finish({ ok: false, status: res.statusCode || 0, error: 'response_too_large', data: null })
                return
              }
              chunks.push(chunk)
            })
            res.on('end', () => {
              const raw = Buffer.concat(chunks).toString('utf8')
              let parsed = null
              try { parsed = raw ? JSON.parse(raw) : null } catch {}
              const status = Number(res.statusCode || 0)
              const serverTimeMs = Number(res.headers?.['x-aw-server-time-ms'] || 0)
              finish({
                ok: status >= 200 && status < 300,
                status,
                serverTimeMs,
                data: parsed,
                error: status >= 200 && status < 300 ? '' : (parsed?.code || `http_${status}`),
              })
            })
            res.on('error', () => {
              finish({ ok: false, status: 0, error: 'response_error', data: null })
            })
          },
        )
        req.on('error', (err) => {
          finish({ ok: false, status: 0, error: err?.code || 'connect_error', data: null })
        })
        if (hasBody) req.write(bodyBuf)
        req.end()
      } catch {
        finish({ ok: false, status: 0, error: 'request_throw', data: null })
      }
    })
  }

  return {
    getPort: () => targetPort,
    getInflightCount: () => inflight.size,

    async probeHealth() {
      const r = await send('GET', '/v2/health')
      if (!r.ok || r.data?.protocol !== 'v2' || r.data?.ok !== true) {
        return { ok: false, protocol: r.data?.protocol || '', status: r.status, error: r.error || 'unhealthy' }
      }
      return { ok: true, protocol: 'v2', status: r.status, serverTimeMs: r.serverTimeMs || 0 }
    },

    async getMachineInfo() {
      return send('GET', '/v2/machine')
    },

    async getHome() {
      return send('GET', '/v2/home')
    },

    async getDevices() {
      const r = await send('GET', '/v2/devices')
      if (!r.ok) return r
      const rawList = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.devices) ? r.data.devices : [])
      return { ...r, data: { devices: sanitizeDeviceList(rawList) } }
    },

    async revokeDevice(deviceId) {
      const cleanId = String(deviceId || '').trim()
      if (!cleanId || !/^[A-Za-z0-9._-]{4,64}$/.test(cleanId)) {
        return { ok: false, status: 400, error: 'invalid_device_id', data: null }
      }
      return send('DELETE', `/v2/devices/${encodeURIComponent(cleanId)}`)
    },

    async requestPairingUri({ baseUrl = '', ttlSeconds = 60 } = {}) {
      const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '')
      const ttl = Math.min(60, Math.max(1, Math.floor(Number(ttlSeconds) || 60)))
      const body = cleanBase ? { baseUrl: cleanBase, ttlSeconds: ttl } : { ttlSeconds: ttl }
      return send('POST', '/v2/admin/pair-uri', body)
    },

    abortAll() {
      for (const cancel of [...inflight]) cancel()
      inflight.clear()
    },

    close() {
      closed = true
      for (const cancel of [...inflight]) cancel()
      inflight.clear()
    },
  }
}
