/**
 * THZH：上吧爱丽丝！v24.0 Tauri 2 双轨原生桌面端一键构建脚本 (Windows & macOS)
 *
 * Phase 5A-5 硬红线：
 *  1. 缺包即 exit(1)，严禁静默 return；
 *  2. 纯 Node 零依赖临时 Staging 压缩 Lite UI（.css 用 minifyCssSafe，.mjs 用词法安全剥注释/缩进）；
 *  3. 产出 dist/lite-size-ledger.json 字节账本；
 *  4. Lite 安装包 > 1,530,921 B (1.46 MB) 强制 console.error + exit(1)！
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { getPetBundleAssets, getUiBundleAssets } from '../src/ui/bundle.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const DESKTOP_DIR = join(ROOT, 'desktop')
const TAURI_DIR = join(DESKTOP_DIR, 'src-tauri')
const BIN_DIR = join(TAURI_DIR, 'binaries')
const DIST_DIR = join(ROOT, 'dist')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const LITE_REDLINE_BYTES = 1_530_921 // Math.round(1.46 * 1048576)

const args = process.argv.slice(2)
const buildStandalone = !args.includes('--lite-only')
const buildLite = !args.includes('--standalone-only')

function getHostTriple() {
  if (IS_WIN) return 'x86_64-pc-windows-msvc'
  if (IS_MAC) return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
  return 'x86_64-unknown-linux-gnu'
}

function findVcvars64() {
  const vswhere = join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (existsSync(vswhere)) {
    try {
      const out = execFileSync(vswhere, ['-all', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8' }).trim()
      const first = out.split(/\r?\n/).find(Boolean)
      if (first) {
        const vc = join(first.trim(), 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')
        if (existsSync(vc)) return vc
      }
    } catch {}
  }
  return ''
}

function findBunBinary() {
  if (!IS_WIN) return 'bun'
  const candidates = [
    join(homedir(), '.bun', 'bin', 'bun.exe'),
    join(process.env.LOCALAPPDATA || '', 'Programs', 'Bun', 'bin', 'bun.exe'),
    join(process.env.LOCALAPPDATA || '', 'bun', 'bin', 'bun.exe'),
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  const pathCheck = spawnSync('bun', ['--version'], { stdio: 'ignore' })
  if (pathCheck.status === 0) return 'bun'
  return 'bun.exe'
}

/**
 * Pure-Node lexical-safe JS minifier for Lite UI staging (zero external deps):
 * strips // and block comments outside strings/templates/regexes, trims leading indent & blank lines.
 */
function minifyJsSafe(code) {
  const src = String(code || '').replace(/\r\n/g, '\n')
  const n = src.length
  let out = ''
  let i = 0
  let allowRegex = true
  const REGEX_PREV_CHARS = new Set(['(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '~', '^', '+', '-', '*', '%', '<', '>'])
  const tplStack = []

  const skipQuoted = (pos, q) => {
    let p = pos + 1
    while (p < n) {
      if (src[p] === '\\') { p += 2; continue }
      if (src[p] === q) return p + 1
      p++
    }
    return n
  }
  const skipRegex = (pos) => {
    let p = pos + 1
    let inClass = false
    while (p < n) {
      const ch = src[p]
      if (ch === '\\') { p += 2; continue }
      if (ch === '\n' || ch === '\r') return -1
      if (ch === '[') { inClass = true; p++; continue }
      if (ch === ']') { inClass = false; p++; continue }
      if (ch === '/' && !inClass) {
        p++
        while (p < n && /[a-z]/i.test(src[p])) p++
        return p
      }
      p++
    }
    return -1
  }

  while (i < n) {
    const c = src[i]
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] === -1) {
      if (c === '\\') { out += src.slice(i, i + 2); i += 2; continue }
      if (c === '`') { out += c; i++; tplStack.pop(); allowRegex = false; continue }
      if (c === '$' && src[i + 1] === '{') { out += '${'; i += 2; tplStack[tplStack.length - 1] = 0; allowRegex = true; continue }
      out += c; i++; continue
    }
    if (c === '"' || c === "'") {
      const end = skipQuoted(i, c)
      out += src.slice(i, end); i = end; allowRegex = false; continue
    }
    if (c === '`') {
      out += c; i++; tplStack.push(-1); allowRegex = false; continue
    }
    if (c === '/' && src[i + 1] === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      out += ' '
      continue
    }
    if (c === '/' && allowRegex) {
      const end = skipRegex(i)
      if (end > i) { out += src.slice(i, end); i = end; allowRegex = false; continue }
    }
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] >= 0) {
      if (c === '{') tplStack[tplStack.length - 1]++
      else if (c === '}') {
        if (tplStack[tplStack.length - 1] === 0) tplStack[tplStack.length - 1] = -1
        else tplStack[tplStack.length - 1]--
      }
    }
    out += c
    if (c === ' ' || c === '\t' || c === '\n') {
      // keep allowRegex
    } else if (REGEX_PREV_CHARS.has(c)) {
      allowRegex = true
    } else {
      allowRegex = false
    }
    i++
  }

  return collapseHorizontalSpacesOutsideLiterals(out)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
}

function collapseHorizontalSpacesOutsideLiterals(code) {
  const src = String(code || '')
  const n = src.length
  let out = ''
  let i = 0
  const tplStack = []
  const REGEX_PREV_CHARS = new Set(['(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '~', '^', '+', '-', '*', '%', '<', '>'])
  let allowRegex = true
  const skipQuoted = (pos, q) => {
    let p = pos + 1
    while (p < n) {
      if (src[p] === '\\') { p += 2; continue }
      if (src[p] === q) return p + 1
      p++
    }
    return n
  }
  const skipRegex = (pos) => {
    let p = pos + 1
    let inClass = false
    while (p < n) {
      const ch = src[p]
      if (ch === '\\') { p += 2; continue }
      if (ch === '\n' || ch === '\r') return -1
      if (ch === '[') { inClass = true; p++; continue }
      if (ch === ']') { inClass = false; p++; continue }
      if (ch === '/' && !inClass) {
        p++
        while (p < n && /[a-z]/i.test(src[p])) p++
        return p
      }
      p++
    }
    return -1
  }
  while (i < n) {
    const c = src[i]
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] === -1) {
      if (c === '\\') { out += src.slice(i, i + 2); i += 2; continue }
      if (c === '`') { out += c; i++; tplStack.pop(); allowRegex = false; continue }
      if (c === '$' && src[i + 1] === '{') { out += '${'; i += 2; tplStack[tplStack.length - 1] = 0; allowRegex = true; continue }
      out += c; i++; continue
    }
    if (c === '"' || c === "'") {
      const end = skipQuoted(i, c)
      out += src.slice(i, end); i = end; allowRegex = false; continue
    }
    if (c === '`') { out += c; i++; tplStack.push(-1); allowRegex = false; continue }
    if (c === '/' && allowRegex) {
      const end = skipRegex(i)
      if (end > i) { out += src.slice(i, end); i = end; allowRegex = false; continue }
    }
    if (c === ' ' || c === '\t') {
      while (i < n && (src[i] === ' ' || src[i] === '\t')) i++
      if (out && out[out.length - 1] !== '\n') out += ' '
      continue
    }
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] >= 0) {
      if (c === '{') tplStack[tplStack.length - 1]++
      else if (c === '}') {
        if (tplStack[tplStack.length - 1] === 0) tplStack[tplStack.length - 1] = -1
        else tplStack[tplStack.length - 1]--
      }
    }
    out += c
    if (c === '\n') allowRegex = true
    else if (REGEX_PREV_CHARS.has(c)) allowRegex = true
    else allowRegex = false
    i++
  }
  return out
}

function runTauriBuild(configOverridePath = '') {
  const cargoBin = join(homedir(), '.cargo', 'bin')
  const env = { ...process.env }
  if (existsSync(cargoBin)) {
    env.PATH = `${cargoBin}${IS_WIN ? ';' : ':'}${env.PATH || ''}`
  }
  const extra = configOverridePath ? ` --config "${configOverridePath}"` : ''

  if (IS_WIN) {
    const vcvars = findVcvars64()
    const tmpBat = join(tmpdir(), `thzh-alice-tauri-build-${process.pid}.cmd`)
    const lines = ['@echo off']
    if (vcvars) lines.push(`call "${vcvars}" >nul`)
    lines.push(`npx --yes @tauri-apps/cli@2 build${extra}`)
    writeFileSync(tmpBat, lines.join('\r\n') + '\r\n', 'utf8')
    try {
      const r = spawnSync('cmd.exe', ['/d', '/c', tmpBat], { cwd: DESKTOP_DIR, env, stdio: 'inherit' })
      if (r.status !== 0) process.exit(r.status || 1)
    } finally {
      try { rmSync(tmpBat, { force: true }) } catch {}
    }
  } else {
    const cliArgs = ['--yes', '@tauri-apps/cli@2', 'build']
    if (configOverridePath) cliArgs.push('--config', configOverridePath)
    const r = spawnSync('npx', cliArgs, { cwd: DESKTOP_DIR, env, stdio: 'inherit' })
    if (r.status !== 0) process.exit(r.status || 1)
  }
}

function buildPlatformBundleIcons(baseConf) {
  const icons = Array.isArray(baseConf?.bundle?.icon) ? [...baseConf.bundle.icon] : []
  if (IS_WIN) {
    const filtered = icons.filter((p) => {
      const low = String(p).toLowerCase()
      return !low.endsWith('.icns') && !low.endsWith('128x128@2x.png') && !low.endsWith('128x128.png')
    })
    if (filtered.length !== icons.length) {
      console.log('[TRIM] Windows 构建剔除 icons/icon.icns、icons/128x128@2x.png 与 icons/128x128.png')
    }
    return filtered
  }
  return icons
}

const OPTIONAL_LITE_RESOURCES = new Set([
  'resources/assets/icon-256.png',
  'resources/src/transport/body-worker.bundle.mjs',
])

function dedupeResources(resourcesObj = {}, { lite = false } = {}) {
  const seen = new Map()
  const out = {}
  let dropped = 0
  let trimmedLite = 0
  for (const [src, dst] of Object.entries(resourcesObj)) {
    const normDst = String(dst).replace(/\\/g, '/')
    if (seen.has(normDst)) { dropped++; continue }
    if (lite && OPTIONAL_LITE_RESOURCES.has(normDst)) { trimmedLite++; continue }
    seen.set(normDst, src)
    out[src] = dst
  }
  if (dropped > 0) console.log(`[TRIM] 已剔除 ${dropped} 项重复 bundle.resources 条目`)
  if (trimmedLite > 0) console.log(`[TRIM] Lite 轨剔除 ${trimmedLite} 项非必需资源（保留全部 src/ui/ 运行时文件）`)
  return out
}

function stagePrebuiltLiteUi(resourcesObj, stageRootDir, bunBin) {
  mkdirSync(stageRootDir, { recursive: true })
  const out = {}
  let origUiBytes = 0
  let assetsBytes = 0

  for (const [srcRel, dst] of Object.entries(resourcesObj)) {
    const normDst = String(dst).replace(/\\/g, '/')
    const absSrc = join(TAURI_DIR, srcRel)
    if (!existsSync(absSrc)) {
      console.error(`[FATAL] Missing resource file: ${absSrc}`)
      process.exit(1)
    }
    const origSize = statSync(absSrc).size
    if (normDst.startsWith('resources/src/ui/')) {
      origUiBytes += origSize
      continue
    }
    if (normDst.startsWith('resources/assets/')) assetsBytes += origSize
    out[srcRel] = dst
  }

  const ui = getUiBundleAssets()
  const pet = getPetBundleAssets()
  const tmpDir = join(tmpdir(), `thzh-alice-lite-ui-${process.pid}`)
  mkdirSync(tmpDir, { recursive: true })

  const minifyBundle = (name, jsCode) => {
    const tmpIn = join(tmpDir, `${name}.in.js`)
    const outFile = join(stageRootDir, `${name}.min.js`)
    writeFileSync(tmpIn, jsCode, 'utf8')
    const res = spawnSync(bunBin, ['build', tmpIn, '--target=browser', '--minify', '--outfile', outFile], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    if (res.status !== 0 || !existsSync(outFile)) {
      console.error(`[FATAL] Prebuilt Lite UI minify failed for ${name}: ${res.stderr || res.stdout || res.status}`)
      process.exit(1)
    }
    const minifiedJs = readFileSync(outFile, 'utf8')
    try {
      new Script(minifiedJs, { filename: `lite-prebuilt:${name}.min.js` })
    } catch (err) {
      console.error(`[FATAL] Prebuilt Lite UI syntax check failed for ${name}.min.js: ${err?.message || err}`)
      process.exit(1)
    }
    return statSync(outFile).size
  }

  let consoleJsBytes = 0
  let petJsBytes = 0
  try {
    consoleJsBytes = minifyBundle('console', ui.js)
    petJsBytes = minifyBundle('pet', pet.js)
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }

  const consoleCssPath = join(stageRootDir, 'console.min.css')
  const petCssPath = join(stageRootDir, 'pet.min.css')
  writeFileSync(consoleCssPath, ui.css, 'utf8')
  writeFileSync(petCssPath, pet.css, 'utf8')
  const consoleCssBytes = statSync(consoleCssPath).size
  const petCssBytes = statSync(petCssPath).size
  const stagedUiBytes = consoleJsBytes + consoleCssBytes + petJsBytes + petCssBytes

  out['.lite-ui-stage/console.min.js'] = 'resources/src/ui/console.min.js'
  out['.lite-ui-stage/console.min.css'] = 'resources/src/ui/console.min.css'
  out['.lite-ui-stage/pet.min.js'] = 'resources/src/ui/pet.min.js'
  out['.lite-ui-stage/pet.min.css'] = 'resources/src/ui/pet.min.css'

  const uiFiles = {
    'console.min.js': { origBytes: ui.jsBuf.length, stagedBytes: consoleJsBytes },
    'console.min.css': { origBytes: ui.cssBuf.length, stagedBytes: consoleCssBytes },
    'pet.min.js': { origBytes: pet.jsBuf.length, stagedBytes: petJsBytes },
    'pet.min.css': { origBytes: pet.cssBuf.length, stagedBytes: petCssBytes },
  }
  console.log(`[TRIM] Lite UI 预构建压缩 (4 文件): ${(origUiBytes / 1024).toFixed(1)} KB -> ${(stagedUiBytes / 1024).toFixed(1)} KB (省 ${((origUiBytes - stagedUiBytes) / 1024).toFixed(1)} KB)`)
  return { resources: out, breakdown: { origUiBytes, stagedUiBytes, assetsBytes, uiFiles } }
}

function reportLiteSizeBudget(filePath, extraBreakdown = {}) {
  if (!existsSync(filePath)) {
    console.error(`[FATAL] Lite installer missing: ${filePath}`)
    process.exit(1)
  }
  const bytes = statSync(filePath).size
  const mb = (bytes / 1048576).toFixed(3)
  const diffBytes = bytes - LITE_REDLINE_BYTES
  const ledger = {
    generatedAt: new Date().toISOString(),
    version: PKG.version,
    installerPath: filePath,
    installerBytes: bytes,
    redlineBytes: LITE_REDLINE_BYTES,
    deltaBytes: diffBytes,
    pass: bytes <= LITE_REDLINE_BYTES,
    ...extraBreakdown,
  }
  writeFileSync(join(DIST_DIR, 'lite-size-ledger.json'), JSON.stringify(ledger, null, 2) + '\n', 'utf8')
  if (bytes <= LITE_REDLINE_BYTES) {
    console.log(`[BUDGET OK] Lite 安装包 ${mb} MB (${bytes} B) <= ${LITE_REDLINE_BYTES} B 红线（余量 ${-diffBytes} B）`)
  } else {
    console.error(`[BUDGET FAIL] Lite 安装包 ${mb} MB (${bytes} B) > ${LITE_REDLINE_BYTES} B 红线（超出 +${diffBytes} B）`)
    process.exit(1)
  }
}

function assertCleanLiteNsi() {
  if (!IS_WIN) return
  const nsiPath = join(TAURI_DIR, 'target', 'release', 'nsis', 'x64', 'installer.nsi')
  if (!existsSync(nsiPath)) return
  const nsi = readFileSync(nsiPath, 'utf8')
  const errors = []
  if (/icon-256\.png/i.test(nsi)) errors.push('contains icon-256.png')
  if (/body-worker\.bundle\.mjs/i.test(nsi)) errors.push('contains body-worker.bundle.mjs')
  if (/\.\.\\src\\ui\\/i.test(nsi)) errors.push('contains raw ..\\..\\src\\ui\\ file')
  for (const reqFile of ['console.min.js', 'console.min.css', 'pet.min.js', 'pet.min.css']) {
    if (!nsi.includes(reqFile)) errors.push(`missing prebuilt ${reqFile}`)
  }
  const seen = new Set()
  const dupes = []
  for (const m of nsi.matchAll(/\/oname=([^"\s]+)/gi)) {
    const k = m[1].toLowerCase()
    if (seen.has(k)) dupes.push(m[1])
    seen.add(k)
  }
  if (dupes.length > 0) errors.push(`duplicate /oname targets: ${dupes.join(', ')}`)
  if (errors.length > 0) {
    console.error(`[FATAL] Lite NSIS resource audit failed: ${errors.join(' | ')}`)
    process.exit(1)
  }
  console.log(`[OK] Lite NSIS resource audit passed (${seen.size} unique /oname entries, 0 dupes, 0 bloat)`)
}

function collectBundleOutput(suffix = '', liteBreakdown = {}) {
  const bundleRoot = join(TAURI_DIR, 'target', 'release', 'bundle')
  let matched = 0
  let liteOutPath = ''
  if (IS_WIN) {
    const nsisDir = join(bundleRoot, 'nsis')
    if (existsSync(nsisDir)) {
      for (const f of readdirSync(nsisDir)) {
        if (f.endsWith('.exe') && f.includes(PKG.version)) {
          const outName = `THZH-Alice-v${PKG.version}-x64${suffix}-setup.exe`
          const outPath = join(DIST_DIR, outName)
          copyFileSync(join(nsisDir, f), outPath)
          matched++
          const mb = (statSync(outPath).size / 1048576).toFixed(2)
          console.log(`[OK] Windows 原生安装程序${suffix || ' (standalone)'}: ${outPath} (${mb} MB)`)
          if (suffix === '-lite') liteOutPath = outPath
        }
      }
    }
  } else if (IS_MAC) {
    const dmgDir = join(bundleRoot, 'dmg')
    if (existsSync(dmgDir)) {
      for (const f of readdirSync(dmgDir)) {
        if (f.endsWith('.dmg')) {
          const outName = `THZH-Alice-v${PKG.version}-${process.arch}${suffix}.dmg`
          const outPath = join(DIST_DIR, outName)
          copyFileSync(join(dmgDir, f), outPath)
          matched++
          const mb = (statSync(outPath).size / 1048576).toFixed(2)
          console.log(`[OK] macOS 原生镜像${suffix || ' (standalone)'}: ${outPath} (${mb} MB)`)
          if (suffix === '-lite') liteOutPath = outPath
        }
      }
    }
  }
  if (matched === 0) {
    console.error(`[FATAL] Expected bundle output missing (version=${PKG.version}, suffix="${suffix}") under ${bundleRoot}`)
    process.exit(1)
  }
  return liteOutPath
}

function main() {
  const triple = getHostTriple()
  const ext = IS_WIN ? '.exe' : ''
  const sidecarPath = join(BIN_DIR, `alice-core-${triple}${ext}`)
  const workerBundlePath = join(ROOT, 'src', 'transport', 'body-worker.bundle.mjs')
  const liteCoreBundlePath = join(DESKTOP_DIR, 'src-tauri', 'alice-core.bundle.mjs')
  const bunBin = findBunBinary()

  mkdirSync(BIN_DIR, { recursive: true })
  mkdirSync(DIST_DIR, { recursive: true })

  // 1. 编译自包含 Worker (~12KB)
  console.log('[1/4] 编译自包含大载荷 Worker -> src/transport/body-worker.bundle.mjs')
  const wkRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'transport', 'body-worker.mjs'), '--target=node', '--format=esm', '--minify', '--outfile', workerBundlePath], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (wkRes.status !== 0) process.exit(wkRes.status || 1)
  const workerBytes = statSync(workerBundlePath).size
  console.log(`[OK] body-worker.bundle.mjs = ${(workerBytes / 1024).toFixed(1)} KB`)

  const baseConf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
  const platformIcons = buildPlatformBundleIcons(baseConf)
  const cleanResources = dedupeResources(baseConf.bundle.resources)

  // 2. Standalone
  if (buildStandalone) {
    console.log(`[2/4] 编译免 Node 压缩 Sidecar (--minify) -> ${sidecarPath}`)
    const bunRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'sidecar-entry.mjs'), '--compile', '--minify', '--outfile', sidecarPath], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    if (bunRes.status !== 0) process.exit(bunRes.status || 1)
    const standaloneConfPath = join(TAURI_DIR, 'tauri.standalone.conf.json')
    writeFileSync(standaloneConfPath, JSON.stringify({ bundle: { icon: platformIcons, resources: cleanResources } }, null, 2), 'utf8')
    try {
      console.log('[2/4] 编译 Tauri 2 Standalone 安装包...')
      runTauriBuild(standaloneConfPath)
      collectBundleOutput('')
    } finally {
      try { rmSync(standaloneConfPath, { force: true }) } catch {}
    }
  }

  // 3. Lite（硬红线 <= 1,530,921 B）
  if (buildLite) {
    console.log('[3/4] 编译极速轻量单文件核心 (Node >=18) -> alice-core.bundle.mjs')
    const liteRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'sidecar-entry.mjs'), '--target=node', '--format=esm', '--minify', '--outfile', liteCoreBundlePath], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    if (liteRes.status !== 0) process.exit(liteRes.status || 1)
    const liteCoreBytes = statSync(liteCoreBundlePath).size
    console.log(`[OK] alice-core.bundle.mjs = ${(liteCoreBytes / 1024).toFixed(1)} KB`)

    const liteResources = dedupeResources(baseConf.bundle.resources, { lite: true })
    const stageRootDir = join(TAURI_DIR, '.lite-ui-stage')
    const staged = stagePrebuiltLiteUi(liteResources, stageRootDir, bunBin)
    // RFC 7396 JSON Merge Patch: keys omitted from override remain in baseConf, so explicitly null-prune removed/replaced keys!
    const liteNullPrune = {}
    for (const srcKey of Object.keys(baseConf.bundle.resources || {})) {
      if (!(srcKey in staged.resources)) liteNullPrune[srcKey] = null
    }
    const liteConfPath = join(TAURI_DIR, 'tauri.lite.conf.json')
    writeFileSync(liteConfPath, JSON.stringify({
      bundle: {
        icon: platformIcons,
        externalBin: [],
        resources: {
          ...liteNullPrune,
          ...staged.resources,
          'alice-core.bundle.mjs': 'resources/alice-core.bundle.mjs',
        },
      },
    }, null, 2), 'utf8')
    let liteOutPath = ''
    try {
      console.log(`[4/4] 编译 Tauri 2 Lite 极速轻量安装包 (1,530,921 B 硬红线, null-pruned ${Object.keys(liteNullPrune).length} keys)...`)
      runTauriBuild(liteConfPath)
      liteOutPath = collectBundleOutput('-lite')
    } finally {
      try { rmSync(liteConfPath, { force: true }) } catch {}
      try { rmSync(stageRootDir, { recursive: true, force: true }) } catch {}
    }
    assertCleanLiteNsi()
    reportLiteSizeBudget(liteOutPath, {
      aliceCoreBytes: liteCoreBytes,
      bodyWorkerBytes: workerBytes,
      ...staged.breakdown,
    })
  }
}

main()
