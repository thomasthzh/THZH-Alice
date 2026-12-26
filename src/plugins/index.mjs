/**
 * THZH：上吧爱丽丝！v25.0 — 官方内置 10 插件套组装配入口（含 AliceIsWatching v2.0 多端守护 + DSH 光之剑桥 + Clash Verge / Mihomo 轻量化节点路由）
 */
import { createSwordApPlugin } from './sword-ap/index.mjs'
import { createDshBridgePlugin } from './dsh-bridge/index.mjs'
import { createClashMihomoPlugin } from './clash-mihomo/index.mjs'
import { createConsolePlugin } from './console/index.mjs'
import { createPetPlugin } from './pet/index.mjs'
import { createRadarPlugin } from './radar/index.mjs'
import { createTokscalePlugin } from './tokscale/index.mjs'
import { createNetlinkPlugin } from './netlink/index.mjs'
import { createOpsPlugin } from './ops/index.mjs'
import { createWatchingPlugin } from './watching/index.mjs'

export function mountOfficialPlugins(loader, runtimeDeps = {}) {
  const headless = Boolean(runtimeDeps.headless)
  loader.registerBuiltin(createSwordApPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createDshBridgePlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createClashMihomoPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createConsolePlugin(runtimeDeps), { defaultEnabled: !headless })
  loader.registerBuiltin(createPetPlugin(runtimeDeps), { defaultEnabled: !headless })
  loader.registerBuiltin(createRadarPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createOpsPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createNetlinkPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createTokscalePlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createWatchingPlugin(runtimeDeps), { defaultEnabled: true })
}
