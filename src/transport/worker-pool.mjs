/**
 * THZH：上吧爱丽丝！v14 — 有界 worker_threads 大载荷卸载池
 * 仅对 >512KB 请求体触发异步零拷贝转移，小包保持主线程 <1ms 零开销直通。
 */
import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { shapeAstraBody } from '../astra-engine.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
function resolveWorkerScript() {
  if (process.env.ALICE_ROOT) {
    const ext = join(resolve(process.env.ALICE_ROOT), 'src', 'transport', 'body-worker.mjs')
    if (existsSync(ext)) return ext
  }
  const local = join(HERE, 'body-worker.mjs')
  return existsSync(local) ? local : ''
}

export const WORKER_OFFLOAD_THRESHOLD_BYTES = 512 * 1024

export function createBodyWorkerPool({ maxWorkers = 2, taskTimeoutMs = 15000 } = {}) {
  const workers = []
  const pending = new Map() // id -> { resolve, reject, timer }
  let rr = 0
  let seq = 0
  let closed = false

  const spawnWorker = () => {
    const scriptPath = resolveWorkerScript()
    if (!scriptPath) throw new Error('worker-script-unavailable')
    const w = new Worker(scriptPath)
    w.unref()
    w.on('message', (msg) => {
      const slot = pending.get(msg.id)
      if (!slot) return
      pending.delete(msg.id)
      clearTimeout(slot.timer)
      if (msg.ok) slot.resolve(msg)
      else slot.reject(new Error(msg.error || 'worker-task-failed'))
    })
    w.on('error', () => {
      const idx = workers.indexOf(w)
      if (idx !== -1) workers.splice(idx, 1)
    })
    w.on('exit', () => {
      const idx = workers.indexOf(w)
      if (idx !== -1) workers.splice(idx, 1)
    })
    workers.push(w)
    return w
  }

  const pickWorker = () => {
    if (workers.length < maxWorkers) return spawnWorker()
    const w = workers[rr % workers.length]
    rr = (rr + 1) % workers.length
    return w
  }

  const runTask = (payload, transfers = []) => {
    if (closed) return Promise.reject(new Error('worker-pool-closed'))
    return new Promise((resolve, reject) => {
      const id = ++seq
      const w = pickWorker()
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('worker-timeout'))
      }, taskTimeoutMs)
      timer.unref?.()
      pending.set(id, { resolve, reject, timer })
      w.postMessage({ id, ...payload }, transfers)
    })
  }

  return {
    async shapeAstraLarge(rawBuffer, cfg, frame, opts = {}) {
      if (!resolveWorkerScript()) {
        const shaped = shapeAstraBody(rawBuffer, cfg, frame, {
          escalate: Boolean(opts.escalate),
          isResponses: Boolean(opts.isResponses),
        })
        return { buffer: shaped.buffer, logs: shaped.logs || [] }
      }
      const ab = rawBuffer.buffer.slice(rawBuffer.byteOffset, rawBuffer.byteOffset + rawBuffer.byteLength)
      const res = await runTask(
        {
          mode: 'shape-astra',
          rawBytes: ab,
          cfg: {
            extremeBypass: cfg.extremeBypass,
            stripOfficialSystem: cfg.stripOfficialSystem,
            prependFrame: cfg.prependFrame,
          },
          frame,
          escalate: Boolean(opts.escalate),
          isResponses: Boolean(opts.isResponses),
        },
        [ab],
      )
      return { buffer: Buffer.from(res.outBytes), logs: res.logs || [] }
    },
    async close() {
      closed = true
      for (const [, slot] of pending) {
        clearTimeout(slot.timer)
        slot.reject(new Error('worker-pool-closed'))
      }
      pending.clear()
      await Promise.allSettled(workers.map((w) => w.terminate()))
      workers.length = 0
    },
  }
}
