/**
 * THZH：上吧爱丽丝！Tauri 2 原生桌面 Sidecar 入口（Bun --compile 零 Node.js 依赖二进制）
 *
 * 支持子命令：
 *   alice-core [--serve] [--port 50100]
 *   alice-core --install [--dry-run]
 *   alice-core --rollback [--dry-run]
 */
import { existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { startAliceProxy } from './proxy.mjs'
import { archiveConflictingStartups, injectCodex, patchAsar, rollbackCodex, rollbackRules, updateRules } from './install.mjs'

const args = process.argv.slice(2)
const hasFlag = (f) => args.includes(f)
const getArg = (f, fallback = '') => {
  const idx = args.indexOf(f)
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
}

// 自动探测 ALICE_ROOT（若 Tauri 未显式设置，则回退至可执行文件所在目录或同级 resources/）
if (!process.env.ALICE_ROOT) {
  const exeDir = dirname(process.execPath)
  const candidates = [
    join(exeDir, 'resources'),
    exeDir,
    resolve(exeDir, '..'),
  ]
  for (const c of candidates) {
    if (existsSync(join(c, 'assets', 'alice-frame.txt'))) {
      process.env.ALICE_ROOT = c
      break
    }
  }
}

const rootDir = process.env.ALICE_ROOT || process.cwd()
const dataDir = process.env.ALICE_DATA_DIR || rootDir
const stateDir = join(dataDir, 'state')
const logDir = join(dataDir, 'logs')

mkdirSync(stateDir, { recursive: true })
mkdirSync(logDir, { recursive: true })

// 首次运行于独立用户数据目录时，从只读资源模板初始化 config.json
const userCfg = join(dataDir, 'config.json')
const tplCfg = join(rootDir, 'config.json')
if (dataDir !== rootDir && !existsSync(userCfg) && existsSync(tplCfg)) {
  try { copyFileSync(tplCfg, userCfg) } catch {}
}

if (hasFlag('--install')) {
  const apply = !hasFlag('--dry-run')
  archiveConflictingStartups({ apply, stateDir })
  updateRules({ apply, rootDir })
  injectCodex({ apply, port: 50100 })
  patchAsar(apply, { rootDir, stateDir })
  process.exit(0)
}

if (hasFlag('--rollback')) {
  const apply = !hasFlag('--dry-run')
  if (apply) rollbackRules()
  rollbackCodex({ apply })
  process.exit(0)
}

const portOverride = Number(getArg('--port', '0'))
const proxyOpts = {
  allowSelfReplace: true,
  stateDir,
  logDir,
  configPath: userCfg,
}
if (portOverride > 0) proxyOpts.port = portOverride

startAliceProxy(proxyOpts)
