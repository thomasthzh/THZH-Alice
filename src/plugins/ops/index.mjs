/**
 * THZH：上吧爱丽丝！v19.0 — 功能插件「端口观测·本地服务 (alice-plugin-ops)」
 */
export function createOpsPlugin(runtimeDeps = {}) {
  return {
    name: 'ops',
    displayName: '端口观测·本地服务',
    description: 'Vibe 开发端口可视化地图、PID 聚合多端口树、0.0.0.0 LAN 暴露预警与安全两步终止',
    category: 'feature',
    version: '19.0.0',
    inject: ['ui'],
    provides: ['ops'],
    apply(ctx) {
      const ui = ctx.ui
      ctx.provide('ops', runtimeDeps.opsService || {})
      ctx.effect(() => ui.registerTab({
        id: 'ops',
        owner: 'ops',
        no: '02',
        label: '端口与服务',
        shortLabel: '端口',
        title: 'Vibe 端口与服务栈',
        subtitle: 'Vibe 开发端口可视化地图 · PID 聚合多端口树 · 0.0.0.0 LAN 预警与安全两步终止',
        order: 20,
        builtin: true,
      }))
    },
  }
}
