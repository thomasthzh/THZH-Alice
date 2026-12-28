/**
 * THZH：上吧爱丽丝！v22.0 — 功能插件「T3 会话工作台·全息雷达 (alice-plugin-radar)」
 */
export function createRadarPlugin(runtimeDeps = {}) {
  return {
    name: 'radar',
    displayName: 'T3 会话工作台·全息雷达',
    description: 'T3 Code 三栏线程工作台 · AliceIsWatching 三端协议 · 实时会话阅读、Git Diff 审查与 Codex app-server 交互续跑',
    category: 'feature',
    version: '22.0.0',
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 12l6.2-6.2"/></svg>',
    inject: ['ui'],
    provides: ['radar'],
    apply(ctx) {
      const ui = ctx.ui
      const svc = runtimeDeps.radarController || {}
      ctx.provide('radar', svc)
      ctx.effect(() => ui.registerTab({
        id: 'tasks',
        owner: 'radar',
        no: '01',
        label: '会话与看板',
        shortLabel: '会话',
        title: 'T3 会话与 Agent 工作台',
        subtitle: 'T3 Code 三栏线程工作台 · 四引擎实时对话阅读、Git Diff 审查、Codex app-server 续跑审批与 Vibe 看板联动',
        order: 10,
        builtin: true,
      }))
    },
  }
}
