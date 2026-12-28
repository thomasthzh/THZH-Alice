/**
 * THZH：上吧爱丽丝！v24.0 — 大载荷 (>512KB) 异步零拷贝 JSON 解析与整形 Worker
 * 将 5MiB~128MiB 上下文的 JSON.parse + 整形 + 零拷贝外科改写移出主事件循环，杜绝流式卡顿与雷达抖动。
 * 支持独立 `body-worker.bundle.mjs` 运行，也支持 Lite 单文件 `alice-core.bundle.mjs` 自托管模式。
 */
import { parentPort, workerData } from 'node:worker_threads'
import {
  scrubLargeCodexAssistantItem,
  shapeAstraBody,
  shapeAstraInstructionsText,
  shapeLargeCodexUserItem,
} from '../astra-engine.mjs'
import { patchLargeCodexRequestBuffer } from '../large-json-shaper.mjs'

function prepareOutgoingBuffer(outBuf) {
  if (
    Buffer.isBuffer(outBuf) &&
    outBuf.byteOffset === 0 &&
    outBuf.byteLength === outBuf.buffer.byteLength &&
    !(outBuf.buffer instanceof SharedArrayBuffer)
  ) {
    return { arrayBuffer: outBuf.buffer, byteOffset: 0, byteLength: outBuf.byteLength }
  }
  const copy = outBuf.buffer.slice(outBuf.byteOffset, outBuf.byteOffset + outBuf.byteLength)
  return { arrayBuffer: copy, byteOffset: 0, byteLength: outBuf.byteLength }
}

function serializeCodecPlan(plan) {
  if (!plan || !Array.isArray(plan.decodePairs) || plan.decodePairs.length === 0) return null
  return {
    kind: plan.kind || '',
    decodePairs: plan.decodePairs,
    fewShotPairs: Array.isArray(plan.fewShotPairs) ? plan.fewShotPairs : [],
    fstOptions: { cleanCjkSpaces: Boolean(plan.blueprint?.cleanCjkSpaces ?? plan.fstOptions?.cleanCjkSpaces ?? false) },
    hasRules: true,
  }
}

const _workerBpCache = new Map() // specVersion -> Map<trackId, blueprint>
function getWorkerBpCache(workerSpec) {
  if (!workerSpec || !workerSpec.version) return null
  let hit = _workerBpCache.get(workerSpec.version)
  if (!hit) {
    hit = new Map()
    _workerBpCache.set(workerSpec.version, hit)
    while (_workerBpCache.size > 8) _workerBpCache.delete(_workerBpCache.keys().next().value)
  }
  return hit
}

export function attachBodyWorker(port = parentPort) {
  if (!port) return
  port.on('message', (msg) => {
    const {
      id, mode, rawBytes, rawChunks, totalBytes = 0, byteOffset = 0, byteLength,
      cfg, frame, astraFrame, escalate, escalateLevel, isResponses,
      modelOverride, downgradePersistentEffort, decoupleSession, cacheKeySuffix,
      workerSpec,
    } = msg
    const workerBlueprintCache = getWorkerBpCache(workerSpec)
    try {
      const buf = Array.isArray(rawChunks)
        ? Buffer.concat(
          rawChunks.map((c) => Buffer.from(c.buf, c.byteOffset || 0, c.byteLength)),
          totalBytes || undefined,
        )
        : Buffer.from(rawBytes, byteOffset, typeof byteLength === 'number' ? byteLength : rawBytes.byteLength)
      if (mode === 'parse-only') {
        const parsed = JSON.parse(buf.toString('utf8'))
        port.postMessage({ id, ok: true, parsed })
        return
      }
      if (mode === 'shape-astra') {
        const parsed = JSON.parse(buf.toString('utf8'))
        const logs = []
        let codecPlanSpec = null
        const outBuf = shapeAstraBody(parsed, cfg, frame, (s) => logs.push(s), {
          escalate, escalateLevel, isResponses, workerSpec: workerSpec || null, workerBlueprintCache,
          onCodecPlan: (p) => { codecPlanSpec = serializeCodecPlan(p) },
        })
        const out = prepareOutgoingBuffer(outBuf)
        port.postMessage({ id, ok: true, outBytes: out.arrayBuffer, byteOffset: out.byteOffset, byteLength: out.byteLength, codecPlanSpec, logs }, [out.arrayBuffer])
        return
      }
      if (mode === 'patch-large-codex') {
        const logs = []
        const say = (s) => logs.push(String(s || ''))
        let codecPlanSpec = null
        const patched = patchLargeCodexRequestBuffer(buf, {
          transformInstructions: (origIns) => shapeAstraInstructionsText(origIns, astraFrame || '', say),
          transformLastUserItem: (it, m) => {
            const resU = shapeLargeCodexUserItem(it, { escalateLevel: escalateLevel || 0, model: m, workerSpec: workerSpec || null, workerBlueprintCache })
            if (resU.codecPlan) codecPlanSpec = serializeCodecPlan(resU.codecPlan)
            return resU
          },
          transformAssistantItem: scrubLargeCodexAssistantItem,
          modelOverride: modelOverride || undefined,
          downgradePersistentEffort: Boolean(downgradePersistentEffort),
          decoupleSession: Boolean(decoupleSession),
          cacheKeySuffix: cacheKeySuffix || undefined,
        })
        const out = prepareOutgoingBuffer(patched.buffer)
        port.postMessage({
          id,
          ok: true,
          outBytes: out.arrayBuffer,
          byteOffset: out.byteOffset,
          byteLength: out.byteLength,
          changed: patched.changed,
          model: patched.model,
          effectiveModel: patched.effectiveModel,
          insMode: patched.insMode,
          userPatched: patched.userPatched,
          scrubbedAssistants: patched.scrubbedAssistants,
          decoupled: patched.decoupled || [],
          codecPlanSpec,
          logs,
        }, [out.arrayBuffer])
        return
      }
      port.postMessage({ id, ok: false, error: 'unknown-worker-mode' })
    } catch (e) {
      port.postMessage({ id, ok: false, error: String(e?.message || e) })
    }
  })
}

if (parentPort && !workerData?.__aliceSelfHostedEntry) {
  attachBodyWorker(parentPort)
}
