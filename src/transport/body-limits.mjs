/**
 * THZH：上吧爱丽丝！v15.2 — 有界流读取与单事件长度护栏
 *
 * 防止超大无 Content-Encoding 分块请求或异常无换行 SSE 巨帧拖爆内存（OOM）。
 */

export const DEFAULT_MAX_REQUEST_BYTES = 32 * 1024 * 1024 // 32 MiB
export const DEFAULT_MAX_ADMIN_BODY_BYTES = 2 * 1024 * 1024 // 2 MiB
export const DEFAULT_MAX_SSE_LINE_BYTES = 24 * 1024 * 1024 // 24 MiB（v18.0 兼容高清 base64 图片生成巨帧，防止 4 MiB 误截断）

/**
 * 有界读取 HTTP 请求体（在累积前逐块计数，超限立即终止并抛出带 status=413 的错误）
 */
export function readBoundedBody(stream, maxBytes = DEFAULT_MAX_REQUEST_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false

    const finish = (fn, val) => {
      if (done) return
      done = true
      fn(val)
    }

    stream.on('data', (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        chunks.length = 0
        try { stream.pause?.() } catch {}
        const err = new Error(`body-too-large:${total}>${maxBytes}`)
        err.statusCode = 413
        return finish(reject, err)
      }
      chunks.push(buf)
    })

    stream.on('end', () => finish(resolve, Buffer.concat(chunks, total)))
    stream.on('error', (err) => finish(reject, err))
    stream.on('aborted', () => {
      const err = new Error('request-aborted')
      err.statusCode = 499
      finish(reject, err)
    })
  })
}

/** 限制未换行 SSE tail 缓冲长度，防止恶意/损坏上游制造无换行内存膨胀 */
export function clampSseTail(tail, maxBytes = DEFAULT_MAX_SSE_LINE_BYTES) {
  if (!tail || tail.length <= maxBytes) return tail
  return tail.slice(-Math.floor(maxBytes / 2))
}
