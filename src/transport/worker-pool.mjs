/**
 * THZH：上吧爱丽丝！v24.0 — 有界零拷贝 worker_threads 大载荷卸载池
 *
 * Phase 5B-1 升级：
 *  1. 仅对 >512KB 请求体触发异步零拷贝转移（ArrayBuffer 所有权转移，0 额外 memcpy）；
 *  2. 优先加载 `body-worker.bundle.mjs` / `body-worker.mjs`，Lite 轨回退自托管 `alice-core.bundle.mjs`；
 *  3. 默认并发 min(4, max(2, cpus - 1))、有界字节信贷 maxInFlightBytes = 192 MiB、5000 任务退休回收；
 *  4. 单任务超时强杀隔离卡死 Worker，绝不静默回退主线程阻塞事件循环。
 */
import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { shapeAstraBody } from '../astra-engine.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SELF_HOSTED_WORKER_DATA = Object.freeze({ __aliceBodyWorker: true, __aliceSelfHostedEntry: true })

function resolveDefaultMaxWorkers() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus()?.length || 2)
  return Math.min(4, Math.max(2, cpus - 1))
}

function resolveWorkerTarget() {
  if (process.env.ALICE_ROOT) {
    const root = resolve(process.env.ALICE_ROOT)
    const bundled = join(root, 'src', 'transport', 'body-worker.bundle.mjs')
    if (existsSync(bundled)) return { scriptPath: bundled, workerData: null }
    const ext = join(root, 'src', 'transport', 'body-worker.mjs')
    if (existsSync(ext)) return { scriptPath: ext, workerData: null }
  }
  const localBundled = join(HERE, 'body-worker.bundle.mjs')
  if (existsSync(localBundled)) return { scriptPath: localBundled, workerData: null }
  const local = join(HERE, 'body-worker.mjs')
  if (existsSync(local)) return { scriptPath: local, workerData: null }

  // Lite 单文件自托管回退：复用 alice-core.bundle.mjs（零重复打包！）
  const selfCandidates = [
    process.env.ALICE_ROOT ? join(resolve(process.env.ALICE_ROOT), 'alice-core.bundle.mjs') : '',
    process.argv[1] && /alice-core\.bundle\.mjs$/i.test(process.argv[1]) ? resolve(process.argv[1]) : '',
    /alice-core\.bundle\.mjs$/i.test(import.meta.url) ? fileURLToPath(import.meta.url) : '',
  ].filter(Boolean)
  for (const cand of selfCandidates) {
    if (existsSync(cand)) return { scriptPath: cand, workerData: SELF_HOSTED_WORKER_DATA }
  }
  return null
}

function toTransferablePayload(buf) {
  if (
    Buffer.isBuffer(buf) &&
    buf.byteOffset === 0 &&
    buf.byteLength === buf.buffer.byteLength &&
    !(buf.buffer instanceof SharedArrayBuffer)
  ) {
    return { arrayBuffer: buf.buffer, byteOffset: 0, byteLength: buf.byteLength, copied: false }
  }
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  return { arrayBuffer: ab, byteOffset: 0, byteLength: buf.byteLength, copied: true }
}

export const WORKER_OFFLOAD_THRESHOLD_BYTES = 512 * 1024

export function createBodyWorkerPool({
  maxWorkers = resolveDefaultMaxWorkers(),
  taskTimeoutMs = 15000,
  maxPending = 16,
  maxQueueBytes,
  maxInFlightBytes = 192 * 1024 * 1024,
  maxTasksPerWorker = 5000,
  workerTargetOverride = null,
} = {}) {
  const effectiveMaxInFlightBytes = Number.isFinite(maxQueueBytes) ? maxQueueBytes : maxInFlightBytes
  const effectiveMaxWorkers = Math.max(1, Math.min(8, Number(maxWorkers || resolveDefaultMaxWorkers())))
  const workers = []
  const pending = new Map() // id -> { resolve, reject, timer, worker, bytes }
  const workerTasks = new WeakMap()
  const retiringWorkers = new WeakSet()
  let pendingBytes = 0
  let rr = 0
  let seq = 0
  let closed = false
  let zeroCopyTransfers = 0
  let copiedTransfers = 0
  let retiredWorkers = 0
  let timeouts = 0

  const getTarget = () => workerTargetOverride || resolveWorkerTarget()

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
    const target = getTarget()
    if (!target || !target.scriptPath) throw new Error('worker-script-unavailable')
    const w = target.workerData
      ? new Worker(target.scriptPath, { workerData: target.workerData })
      : new Worker(target.scriptPath)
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
        retiredWorkers++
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
    if (workers.length < effectiveMaxWorkers) return spawnWorker()
    const w = workers[rr % workers.length]
    rr = (rr + 1) % workers.length
    return w
  }

  const runTask = (payload, transfers = [], bytes = 0) => {
    if (closed) return Promise.reject(new Error('worker-pool-closed'))
    if (pending.size >= maxPending || (pendingBytes + bytes) > effectiveMaxInFlightBytes) {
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
        timeouts++
        removeWorker(w)
        retiringWorkers.add(w)
        retiredWorkers++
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

  const wrapZeroCopyReply = (res) =>
    Buffer.from(res.outBytes, res.byteOffset || 0, typeof res.byteLength === 'number' ? res.byteLength : res.outBytes.byteLength)

  return {
    warmup() {
      if (closed || workers.length > 0 || !getTarget()) return false
      try { spawnWorker(); return true } catch { return false }
    },
    getStats() {
      return {
        workers: workers.length,
        maxWorkers: effectiveMaxWorkers,
        pending: pending.size,
        pendingBytes,
        maxInFlightBytes: effectiveMaxInFlightBytes,
        zeroCopyTransfers,
        copiedTransfers,
        retiredWorkers,
        timeouts,
      }
    },
    async shapeAstraLarge(rawBuffer, cfg, frame, opts = {}) {
      if (!getTarget()) {
        if (opts.allowInlineFallback === false) throw new Error('worker-script-unavailable')
        const logs = []
        let codecPlanSpec = null
        const buf = shapeAstraBody(rawBuffer, cfg, frame, (s) => logs.push(s), {
          escalate: Boolean(opts.escalate),
          escalateLevel: opts.escalateLevel,
          isResponses: Boolean(opts.isResponses),
          workerSpec: opts.workerSpec || null,
          onCodecPlan: (p) => { if (p?.decodePairs?.length) codecPlanSpec = { kind: p.kind || '', decodePairs: p.decodePairs, fewShotPairs: p.fewShotPairs || [], fstOptions: { cleanCjkSpaces: Boolean(p.blueprint?.cleanCjkSpaces ?? p.fstOptions?.cleanCjkSpaces ?? false) }, hasRules: true } },
        })
        return { buffer: buf, logs, codecPlanSpec }
      }
      const xfer = toTransferablePayload(rawBuffer)
      if (xfer.copied) copiedTransfers++
      else zeroCopyTransfers++
      const res = await runTask(
        {
          mode: 'shape-astra',
          rawBytes: xfer.arrayBuffer,
          byteOffset: xfer.byteOffset,
          byteLength: xfer.byteLength,
          cfg: {
            extremeBypass: cfg.extremeBypass,
            stripOfficialSystem: cfg.stripOfficialSystem,
            prependFrame: cfg.prependFrame,
          },
          frame,
          escalate: Boolean(opts.escalate),
          escalateLevel: opts.escalateLevel,
          isResponses: Boolean(opts.isResponses),
          workerSpec: opts.workerSpec || null,
        },
        [xfer.arrayBuffer],
        xfer.byteLength,
      )
      return { buffer: wrapZeroCopyReply(res), logs: res.logs || [], codecPlanSpec: res.codecPlanSpec || null }
    },
    async patchLargeCodex(rawBuffer, opts = {}) {
      const target = getTarget()
      if (!target) throw new Error('worker-script-unavailable')
      const xfer = toTransferablePayload(rawBuffer)
      if (xfer.copied) copiedTransfers++
      else zeroCopyTransfers++
      const res = await runTask(
        {
          mode: 'patch-large-codex',
          rawBytes: xfer.arrayBuffer,
          byteOffset: xfer.byteOffset,
          byteLength: xfer.byteLength,
          astraFrame: opts.astraFrame || '',
          escalateLevel: Number(opts.escalateLevel || 0),
          modelOverride: opts.modelOverride || '',
          downgradePersistentEffort: Boolean(opts.downgradePersistentEffort),
          decoupleSession: Boolean(opts.decoupleSession),
          cacheKeySuffix: opts.cacheKeySuffix || '',
          workerSpec: opts.workerSpec || null,
        },
        [xfer.arrayBuffer],
        xfer.byteLength,
      )
      return {
        buffer: wrapZeroCopyReply(res),
        changed: Boolean(res.changed),
        model: res.model || '',
        effectiveModel: res.effectiveModel || res.model || '',
        insMode: res.insMode || 'unchanged',
        userPatched: Boolean(res.userPatched),
        scrubbedAssistants: Number(res.scrubbedAssistants || 0),
        decoupled: Array.isArray(res.decoupled) ? res.decoupled : [],
        codecPlanSpec: res.codecPlanSpec || null,
        logs: Array.isArray(res.logs) ? res.logs : [],
      }
    },
    async patchLargeCodexChunks(chunks, totalBytes, opts = {}) {
      const target = getTarget()
      if (!target) throw new Error('worker-script-unavailable')
      const rawChunks = []
      const transferSet = new Set()
      let zeroBytes = 0
      let copiedBytes = 0
      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i]
        const xfer = toTransferablePayload(ch)
        if (xfer.copied) {
          copiedBytes += xfer.byteLength
        } else {
          zeroBytes += xfer.byteLength
        }
        rawChunks.push({ buf: xfer.arrayBuffer, byteOffset: xfer.byteOffset, byteLength: xfer.byteLength })
        transferSet.add(xfer.arrayBuffer)
      }
      if (zeroBytes >= copiedBytes) zeroCopyTransfers++
      else copiedTransfers++
      const res = await runTask(
        {
          mode: 'patch-large-codex',
          rawChunks,
          totalBytes,
          astraFrame: opts.astraFrame || '',
          escalateLevel: Number(opts.escalateLevel || 0),
          modelOverride: opts.modelOverride || '',
          downgradePersistentEffort: Boolean(opts.downgradePersistentEffort),
          decoupleSession: Boolean(opts.decoupleSession),
          cacheKeySuffix: opts.cacheKeySuffix || '',
          workerSpec: opts.workerSpec || null,
        },
        [...transferSet],
        totalBytes,
      )
      return {
        buffer: wrapZeroCopyReply(res),
        changed: Boolean(res.changed),
        model: res.model || '',
        effectiveModel: res.effectiveModel || res.model || '',
        insMode: res.insMode || 'unchanged',
        userPatched: Boolean(res.userPatched),
        scrubbedAssistants: Number(res.scrubbedAssistants || 0),
        decoupled: Array.isArray(res.decoupled) ? res.decoupled : [],
        codecPlanSpec: res.codecPlanSpec || null,
        logs: Array.isArray(res.logs) ? res.logs : [],
      }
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
