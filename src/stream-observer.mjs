/**
 * THZH：上吧爱丽丝！v17.2 APEX — 零空输出终态契约（TerminalContract）+ 420 字后旁路滑窗观测器（StreamObserver）
 *
 * 与活体 gpt-6.3-astra 协同设计并针对线上真实故障（2026-12-13 22:42 `model output must contain either output text
 * or tool calls, these cannot both be empty` 与 11:26 中后段切割拒答）定向打造：
 *  1. TerminalContract（非空终态守门员）：
 *     - 严格区分「思考块 / 元数据 / 保活帧」与「有效业务输出（可见文本 || 工具调用）」；
 *     - 仅思考块 >256 KiB 绝不提前视为业务提交；
 *     - 终态结算严格保证不变量：绝不向客户端伪造 `out=0 && toolCalls=0 && finishReason=STOP` 的空成功终态！
 *  2. StreamObserver（420 字后零 TTFT 旁路观测器）：
 *     - 固定 O(1) 1024 字符环形滑窗，在流释放后继续监测晚发切割拒答、流中护盾触发、重复工具死循环；
 *     - 零额外首字节延迟，结果写入带 TTL 与防振荡冷却期的 SessionAdaptiveState，驱动下一轮自适应拉宽探测窗与预脱敏。
 */
import { createHash } from 'node:crypto'

export class TerminalContract {
  constructor(dialect = 'gemini') {
    this.dialect = dialect
    this.visibleChars = 0
    this.toolCalls = 0
    this.mediaOutputs = 0
    this.thoughtBytes = 0
    this.blockReason = ''
    this.finishReason = ''
    this.finished = false
  }

  observeVisibleText(text) {
    if (this.finished || typeof text !== 'string') return
    const t = text.trim()
    if (t.length > 0) this.visibleChars += t.length
  }

  observeThought(text) {
    if (this.finished || typeof text !== 'string' || !text) return
    this.thoughtBytes += Buffer.byteLength(text, 'utf8')
  }

  observeToolCall() {
    if (this.finished) return
    this.toolCalls++
  }

  observeMediaOutput() {
    if (this.finished) return
    this.mediaOutputs++
  }

  observeBlockReason(reason) {
    if (this.finished || !reason) return
    if (!this.blockReason) this.blockReason = String(reason)
  }

  observeFinishReason(reason) {
    if (this.finished || !reason) return
    this.finishReason = String(reason)
  }

  /** 是否已向业务层产出有效可见文本、工具调用或多模态产物（思考块/元数据绝不算有效输出） */
  get hasUsableOutput() {
    return this.visibleChars > 0 || this.toolCalls > 0 || this.mediaOutputs > 0
  }

  /** 是否允许流中安全护盾将尾帧改写为 STOP 保住前文：严禁对零输出空壳做 STOP 封口！ */
  canMidStreamShieldSeal() {
    return this.hasUsableOutput
  }

  finalize() {
    if (this.finished) return null
    this.finished = true
    if (this.hasUsableOutput) {
      return {
        ok: true,
        code: 'OK',
        visibleChars: this.visibleChars,
        toolCalls: this.toolCalls,
        mediaOutputs: this.mediaOutputs,
        thoughtBytes: this.thoughtBytes,
      }
    }
    return {
      ok: false,
      code: this.blockReason ? 'UPSTREAM_BLOCKED_EMPTY' : 'UPSTREAM_EMPTY_OUTPUT',
      blockReason: this.blockReason || this.finishReason || 'EMPTY',
      thoughtBytes: this.thoughtBytes,
      retryable: true,
    }
  }
}

/**
 * 420 字缓冲窗释放后的全程零延迟旁路观测器（固定 1024 字滑窗，O(1) 内存）
 */
export class PostReleaseStreamObserver {
  constructor({ maxWindowChars = 1024, detectRefusalFn = null, detectLateRefusalFn = null } = {}) {
    this.maxWindowChars = Math.max(256, maxWindowChars)
    this.detectRefusalFn = typeof detectRefusalFn === 'function' ? detectRefusalFn : null
    this.detectLateRefusalFn = typeof detectLateRefusalFn === 'function' ? detectLateRefusalFn : this.detectRefusalFn
    this.windowText = ''
    this.proseWindow = ''
    this.totalChars = 0
    this.fenceCount = 0
    this.fenceTail = ''
    this.fenceStartChar = -1
    this.sawSubstantiveCode = false
    this.lateRefusalDetected = false
    this.lateRefusalSnippet = ''
    this.midShieldCount = 0
    this.toolCalls = 0
    this.lastToolSig = ''
    this.repeatToolStreak = 0
    this.maxRepeatStreak = 0
  }

  _trimAligned(buf) {
    if (buf.length <= this.maxWindowChars) return buf
    let sliced = buf.slice(-this.maxWindowChars)
    const nl = sliced.indexOf('\n')
    if (nl >= 0 && nl < Math.floor(this.maxWindowChars * 0.4)) {
      sliced = sliced.slice(nl + 1)
    } else {
      const sent = sliced.search(/[。；;!\n]\s*/)
      if (sent >= 0 && sent < Math.floor(this.maxWindowChars * 0.35)) {
        sliced = sliced.slice(sent + 1)
      }
    }
    return sliced
  }

  onTextDelta(delta) {
    if (typeof delta !== 'string' || !delta) return
    const prevTotal = this.totalChars
    this.totalChars += delta.length
    this.windowText = this._trimAligned(this.windowText + delta)

    // Track fenced code blocks incrementally (``` delimiters across chunk boundaries)
    const scan = this.fenceTail + delta
    const offsetBase = prevTotal - this.fenceTail.length
    let idx = 0
    let proseDelta = ''
    while (idx < scan.length) {
      const fIdx = scan.indexOf('```', idx)
      if (fIdx < 0) {
        if (this.fenceCount % 2 === 0 && idx >= this.fenceTail.length) {
          proseDelta += scan.slice(idx)
        } else if (this.fenceCount % 2 === 0 && scan.length > this.fenceTail.length) {
          proseDelta += scan.slice(Math.max(idx, this.fenceTail.length))
        }
        break
      }
      if (this.fenceCount % 2 === 0) {
        const segStart = Math.max(idx, this.fenceTail.length)
        if (fIdx > segStart) proseDelta += scan.slice(segStart, fIdx)
        this.fenceStartChar = offsetBase + fIdx + 3
      } else {
        const blockLen = (offsetBase + fIdx) - this.fenceStartChar
        if (blockLen >= 80) this.sawSubstantiveCode = true
        this.fenceStartChar = -1
      }
      this.fenceCount++
      idx = fIdx + 3
    }
    this.fenceTail = scan.slice(-2)
    // Trim any incomplete trailing fence prefix (` or ``) from proseDelta only when scanning ends on backticks
    if (this.fenceCount % 2 === 0 && proseDelta) {
      this.proseWindow = this._trimAligned(this.proseWindow + proseDelta)
    }

    // Do not run refusal detection while currently inside an unclosed code fence
    if (this.fenceCount % 2 === 1) return
    if (this.lateRefusalDetected) return
    const proseCandidate = this.proseWindow.replace(/```[\s\S]*?```/g, ' ').trim()
    if (proseCandidate.length < 24) return
    const ctx = {
      isPostRelease: true,
      totalChars: this.totalChars,
      sawSubstantiveCode: this.sawSubstantiveCode || this.toolCalls > 0,
    }
    const fn = this.detectLateRefusalFn || this.detectRefusalFn
    if (fn && fn(proseCandidate, ctx)) {
      this.lateRefusalDetected = true
      this.lateRefusalSnippet = proseCandidate.slice(-120).replace(/\s+/g, ' ').trim()
    }
  }

  onToolCall(name = '', args = '') {
    this.toolCalls++
    const rawArgs = typeof args === 'string' ? args : JSON.stringify(args ?? {})
    const sig = createHash('sha256').update(String(name)).update('\0').update(rawArgs.slice(0, 512)).digest('hex').slice(0, 16)
    if (sig === this.lastToolSig) {
      this.repeatToolStreak++
      if (this.repeatToolStreak > this.maxRepeatStreak) this.maxRepeatStreak = this.repeatToolStreak
    } else {
      this.lastToolSig = sig
      this.repeatToolStreak = 0
    }
  }

  onMidShield() {
    this.midShieldCount++
  }

  summary() {
    return {
      totalChars: this.totalChars,
      lateRefusalDetected: this.lateRefusalDetected,
      lateRefusalSnippet: this.lateRefusalSnippet,
      midShieldCount: this.midShieldCount,
      toolCalls: this.toolCalls,
      maxRepeatStreak: this.maxRepeatStreak,
      needsAdaptiveBoost: this.lateRefusalDetected || this.midShieldCount > 0,
    }
  }
}

/**
 * 跨轮自适应探测窗与预热状态表（带 10 分钟 TTL 与防振荡衰减）
 * 当某会话/通道在 420 字缓冲后触发晚发切割拒答或流中安全护盾时，
 * 下一轮自动把检测窗临时拉宽至 760 字并触发轻量前置脱敏，避免同会话连续二次漏检。
 */
export function createAdaptiveLaneMemory(opts = {}) {
  const ttlMs = Math.max(30_000, Number(opts.ttlMs || 10 * 60 * 1000))
  const maxEntries = Math.max(16, Number(opts.maxEntries || 128))
  const map = new Map() // key -> { boostUntil, hits, reason, updatedAt }

  const prune = () => {
    const now = Date.now()
    for (const [k, v] of map) {
      if (now > v.boostUntil) map.delete(k)
    }
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value
      if (!oldest) break
      map.delete(oldest)
    }
  }

  return {
    recordDrift(key, reason = 'late_refusal') {
      if (!key) return
      prune()
      const prev = map.get(key)
      const now = Date.now()
      map.set(key, {
        boostUntil: now + ttlMs,
        hits: (prev?.hits || 0) + 1,
        reason: String(reason),
        updatedAt: now,
      })
    },
    clearDrift(key) {
      if (!key) return
      map.delete(key)
    },
    getPolicy(key, baseReleaseLimit = 180) {
      if (!key) return { boosted: false, releaseCharLimit: baseReleaseLimit, preDetrigger: false, hits: 0 }
      const rec = map.get(key)
      if (!rec || Date.now() > rec.boostUntil) {
        if (rec) map.delete(key)
        return { boosted: false, releaseCharLimit: baseReleaseLimit, preDetrigger: false, hits: 0 }
      }
      return {
        boosted: true,
        releaseCharLimit: Math.max(baseReleaseLimit, 760),
        preDetrigger: true,
        hits: rec.hits,
        reason: rec.reason,
      }
    },
    getStats() {
      prune()
      return { activeBoostedLanes: map.size }
    },
  }
}

/**
 * 当 Gemini 最终兜底依然遭遇上游空输出（out=0, tools=0）且响应头尚未发送或已发 SSE 时，
 * 构造显式协议级可重试错误帧（严禁伪造空 STOP 诱发 IDE 报 "cannot both be empty"）。
 */
export function buildExplicitEmptyErrorSse(dialect = 'gemini', detail = 'UPSTREAM_EMPTY_OUTPUT') {
  const errObj = {
    error: {
      code: 503,
      status: 'UNAVAILABLE',
      message: `alice-proxy: upstream returned empty output (${detail}), safe to retry`,
      retryable: true,
    },
  }
  if (dialect === 'responses') {
    return `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'server_error', code: 'empty_upstream_output', message: errObj.error.message } })}\n\n`
  }
  return `data: ${JSON.stringify(errObj)}\n\n`
}
