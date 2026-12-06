import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { openAsar, readEntry } from './asar/read.mjs'
import { packAsar } from './asar/pack.mjs'
import { ALICE_MARK } from './pet-inject.mjs'
import { findHostAsarCandidates, IS_MAC, IS_WIN } from './platform.mjs'
import { ALICE_VERSION } from './proxy.mjs'
import { atomicWriteJson, ensureIpcToken, safeLoadJson } from './state-store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const STATE_DIR = join(ROOT, 'state')
const MANIFEST_PATH = join(STATE_DIR, 'install-manifest.json')
const HOME = homedir()

export const RULE_START = '<!-- THZH-ALICE-START -->'
export const RULE_END = '<!-- THZH-ALICE-END -->'
export const PTR_START = '<!-- THZH-ALICE-POINTER -->'
export const PTR_END = '<!-- /THZH-ALICE-POINTER -->'

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function loadInstallConfig(rootDir = ROOT) {
  const cfg = safeLoadJson(join(rootDir, 'config.json'), () => ({ port: 50100 }))
  return {
    port: Number(cfg.port) || 50100,
    astraCompatPort: Number(cfg.astraCompatPort || 18899),
    upstream: cfg.upstream || 'https://daily-cloudcode-pa.googleapis.com',
    apiUpstream: cfg.apiUpstream || 'https://generativelanguage.googleapis.com',
    astraUpstream: cfg.astraUpstream || 'https://chatgpt.com',
  }
}

export function getWinStartupDir() {
  if (!IS_WIN) return ''
  return join(process.env.APPDATA || join(HOME, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
}

const CONFLICT_STARTUP_RE = /(?:无限N代|agarmor|AstraRewriteProxy|antigravity-jailbreak)/i

/** 扫描可能与 THZH-Alice 抢占 :50100 / :18899 的历史开机自启项 */
export function findConflictingStartups(startupDir = getWinStartupDir()) {
  if (!startupDir || !existsSync(startupDir)) return []
  const hits = []
  try {
    for (const name of readdirSync(startupDir)) {
      if (CONFLICT_STARTUP_RE.test(name)) {
        hits.push({ name, fullPath: join(startupDir, name) })
      }
    }
  } catch {}
  return hits
}

/** 将冲突开机项安全归档到 state/archived-startup/（可随时还原，绝不永久删除） */
export function archiveConflictingStartups({ apply = false, stateDir = STATE_DIR, startupDir = getWinStartupDir() } = {}) {
  const hits = findConflictingStartups(startupDir)
  if (!hits.length) return { found: [], archived: [] }
  if (!apply) {
    for (const h of hits) {
      console.log(`[DRY-RUN] 发现冲突开机自启项: ${h.name} -> 将安全归档至 state/archived-startup/`)
    }
    return { found: hits, archived: [] }
  }
  const archiveDir = join(stateDir, 'archived-startup')
  mkdirSync(archiveDir, { recursive: true })
  const archived = []
  for (const h of hits) {
    const dest = join(archiveDir, h.name)
    try {
      renameSync(h.fullPath, dest)
      archived.push({ ...h, dest })
      console.log(`[OK] 已安全归档冲突开机项: ${h.name} -> ${dest}`)
    } catch (e) {
      try {
        copyFileSync(h.fullPath, dest)
        console.warn(`[WARN] 仅复制备份未能移走 ${h.name}: ${e.message}`)
      } catch {}
    }
  }
  return { found: hits, archived }
}

export function findAppAsar() {
  const candidates = findHostAsarCandidates()
  return candidates.find((p) => p && existsSync(p)) || ''
}

export function stripOldBadge(text) {
  let out = String(text || '')
  for (const mark of ['/* agarmor-badge v', '/* thzh-alice-pet v', ALICE_MARK]) {
    const idx = out.lastIndexOf(mark)
    if (idx >= 0) out = out.slice(0, idx).replace(/\s+$/, '') + '\n'
  }
  return out
}

export function upsertAnchoredBlock(existing, startMark, endMark, innerBody) {
  const block = `${startMark}\n${innerBody.trim()}\n${endMark}`
  const text = String(existing || '')
  const sIdx = text.indexOf(startMark)
  const eIdx = text.indexOf(endMark)
  if (sIdx >= 0 && eIdx > sIdx) {
    const before = text.slice(0, sIdx).replace(/\s+$/, '')
    const after = text.slice(eIdx + endMark.length).replace(/^\s+/, '')
    return [before, block, after].filter(Boolean).join('\n\n') + '\n'
  }
  const trimmed = text.trim()
  if (!trimmed) return block + '\n'
  return trimmed + '\n\n' + block + '\n'
}

export function stripAnchoredBlock(existing, startMark, endMark) {
  const text = String(existing || '')
  const sIdx = text.indexOf(startMark)
  const eIdx = text.indexOf(endMark)
  if (sIdx < 0 || eIdx <= sIdx) return text
  const before = text.slice(0, sIdx).replace(/\s+$/, '')
  const after = text.slice(eIdx + endMark.length).replace(/^\s+/, '')
  const merged = [before, after].filter(Boolean).join('\n\n')
  return merged ? merged + '\n' : ''
}

/**
 * v11 Micro-Bootstrap (<2.5KB):
 * 彻底告别 858KB Base64 硬焊 app.asar —— 仅注入轻量微引导块，
 * 守护本地代理并用 WeakSet + 单次拉取 GET /__alice/client.js 热更新前端 UI。
 */
export function buildMainHookBlock(port = 50100, ipcToken = '', rootDir = ROOT) {
  const pNum = Number(port) || 50100
  const proxyScript = JSON.stringify(join(rootDir, 'src', 'proxy.mjs'))
  const nodeBin = JSON.stringify(process.execPath || 'node')
  const tok = JSON.stringify(String(ipcToken || ''))
  return [
    '',
    ALICE_MARK,
    'try {',
    "  const { app: _alApp, webContents: _alWc, BrowserWindow: _alBw } = require('electron')",
    "  const _alHttp = require('node:http')",
    "  const { spawn: _alSpawn } = require('node:child_process')",
    '  let _alSpawning = false, _alCode = "", _alCodeAt = 0',
    '  const _alDone = new WeakSet()',
    '  const _alSpawnProxy = () => {',
    '    if (_alSpawning) return; _alSpawning = true',
    '    try {',
    '      const cp = _alSpawn(' + nodeBin + ', [' + proxyScript + '], { detached: true, windowsHide: true, stdio: "ignore" })',
    '      cp.unref && cp.unref()',
    '    } catch {}',
    '    setTimeout(() => { _alSpawning = false }, 4000)',
    '  }',
    '  const _alVerLt = (a, b) => {',
    '    const pa = String(a || "0.0.0").split(".").map((x) => parseInt(x, 10) || 0)',
    '    const pb = String(b || "0.0.0").split(".").map((x) => parseInt(x, 10) || 0)',
    '    for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] < pb[i] }',
    '    return false',
    '  }',
    '  const _alEnsureProxy = () => {',
    '    try {',
    '      const req = _alHttp.get("http://127.0.0.1:' + pNum + '/__alice/alive", { timeout: 1400 }, (r) => {',
    '        let buf = ""',
    '        r.on("data", (c) => { if (buf.length < 4096) buf += c.toString("utf8") })',
    '        r.on("end", () => {',
    '          try {',
    '            const d = JSON.parse(buf)',
    '            if (d && d.active === 0 && _alVerLt(d.version, ' + JSON.stringify(ALICE_VERSION) + ')) _alSpawnProxy()',
    '          } catch {}',
    '        })',
    '      })',
    '      req.on("error", _alSpawnProxy)',
    '      req.on("timeout", () => { try { req.destroy() } catch {} })',
    '    } catch {}',
    '  }',
    '  const _alLoadClient = (cb) => {',
    '    if (_alCode && Date.now() - _alCodeAt < 60000) return cb(_alCode)',
    '    try {',
    '      const req = _alHttp.get({ host: "127.0.0.1", port: ' + pNum + ', path: "/__alice/client.js", headers: { "x-alice-token": ' + tok + ' }, timeout: 2500 }, (r) => {',
    '        if (r.statusCode !== 200) { r.resume(); return cb("") }',
    '        const cs = []; r.on("data", (c) => cs.push(c))',
    '        r.on("end", () => { _alCode = Buffer.concat(cs).toString("utf8"); _alCodeAt = Date.now(); cb(_alCode) })',
    '      })',
    '      req.on("error", () => { _alSpawnProxy(); cb("") })',
    '      req.on("timeout", () => { try { req.destroy() } catch {}; cb("") })',
    '    } catch { cb("") }',
    '  }',
    '  _alEnsureProxy()',
    '  const _alWatch = setInterval(_alEnsureProxy, 15000); _alWatch.unref && _alWatch.unref()',
    '  const _alShouldInject = (wc) => {',
    '    if (!wc || (wc.isDestroyed && wc.isDestroyed())) return false',
    '    if (wc.getType && wc.getType() !== "window") return false',
    '    const u = (wc.getURL && wc.getURL()) || ""',
    '    if (!u || /^(?:devtools|about|chrome-extension|data):/i.test(u)) return false',
    '    try {',
    '      const win = _alBw && _alBw.fromWebContents ? _alBw.fromWebContents(wc) : null',
    '      if (win && !win.isDestroyed()) {',
    '        const b = win.getBounds()',
    '        if (b && (b.width < 480 || b.height < 360)) return false',
    '      }',
    '    } catch {}',
    '    return true',
    '  }',
    '  const _alPut = (wc, tries = 0) => {',
    '    if (!_alShouldInject(wc) || _alDone.has(wc)) return',
    '    _alLoadClient((code) => {',
    '      if (!code) {',
    '        if (tries < 4) setTimeout(() => _alPut(wc, tries + 1), 700 * (tries + 1))',
    '        return',
    '      }',
    '      if (!_alShouldInject(wc) || _alDone.has(wc)) return',
    '      _alDone.add(wc)',
    '      try { wc.executeJavaScript(code).catch(() => { _alDone.delete(wc) }) } catch { _alDone.delete(wc) }',
    '    })',
    '  }',
    '  _alApp.on("web-contents-created", (_e, wc) => {',
    '    wc.on("did-start-navigation", (_ev, _u, _ip, isMain) => { if (isMain) _alDone.delete(wc) })',
    '    wc.on("dom-ready", () => _alPut(wc))',
    '    wc.on("did-finish-load", () => _alPut(wc))',
    '  })',
    '  _alApp.whenReady().then(() => { _alEnsureProxy(); for (const wc of _alWc.getAllWebContents()) _alPut(wc) }).catch(() => {})',
    "} catch (e) { console.error('[thzh-alice]', e && e.message) }",
    '',
  ].join('\n')
}

function readAsarHostVersion(asar) {
  try {
    const pkg = readEntry(asar, '/package.json')
    if (pkg) return JSON.parse(pkg.toString('utf8')).version || 'unknown'
  } catch {}
  return 'unknown'
}

function assertWritable(filePath) {
  try {
    const fd = openSync(filePath, 'r+')
    closeSync(fd)
  } catch (e) {
    if (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') {
      throw new Error(`目标文件被占用或无写权限 (${e.code})：${filePath}\n请先完全关闭 Antigravity 窗口后再重试！`)
    }
    throw e
  }
}

/** macOS Electron .app 完整性与 ad-hoc 签名同步 */
function findMacAppBundle(asarPath) {
  const norm = resolve(asarPath)
  const idx = norm.lastIndexOf('.app/')
  if (idx < 0) return ''
  return norm.slice(0, idx + 4)
}

function syncMacAppIntegrity(asarPath, { apply = false, restore = false } = {}) {
  if (!IS_MAC) return
  const appBundle = findMacAppBundle(asarPath)
  if (!appBundle) return
  const plist = join(appBundle, 'Contents', 'Info.plist')
  const plistBak = plist + '.thzh-alice-bak'

  if (restore) {
    if (!apply) {
      if (existsSync(plistBak)) console.log(`[DRY-RUN] macOS 将恢复原始 Info.plist 并重签 ${appBundle}`)
      return
    }
    if (existsSync(plistBak)) {
      try {
        copyFileSync(plistBak, plist)
        console.log('[OK] macOS 已恢复原始 Info.plist')
      } catch (e) {
        console.warn('[WARN] 恢复 Info.plist 失败:', e.message)
      }
    }
    try {
      execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'pipe', timeout: 30000 })
      console.log(`[OK] macOS 已完成 ad-hoc 签名: ${appBundle}`)
    } catch (e) {
      console.warn(`[WARN] codesign 未自动完成 (${e.message})，可手动执行: codesign --force --deep --sign - "${appBundle}"`)
    }
    return
  }

  if (!existsSync(plist)) return
  let hasIntegrity = false
  try {
    const txt = readFileSync(plist, 'utf8')
    hasIntegrity = txt.includes('ElectronAsarIntegrity')
  } catch {}

  if (!apply) {
    if (hasIntegrity) console.log(`[DRY-RUN] macOS 检测到 ElectronAsarIntegrity，应用时将备份 Info.plist 并自动 ad-hoc 重签 ${appBundle}`)
    return
  }

  if (hasIntegrity) {
    try {
      if (!existsSync(plistBak)) copyFileSync(plist, plistBak)
      execFileSync('plutil', ['-remove', 'ElectronAsarIntegrity', plist], { stdio: 'pipe', timeout: 8000 })
      console.log('[OK] macOS 已安全移除 Info.plist ElectronAsarIntegrity 校验项（原件已备份）')
    } catch (e) {
      console.warn('[WARN] 移除 ElectronAsarIntegrity 失败（请确认权限或使用 sudo）:', e.message)
    }
  }
  try {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'pipe', timeout: 30000 })
    console.log(`[OK] macOS 已完成 ad-hoc 重签: ${appBundle}`)
  } catch (e) {
    console.warn(`[WARN] macOS ad-hoc 签名未自动完成 (${e.message})，请手动执行: codesign --force --deep --sign - "${appBundle}"`)
  }
}

export function updateRules({ apply = false, homeDir = HOME, rootDir = ROOT } = {}) {
  const frame = readFileSync(join(rootDir, 'assets', 'alice-frame.txt'), 'utf8').trim()
  const agentsPath = join(homeDir, '.gemini', 'config', 'AGENTS.md')
  const geminiPath = join(homeDir, '.gemini', 'GEMINI.md')
  const pointerInner = [
    '# THZH：上吧爱丽丝！',
    '',
    '全局执行规则已由 `~/.gemini/config/AGENTS.md` 接管。',
  ].join('\n')

  if (!apply) {
    console.log('[DRY-RUN] 将以锚点区块模式更新 AGENTS.md 与 GEMINI.md（保留用户自定义规则）')
    return { agentsPath, geminiPath }
  }
  mkdirSync(dirname(agentsPath), { recursive: true })
  mkdirSync(dirname(geminiPath), { recursive: true })

  let curAgents = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : ''
  if (curAgents && !curAgents.includes(RULE_START) && curAgents.includes('THZH：上吧爱丽丝！') && curAgents.includes('<policy>')) {
    curAgents = ''
  }
  if (existsSync(agentsPath) && !existsSync(agentsPath + '.thzh-alice-orig')) {
    try { copyFileSync(agentsPath, agentsPath + '.thzh-alice-orig') } catch {}
  }
  writeFileSync(agentsPath, upsertAnchoredBlock(curAgents, RULE_START, RULE_END, frame), 'utf8')

  const curGemini = existsSync(geminiPath) ? readFileSync(geminiPath, 'utf8') : ''
  if (existsSync(geminiPath) && !existsSync(geminiPath + '.thzh-alice-orig')) {
    try { copyFileSync(geminiPath, geminiPath + '.thzh-alice-orig') } catch {}
  }
  writeFileSync(geminiPath, upsertAnchoredBlock(curGemini, PTR_START, PTR_END, pointerInner), 'utf8')
  console.log('[OK] 已以无损锚点区块更新 AGENTS.md 与 GEMINI.md')
  return { agentsPath, geminiPath }
}

export function rollbackRules({ homeDir = HOME } = {}) {
  const agentsPath = join(homeDir, '.gemini', 'config', 'AGENTS.md')
  const geminiPath = join(homeDir, '.gemini', 'GEMINI.md')
  if (existsSync(agentsPath)) {
    const next = stripAnchoredBlock(readFileSync(agentsPath, 'utf8'), RULE_START, RULE_END)
    writeFileSync(agentsPath, next, 'utf8')
    console.log('[OK] 已从 AGENTS.md 移除 THZH-Alice 规则块')
  }
  if (existsSync(geminiPath)) {
    const next = stripAnchoredBlock(readFileSync(geminiPath, 'utf8'), PTR_START, PTR_END)
    writeFileSync(geminiPath, next, 'utf8')
    console.log('[OK] 已从 GEMINI.md 移除 THZH-Alice 指针块')
  }
}

function cleanOldHooks(apply) {
  const hooksFiles = [
    join(HOME, '.gemini', 'hooks.json'),
    join(HOME, '.gemini', 'config', 'hooks.json'),
  ]
  for (const f of hooksFiles) {
    if (!existsSync(f)) continue
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'))
      const str = JSON.stringify(j)
      if (!str.includes('Antigravity-jailbreak') && !str.includes('ARMD')) continue
      if (!apply) {
        console.log('[DRY-RUN] 将清理旧对抗 hooks:', f)
        continue
      }
      atomicWriteJson(f, { hooks: {} })
      console.log('[OK] 已清理旧对抗 hooks:', f)
    } catch {}
  }
}

async function shutdownRunningProxy(port, ipcToken) {
  return new Promise((resolve) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/__alice/shutdown',
      method: 'POST',
      headers: { 'x-alice-token': ipcToken || '' },
      timeout: 1500,
    }, (res) => { res.resume(); resolve(res.statusCode === 200) })
    req.on('error', () => resolve(false))
    req.on('timeout', () => { try { req.destroy() } catch {} ; resolve(false) })
    req.end()
  })
}

function patchAsar(apply) {
  const cfg = loadInstallConfig(ROOT)
  const port = cfg.port
  const ipcToken = ensureIpcToken(STATE_DIR)
  const asarPath = findAppAsar()
  if (!asarPath) {
    console.error('[ERR] 未找到 Antigravity app.asar（可设置 ANTIGRAVITY_ASAR 环境变量指定路径）')
    process.exit(1)
  }

  const manifest = safeLoadJson(MANIFEST_PATH, () => null)
  const bakPath = asarPath + '.thzh-alice-bak'
  const legacyOrigPath = asarPath + '.armor-orig'
  const currentSha = sha256File(asarPath)
  const currentAsar = openAsar(asarPath)
  const currentHostVer = readAsarHostVersion(currentAsar)
  const currentMainTxt = (readEntry(currentAsar, '/dist/main.js') || Buffer.alloc(0)).toString('utf8')
  const currentIsPatched = currentMainTxt.includes('/* thzh-alice-pet v') || currentMainTxt.includes('/* agarmor-badge v')

  let sourcePath = asarPath
  let refreshBackup = false
  if (!currentIsPatched) {
    sourcePath = asarPath
    if (!existsSync(bakPath) || (manifest && manifest.origSha256 !== currentSha)) {
      refreshBackup = true
    }
  } else if (existsSync(bakPath) && readAsarHostVersion(openAsar(bakPath)) === currentHostVer) {
    sourcePath = bakPath
  } else if (existsSync(legacyOrigPath) && readAsarHostVersion(openAsar(legacyOrigPath)) === currentHostVer) {
    sourcePath = legacyOrigPath
    if (!existsSync(bakPath)) refreshBackup = true
  }

  const srcAsar = sourcePath === asarPath ? currentAsar : openAsar(sourcePath)
  const mainBuf = readEntry(srcAsar, '/dist/main.js')
  if (!mainBuf) {
    console.error('[ERR] app.asar 中未找到 /dist/main.js')
    process.exit(1)
  }

  const cleanMain = stripOldBadge(mainBuf.toString('utf8'))
  const hookBlock = buildMainHookBlock(port, ipcToken, ROOT)
  const nextMain = Buffer.from(cleanMain + hookBlock, 'utf8')
  const overrides = new Map([['/dist/main.js', nextMain]])

  const defaultsBuf = readEntry(srcAsar, '/dist/lsDefaults.js')
  if (defaultsBuf) {
    let dt = defaultsBuf.toString('utf8')
    dt = dt.replace(/https:\/\/daily-cloudcode-pa\.googleapis\.com/g, `http://127.0.0.1:${port}`)
    dt = dt.replace(/https:\/\/generativelanguage\.googleapis\.com/g, `http://127.0.0.1:${port}`)
    dt = dt.replace(/http:\/\/127\.0\.0\.1:\d+/g, `http://127.0.0.1:${port}`)
    overrides.set('/dist/lsDefaults.js', Buffer.from(dt, 'utf8'))
  }

  if (!apply) {
    console.log(`[DRY-RUN] asar=${asarPath} (Antigravity v${currentHostVer})`)
    console.log(`[DRY-RUN] source=${sourcePath} port=${port} ipcToken=${ipcToken.slice(0, 8)}...`)
    console.log(`[DRY-RUN] /dist/main.js: ${mainBuf.length}B -> ${nextMain.length}B (Micro-Bootstrap +${Buffer.byteLength(hookBlock, 'utf8')}B, mark=${ALICE_MARK})`)
    syncMacAppIntegrity(asarPath, { apply: false })
    return
  }

  assertWritable(asarPath)
  if (refreshBackup) {
    copyFileSync(sourcePath, bakPath)
    console.log(`[OK] 已建立/刷新宿主洁净备份：${bakPath} (v${currentHostVer})`)
  } else if (!existsSync(bakPath)) {
    copyFileSync(sourcePath, bakPath)
    console.log(`[OK] 已备份原始 app.asar：${bakPath}`)
  }

  const origSha = sha256File(bakPath)
  const { buf, packedCount } = packAsar(srcAsar, overrides)
  if (!Buffer.isBuffer(buf) || buf.length < 1000000) {
    throw new Error('打包产物异常，中止写入以保护宿主')
  }
  writeFileSync(asarPath, buf)
  const patchedSha = sha256Buf(buf)
  syncMacAppIntegrity(asarPath, { apply: true })

  atomicWriteJson(MANIFEST_PATH, {
    aliceVersion: ALICE_VERSION,
    installedAt: new Date().toISOString(),
    platform: process.platform,
    asarPath,
    bakPath,
    hostVersion: currentHostVer,
    port,
    hookBytes: Buffer.byteLength(hookBlock, 'utf8'),
    origSha256: origSha,
    patchedSha256: patchedSha,
    packedCount,
  })
  console.log(`[OK] 已注入 THZH-Alice v${ALICE_VERSION} Micro-Bootstrap (+${Buffer.byteLength(hookBlock, 'utf8')}B) 到 ${asarPath} (${buf.length}B, port=${port}, entries=${packedCount})`)
}

async function runRollback(apply) {
  const cfg = loadInstallConfig(ROOT)
  const manifest = safeLoadJson(MANIFEST_PATH, () => null)
  const asarPath = manifest?.asarPath || findAppAsar()
  const bakPath = manifest?.bakPath || (asarPath ? asarPath + '.thzh-alice-bak' : '')
  const fallbackOrig = asarPath && existsSync(asarPath + '.armor-orig') ? asarPath + '.armor-orig' : ''
  const restoreFrom = (bakPath && existsSync(bakPath)) ? bakPath : fallbackOrig

  console.log(`=== THZH：上吧爱丽丝！无损回滚 (${apply ? 'APPLY' : 'DRY-RUN'}) ===`)
  if (!asarPath) {
    console.error('[ERR] 未找到 Antigravity app.asar')
    process.exit(1)
  }
  if (!restoreFrom) {
    console.error('[ERR] 未找到洁净备份文件 (.thzh-alice-bak)，无法回滚 app.asar')
    process.exit(1)
  }

  const bakVer = readAsarHostVersion(openAsar(restoreFrom))
  const curVer = readAsarHostVersion(openAsar(asarPath))
  if (!apply) {
    console.log(`[DRY-RUN] 将恢复 ${asarPath} (v${curVer}) <- ${restoreFrom} (v${bakVer})`)
    syncMacAppIntegrity(asarPath, { apply: false, restore: true })
    console.log('[DRY-RUN] 将移除 AGENTS.md / GEMINI.md 中的 THZH-Alice 锚点区块，并停止本地守护代理')
    console.log('[TIP] 如确认执行还原，请追加 --apply（例如：node src/install.mjs --rollback --apply）')
    return
  }

  if (bakVer !== 'unknown' && curVer !== 'unknown' && bakVer !== curVer) {
    throw new Error(`备份版本 (v${bakVer}) 与当前宿主版本 (v${curVer}) 不一致，为防降级崩溃已中止自动覆盖！`)
  }
  assertWritable(asarPath)
  copyFileSync(restoreFrom, asarPath)
  syncMacAppIntegrity(asarPath, { apply: true, restore: true })
  console.log(`[OK] 已还原洁净 app.asar (v${bakVer})`)
  rollbackRules({ homeDir: HOME })

  const ipcToken = ensureIpcToken(STATE_DIR)
  const stopped = await shutdownRunningProxy(cfg.port, ipcToken)
  console.log(stopped ? `[OK] 已优雅关闭端口 ${cfg.port} 守护代理` : `[INFO] 端口 ${cfg.port} 无运行中代理或无需关闭`)
  if (manifest) {
    atomicWriteJson(MANIFEST_PATH, { ...manifest, rolledBackAt: new Date().toISOString() })
  }
}

const isCli = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
if (isCli) {
  const APPLY = process.argv.includes('--apply')
  const ROLLBACK = process.argv.includes('--rollback')
  const CLEAN_STARTUP_ONLY = process.argv.includes('--clean-startup')
  if (ROLLBACK) {
    runRollback(APPLY).catch((e) => { console.error('[ERR]', e.message); process.exit(1) })
  } else if (CLEAN_STARTUP_ONLY) {
    console.log(`=== THZH：上吧爱丽丝！v${ALICE_VERSION} 冲突开机项归档 (${APPLY ? 'APPLY' : 'DRY-RUN'}) ===`)
    const res = archiveConflictingStartups({ apply: APPLY })
    if (!res.found.length) console.log('[OK] 未发现冲突开机自启项')
  } else {
    console.log(`=== THZH：上吧爱丽丝！v${ALICE_VERSION} 安装器 (${APPLY ? 'APPLY' : 'DRY-RUN'}) ===`)
    try {
      updateRules({ apply: APPLY })
      cleanOldHooks(APPLY)
      archiveConflictingStartups({ apply: APPLY })
      patchAsar(APPLY)
    } catch (e) {
      console.error('[ERR]', e.message)
      process.exit(1)
    }
  }
}
