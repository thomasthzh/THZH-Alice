/* THZH：上吧爱丽丝！v24.0 — 跨引擎品牌 SVG 徽标库（统一 currentColor / non-scaling-stroke / 语义 CSS 变量） */

const AGENT_ICONS = {
  antigravity: {
    color: 'var(--ctx-toolResults, var(--info))',
    bg: 'color-mix(in srgb, var(--ctx-toolResults, var(--info)) 12%, transparent)',
    title: 'Antigravity (Gemini 4)',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.5" stroke-dasharray="13 5.5" stroke-linecap="round" vector-effect="non-scaling-stroke"/><path d="M10 4.2L11.3 8.7L15.8 10L11.3 11.3L10 15.8L8.7 11.3L4.2 10L8.7 8.7Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>',
  },
  codex: {
    color: 'var(--ok)',
    bg: 'color-mix(in srgb, var(--ok) 12%, transparent)',
    title: 'Codex · Astra',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M10 2.8L15.8 6.1V13.9L10 17.2L4.2 13.9V6.1L10 2.8Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/><path d="M7.6 8.3L5.9 10L7.6 11.7M12.4 8.3L14.1 10L12.4 11.7M10.7 7.6L9.3 12.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>',
  },
  minimax: {
    color: 'var(--ctx-systemPrompt, var(--warn))',
    bg: 'color-mix(in srgb, var(--ctx-systemPrompt, var(--warn)) 12%, transparent)',
    title: 'MiniMax · M4',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M4.2 15V9.5M8.1 15V5.8M11.9 15V4M15.8 15V7.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>',
  },
  dsh: {
    color: 'var(--ctx-modelReplies, var(--accent))',
    bg: 'color-mix(in srgb, var(--ctx-modelReplies, var(--accent)) 12%, transparent)',
    title: 'DeepSeek Harness',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M3.6 11.4C3.6 7.4 6.6 4.5 10.6 4.5C13.8 4.5 16.4 6.8 16.4 10C16.4 13.2 13.9 15.3 10.4 15.3C8.5 15.3 6.8 14.7 5.5 13.8L3.6 15.1V11.4Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/><circle cx="11.6" cy="9.2" r="1.2" fill="currentColor"/></svg>',
  },
  kimi: {
    color: 'var(--sword-a, var(--info))',
    bg: 'color-mix(in srgb, var(--sword-a, var(--info)) 12%, transparent)',
    title: 'Kimi CLI',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M5.6 4.2V15.8M5.6 10.5L13.6 4.5M8.6 8.5L14.4 15.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>',
  },
  claude: {
    color: 'var(--warn)',
    bg: 'color-mix(in srgb, var(--warn) 12%, transparent)',
    title: 'Claude Code',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M10 3.2V16.8M3.2 10H16.8M5.2 5.2L14.8 14.8M14.8 5.2L5.2 14.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>',
  },
  cursor: {
    color: 'var(--ctx-userRules, var(--accent))',
    bg: 'color-mix(in srgb, var(--ctx-userRules, var(--accent)) 12%, transparent)',
    title: 'Cursor',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M4.6 3.6L15.6 9.2L10.3 10.9L8.5 16.2L4.6 3.6Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>',
  },
  stepcode: {
    color: 'var(--ctx-systemTools, var(--ok))',
    bg: 'color-mix(in srgb, var(--ctx-systemTools, var(--ok)) 12%, transparent)',
    title: 'StepCode',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M4 14.2H8V10H12V5.8H16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>',
  },
  alice: {
    color: 'var(--sword-a, var(--accent))',
    bg: 'color-mix(in srgb, var(--sword-a, var(--accent)) 12%, transparent)',
    title: 'THZH-Alice Core',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><rect x="3.8" y="3.5" width="6.8" height="6.2" rx="1.2" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/><rect x="8.8" y="5.4" width="6.8" height="6.2" rx="1.2" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/><circle cx="10" cy="14.5" r="2.2" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>',
  },
  'local-llm': {
    color: 'var(--ink-2)',
    bg: 'color-mix(in srgb, var(--ink-2) 12%, transparent)',
    title: 'Local LLM',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><rect x="4" y="4" width="12" height="12" rx="2.4" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/><rect x="7.8" y="7.8" width="4.4" height="4.4" rx="1" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>',
  },
  other: {
    color: 'var(--ctx-subagentNotices, var(--ink-3))',
    bg: 'color-mix(in srgb, var(--ctx-subagentNotices, var(--ink-3)) 12%, transparent)',
    title: 'Agent / Service',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="6" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/><circle cx="10" cy="10" r="1.8" fill="currentColor"/></svg>',
  },
}

export function getAgentIconSpec(agentId) {
  const key = String(agentId || 'other').toLowerCase()
  return AGENT_ICONS[key] || AGENT_ICONS.other
}

export function getAgentIconHtml(agentId, size = 20) {
  const item = getAgentIconSpec(agentId)
  return `<span class="al-agent-ico" title="${item.title}" style="width:${size}px;height:${size}px;background:${item.bg};color:${item.color}">${item.svg}</span>`
}

export function getAgentInlineSvg(agentId) {
  return getAgentIconSpec(agentId).svg
}

export function createAgentIconEl(agentId, size = 20) {
  const item = getAgentIconSpec(agentId)
  const wrap = document.createElement('span')
  wrap.className = 'al-agent-ico'
  wrap.title = item.title
  wrap.style.width = `${size}px`
  wrap.style.height = `${size}px`
  wrap.style.background = item.bg
  wrap.style.color = item.color
  if (typeof DOMParser === 'function') {
    const doc = new DOMParser().parseFromString(item.svg, 'image/svg+xml')
    if (doc?.documentElement) wrap.appendChild(document.importNode(doc.documentElement, true))
  }
  return wrap
}
