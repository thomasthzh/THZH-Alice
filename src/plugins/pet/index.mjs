/**
 * THZH：上吧爱丽丝！v19.0 — 纯 GUI 插件「像素伙伴·桌面灵宠 (alice-plugin-pet)」
 *
 * 严格遵循 Red-Team Seam 2 规范：
 *  - 路由 `/__alice/client.js` 由微内核常驻持有，本插件提供 Shadow DOM 叠加层脚本；
 *  - 当本插件停用时，微内核对 `/__alice/client.js` 返回 HTTP 200 安全卸载桩（Cache-Control: no-store），
 *    零报错、零 8 次重试、零重复实例，IDE 保持 100% 原生无感！
 */
export function createPetPlugin(runtimeDeps = {}) {
  return {
    name: 'pet',
    displayName: '像素伙伴·桌面灵宠',
    description: 'Antigravity IDE Shadow DOM 悬浮球 HUD 与 Q 版爱丽丝快捷抽屉（纯 GUI 插件，可热开关零报错）',
    category: 'gui',
    version: '19.0.0',
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#f472b6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="7" width="14" height="11" rx="4"/><path d="M9 7L7 4M15 7l2-3M9.5 12.5h.01M14.5 12.5h.01M10 15.5h4"/></svg>',
    inject: ['ui'],
    provides: ['petSurface'],
    apply(ctx) {
      const ui = ctx.ui
      const provider = {
        buildOverlayScript: runtimeDeps.buildPetRendererScript,
      }
      ctx.effect(() => ui.registerSurface('pet', 'pet', provider))
      ctx.provide('petSurface', provider)

      ctx.effect(() => ui.registerStatusPill({
        id: 'pet.status',
        owner: 'pet',
        label: '桌面灵宠',
        value: 'Shadow DOM 就绪',
        tone: 'accent',
        order: 30,
      }))
    },
  }
}
