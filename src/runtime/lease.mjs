/**
 * THZH：上吧爱丽丝！v14 — OS 级单实例互斥 Lease (Windows Named Pipe / macOS & Linux UDS)
 *
 * 彻底杜绝多宿主并发拉起双代理的竞态与幽灵重启：
 *  - Windows: 绑定用户专属命名管道 \\.\pipe\thzh-alice-<hash>
 *  - macOS / Linux: 绑定 stateDir 下的 0600 权限 Unix Domain Socket（自动探测并清理陈旧死套接字）
 *  - 新进程拿到 EADDRINUSE 时可直接通过该 IPC 通道查询在位主进程的 PID、版本与活跃流计数。
 */
import net from 'node:net'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export function buildLeaseEndpoint(stateDir, port) {
  const hash = createHash('sha256').update(`${stateDir}:${port}`).digest('hex').slice(0, 12)
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\thzh-alice-${hash}`
  }
  return join(stateDir, `alice-lease-${hash}.sock`)
}

export function probeLeaseOwner(endpoint, timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = net.createConnection(endpoint)
    let buf = ''
    const timer = setTimeout(() => { try { sock.destroy() } catch {}; resolve(null) }, timeoutMs)
    timer.unref?.()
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

export async function acquireInstanceLease({ stateDir, port, getStatus }) {
  const endpoint = buildLeaseEndpoint(stateDir, port)
  // 若 Unix Socket 文件残留但无活进程，自动清理陈旧套接字
  if (process.platform !== 'win32' && existsSync(endpoint)) {
    const owner = await probeLeaseOwner(endpoint, 400)
    if (owner?.pid && owner.pid !== process.pid) {
      return { acquired: false, endpoint, owner, close: () => {} }
    }
    try { rmSync(endpoint, { force: true }) } catch {}
  }

  return new Promise((resolve) => {
    const srv = net.createServer((sock) => {
      try {
        const info = typeof getStatus === 'function' ? getStatus() : { pid: process.pid }
        sock.end(JSON.stringify(info) + '\n')
      } catch {
        try { sock.end() } catch {}
      }
    })
    srv.unref()
    srv.once('error', async (err) => {
      if (err?.code === 'EADDRINUSE') {
        const owner = await probeLeaseOwner(endpoint, 600)
        resolve({ acquired: false, endpoint, owner, close: () => {} })
      } else {
        resolve({ acquired: false, endpoint, owner: null, error: err?.code || err?.message, close: () => {} })
      }
    })
    srv.listen(endpoint, () => {
      if (process.platform !== 'win32') {
        try { chmodSync(endpoint, 0o600) } catch {}
      }
      resolve({
        acquired: true,
        endpoint,
        owner: null,
        close() {
          try { srv.close() } catch {}
          if (process.platform !== 'win32') {
            try { rmSync(endpoint, { force: true }) } catch {}
          }
        },
      })
    })
  })
}
