/**
 * THZH：上吧爱丽丝！v19.0 — 功能插件「星穹计量·Token 遥测 (alice-plugin-tokscale)」
 */
export function createTokscalePlugin(runtimeDeps = {}) {
  return {
    name: 'tokscale',
    displayName: '星穹计量·Token 遥测',
    description: '10 类上下文构成拆解、Rust Tokscale 全机账单归集、缓存省费与燃烧率配额 Pacing',
    category: 'feature',
    version: '19.0.0',
    inject: ['ui'],
    provides: ['tokscale'],
    apply(ctx) {
      const ui = ctx.ui
      ctx.provide('tokscale', runtimeDeps.tokscaleService || {})
      ctx.effect(() => ui.registerTab({
        id: 'tokens',
        owner: 'tokscale',
        no: '04',
        label: 'Token 遥测',
        shortLabel: '遥测',
        title: 'Token 遥测',
        subtitle: '10 类上下文构成拆解 · Rust Tokscale 全机跨 Agent 账单全景与四维交付品质账本',
        order: 40,
        builtin: true,
      }))
    },
  }
}
