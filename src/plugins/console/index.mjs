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
        label: '武装舱·插件',
        shortLabel: '武装',
        title: 'AL-1S 武装舱与插件生态',
        subtitle: 'Cordis 微内核热插拔控制面 · 光之剑·穿甲弹 · GUI 皆插件 · 外部扩展热加载与故障熔断隔离',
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
