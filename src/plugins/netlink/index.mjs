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
