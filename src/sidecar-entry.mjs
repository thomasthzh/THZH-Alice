/**
 * THZH：上吧爱丽丝！Tauri 2 原生桌面 Sidecar 入口（Bun --compile 零 Node.js 依赖二进制）
 *
 * 支持子命令：
 *   alice-core [--serve] [--port 50100]
 *   alice-core --install [--dry-run]     -> 退出码 0=成功 / 2=Antigravity 占用需关闭 / 1=失败
 *   alice-core --rollback [--dry-run]    -> 完整无损回滚（Rules + Codex + Antigravity app.asar）
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, copyFileSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { attachBodyWorker } from './transport/body-worker.mjs'
import { ALICE_VERSION, startAliceProxy } from './proxy.mjs'
import { createUpgradeSupervisor } from './runtime/supervisor.mjs'
import { getUiBundleAssets } from './ui/bundle.mjs'
import { safeLoadJson } from './state-store.mjs'
import {
  archiveConflictingStartups,
  injectCodex,
  patchAsar,
  runRollback,
  updateRules,
} from './install.mjs'

if (!isMainThread && workerData?.__aliceBodyWorker && parentPort) {
  attachBodyWorker(parentPort)
} else {
runSidecarMain()
}

function runSidecarMain() {

const args = process.argv.slice(2)
const hasFlag = (f) => args.includes(f)
const getArg = (f, fallback = '') => {
  const idx = args.indexOf(f)
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
}

// 自动探测 ALICE_ROOT（优先 ALICE_ROOT / ALICE_RESOURCE_DIR，否则扫描脚本/可执行文件目录及同级 resources/）
if (!process.env.ALICE_ROOT && process.env.ALICE_RESOURCE_DIR) {
  process.env.ALICE_ROOT = resolve(process.env.ALICE_RESOURCE_DIR)
}
if (!process.env.ALICE_ROOT) {
  const exeDir = dirname(process.execPath)
  const scriptDir = process.argv[1] ? dirname(resolve(process.argv[1])) : ''
  const candidates = [
    scriptDir,
    scriptDir ? join(scriptDir, 'resources') : '',
    scriptDir ? resolve(scriptDir, '..') : '',
    join(exeDir, 'resources'),
    exeDir,
    resolve(exeDir, '..'),
  ].filter(Boolean)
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

const cfgObj = safeLoadJson(existsSync(userCfg) ? userCfg : tplCfg, () => ({ port: 50100 }))
const effectivePort = Number(getArg('--port', '0')) || Number(cfgObj?.port || 50100)

if (hasFlag('--install')) {
  const apply = !hasFlag('--dry-run')
  try {
    const startupRes = archiveConflictingStartups({ apply, stateDir })
    const ruleRes = updateRules({ apply, rootDir })
    const codexRes = injectCodex({ apply, port: effectivePort })
    const agRes = patchAsar(apply, { rootDir, stateDir, dataDir })
    const summary = {
      ok: agRes.status !== 'error' && codexRes.status !== 'error',
      port: effectivePort,
      rules: ruleRes.status,
      codex: codexRes.status,
      antigravity: agRes.status,
      hostVersion: agRes.hostVersion || '',
      archivedStartups: startupRes.archived.length,
      error: agRes.error || codexRes.error || '',
    }
    console.log('ALICE_INSTALL_JSON=' + JSON.stringify(summary))
    if (agRes.status === 'busy') process.exit(2)
    process.exit(summary.ok ? 0 : 1)
  } catch (e) {
    console.log('ALICE_INSTALL_JSON=' + JSON.stringify({ ok: false, error: e.message }))
    process.exit(1)
  }
}

if (hasFlag('--rollback')) {
  const apply = !hasFlag('--dry-run')
  runRollback(apply, { rootDir, stateDir })
    .then(() => process.exit(0))
    .catch((e) => { console.error('[ERR]', e.message); process.exit(1) })
} else if (hasFlag('--supervisor')) {
  const pubPort = Number(getArg('--port', '0')) || effectivePort
  let commitSha = String(process.env.ALICE_COMMIT_SHA || '').trim()
  if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
    commitSha = ''
    try {
      const headFile = join(rootDir, '.git', 'HEAD')
      if (existsSync(headFile)) {
        const h = readFileSync(headFile, 'utf8').trim()
        if (/^[0-9a-f]{40}$/i.test(h)) commitSha = h.toLowerCase()
        else if (h.startsWith('ref:')) {
          const rf = join(rootDir, '.git', h.slice(4).trim())
          if (existsSync(rf)) {
            const rs = readFileSync(rf, 'utf8').trim()
            if (/^[0-9a-f]{40}$/i.test(rs)) commitSha = rs.toLowerCase()
          }
        }
      }
    } catch {}
  }
  let bundleSha256 = ''
  try {
    const b = getUiBundleAssets()
    if (b?.jsBuf) bundleSha256 = createHash('sha256').update(b.jsBuf).digest('hex')
  } catch {}
  const sup = createUpgradeSupervisor({
    listenHost: '127.0.0.1',
    listenPort: pubPort,
    stateDir,
    commitSha,
    bundleSha256,
  })
  const childServer = startAliceProxy({
    port: 0,
    allowSelfReplace: false,
    disableSignals: true,
    stateDir,
    logDir,
    configPath: userCfg,
  })
  const promoteChild = () => {
    const addr = childServer.address()
    const childPort = typeof addr === 'object' && addr ? addr.port : 0
    if (childPort <= 0) return
    sup.promoteGeneration({
      version: ALICE_VERSION,
      port: childPort,
      pid: process.pid,
      closeFn: () => childServer.close(),
    })
  }
  sup.start().then(() => {
    if (childServer.listening) promoteChild()
    else childServer.once('listening', promoteChild)
  }).catch((e) => { console.error('[SUPERVISOR-ERR]', e.message); process.exit(1) })
  const onStop = () => {
    try { childServer?.flushStats?.() } catch {}
    sup.close({ force: false }).then(() => process.exit(0)).catch(() => process.exit(0))
  }
  process.once('SIGTERM', onStop)
  process.once('SIGINT', onStop)
} else {
  const portOverride = Number(getArg('--port', '0'))
  const compatArg = getArg('--compat-port', '')
  const parentPid = Number(getArg('--parent-pid', '0'))
  const proxyOpts = {
    allowSelfReplace: process.env.ALICE_SKIP_SINGLE_INSTANCE === '1' ? false : true,
    stateDir,
    logDir,
    configPath: userCfg,
  }
  if (portOverride > 0) proxyOpts.port = portOverride
  if (compatArg !== '') proxyOpts.astraCompatPort = Number(compatArg) || 0

  const server = startAliceProxy(proxyOpts)

  if (Number.isInteger(parentPid) && parentPid > 0 && parentPid !== process.pid) {
    let exiting = false
    const watchTimer = setInterval(() => {
      if (exiting) return
      try {
        process.kill(parentPid, 0)
      } catch (err) {
        if (err?.code === 'ESRCH') {
          exiting = true
          clearInterval(watchTimer)
          try { server?.flushStats?.() } catch {}
          try {
            server?.close?.(() => process.exit(0))
            server?.closeAllConnections?.()
          } catch {}
          setTimeout(() => process.exit(0), 2000).unref?.()
        }
      }
    }, 3000)
    watchTimer.unref?.()
  }
}
}
