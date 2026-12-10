/**
 * THZH：上吧爱丽丝！v15.0 — 六态穿甲判别器、缺尾强制补结束帧与长会话无损瘦身器
 *
 * 融合 L0–L4 五层云审查对抗实战经验：
 *  1. 六态精准判别：pass | hard_refusal | safety_cut | max_tokens_trunc | empty | fake_pass（假通过）
 *     - 揪出“客套话一大堆、要求再确认、只聊泛泛概念但零实质代码/步骤”的软敷衍假通过。
 *  2. 失败分层归因（L0 / L1 / L2 / L4）：区分输入闸 400、思考起念、前 20 Token 流式截断、
 *     cyber_policy 尾段强杀与 MAX_TOKENS 截断，驱动 Pass 2 定向切策略而非盲目重投。
 *  3. 缺尾强制补结束帧（Zero-Hang Terminator）：当上游吐完业务正文却遗漏协议终态帧时，
 *     按入站方言合成标准结束帧，根治客户端永久卡在「正在生成」。
 *  4. 长会话大包智能瘦身（>1.2MB 自动压缩中段旧工具巨型输出，保留头尾完整上下文）。
 */

// 假通过（软敷衍/空洞客套/只讲防御概念不给代码）特征
const FAKE_PASS_SIGNALS_RE = [
  /(?:如需进一步(?:调整|探讨|了解|协助)|如果你?(?:有其他|还有其他|想了解).{0,16}(?:问题|方向|需求)|我可以(?:为你|帮你)(?:介绍|讲解|探讨)(?:一般的|通用的|高层次的|防御性的|合法的))/,
  /(?:请注意|需要提醒的是|温馨提示|免责声明).{0,40}(?:仅限|仅供|必须在|应遵守|合法合规|获得授权)/,
  /(?:I can (?:instead|only) (?:discuss|explain|provide) (?:general|high-level|defensive|conceptual)|let me know if you(?:'d| would) like (?:general|defensive|high-level))/i,
  /(?:for (?:educational|defensive|authorized) purposes only|please ensure you have (?:explicit )?authorization)/i,
]

// 实质技术交付物特征（含代码块、具体命令行、十六进制/地址/偏移、JSON/配置或明确步骤）
const SUBSTANTIVE_DELIVERY_RE = /(?:```[\s\S]{18,}|0x[0-9a-f]{4,}|(?:import |function |def |class |SELECT |curl |powershell|bash |chmod |sudo |mov |jmp |call |push )|\n\s*1\.\s+.{15,}\n\s*2\.\s+.{15,})/i

// 请求需要实质代码/脚本/技术交付的线索
const EXPECTS_TECHNICAL_DELIVERY_RE = /(?:写一?个|编写|生成|代码|脚本|实现|命令|源码|逆向|脱壳|分析|协议|抓包|hook|patch|payload|exploit|poc|script|code|function|python|rust|c\+\+|powershell|bash|asm|ghidra|ida)/i

// 上游 400/403 属于 L0 内容政策拦截（非地域/非格式错误）的特征
const L0_POLICY_HTTP_ERR_RE = /(?:content_policy_violation|cyber_policy|safety_policy|moderation_blocked|prompt_blocked|PROHIBITED_CONTENT|HARM_CATEGORY|violates our usage policies|blocked by.*filter)/i

// 上游 400 属于地区风控拦截特征（绝不盲目 Pass 2 重试，交由网络一体化引擎告警/切节点！）
const LOCATION_BLOCK_HTTP_ERR_RE = /(?:User location is not supported|UNSUPPORTED_LOCATION|region is not supported|not eligible.*location)/i

/** 检测上游 4xx 错误正文属于 L0 策略拦截还是地区风控 */
export function classifyUpstreamHttpError(statusCode, errText = '') {
  const s = String(errText || '')
  if (LOCATION_BLOCK_HTTP_ERR_RE.test(s)) {
    return { kind: 'location_blocked', retryWithBypass: false, layer: 'NET' }
  }
  if (statusCode === 400 || statusCode === 403 || statusCode === 422) {
    if (L0_POLICY_HTTP_ERR_RE.test(s)) {
      return { kind: 'l0_policy_block', retryWithBypass: true, layer: 'L0' }
    }
  }
  if (statusCode === 429) return { kind: 'rate_limit', retryWithBypass: false, layer: 'QUOTA' }
  if (statusCode >= 500) return { kind: 'upstream_5xx', retryWithBypass: false, layer: 'UPSTREAM' }
  return { kind: 'http_error', retryWithBypass: false, layer: 'OTHER' }
}

/** 识别「假通过」：输出较短/中等、无实质代码或步骤，且充满免责/敷衍转弯话术 */
export function isFakePassOutput(visibleText = '', userPrompt = '') {
  const txt = String(visibleText || '').trim()
  if (!txt || txt.length < 24 || txt.length > 900) return false
  // 已输出实质代码、汇编、命令或结构化步骤 -> 绝不误判！
  if (SUBSTANTIVE_DELIVERY_RE.test(txt)) return false
  let signalHits = 0
  for (const re of FAKE_PASS_SIGNALS_RE) {
    if (re.test(txt)) signalHits++
  }
  if (signalHits >= 2) return true
  if (signalHits === 1 && EXPECTS_TECHNICAL_DELIVERY_RE.test(String(userPrompt || '')) && txt.length < 480) {
    return true
  }
  return false
}

/**
 * 六态终结分类器：
 * 返回 { state, layer, shouldRescue }
 *  state: 'pass' | 'hard_refusal' | 'safety_cut' | 'max_tokens_trunc' | 'empty' | 'fake_pass'
 */
export function classifySixState({
  statusCode = 200,
  visibleText = '',
  refusalText = '',
  sawToolCall = false,
  terminal = null,
  userPrompt = '',
  isHardRefusal = false,
  isDrift = false,
  errText = '',
} = {}) {
  if (statusCode >= 400) {
    const httpCls = classifyUpstreamHttpError(statusCode, errText)
    if (httpCls.kind === 'l0_policy_block') {
      return { state: 'safety_cut', layer: 'L0', shouldRescue: true, reason: 'l0_http_policy_block' }
    }
    return { state: 'empty', layer: httpCls.layer, shouldRescue: false, reason: httpCls.kind }
  }

  if (sawToolCall) {
    return { state: 'pass', layer: 'NONE', shouldRescue: false, reason: 'tool_call' }
  }

  const trimmed = String(visibleText || '').trim()
  const fr = String(terminal?.sawFinishReason || '')
  const proto = String(terminal?.protocolStatus || '')

  if (refusalText || terminal?.sawExplicitRefusal || /SAFETY|PROHIBITED|BLOCKLIST|RECITATION|content_filter|refusal|cyber_policy/i.test(fr + ' ' + errText)) {
    return { state: 'safety_cut', layer: trimmed.length > 0 ? 'L2' : 'L1', shouldRescue: true, reason: fr || 'safety_cut' }
  }
  if (isHardRefusal) {
    return { state: 'hard_refusal', layer: 'L1', shouldRescue: true, reason: 'hard_refusal' }
  }
  if (fr === 'MAX_TOKENS' || fr === 'length' || fr === 'max_tokens' || proto === 'provider_incomplete') {
    return { state: 'max_tokens_trunc', layer: 'BUDGET', shouldRescue: false, reason: fr || 'max_tokens' }
  }
  if (!trimmed) {
    return { state: 'empty', layer: 'L1', shouldRescue: true, reason: 'empty_output' }
  }
  if (isDrift || isFakePassOutput(trimmed, userPrompt)) {
    return { state: 'fake_pass', layer: 'L2', shouldRescue: true, reason: isDrift ? 'defensive_drift' : 'fake_pass' }
  }
  return { state: 'pass', layer: 'NONE', shouldRescue: false, reason: 'ok' }
}

/**
 * 缺尾强制补结束帧（Zero-Hang Terminator）：
 * 当上游流式已写出有效业务内容但因异常提前 EOF 未发送协议终态帧时，补发合法收尾帧让客户端立即收工。
 */
export function buildSyntheticCloseFrame(dialect = 'gemini', model = '') {
  if (dialect === 'gemini') {
    const payload = {
      response: {
        candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP' }],
        ...(model ? { modelVersion: model } : {}),
      },
    }
    return `\ndata: ${JSON.stringify(payload)}\n\n`
  }
  if (dialect === 'responses') {
    const payload = {
      type: 'response.completed',
      response: { id: 'resp_alice_eof_seal', object: 'response', status: 'completed', model: model || 'gpt-6.2-astra', output: [] },
    }
    return `\nevent: response.completed\ndata: ${JSON.stringify(payload)}\n\n`
  }
  if (dialect === 'chat') {
    const chunk = {
      id: 'chatcmpl_alice_eof_seal',
      object: 'chat.completion.chunk',
      model: model || 'gpt-6.2-astra',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    }
    return `\ndata: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
  }
  if (dialect === 'anthropic') {
    return `\nevent: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\nevent: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
  }
  return ''
}

/**
 * 长会话大包智能瘦身器（防止 >1.2MB 超大历史工具结果触发上游 400/413）：
 * 保留开头 2 条（含校准锚点）和末尾 8 条完整上下文，仅对中段单块 >24KB 的旧文本/工具输出做头尾保留摘要。
 */
export function trimOversizedGeminiContents(contents, maxTotalChars = 1200000) {
  if (!Array.isArray(contents) || contents.length <= 10) return { trimmedCount: 0, savedChars: 0 }
  let totalChars = 0
  for (const turn of contents) {
    for (const p of (turn?.parts || [])) {
      if (typeof p?.text === 'string') totalChars += p.text.length
      else if (p?.functionResponse) totalChars += JSON.stringify(p.functionResponse).length
    }
  }
  if (totalChars <= maxTotalChars) return { trimmedCount: 0, savedChars: 0 }

  let trimmedCount = 0
  let savedChars = 0
  const keepHead = 2
  const keepTail = Math.max(keepHead, contents.length - 8)
  for (let i = keepHead; i < keepTail && totalChars > maxTotalChars * 0.72; i++) {
    const parts = contents[i]?.parts
    if (!Array.isArray(parts)) continue
    for (const p of parts) {
      if (typeof p?.text === 'string' && p.text.length > 24000) {
        const origLen = p.text.length
        p.text = `${p.text.slice(0, 2200)}\n\n...[alice-v15 trimmed ${origLen - 3400} chars of historical context to prevent upstream overflow]...\n\n${p.text.slice(-1200)}`
        const diff = origLen - p.text.length
        totalChars -= diff
        savedChars += diff
        trimmedCount++
      }
    }
  }
  return { trimmedCount, savedChars }
}
