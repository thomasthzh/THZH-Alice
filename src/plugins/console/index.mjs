/**
 * THZH：上吧爱丽丝！v19.0 — GUI 宿主插件「千禧控制台·核心视界 (alice-plugin-console)」
 *
 * GUI 皆插件（GUI-as-Plugin）的核心体现：
 *  - 独立 Web 控制台 (/, /__alice/app, /__alice/ui/*) 由本插件提供；
 *  - 停用本插件时，主代理 :50100/:18899 与 /__alice/plugins/* 控制面接口保持 100% Headless 运行，
 *    绝不自锁，随时可通过 `POST /__alice/plugins/console/start` 一键恢复 GUI！
 */
export function createConsolePlugin(runtimeDeps = {}) {
  return {
    name: 'console',
    displayName: '千禧控制台·核心视界',
    description: '独立 Web 控制台与 Tauri 桌面壳宿主（纯 GUI 插件，停用后微内核无缝切换至 Headless 极简模式）',
    category: 'gui',
    version: '19.0.0',
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8M12 18v3M7 9l3 2.5L7 14M13 14h4"/></svg>',
    inject: ['ui'],
    provides: ['consoleSurface'],
    apply(ctx) {
      const ui = ctx.ui
      const provider = {
        getBundleAssets: runtimeDeps.getUiBundleAssets,
        buildHtml: runtimeDeps.buildStandaloneConsoleHtml,
      }
      ctx.effect(() => ui.registerSurface('console', 'console', provider))
      ctx.provide('consoleSurface', provider)

      ctx.effect(() => ui.registerTab({
        id: 'armory',
        owner: 'console',
        no: '05',
        label: '插件中心',
        shortLabel: '插件',
        title: '插件中心与扩展生态',
        subtitle: 'Cordis 微内核热插拔控制面 · 扩展市场 · 外部插件热加载与故障熔断隔离',
        order: 50,
        builtin: true,
      }))

      ctx.effect(() => ui.registerTab({
        id: 'settings',
        owner: 'console',
        no: '06',
        label: '引擎与控制',
        shortLabel: '引擎',
        title: '引擎矩阵与生态控制',
        subtitle: 'Canonical 4-Agent + L5 二进制自检 · Heretic 离线权重槽 · 逆向 MCP 生态与五层常开全穿甲',
        order: 60,
        builtin: true,
      }))
    },
  }
}
