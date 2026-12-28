/**
 * THZH：上吧爱丽丝！v23.1 — 功能插件「星穹计量·Token 遥测 (alice-plugin-tokscale)」
 * 自主接管 GET /__alice/tokscale
 */
export function createTokscalePlugin(runtimeDeps = {}) {
  return {
    name: 'tokscale',
    displayName: '星穹计量·Token 遥测',
    description: '10 类上下文构成拆解、Rust Tokscale 全机账单归集、缓存省费与燃烧率配额 Pacing',
    category: 'feature',
    version: '24.0.0',
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 18V12M10 18V6M16 18v-9M20 18V9"/><path d="M3 18h18"/></svg>',
    inject: { required: ['ui'], optional: ['http'] },
    provides: ['tokscale'],
    apply(ctx) {
      const ui = ctx.ui
      ctx.provide('tokscale', runtimeDeps.tokscaleService || {})

      const http = (() => { try { return ctx.http } catch { return null } })()
      const tokSvc = runtimeDeps.tokscaleService || null
      if (http?.route && tokSvc?.getReport) {
        ctx.effect(() => http.route('GET', '/__alice/tokscale', async ({ req, res, reqUrl, allowTs, sendJson }) => {
          const u = new URL(reqUrl, 'http://127.0.0.1')
          const range = u.searchParams.get('range') || 'today'
          const force = u.searchParams.get('refresh') === '1'
          const report = await tokSvc.getReport(range, { force })
          return sendJson(req, res, 200, report, allowTs)
        }, { owner: 'tokscale', auth: 'admin' }))
      }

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
