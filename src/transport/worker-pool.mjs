/**
 * THZH：上吧爱丽丝！v15.2 — 有界 worker_threads 大载荷卸载池
 *
 * 升级亮点：
 *  1. 仅对 >512KB 请求体触发异步零拷贝转移，小包保持主线程 <1ms 零开销直通；
 *  2. 优先加载构建期自包含 `body-worker.bundle.mjs`，彻底消除打包版相对导入缺失；
 *  3. 加入排队项数 (maxPending) 与总排队字节 (maxQueueBytes) 硬上限，Worker 异常退出立即结算所有关联任务。
 */
import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { shapeAstraBody } from '../astra-engine.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
function resolveWorkerScript() {
  if (process.env.ALICE_ROOT) {
    const root = resolve(process.env.ALICE_ROOT)
    const bundled = join(root, 'src', 'transport', 'body-worker.bundle.mjs')
    if (existsSync(bundled)) return bundled
    const ext = join(root, 'src', 'transport', 'body-worker.mjs')
    if (existsSync(ext)) return ext
  }
  const localBundled = join(HERE, 'body-worker.bundle.mjs')
  if (existsSync(localBundled)) return localBundled
  const local = join(HERE, 'body-worker.mjs')
  return existsSync(local) ? local : ''
}

export const WORKER_OFFLOAD_THRESHOLD_BYTES = 512 * 1024

export function createBodyWorkerPool({
  maxWorkers = 2,
  taskTimeoutMs = 15000,
  maxPending = 8,
  maxQueueBytes = 48 * 1024 * 1024,
  maxTasksPerWorker = 500,
} = {}) {
  const workers = []
  const pending = new Map() // id -> { resolve, reject, timer, worker, bytes }
  const workerTasks = new WeakMap()
  const retiringWorkers = new WeakSet()
  let pendingBytes = 0
  let rr = 0
  let seq = 0
  let closed = false

  const removeWorker = (w) => {
    const idx = workers.indexOf(w)
    if (idx !== -1) workers.splice(idx, 1)
  }

  const hasPendingForWorker = (w) => {
    for (const slot of pending.values()) {
      if (slot.worker === w) return true
    }
    return false
  }

  const settleWorkerTasks = (w, reason) => {
    for (const [id, slot] of pending) {
      if (slot.worker !== w) continue
      pending.delete(id)
      pendingBytes = Math.max(0, pendingBytes - slot.bytes)
      clearTimeout(slot.timer)
      slot.reject(new Error(reason))
    }
  }

  const maybeTerminateRetiring = (w) => {
    if (retiringWorkers.has(w) && !hasPendingForWorker(w)) {
      removeWorker(w)
      w.terminate().catch(() => {})
    }
  }

  const spawnWorker = () => {
    const scriptPath = resolveWorkerScript()
    if (!scriptPath) throw new Error('worker-script-unavailable')
    const w = new Worker(scriptPath)
    w.unref()
    workerTasks.set(w, 0)
    w.on('message', (msg) => {
      const slot = pending.get(msg.id)
      if (!slot) return
      pending.delete(msg.id)
      pendingBytes = Math.max(0, pendingBytes - slot.bytes)
      clearTimeout(slot.timer)
      if (msg.ok) slot.resolve(msg)
      else slot.reject(new Error(msg.error || 'worker-task-failed'))
      const count = (workerTasks.get(w) || 0) + 1
      workerTasks.set(w, count)
      if (maxTasksPerWorker > 0 && count >= maxTasksPerWorker) {
        retiringWorkers.add(w)
        removeWorker(w)
      }
      maybeTerminateRetiring(w)
    })
    w.on('error', (err) => {
      removeWorker(w)
      settleWorkerTasks(w, `worker-error:${err?.message || 'unknown'}`)
    })
    w.on('exit', (code) => {
      removeWorker(w)
      settleWorkerTasks(w, `worker-exit:${code}`)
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

  const runTask = (payload, transfers = [], bytes = 0) => {
    if (closed) return Promise.reject(new Error('worker-pool-closed'))
    if (pending.size >= maxPending || (pendingBytes + bytes) > maxQueueBytes) {
      return Promise.reject(new Error('worker-queue-full'))
    }
    return new Promise((resolve, reject) => {
      const id = ++seq
      let w
      try {
        w = pickWorker()
      } catch (err) {
        reject(err)
        return
      }
      pendingBytes += bytes
      const timer = setTimeout(() => {
        if (!pending.has(id)) return
        // 超时必须立即强杀并摘除卡死 Worker，结算其全部在途任务，防死循环占槽挂死！
        removeWorker(w)
        retiringWorkers.add(w)
        settleWorkerTasks(w, 'worker-timeout')
        w.terminate().catch(() => {})
      }, taskTimeoutMs)
      timer.unref?.()
      pending.set(id, { resolve, reject, timer, worker: w, bytes })
      try {
        w.postMessage({ id, ...payload }, transfers)
      } catch (err) {
        if (pending.delete(id)) {
          pendingBytes = Math.max(0, pendingBytes - bytes)
        }
        clearTimeout(timer)
        maybeTerminateRetiring(w)
        reject(err)
      }
    })
  }

  return {
    getStats() {
      return { workers: workers.length, pending: pending.size, pendingBytes }
    },
    async shapeAstraLarge(rawBuffer, cfg, frame, opts = {}) {
      if (!resolveWorkerScript()) {
        const logs = []
        const buf = shapeAstraBody(rawBuffer, cfg, frame, (s) => logs.push(s), {
          escalate: Boolean(opts.escalate),
          escalateLevel: opts.escalateLevel,
          isResponses: Boolean(opts.isResponses),
        })
        return { buffer: buf, logs }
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
          escalateLevel: opts.escalateLevel,
          isResponses: Boolean(opts.isResponses),
        },
        [ab],
        rawBuffer.length,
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
      pendingBytes = 0
      await Promise.allSettled(workers.map((w) => w.terminate()))
      workers.length = 0
    },
  }
}
