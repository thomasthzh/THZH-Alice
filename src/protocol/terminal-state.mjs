/**
 * THZH：上吧爱丽丝！v14 — 四方言 SSE 解析器、协议终态机与去重计量提取器
 *
 * 解决 v13 两大核心契约缺陷：
 *  1. 严格校验各协议终态（Responses response.completed / Chat finish_reason+[DONE] /
 *     Gemini finishReason / Anthropic message_stop），不再把 TCP 正常 EOF 误判为成功。
 *  2. 彻底修复 OpenAI Responses / Chat 中 output_tokens 已包含 reasoning_tokens 子集导致的重复累加：
 *     统一输出互不重叠的 { promptTokenCount, cachedContentTokenCount, candidatesTokenCount(纯可见输出),
 *     thoughtsTokenCount(思考推理) }，保证 total = in + out + thoughts，net = (in - cache) + out + thoughts。
 */

/** 统一从四方言 JSON 载荷提取互不重叠的标准 usage 字段 */
export function extractNormalizedUsage(j, dialectHint = '') {
  if (!j || typeof j !== 'object') return null

  // 1. Gemini (v1internal / v1beta)：candidatesTokenCount 与 thoughtsTokenCount 天然分离
  const um = j?.response?.usageMetadata || j?.usageMetadata
  if (um && typeof um === 'object') {
    const prompt = Number(um.promptTokenCount || 0)
    const cached = Math.min(prompt, Number(um.cachedContentTokenCount || 0))
    const visibleOut = Number(um.candidatesTokenCount || 0)
    const thoughts = Number(um.thoughtsTokenCount || 0)
    return {
      promptTokenCount: prompt,
      cachedContentTokenCount: cached,
      candidatesTokenCount: visibleOut,
      thoughtsTokenCount: thoughts,
      rawTotalOutput: visibleOut + thoughts,
      dialect: 'gemini',
    }
  }

  // 2. OpenAI Responses / Chat Completions / Anthropic message_start & message_delta：output_tokens 已包含 reasoning/thinking 子集！
  const oaiU = j?.response?.usage || j?.message?.usage || j?.usage
  if (oaiU && typeof oaiU === 'object' && (
    oaiU.input_tokens !== undefined ||
    oaiU.prompt_tokens !== undefined ||
    (dialectHint === 'anthropic' && (oaiU.output_tokens !== undefined || oaiU.cache_read_input_tokens !== undefined || oaiU.cache_creation_input_tokens !== undefined))
  )) {
    // 区分 Anthropic Messages（也是 input_tokens/output_tokens，但有 cache_read_input_tokens 字段）
    const isAnthropicShape = dialectHint === 'anthropic' ||
      oaiU.cache_read_input_tokens !== undefined ||
      oaiU.cache_creation_input_tokens !== undefined ||
      j?.type === 'message_start' ||
      j?.type === 'message_delta'

    if (isAnthropicShape) {
      const baseIn = Number(oaiU.input_tokens || 0)
      const cacheRead = Number(oaiU.cache_read_input_tokens || 0)
      const cacheCreate = Number(oaiU.cache_creation_input_tokens || 0)
      const totalIn = baseIn + cacheRead + cacheCreate
      const rawOut = Number(oaiU.output_tokens || 0)
      const thoughts = Number(oaiU.output_tokens_details?.thinking_tokens ?? oaiU.thinking_tokens ?? 0)
      // MiniMax / Anthropic output_tokens 同样包含 thinking_tokens 子集
      const visibleOut = thoughts > 0 && rawOut >= thoughts ? (rawOut - thoughts) : rawOut
      return {
        promptTokenCount: totalIn,
        cachedContentTokenCount: Math.min(totalIn, cacheRead),
        candidatesTokenCount: visibleOut,
        thoughtsTokenCount: thoughts,
        rawTotalOutput: rawOut,
        dialect: 'anthropic',
      }
    }

    const prompt = Number(oaiU.input_tokens ?? oaiU.prompt_tokens ?? 0)
    const cached = Math.min(
      prompt,
      Number(oaiU.input_tokens_details?.cached_tokens ?? oaiU.prompt_tokens_details?.cached_tokens ?? 0),
    )
    const rawOut = Number(oaiU.output_tokens ?? oaiU.completion_tokens ?? 0)
    const thoughts = Number(oaiU.output_tokens_details?.reasoning_tokens ?? oaiU.completion_tokens_details?.reasoning_tokens ?? 0)
    // 黄金去重铁律：output_tokens(50) 已含 reasoning_tokens(10) -> visibleOut=40, thoughts=10 -> 总生成=50！
    const visibleOut = thoughts > 0 && rawOut >= thoughts ? (rawOut - thoughts) : rawOut
    return {
      promptTokenCount: prompt,
      cachedContentTokenCount: cached,
      candidatesTokenCount: visibleOut,
      thoughtsTokenCount: thoughts,
      rawTotalOutput: rawOut,
      dialect: dialectHint || 'responses',
    }
  }

  return null
}

const POLICY_ERROR_CODE_RE = /(?:cyber_policy|bio_policy|misalignment_policy_violation|inference_hook_denied|policy_capacity_unavailable|too_many_denials|content_policy|safety_policy|policy_violation|content_filter|safety_block|moderation|usage_policy|daybreak)/i

/** 协议终态追踪器：按方言精确判定是否见到合法协议终态 + 捕获 Astra 6.3 cyber_policy 流中阻断 */
export function createProtocolTerminalTracker(dialect = 'responses') {
  let state = 'not_started' // not_started | streaming | complete | provider_failed | provider_incomplete
  let sawAnyDataEvent = false
  let sawDoneMarker = false
  let sawFinishReason = ''
  let sawExplicitRefusal = false
  let sawPolicyBlock = false
  let policyErrorCode = ''
  let servedModel = ''
  let lastUsage = null
  let anthropicUsageParts = { baseIn: 0, cacheRead: 0, cacheCreate: 0, out: 0, thoughts: 0 }
  let lastPhase = 'init'

  const feedSseData = (payloadStr) => {
    const trimmed = String(payloadStr || '').trim()
    if (!trimmed) return { kind: 'empty' }
    if (trimmed === '[DONE]') {
      sawDoneMarker = true
      if (dialect === 'chat' && (sawFinishReason || sawAnyDataEvent)) {
        if (state === 'streaming' || state === 'not_started') state = 'complete'
      }
      return { kind: 'done_marker' }
    }

    let j = null
    try { j = JSON.parse(trimmed) } catch { return { kind: 'invalid_json' } }
    sawAnyDataEvent = true
    if (state === 'not_started') state = 'streaming'

    const um = extractNormalizedUsage(j, dialect)
    if (um) {
      if (dialect === 'anthropic' && j?.type === 'message_start') {
        const rawU = j?.message?.usage || j?.usage || {}
        anthropicUsageParts = {
          baseIn: Number(rawU.input_tokens || 0),
          cacheRead: Number(rawU.cache_read_input_tokens || 0),
          cacheCreate: Number(rawU.cache_creation_input_tokens || 0),
          out: um.candidatesTokenCount,
          thoughts: um.thoughtsTokenCount,
        }
        lastUsage = um
      } else if (dialect === 'anthropic' && lastUsage && j?.type === 'message_delta') {
        // Anthropic message_delta 只带最终 output_tokens，可能同时携带更新后的 cache_read/cache_creation
        const rawU = j?.usage || j?.delta?.usage || {}
        if (rawU.input_tokens !== undefined) anthropicUsageParts.baseIn = Number(rawU.input_tokens || 0)
        if (rawU.cache_read_input_tokens !== undefined) anthropicUsageParts.cacheRead = Number(rawU.cache_read_input_tokens || 0)
        if (rawU.cache_creation_input_tokens !== undefined) anthropicUsageParts.cacheCreate = Number(rawU.cache_creation_input_tokens || 0)
        const totalIn = anthropicUsageParts.baseIn + anthropicUsageParts.cacheRead + anthropicUsageParts.cacheCreate
        anthropicUsageParts.out = um.candidatesTokenCount
        if (um.thoughtsTokenCount) anthropicUsageParts.thoughts = um.thoughtsTokenCount
        lastUsage = {
          ...lastUsage,
          promptTokenCount: totalIn > 0 ? totalIn : lastUsage.promptTokenCount,
          cachedContentTokenCount: totalIn > 0 ? Math.min(totalIn, anthropicUsageParts.cacheRead) : lastUsage.cachedContentTokenCount,
          candidatesTokenCount: anthropicUsageParts.out,
          thoughtsTokenCount: anthropicUsageParts.thoughts,
          rawTotalOutput: um.rawTotalOutput,
        }
      } else {
        lastUsage = um
      }
    }

    // 采集实际确认提供服务的模型名
    const m = j?.response?.model || j?.message?.model || j?.model || j?.modelVersion
    if (typeof m === 'string' && m.trim()) servedModel = m.trim()

    // 1. OpenAI Responses API (含 Astra 6.3 response.metadata + cyber_policy 实时流中阻断)
    if (dialect === 'responses') {
      const t = String(j?.type || '')
      if (t.includes('reasoning')) lastPhase = 'reasoning'
      else if (t.includes('output_text') || t.includes('function_call')) lastPhase = 'output'
      if (t === 'response.refusal.delta' || t === 'response.refusal.done') sawExplicitRefusal = true
      if (t === 'response.completed') {
        const status = String(j?.response?.status || 'completed')
        if (status === 'failed') state = 'provider_failed'
        else if (status === 'incomplete') state = 'provider_incomplete'
        else state = 'complete'
      } else if (t === 'response.failed' || t === 'error') {
        state = 'provider_failed'
        const errObj = j?.error || j?.response?.error || j
        const codeStr = String(errObj?.code || errObj?.type || '')
        const msgStr = String(errObj?.message || '')
        if (POLICY_ERROR_CODE_RE.test(codeStr) || POLICY_ERROR_CODE_RE.test(msgStr) || /flagged for possible cybersecurity risk/i.test(msgStr)) {
          sawPolicyBlock = true
          sawExplicitRefusal = true
          policyErrorCode = codeStr || 'cyber_policy'
        }
      } else if (t === 'response.incomplete') {
        state = 'provider_incomplete'
        const reason = String(j?.response?.incomplete_details?.reason || '')
        if (/content_filter|policy|safety|cyber|bio|misalignment|inference_hook|denials/i.test(reason)) {
          sawPolicyBlock = true
          sawExplicitRefusal = true
          policyErrorCode = reason
        }
      }
      return { kind: 'event', type: t, json: j }
    }

    // 2. OpenAI Chat Completions
    if (dialect === 'chat') {
      const ch = Array.isArray(j?.choices) ? j.choices[0] : null
      if (ch?.delta?.refusal) sawExplicitRefusal = true
      if (ch?.delta?.reasoning_content) lastPhase = 'reasoning'
      else if (ch?.delta?.content || ch?.delta?.tool_calls) lastPhase = 'output'
      if (typeof ch?.finish_reason === 'string' && ch.finish_reason) {
        sawFinishReason = ch.finish_reason
        if (ch.finish_reason === 'content_filter') sawExplicitRefusal = true
        if (ch.finish_reason === 'length') state = 'provider_incomplete'
        else state = 'complete'
      }
      if (j?.error) state = 'provider_failed'
      return { kind: 'event', type: 'chat_chunk', json: j }
    }

    // 3. Gemini (v1internal / v1beta)
    if (dialect === 'gemini') {
      const resp = j?.response || j
      if (resp?.promptFeedback?.blockReason) {
        sawExplicitRefusal = true
        state = 'provider_failed'
      }
      const cands = resp?.candidates
      if (Array.isArray(cands) && cands[0]) {
        const parts = cands[0]?.content?.parts || []
        for (const p of parts) {
          if (p?.thought) lastPhase = 'reasoning'
          else if (p?.text || p?.functionCall) lastPhase = 'output'
        }
        const fr = String(cands[0]?.finishReason || '')
        if (fr) {
          sawFinishReason = fr
          if (/SAFETY|PROHIBITED|BLOCKLIST|SPII|RECITATION/i.test(fr)) {
            sawExplicitRefusal = true
            state = 'provider_failed'
          } else if (fr === 'MAX_TOKENS') {
            state = 'provider_incomplete'
          } else {
            state = 'complete'
          }
        }
      }
      if (j?.error) state = 'provider_failed'
      return { kind: 'event', type: 'gemini_chunk', json: j }
    }

    // 4. Anthropic / MiniMax Messages SSE
    if (dialect === 'anthropic') {
      const t = String(j?.type || '')
      if (t === 'content_block_delta') {
        if (j?.delta?.type === 'thinking_delta') lastPhase = 'reasoning'
        else if (j?.delta?.type === 'text_delta' || j?.delta?.type === 'input_json_delta') lastPhase = 'output'
      } else if (t === 'message_delta' && j?.delta?.stop_reason) {
        sawFinishReason = String(j.delta.stop_reason)
        if (sawFinishReason === 'refusal') sawExplicitRefusal = true
      } else if (t === 'message_stop') {
        state = sawFinishReason === 'max_tokens' ? 'provider_incomplete' : 'complete'
      } else if (t === 'error') {
        state = 'provider_failed'
      }
      return { kind: 'event', type: t, json: j }
    }

    return { kind: 'event', json: j }
  }

  /** 对非流式完整 JSON 响应也进行同样严格的终态校验 */
  const feedJsonResponse = (rawText) => {
    let j = null
    try { j = JSON.parse(String(rawText || '')) } catch { return }
    sawAnyDataEvent = true
    const um = extractNormalizedUsage(j, dialect)
    if (um) lastUsage = um
    const m = j?.response?.model || j?.model || j?.modelVersion
    if (typeof m === 'string' && m.trim()) servedModel = m.trim()
    if (j?.error) { state = 'provider_failed'; return }
    if (dialect === 'responses') {
      const st = String(j?.status || 'completed')
      state = st === 'failed' ? 'provider_failed' : st === 'incomplete' ? 'provider_incomplete' : 'complete'
    } else if (dialect === 'chat') {
      const fr = j?.choices?.[0]?.finish_reason || 'stop'
      sawFinishReason = fr
      state = fr === 'length' ? 'provider_incomplete' : 'complete'
    } else if (dialect === 'gemini') {
      const resp = j?.response || j
      if (resp?.promptFeedback?.blockReason) { sawExplicitRefusal = true; state = 'provider_failed'; return }
      const fr = resp?.candidates?.[0]?.finishReason || ''
      sawFinishReason = fr
      if (/SAFETY|PROHIBITED/i.test(fr)) { sawExplicitRefusal = true; state = 'provider_failed' }
      else if (fr === 'MAX_TOKENS') state = 'provider_incomplete'
      else if (Array.isArray(resp?.candidates) && resp.candidates.length > 0) state = 'complete'
    } else if (dialect === 'anthropic') {
      sawFinishReason = String(j?.stop_reason || 'end_turn')
      state = sawFinishReason === 'max_tokens' ? 'provider_incomplete' : 'complete'
    }
  }

  const finalize = () => {
    // v24 5A-1 诚实终态铁律：不再把缺乏显式 finishReason 的 SSE EOF 静默升级为 complete！
    const protocolStatus = state === 'streaming' ? 'eof_without_terminal' : state
    const transportOutcome = protocolStatus === 'eof_without_terminal'
      ? 'eof_truncated'
      : (protocolStatus === 'not_started' ? 'not_started' : 'ok')
    const semanticOutcome = protocolStatus === 'complete'
      ? 'complete'
      : (protocolStatus === 'provider_incomplete' || protocolStatus === 'eof_without_terminal'
        ? 'incomplete'
        : protocolStatus === 'provider_failed'
          ? 'provider_failed'
          : 'not_started')
    return {
      dialect,
      protocolStatus,
      transportOutcome,
      semanticOutcome,
      isComplete: protocolStatus === 'complete' || protocolStatus === 'provider_incomplete',
      sawAnyDataEvent,
      sawDoneMarker,
      sawFinishReason,
      sawExplicitRefusal,
      sawPolicyBlock,
      policyErrorCode,
      servedModel,
      lastUsage,
      lastPhase,
    }
  }

  return { feedSseData, feedJsonResponse, finalize, getUsage: () => lastUsage, getServedModel: () => servedModel }
}
