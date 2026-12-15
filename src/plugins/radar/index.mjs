/**
 * THZH：上吧爱丽丝！v19.0 — 功能插件「全息雷达·任务看板 (alice-plugin-radar)」
 */
export function createRadarPlugin(runtimeDeps = {}) {
  return {
    name: 'radar',
    displayName: '全息雷达·任务看板',
    description: 'Antigravity / Codex / MiniMax / DSH 四引擎增量会话雷达、碰撞冲突守卫与跨引擎交接胶囊',
    category: 'feature',
    version: '19.0.0',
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
        shortLabel: '看板',
        title: '会话与工作看板',
        subtitle: '四引擎增量雷达 · Vibe 项目看板（会话 + Git + 同项目端口联动）与跨引擎交接',
        order: 10,
        builtin: true,
      }))
    },
  }
}
