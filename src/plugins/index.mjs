/**
 * THZH：上吧爱丽丝！v19.0 — 官方内置插件套组装配入口
 */
import { createSwordApPlugin } from './sword-ap/index.mjs'
import { createConsolePlugin } from './console/index.mjs'
import { createPetPlugin } from './pet/index.mjs'
import { createRadarPlugin } from './radar/index.mjs'
import { createTokscalePlugin } from './tokscale/index.mjs'
import { createNetlinkPlugin } from './netlink/index.mjs'
import { createOpsPlugin } from './ops/index.mjs'

export function mountOfficialPlugins(loader, runtimeDeps = {}) {
  const headless = Boolean(runtimeDeps.headless)
  loader.registerBuiltin(createSwordApPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createConsolePlugin(runtimeDeps), { defaultEnabled: !headless })
  loader.registerBuiltin(createPetPlugin(runtimeDeps), { defaultEnabled: !headless })
  loader.registerBuiltin(createRadarPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createOpsPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createNetlinkPlugin(runtimeDeps), { defaultEnabled: true })
  loader.registerBuiltin(createTokscalePlugin(runtimeDeps), { defaultEnabled: true })
}
