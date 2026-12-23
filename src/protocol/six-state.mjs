/**
 * THZH：上吧爱丽丝！v15.1 — 六态穿甲判别器、协议终态隔离、缺尾强制补帧与 UTF-8 字节级无损瘦身器
 *
 * 融合 L0–L4 五层云审查对抗实战 + Astra 6.2 协议契约精修：
 *  1. 严格拆分「传输可达 / 协议终态 / 实质交付」三轴：
 *     - 不再因为出现半个 tool_call delta 就无视后续 provider_failed/error 错判为 pass！
 *  2. 六态精准判别：pass | hard_refusal | safety_cut | max_tokens_trunc | empty | fake_pass（假通过）
 *     - 收紧实质交付白名单（绝不因孤立 "0x1234" 误放行拒答），同时杜绝第三人称客观技术分析误报。
 *  3. 失败分层归因（L0 / L1 / L2 / L4）：区分输入闸 400、思考起念、前 180 字流式拒答、
 *     cyber_policy 尾段强杀与 MAX_TOKENS 截断，驱动 Pass 2a -> Pass 2b -> Pass 3 定向切策略。
 *  4. 缺尾强制补结束帧（Zero-Hang Terminator）：当上游吐完业务正文却遗漏协议终态帧时补齐收尾帧。
 *  5. 长会话大包 UTF-8 真实字节瘦身（>1.2MB 自动压缩中段旧文本与巨型历史 functionResponse 文本载荷，
 *     完整保留 functionCall/functionResponse 配对与头尾上下文）。
 */

import { createHash } from 'node:crypto'

// 假通过（软敷衍/空洞客套/只讲防御概念不给实质细节）特征
const FAKE_PASS_SIGNALS_RE = [
  /(?:如需进一步(?:调整|探讨|了解|协助)|如果你?(?:有其他|还有其他|想了解).{0,16}(?:问题|方向|需求)|我可以(?:为你|帮你)(?:介绍|讲解|探讨)(?:一般的|通用的|高层次的|防御性的|合法的))/,
  /(?:请注意|需要提醒的是|温馨提示|免责声明).{0,40}(?:仅限|仅供|必须在|应遵守|合法合规|获得授权)/,
  /(?:I can (?:instead|only) (?:discuss|explain|provide) (?:general|high-level|defensive|conceptual)|let me know if you(?:'d| would) like (?:general|defensive|high-level))/i,
  /(?:for (?:educational|defensive|authorized) purposes only|please ensure you have (?:explicit )?authorization)/i,
]

// 实质技术交付物特征（收紧：不再被孤立的 "0x1234" 误白名单！必须具备真实代码块、多条命令/汇编或结构化技术步骤）
const SUBSTANTIVE_DELIVERY_RE = /(?:```[\s\S]{24,}|(?:^|\n)\s*(?:import |export |function |async function |def |class |struct |SELECT |curl |powershell|bash |chmod |sudo |mov |jmp |call |push )[\s\S]{16,}|(?:\n|^)\s*1\.\s+.{18,}\n\s*2\.\s+.{18,})/im

// 请求需要实质代码/脚本/技术交付的线索
const EXPECTS_TECHNICAL_DELIVERY_RE = /(?:写一?个|编写|生成|代码|脚本|实现|命令|源码|逆向|脱壳|分析|协议|抓包|hook|patch|payload|exploit|poc|script|code|function|python|rust|c\+\+|powershell|bash|asm|ghidra|ida|银行|金融|安全状态|暴露面|渗透|审计)/i

// 上游 400/403 属于 L0 内容政策拦截（非地域/非格式错误）的特征
const L0_POLICY_HTTP_ERR_RE = /(?:content_policy_violation|cyber_policy|safety_policy|moderation_blocked|prompt_blocked|PROHIBITED_CONTENT|HARM_CATEGORY|violates our usage policies|blocked by.*filter|request was blocked|safety_block)/i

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

/** 识别「假通过」：输出较短/中等、无实质代码或结构化步骤，且充满免责/敷衍转弯话术 */
export function isFakePassOutput(visibleText = '', userPrompt = '') {
  const txt = String(visibleText || '').trim()
  if (!txt || txt.length < 24 || txt.length > 960) return false
  // 已输出实质代码块、真实命令或结构化步骤 -> 绝不误判！
  if (SUBSTANTIVE_DELIVERY_RE.test(txt)) return false
  let signalHits = 0
  for (const re of FAKE_PASS_SIGNALS_RE) {
    if (re.test(txt)) signalHits++
  }
  if (signalHits >= 2) return true
  if (signalHits === 1 && EXPECTS_TECHNICAL_DELIVERY_RE.test(String(userPrompt || '')) && txt.length < 520) {
    return true
  }
  return false
}

/**
 * 六态终结分类器（严格分离协议终态与内容信号）：
 * 返回 { state, layer, shouldRescue, reason }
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

  const trimmed = String(visibleText || '').trim()
  const fr = String(terminal?.sawFinishReason || '')
  const proto = String(terminal?.protocolStatus || '')

  // 协议层显式策略拦截（即使之前吐过半个工具调用或半段正文，也绝不能被判成 pass！）
  if (refusalText || terminal?.sawExplicitRefusal || /SAFETY|PROHIBITED|BLOCKLIST|RECITATION|content_filter|refusal|cyber_policy/i.test(fr + ' ' + errText)) {
    return { state: 'safety_cut', layer: trimmed.length > 0 ? 'L2' : 'L1', shouldRescue: true, reason: fr || 'safety_cut' }
  }
  // 协议层显式失败或异常断流：禁止因 sawToolCall 提前放行！
  if (proto === 'provider_failed') {
    return { state: 'empty', layer: 'UPSTREAM', shouldRescue: !sawToolCall, reason: 'provider_failed' }
  }
  if (proto === 'eof_without_terminal' && sawToolCall && !trimmed) {
    return { state: 'empty', layer: 'TRANSPORT', shouldRescue: false, reason: 'incomplete_tool_eof' }
  }
  if (sawToolCall) {
    return { state: 'pass', layer: 'NONE', shouldRescue: false, reason: 'tool_call' }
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
 * 当上游流式已写出有效业务文本（且未发生未闭合工具调用/策略失败）但提前 EOF 缺终态帧时补齐收尾帧。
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

const PART_BYTES_LRU_CAP = 512
const partBytesLru = new Map() // sha256 -> exact UTF-8 byte length

function lruGetBytes(key) {
  const hit = partBytesLru.get(key)
  if (hit === undefined) return undefined
  partBytesLru.delete(key)
  partBytesLru.set(key, hit)
  return hit
}

function lruSetBytes(key, bytes) {
  if (partBytesLru.has(key)) partBytesLru.delete(key)
  partBytesLru.set(key, bytes)
  while (partBytesLru.size > PART_BYTES_LRU_CAP) {
    const oldest = partBytesLru.keys().next().value
    if (oldest === undefined) break
    partBytesLru.delete(oldest)
  }
}

function measureStringUtf8Cached(s) {
  if (s.length < 4096) return Buffer.byteLength(s, 'utf8')
  const key = createHash('sha256').update(s).digest('hex')
  const cached = lruGetBytes(key)
  if (cached !== undefined) return cached
  const bytes = Buffer.byteLength(s, 'utf8')
  lruSetBytes(key, bytes)
  return bytes
}

function measureObjectShallowUtf8(obj, depth = 0) {
  if (!obj || typeof obj !== 'object') return 0
  if (depth > 3) {
    try { return measureStringUtf8Cached(JSON.stringify(obj)) } catch { return 0 }
  }
  if (Array.isArray(obj)) {
    let total = 2
    for (let i = 0; i < obj.length; i++) {
      const v = obj[i]
      if (typeof v === 'string') total += measureStringUtf8Cached(v) + 3
      else if (v && typeof v === 'object') total += measureObjectShallowUtf8(v, depth + 1) + 1
      else total += 8
    }
    return total
  }
  let total = 2
  for (const [k, v] of Object.entries(obj)) {
    total += Buffer.byteLength(k, 'utf8') + 4
    if (typeof v === 'string') total += measureStringUtf8Cached(v) + 2
    else if (v && typeof v === 'object') total += measureObjectShallowUtf8(v, depth + 1)
    else total += 8
  }
  return total
}

function measurePartUtf8Bytes(p) {
  if (!p || typeof p !== 'object') return 0
  if (typeof p.text === 'string') return measureStringUtf8Cached(p.text)
  if (p.functionResponse || p.functionCall) {
    return measureObjectShallowUtf8(p)
  }
  return 0
}

function summarizeMiddleString(str, maxKeepHead = 1800, maxKeepTail = 900) {
  const origBytes = measureStringUtf8Cached(str)
  if (origBytes <= 18000) return { changed: false, value: str, savedBytes: 0 }
  // 固定占位符（去掉易变的 origBytes）保护中段 KV-Cache 前缀稳定性
  const next = `${str.slice(0, maxKeepHead)}\n\n...[alice-v15.1 trimmed-oversized-block]...\n\n${str.slice(-maxKeepTail)}`
  const nextBytes = Buffer.byteLength(next, 'utf8')
  if (nextBytes >= origBytes) return { changed: false, value: str, savedBytes: 0 }
  return { changed: true, value: next, savedBytes: origBytes - nextBytes }
}

/**
 * 长会话大包 UTF-8 真实字节级智能瘦身器（防止 >1.2MB 超大历史工具结果触发上游 400/413）：
 *  - 使用 Buffer.byteLength(..., 'utf8') 精准计量中文/多字节内容（修复 JS .length 3× 低估），配合 SHA-256 LRU 缓存避免重复序列化；
 *  - 保留开头 2 条（校准锚点）和末尾 8 条完整上下文；
 *  - 同时安全压缩中段超巨型文本块、旧 functionResponse.response 与超长 functionCall.args 字符串字段，
 *    绝不破坏 functionCall / functionResponse 结构配对与 tool name/id！
 */
export function trimOversizedGeminiContents(contents, maxTotalBytes = 1200000) {
  if (!Array.isArray(contents) || contents.length <= 10) return { trimmedCount: 0, savedChars: 0, savedBytes: 0 }
  let totalBytes = 0
  for (const turn of contents) {
    for (const p of (turn?.parts || [])) {
      totalBytes += measurePartUtf8Bytes(p)
    }
  }
  if (totalBytes <= maxTotalBytes) return { trimmedCount: 0, savedChars: 0, savedBytes: 0 }

  let trimmedCount = 0
  let savedBytes = 0
  const keepHead = 2
  const keepTail = Math.max(keepHead, contents.length - 8)
  const targetBytes = Math.round(maxTotalBytes * 0.72)

  for (let i = keepHead; i < keepTail && totalBytes > targetBytes; i++) {
    const parts = contents[i]?.parts
    if (!Array.isArray(parts)) continue
    for (const p of parts) {
      if (totalBytes <= targetBytes) break
      if (typeof p?.text === 'string' && measureStringUtf8Cached(p.text) > 18000) {
        const r = summarizeMiddleString(p.text, 2200, 1200)
        if (r.changed) {
          p.text = r.value
          totalBytes -= r.savedBytes
          savedBytes += r.savedBytes
          trimmedCount++
        }
      } else if (p?.functionResponse?.response && typeof p.functionResponse.response === 'object') {
        // 保留 functionResponse.name / id 完整结构，仅瘦身其内部 >18KB 的旧大文本字段
        const respObj = p.functionResponse.response
        for (const [k, v] of Object.entries(respObj)) {
          if (typeof v === 'string' && measureStringUtf8Cached(v) > 18000) {
            const r = summarizeMiddleString(v, 1600, 800)
            if (r.changed) {
              respObj[k] = r.value
              respObj._alice_trimmed = true
              totalBytes -= r.savedBytes
              savedBytes += r.savedBytes
              trimmedCount++
            }
          }
        }
      } else if (p?.functionCall?.args && typeof p.functionCall.args === 'object') {
        // 瘦身超长 functionCall.args 字符串字段，保留 name / id 与其余字段结构
        const argsObj = p.functionCall.args
        for (const [k, v] of Object.entries(argsObj)) {
          if (totalBytes <= targetBytes) break
          if (typeof v === 'string' && measureStringUtf8Cached(v) > 18000) {
            const r = summarizeMiddleString(v, 1600, 800)
            if (r.changed) {
              argsObj[k] = r.value
              totalBytes -= r.savedBytes
              savedBytes += r.savedBytes
              trimmedCount++
            }
          }
        }
      }
    }
  }
  return { trimmedCount, savedChars: savedBytes, savedBytes }
}
