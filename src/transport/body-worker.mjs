/**
 * THZH：上吧爱丽丝！v14 — 大载荷 (>512KB) 异步 JSON 解析与整形 Worker
 * 将 5MiB+ 上下文的 JSON.parse + 整形 + JSON.stringify 移出主事件循环，杜绝流式卡顿与雷达抖动。
 */
import { parentPort } from 'node:worker_threads'
import { shapeAstraBody } from '../astra-engine.mjs'

if (parentPort) {
  parentPort.on('message', (msg) => {
    const { id, mode, rawBytes, cfg, frame, escalate, escalateLevel, isResponses } = msg
    try {
      const buf = Buffer.from(rawBytes)
      const parsed = JSON.parse(buf.toString('utf8'))
      if (mode === 'parse-only') {
        parentPort.postMessage({ id, ok: true, parsed })
        return
      }
      if (mode === 'shape-astra') {
        const logs = []
        const outBuf = shapeAstraBody(parsed, cfg, frame, (s) => logs.push(s), { escalate, escalateLevel, isResponses })
        const ab = outBuf.buffer.slice(outBuf.byteOffset, outBuf.byteOffset + outBuf.byteLength)
        parentPort.postMessage({ id, ok: true, outBytes: ab, logs }, [ab])
        return
      }
      parentPort.postMessage({ id, ok: false, error: 'unknown-worker-mode' })
    } catch (e) {
      parentPort.postMessage({ id, ok: false, error: String(e?.message || e) })
    }
  })
}
