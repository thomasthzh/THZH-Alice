/**
 * THZH：上吧爱丽丝！v19.0 — 功能插件「相位跃迁·网络智联 (alice-plugin-netlink)」
 */
export function createNetlinkPlugin(runtimeDeps = {}) {
  return {
    name: 'netlink',
    displayName: '相位跃迁·网络智联',
    description: '免 TUN 拓扑诊断、账号地区锁 GEO-STRIP、坏代理直连回退与 Clash/Mihomo 节点联动',
    category: 'feature',
    version: '19.0.0',
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#818cf8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.5 9h17M3.5 15h17M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18"/></svg>',
    inject: ['ui'],
    provides: ['netlink'],
    apply(ctx) {
      const ui = ctx.ui
      ctx.provide('netlink', runtimeDeps.networkIntel || {})
      ctx.effect(() => ui.registerTab({
        id: 'network',
        owner: 'netlink',
        no: '03',
        label: '网络与绕过',
        shortLabel: '网络',
        title: '网络一体化与绕过',
        subtitle: '免 TUN 拓扑与叠车/环回诊断 · 出口地域资格 · 账号地区锁剥离 (GEO-STRIP) 与 Clash 节点联动',
        order: 30,
        builtin: true,
      }))
    },
  }
}
