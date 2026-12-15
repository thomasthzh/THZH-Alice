/* THZH：上吧爱丽丝！v14.2 — 跨引擎专属品牌 SVG 徽标库（Antigravity / Codex / MiniMax / DSH / Kimi / Claude / Local） */

const AGENT_ICONS = {
  antigravity: {
    color: '#60a5fa',
    bg: 'rgba(96,165,250,0.16)',
    title: 'Antigravity (Gemini 4)',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="#60a5fa" stroke-width="1.5" stroke-dasharray="14 6"/><path d="M10 3.2L11.5 8.5L16.8 10L11.5 11.5L10 16.8L8.5 11.5L3.2 10L8.5 8.5Z" fill="#93c5fd"/></svg>',
  },
  codex: {
    color: '#34d399',
    bg: 'rgba(52,211,153,0.16)',
    title: 'Codex · Astra 6.2',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M10 2.5L15.8 5.8V12.4L10 15.8L4.2 12.4V5.8L10 2.5Z" stroke="#34d399" stroke-width="1.6" stroke-linejoin="round"/><path d="M7.4 8.2L5.8 9.8L7.4 11.4M12.6 8.2L14.2 9.8L12.6 11.4M10.7 7.6L9.3 12" stroke="#6ee7b7" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  minimax: {
    color: '#fb923c',
    bg: 'rgba(251,146,60,0.16)',
    title: 'MiniMax · M4 Max',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><rect x="3" y="9" width="2.4" height="6.5" rx="1.2" fill="#fdba74"/><rect x="6.9" y="5.5" width="2.4" height="10" rx="1.2" fill="#fb923c"/><rect x="10.8" y="3.5" width="2.4" height="12" rx="1.2" fill="#f97316"/><rect x="14.7" y="7.2" width="2.4" height="8.3" rx="1.2" fill="#ea580c"/></svg>',
  },
  dsh: {
    color: '#818cf8',
    bg: 'rgba(129,140,248,0.16)',
    title: 'DeepSeek Harness',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M3.5 11.5C3.5 7.4 6.6 4.5 10.6 4.5C13.8 4.5 16.5 6.8 16.5 10.1C16.5 13.4 13.9 15.5 10.4 15.5C8.5 15.5 6.8 14.9 5.5 13.9L3.5 15.2V11.5Z" stroke="#818cf8" stroke-width="1.6" stroke-linejoin="round"/><circle cx="11.6" cy="9.2" r="1.4" fill="#c7d2fe"/></svg>',
  },
  kimi: {
    color: '#38bdf8',
    bg: 'rgba(56,189,248,0.16)',
    title: 'Kimi CLI',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M5.5 4.2V15.8M5.5 10.4L13.5 4.5M8.5 8.5L14.5 15.8" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  claude: {
    color: '#f59e0b',
    bg: 'rgba(245,158,11,0.16)',
    title: 'Claude Code',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M10 3V17M3 10H17M5 5L15 15M15 5L5 15" stroke="#fbbf24" stroke-width="1.7" stroke-linecap="round"/></svg>',
  },
  cursor: {
    color: '#a78bfa',
    bg: 'rgba(167,139,250,0.16)',
    title: 'Cursor',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M4.5 3.5L15.8 9.2L10.4 10.9L8.5 16.2L4.5 3.5Z" fill="#c4b5fd" stroke="#a78bfa" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  },
  stepcode: {
    color: '#2dd4bf',
    bg: 'rgba(45,212,191,0.16)',
    title: 'StepCode',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="M4 14h4v-4h4V6h4" stroke="#2dd4bf" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  alice: {
    color: '#c4b5fd',
    bg: 'rgba(196,181,253,0.18)',
    title: 'THZH-Alice Core',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><rect x="4" y="3.5" width="7" height="6.5" rx="1.2" stroke="#5eead4" stroke-width="1.5"/><rect x="8.5" y="5" width="6.5" height="6" rx="1.2" stroke="#38bdf8" stroke-width="1.4"/><circle cx="10.5" cy="14" r="3" fill="#c4b5fd"/></svg>',
  },
  'local-llm': {
    color: '#94a3b8',
    bg: 'rgba(148,163,184,0.16)',
    title: 'Local LLM',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><rect x="4" y="4" width="12" height="12" rx="2.5" stroke="#94a3b8" stroke-width="1.5"/><rect x="7.5" y="7.5" width="5" height="5" rx="1" fill="#cbd5e1"/></svg>',
  },
  other: {
    color: '#9ca3af',
    bg: 'rgba(156,163,175,0.14)',
    title: 'Agent / Service',
    svg: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="6" stroke="#9ca3af" stroke-width="1.5"/><circle cx="10" cy="10" r="2" fill="#9ca3af"/></svg>',
  },
}

export function getAgentIconHtml(agentId, size = 20) {
  const key = String(agentId || 'other').toLowerCase()
  const item = AGENT_ICONS[key] || AGENT_ICONS.other
  return `<span class="al-agent-ico" title="${item.title}" style="width:${size}px;height:${size}px;background:${item.bg};color:${item.color}">${item.svg}</span>`
}

export function getAgentInlineSvg(agentId) {
  const key = String(agentId || 'other').toLowerCase()
  return (AGENT_ICONS[key] || AGENT_ICONS.other).svg
}
