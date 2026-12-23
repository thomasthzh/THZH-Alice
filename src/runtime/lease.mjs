/**
 * THZH：上吧爱丽丝！v14 — OS 级单实例互斥 Lease (Windows Named Pipe / macOS & Linux UDS)
 *
 * 彻底杜绝多宿主并发拉起双代理的竞态与幽灵重启：
 *  - Windows: 绑定用户专属命名管道 \\.\pipe\thzh-alice-<hash>
 *  - macOS / Linux: 绑定 stateDir 下的 0600 权限 Unix Domain Socket（自动探测并清理陈旧死套接字）
 *  - 新进程拿到 EADDRINUSE 时可直接通过该 IPC 通道查询在位主进程的 PID、版本与活跃流计数。
 */
import net from 'node:net'
import { createHash, timingSafeEqual } from 'node:crypto'
import { chmodSync, lstatSync, rmSync } from 'node:fs'
import { join } from 'node:path'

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

export function buildLeaseEndpoint(stateDir, port) {
  const hash = createHash('sha256').update(`${stateDir}:${port}`).digest('hex').slice(0, 12)
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\thzh-alice-${hash}`
  }
  return join(stateDir, `alice-lease-${hash}.sock`)
}

export function probeLeaseOwner(endpoint, timeoutMs = 600, authToken = '') {
  return new Promise((resolve) => {
    const sock = net.createConnection(endpoint)
    let buf = ''
    const timer = setTimeout(() => { try { sock.destroy() } catch {}; resolve(null) }, timeoutMs)
    timer.unref?.()
    if (authToken) {
      sock.once('connect', () => {
        try { sock.write(JSON.stringify({ authToken }) + '\n') } catch {}
      })
    }
    sock.on('data', (c) => {
      buf += c.toString('utf8')
      if (buf.includes('\n')) {
        clearTimeout(timer)
        try { sock.end() } catch {}
        try { resolve(JSON.parse(buf.trim())) } catch { resolve(null) }
      }
    })
    sock.on('error', () => { clearTimeout(timer); resolve(null) })
    sock.on('end', () => {
      clearTimeout(timer)
      try { resolve(buf.trim() ? JSON.parse(buf.trim()) : null) } catch { resolve(null) }
    })
  })
}

export async function acquireInstanceLease({ stateDir, port, getStatus, authToken = '' }) {
  const endpoint = buildLeaseEndpoint(stateDir, port)
  const expectedToken = String(authToken || '')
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
    const respondStatus = (sock) => {
      try {
        const info = typeof getStatus === 'function' ? getStatus() : { pid: process.pid }
        sock.end(JSON.stringify(info) + '\n')
      } catch {
        try { sock.end() } catch {}
      }
    }

    const srv = net.createServer((sock) => {
      if (!expectedToken) {
        respondStatus(sock)
        return
      }
      let buf = ''
      let settled = false
      const authTimer = setTimeout(() => {
        if (settled) return
        settled = true
        try { sock.end(JSON.stringify({ error: 'unauthorized' }) + '\n') } catch {}
      }, 500)
      authTimer.unref?.()
      sock.on('error', () => { clearTimeout(authTimer) })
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
        let provided = ''
        try {
          const parsed = JSON.parse(line)
          provided = typeof parsed?.authToken === 'string' ? parsed.authToken : ''
        } catch {
          provided = line
        }
        if (!safeTokenEqual(provided, expectedToken)) {
          try { sock.end(JSON.stringify({ error: 'unauthorized' }) + '\n') } catch {}
          return
        }
        respondStatus(sock)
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
