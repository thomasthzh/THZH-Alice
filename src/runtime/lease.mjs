/**
 * THZH：上吧爱丽丝！v14 — OS 级单实例互斥 Lease (Windows Named Pipe / macOS & Linux UDS)
 *
 * 彻底杜绝多宿主并发拉起双代理的竞态与幽灵重启：
 *  - Windows: 绑定用户专属命名管道 \\.\pipe\thzh-alice-<hash>
 *  - macOS / Linux: 绑定 stateDir 下的 0600 权限 Unix Domain Socket（自动探测并清理陈旧死套接字）
 *  - 新进程拿到 EADDRINUSE 时可直接通过该 IPC 通道查询在位主进程的 PID、版本与活跃流计数。
 */
import net from 'node:net'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

function hmacHex(key, msg) {
  return createHmac('sha256', String(key)).update(String(msg), 'utf8').digest('hex')
}

function safeTokenEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8')
  const bufB = Buffer.from(String(b || ''), 'utf8')
  if (bufA.length === 0 || bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function safeStatSocket(filePath) {
  try {
    const st = lstatSync(filePath)
    return st.isSocket() ? st : null
  } catch {
    return null
  }
}

function safeUnlinkMatchingSocket(filePath, expectedStat = null) {
  try {
    const cur = safeStatSocket(filePath)
    if (!cur) return false
    if (expectedStat && (cur.ino !== expectedStat.ino || cur.dev !== expectedStat.dev)) {
      return false
    }
    rmSync(filePath, { force: true })
    return true
  } catch {
    return false
  }
}

export function buildLeaseEndpoint(stateDir, port, scope = '') {
  const key = scope ? `${stateDir}:${port}:${scope}` : `${stateDir}:${port}`
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 12)
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\thzh-alice-${hash}`
  }
  return join(stateDir, `alice-lease-${hash}.sock`)
}

export function probeLeaseOwner(endpoint, timeoutMs = 600, authToken = '') {
  return new Promise((resolve) => {
    const sock = net.createConnection(endpoint)
    let buf = ''
    let clientNonce = ''
    let serverNonce = ''
    let challengeReplied = false
    const timer = setTimeout(() => { try { sock.destroy() } catch {}; resolve(null) }, timeoutMs)
    timer.unref?.()

    const finish = (val) => {
      clearTimeout(timer)
      try { sock.end() } catch {}
      resolve(val)
    }

    sock.on('data', (c) => {
      buf += c.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (!line) continue
        let msg = null
        try { msg = JSON.parse(line) } catch { return finish(null) }

        if (typeof msg?.challenge === 'string' && !challengeReplied) {
          if (!authToken) {
            return finish({ error: 'unauthorized' })
          }
          challengeReplied = true
          serverNonce = msg.challenge
          clientNonce = randomBytes(16).toString('hex')
          const mac = hmacHex(authToken, `${serverNonce}:${clientNonce}`)
          try { sock.write(JSON.stringify({ clientNonce, mac }) + '\n') } catch { return finish(null) }
          continue
        }
        if (authToken && challengeReplied && !msg?.error) {
          const expectedServerMac = hmacHex(authToken, `${clientNonce}:${serverNonce}:${msg?.pid ?? ''}`)
          if (!safeTokenEqual(String(msg?.serverMac || ''), expectedServerMac)) {
            return finish({ error: 'invalid-server-hmac' })
          }
        }
        return finish(msg)
      }
    })
    sock.on('error', () => { clearTimeout(timer); resolve(null) })
    sock.on('end', () => {
      clearTimeout(timer)
      try { resolve(buf.trim() ? JSON.parse(buf.trim()) : null) } catch { resolve(null) }
    })
  })
}

export async function acquireInstanceLease({ stateDir, port, getStatus, authToken = '', scope = '' }) {
  const endpoint = buildLeaseEndpoint(stateDir, port, scope)
  let expectedToken = String(authToken || '').trim()
  if (!expectedToken && stateDir) {
    try {
      const tokFile = join(stateDir, 'alice-ipc.token')
      if (existsSync(tokFile)) expectedToken = readFileSync(tokFile, 'utf8').trim()
    } catch {}
  }
  let ownedSocketStat = null

  // 若 Unix Socket 文件残留但无活进程，按 inode 校验安全清理陈旧套接字，防并发竞态误删新主进程套接字
  if (process.platform !== 'win32') {
    const staleStat = safeStatSocket(endpoint)
    if (staleStat) {
      const owner = await probeLeaseOwner(endpoint, 400, expectedToken)
      if (owner?.pid && owner.pid !== process.pid) {
        return { acquired: false, endpoint, owner, close: () => {} }
      }
      if (owner?.error === 'unauthorized') {
        return { acquired: false, endpoint, owner, close: () => {} }
      }
      safeUnlinkMatchingSocket(endpoint, staleStat)
    }
  }

  return new Promise((resolve) => {
    const srv = net.createServer((sock) => {
      if (!expectedToken) {
        // Fail-closed: never downgrade to unauthenticated plaintext status disclosure
        try { sock.end(JSON.stringify({ error: 'unauthorized' }) + '\n') } catch {}
        return
      }
      const serverNonce = randomBytes(16).toString('hex')
      let buf = ''
      let settled = false
      const authTimer = setTimeout(() => {
        if (settled) return
        settled = true
        try { sock.end(JSON.stringify({ error: 'unauthorized' }) + '\n') } catch {}
      }, 500)
      authTimer.unref?.()
      sock.on('error', () => { clearTimeout(authTimer) })
      // Mutual HMAC-SHA256 challenge-response handshake
      try { sock.write(JSON.stringify({ challenge: serverNonce }) + '\n') } catch {}
      sock.on('data', (chunk) => {
        if (settled) return
        buf += chunk.toString('utf8')
        if (buf.length > 4096) {
          settled = true
          clearTimeout(authTimer)
          try { sock.end(JSON.stringify({ error: 'unauthorized' }) + '\n') } catch {}
          return
        }
        const nl = buf.indexOf('\n')
        if (nl === -1) return
        settled = true
        clearTimeout(authTimer)
        const line = buf.slice(0, nl).trim()
        let parsed = null
        try { parsed = JSON.parse(line) } catch {}
        if (parsed && typeof parsed.clientNonce === 'string' && typeof parsed.mac === 'string') {
          const expectedMac = hmacHex(expectedToken, `${serverNonce}:${parsed.clientNonce}`)
          if (!safeTokenEqual(parsed.mac, expectedMac)) {
            try { sock.end(JSON.stringify({ error: 'unauthorized' }) + '\n') } catch {}
            return
          }
          try {
            const info = typeof getStatus === 'function' ? getStatus() : { pid: process.pid }
            const serverMac = hmacHex(expectedToken, `${parsed.clientNonce}:${serverNonce}:${info?.pid ?? ''}`)
            sock.end(JSON.stringify({ ...info, serverMac }) + '\n')
          } catch {
            try { sock.end() } catch {}
          }
          return
        }
        // Reject raw unauthenticated or non-HMAC payloads
        try { sock.end(JSON.stringify({ error: 'unauthorized' }) + '\n') } catch {}
      })
    })
    srv.unref()
    srv.once('error', async (err) => {
      if (err?.code === 'EADDRINUSE') {
        const owner = await probeLeaseOwner(endpoint, 600, expectedToken)
        resolve({ acquired: false, endpoint, owner, close: () => {} })
      } else {
        resolve({ acquired: false, endpoint, owner: null, error: err?.code || err?.message, close: () => {} })
      }
    })
    srv.listen(endpoint, () => {
      if (process.platform !== 'win32') {
        try { chmodSync(endpoint, 0o600) } catch {}
        ownedSocketStat = safeStatSocket(endpoint)
      }
      resolve({
        acquired: true,
        endpoint,
        owner: null,
        close() {
          try { srv.close() } catch {}
          if (process.platform !== 'win32') {
            safeUnlinkMatchingSocket(endpoint, ownedSocketStat)
          }
        },
      })
    })
  })
}
