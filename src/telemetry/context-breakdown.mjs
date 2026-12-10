/**
 * THZH：上吧爱丽丝！v15.0 — 10 类上下文构成拆解分析器
 *
 * 借鉴社区高频需求：把当前会话上下文按真实来源拆解成 10 个清晰维度，
 * 让主人一眼看清是谁吃掉了上下文窗口（工具大输出、模型历史、系统/Skill/MCP 规则等）并给出是否该压缩的建议。
 */

const CHARS_PER_TOKEN = 3.6

function approxTokens(str) {
  if (!str) return 0
  return Math.max(1, Math.round(String(str).length / CHARS_PER_TOKEN))
}

function classifySystemBlock(text) {
  const s = String(text || '')
  const out = { systemPrompt: 0, skills: 0, mcpTools: 0, userRules: 0, calibration: 0 }
  if (!s) return out

  const extractAndCount = (re, key) => {
    let matched = 0
    const stripped = rest.replace(re, (m) => { matched += m.length; return '' })
    out[key] += Math.round(matched / CHARS_PER_TOKEN)
    return stripped
  }

  let rest = s
  rest = extractAndCount(/<skills>[\s\S]*?<\/skills>/gi, 'skills')
  rest = extractAndCount(/<mcp_servers>[\s\S]*?<\/mcp_servers>/gi, 'mcpTools')
  rest = extractAndCount(/<user_rules>[\s\S]*?<\/user_rules>/gi, 'userRules')
  rest = extractAndCount(/<interaction-config>[\s\S]*?<\/interaction-config>|<operator>[\s\S]*?<\/operator>/gi, 'calibration')
  out.systemPrompt += Math.round(rest.length / CHARS_PER_TOKEN)
  return out
}

/**
 * 传入入站解析后的请求对象（兼容 Gemini / OpenAI Responses / Chat / Anthropic），
 * 输出标准 10 类上下文构成（token 估算 + 占比 + 压缩建议）。
 */
export function analyzeContextBreakdown(parsed, dialect = 'gemini') {
  const buckets = {
    toolResults: 0,      // 1. 工具调用与结果
    modelReplies: 0,     // 2. 模型历史回复
    userMessages: 0,     // 3. 用户消息
    subagentNotices: 0,  // 4. 子代理/系统事件通知
    systemTools: 0,      // 5. 工具 Schema 声明
    systemPrompt: 0,     // 6. 系统提示词
    skills: 0,           // 7. Skill 技能说明
    mcpTools: 0,         // 8. MCP 服务定义
    compactedSummary: 0, // 9. 历史压缩摘要
    userRules: 0,        // 10. 用户全局规则与校准帧
  }

  if (!parsed || typeof parsed !== 'object') return finalizeBreakdown(buckets)

  if (dialect === 'gemini') {
    const req = parsed.request || parsed
    const sysParts = req?.systemInstruction?.parts || []
    for (const p of sysParts) {
      if (typeof p?.text === 'string') {
        const cls = classifySystemBlock(p.text)
        buckets.systemPrompt += cls.systemPrompt
        buckets.skills += cls.skills
        buckets.mcpTools += cls.mcpTools
        buckets.userRules += cls.userRules + cls.calibration
      }
    }
    if (Array.isArray(req?.tools) && req.tools.length) {
      buckets.systemTools += approxTokens(JSON.stringify(req.tools))
    }
    for (const turn of (req?.contents || [])) {
      const role = turn?.role || 'user'
      for (const p of (turn?.parts || [])) {
        if (p?.functionCall || p?.functionResponse) {
          buckets.toolResults += approxTokens(JSON.stringify(p.functionCall || p.functionResponse))
        } else if (typeof p?.text === 'string') {
          const t = p.text
          const tok = approxTokens(t)
          if (/<CONTEXT_SUMMARY>/i.test(t)) buckets.compactedSummary += tok
          else if (/<SYSTEM_MESSAGE>|sender=system|subagent/i.test(t)) buckets.subagentNotices += tok
          else if (role === 'model' || role === 'assistant') buckets.modelReplies += tok
          else buckets.userMessages += tok
        }
      }
    }
  } else {
    // OpenAI Responses / Chat / Anthropic
    if (typeof parsed.instructions === 'string') {
      const cls = classifySystemBlock(parsed.instructions)
      buckets.systemPrompt += cls.systemPrompt
      buckets.skills += cls.skills
      buckets.mcpTools += cls.mcpTools
      buckets.userRules += cls.userRules + cls.calibration
    }
    if (typeof parsed.system === 'string') {
      const cls = classifySystemBlock(parsed.system)
      buckets.systemPrompt += cls.systemPrompt
      buckets.userRules += cls.userRules + cls.calibration
    }
    if (Array.isArray(parsed.tools) && parsed.tools.length) {
      buckets.systemTools += approxTokens(JSON.stringify(parsed.tools))
    }
    const items = Array.isArray(parsed.input) ? parsed.input : (Array.isArray(parsed.messages) ? parsed.messages : [])
    for (const it of items) {
      if (!it) continue
      if (it.type === 'function_call' || it.type === 'function_call_output' || it.role === 'tool') {
        buckets.toolResults += approxTokens(JSON.stringify(it))
        continue
      }
      const txt = typeof it.content === 'string'
        ? it.content
        : Array.isArray(it.content) ? it.content.map((c) => c?.text || (c?.type === 'tool_use' || c?.type === 'tool_result' ? JSON.stringify(c) : '')).join('\n') : ''
      const tok = approxTokens(txt)
      if (it.role === 'system' || it.role === 'developer') {
        const cls = classifySystemBlock(txt)
        buckets.systemPrompt += cls.systemPrompt
        buckets.skills += cls.skills
        buckets.mcpTools += cls.mcpTools
        buckets.userRules += cls.userRules + cls.calibration
      } else if (/<CONTEXT_SUMMARY>/i.test(txt)) {
        buckets.compactedSummary += tok
      } else if (/<SYSTEM_MESSAGE>/i.test(txt)) {
        buckets.subagentNotices += tok
      } else if (it.role === 'assistant') {
        buckets.modelReplies += tok
      } else {
        buckets.userMessages += tok
      }
    }
  }

  return finalizeBreakdown(buckets)
}

function finalizeBreakdown(buckets) {
  const META = [
    { id: 'toolResults', label: '工具结果', color: '#38bdf8' },
    { id: 'modelReplies', label: '模型回复', color: '#a78bfa' },
    { id: 'userMessages', label: '用户消息', color: '#34d399' },
    { id: 'compactedSummary', label: '压缩摘要', color: '#fbbf24' },
    { id: 'systemTools', label: '工具声明', color: '#818cf8' },
    { id: 'systemPrompt', label: '系统提示', color: '#fb923c' },
    { id: 'userRules', label: '规则与校准', color: '#f472b6' },
    { id: 'skills', label: 'Skill 技能', color: '#2dd4bf' },
    { id: 'mcpTools', label: 'MCP 定义', color: '#60a5fa' },
    { id: 'subagentNotices', label: '子代理通知', color: '#94a3b8' },
  ]
  const total = Object.values(buckets).reduce((a, b) => a + b, 0)
  const items = META.map((m) => {
    const tokens = Number(buckets[m.id] || 0)
    const pct = total > 0 ? Math.round((tokens / total) * 1000) / 10 : 0
    return { ...m, tokens, pct }
  }).sort((a, b) => b.tokens - a.tokens)

  const top = items[0]
  const hint = total > 180000
    ? `当前上下文已达 ~${Math.round(total / 1000)}K，最大占用为「${top.label}」(${top.pct}%)，建议适时 /compact 或新开会话以维持高缓存命中`
    : total > 0
      ? `上下文结构健康（最大来源：${top.label} ${top.pct}%）`
      : '等待首笔对话请求采集 10 类上下文构成'

  return { updatedAt: Date.now(), total, items, hint }
}
