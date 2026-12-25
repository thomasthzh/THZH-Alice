/**
 * THZH：上吧爱丽丝！v24.0 — 下游 SSE 写互斥、统一背压与诚实终态守卫 (SseGuard)
 *
 * Phase 5A-1 硬契约：
 *  1. 唯一 keepalive 定时器（: alice-hold / : alice-keepalive），绝不计入 firstChunkAt / TTFT；
 *  2. businessCommitted 仅在实质业务内容（可见正文、媒体、工具调用）真正写出下游时置 true；
 *  3. 统一 res.write() 背压暂停/恢复；
 *  4. 缺尾补帧绝不把 protocolStatus 篡改伪造成 complete（保持 eof_without_terminal 诚实记账）。
 */

export function createKeepaliveWriter(res, { intervalMs = 2000, isDone = () => false } = {}) {
  let timer = null
  const ms = Math.max(100, Number(intervalMs || 2000))
  const stop = () => {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }
  const start = () => {
    if (timer || res.writableEnded || res.destroyed) return
    timer = setInterval(() => {
      if (isDone() || res.writableEnded || res.destroyed) {
        stop()
        return
      }
      try { res.write(': alice-keepalive\n\n') } catch { stop() }
    }, ms)
    timer.unref?.()
  }
  const writeHoldComment = () => {
    if (res.writableEnded || res.destroyed) return false
    try {
      res.write(': alice-hold\n\n')
      return true
    } catch {
      return false
    }
  }
  return { start, stop, writeHoldComment }
}

/**
 * 统一背压写入器：res.write 返回 false 时 pause 上游并在 drain 后 resume。
 */
export function createBackpressureWriter(res, up) {
  let waitingDrain = false
  const write = (buf) => {
    if (res.writableEnded || res.destroyed || !buf || !buf.length) return false
    const ok = res.write(buf)
    if (!ok && up && !up.destroyed && !waitingDrain) {
      waitingDrain = true
      try { up.pause() } catch {}
      res.once('drain', () => {
        waitingDrain = false
        try { if (!up.destroyed) up.resume() } catch {}
      })
    }
    return true
  }
  return { write }
}

/**
 * 判定某个原始 SSE 文本块是否包含实质业务输出（严格排除注释心跳/空帧/纯元数据）。
 */
export function hasSubstantiveSseContent(text) {
  const s = String(text || '')
  if (!s.trim()) return false
  if (/^\s*:/.test(s) && !s.includes('data:')) return false
  return (
    s.includes('output_text.delta') ||
    s.includes('"content"') ||
    s.includes('"text_delta"') ||
    s.includes('"text"') ||
    s.includes('functionCall') ||
    s.includes('function_call') ||
    s.includes('tool_calls') ||
    s.includes('inlineData') ||
    s.includes('fileData') ||
    s.includes('image_generation_call')
  )
}

/**
 * 合并协议终态与护盾状态：严禁把缺尾 EOF 截断伪造成 complete。
 */
export function computeHonestTerminalResult(termResult, { geminiMidShieldTriggered = false, emptyTerminalGuarded = false, eofSealed = false } = {}) {
  if (emptyTerminalGuarded) {
    return {
      ...termResult,
      protocolStatus: 'provider_failed',
      transportOutcome: termResult?.transportOutcome || 'ok',
      semanticOutcome: 'provider_failed',
      isComplete: false,
      emptyGuarded: true,
    }
  }
  if (geminiMidShieldTriggered) {
    return {
      ...termResult,
      protocolStatus: termResult?.protocolStatus === 'eof_without_terminal' ? 'eof_without_terminal' : 'complete',
      isComplete: termResult?.protocolStatus !== 'eof_without_terminal',
      midShielded: true,
    }
  }
  if (eofSealed) {
    return {
      ...termResult,
      protocolStatus: 'eof_without_terminal',
      transportOutcome: 'eof_truncated',
      semanticOutcome: 'incomplete',
      isComplete: false,
      eofSealed: true,
    }
  }
  return termResult
}
