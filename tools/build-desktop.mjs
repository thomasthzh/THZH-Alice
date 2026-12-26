/**
 * THZH：上吧爱丽丝！v24.0 Tauri 2 双轨原生桌面端一键构建脚本 (Windows & macOS)
 *
 * Phase 5A-5 硬红线：
 *  1. 缺包/缺 .nsi 即 exit(1)，严禁静默 return；
 *  2. 纯 Node 零依赖临时 Staging 压缩 Lite UI（.css 用 minifyCssSafe，.mjs 优先 Bun 可选回退纯 Node 压缩并过 vm.Script）；
 *  3. 产出唯一脱敏 state/lite-size-ledger.json 字节账本（零绝对路径 PII、逐文件唯一 ownerGroup）；
 *  4. Lite 安装包 > 1,530,921 B (1.46 MB) 强制 console.error + exit(1)，内控 <= 1,510,921 B！
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { getPetBundleAssets, getUiBundleAssets } from '../src/ui/bundle.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const DESKTOP_DIR = join(ROOT, 'desktop')
const TAURI_DIR = join(DESKTOP_DIR, 'src-tauri')
const BIN_DIR = join(TAURI_DIR, 'binaries')
const DIST_DIR = join(ROOT, 'dist')
const STATE_DIR = join(ROOT, 'state')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const LITE_REDLINE_BYTES = 1_530_921 // Math.round(1.46 * 1048576)
const LITE_INTERNAL_CAP_BYTES = 1_510_921 // reserve 20,000 B cushion
const LITE_BASELINE_BYTES = 1_475_305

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

function hasBunBinary(bunBin) {
  const r = spawnSync(bunBin, ['--version'], { stdio: 'ignore' })
  return r.status === 0
}

function getCommitSha() {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return /^[0-9a-f]{40}$/i.test(out) ? out : 'unknown'
  } catch {
    return 'unknown'
  }
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function inferOwnerGroup(normDst) {
  if (normDst.includes('/ui/')) return 'ui'
  if (normDst.includes('body-worker')) return 'perf'
  if (normDst.includes('alice-core')) return 'core'
  if (normDst.includes('alice-heal')) return 'tech'
  if (normDst.includes('assets/')) return 'ui'
  if (normDst.includes('config.json')) return 'backend'
  return 'core'
}

/** Pure-Node CSS minifier preserving string literals and calc() spacing. */
function minifyCssSafe(css) {
  const src = String(css || '')
  const saved = []
  let s = src.replace(/\/\*[\s\S]*?\*\//g, '')
  s = s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|calc\([^)]*\)/g, (m) => {
    const idx = saved.push(m) - 1
    return `\u0000${idx}\u0000`
  })
  s = s
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,>~])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim()
  return s.replace(/\u0000(\d+)\u0000/g, (_, idx) => saved[Number(idx)] || '')
}

/** Pure-Node JS fallback stripper (only used when Bun is absent). */
function stripJsFallback(code) {
  const src = String(code || '').replace(/\r\n/g, '\n')
  return src
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('//'))
    .join('\n')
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

function stagePrebuiltLiteUi(resourcesObj, stageRootDir, bunBin, useBun) {
  mkdirSync(stageRootDir, { recursive: true })
  const out = {}
  const entries = []
  let origUiBytes = 0

  for (const [srcRel, dst] of Object.entries(resourcesObj)) {
    const normDst = String(dst).replace(/\\/g, '/')
    const absSrc = join(TAURI_DIR, srcRel)
    if (!existsSync(absSrc)) {
      console.error(`[FATAL] Missing resource file: ${normDst}`)
      process.exit(1)
    }
    const rawBuf = readFileSync(absSrc)
    if (normDst.startsWith('resources/src/ui/')) {
      origUiBytes += rawBuf.length
      continue
    }
    if (normDst === 'resources/assets/icon.svg') {
      const minSvg = rawBuf.toString('utf8')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/>\s+</g, '><')
        .replace(/\s{2,}/g, ' ')
        .trim()
      const svgBuf = Buffer.from(minSvg, 'utf8')
      const stagedPath = join(stageRootDir, 'icon.svg')
      writeFileSync(stagedPath, svgBuf)
      entries.push({
        path: normDst,
        ownerGroup: 'ui',
        rawB: rawBuf.length,
        stagedB: svgBuf.length,
        gzip9B: gzipSync(svgBuf, { level: 9 }).length,
        sha256: sha256Hex(svgBuf),
      })
      out['.lite-ui-stage/icon.svg'] = dst
      continue
    }
    if (normDst === 'resources/src/hooks/alice-heal.cjs') {
      const stagedPath = join(stageRootDir, 'alice-heal.cjs')
      let usedBunMin = false
      if (useBun) {
        const res = spawnSync(bunBin, ['build', absSrc, '--target=node', '--format=cjs', '--minify', '--outfile', stagedPath], {
          cwd: ROOT,
          encoding: 'utf8',
        })
        usedBunMin = res.status === 0 && existsSync(stagedPath)
      }
      if (!usedBunMin) {
        writeFileSync(stagedPath, stripJsFallback(rawBuf.toString('utf8')), 'utf8')
      }
      const healBuf = readFileSync(stagedPath)
      try {
        new Script(healBuf.toString('utf8'), { filename: 'lite-prebuilt:alice-heal.cjs' })
      } catch (err) {
        console.error(`[FATAL] Prebuilt alice-heal.cjs syntax check failed: ${err?.message || err}`)
        process.exit(1)
      }
      entries.push({
        path: normDst,
        ownerGroup: 'tech',
        rawB: rawBuf.length,
        stagedB: healBuf.length,
        gzip9B: gzipSync(healBuf, { level: 9 }).length,
        sha256: sha256Hex(healBuf),
      })
      out['.lite-ui-stage/alice-heal.cjs'] = dst
      continue
    }
    entries.push({
      path: normDst,
      ownerGroup: inferOwnerGroup(normDst),
      rawB: rawBuf.length,
      stagedB: rawBuf.length,
      gzip9B: gzipSync(rawBuf, { level: 9 }).length,
      sha256: sha256Hex(rawBuf),
    })
    out[srcRel] = dst
  }

  const ui = getUiBundleAssets()
  const pet = getPetBundleAssets()
  const tmpDir = join(tmpdir(), `thzh-alice-lite-ui-${process.pid}`)
  mkdirSync(tmpDir, { recursive: true })

  const minifyBundle = (name, jsCode, rawLen) => {
    const outFile = join(stageRootDir, `${name}.min.js`)
    if (useBun) {
      const tmpIn = join(tmpDir, `${name}.in.js`)
      writeFileSync(tmpIn, jsCode, 'utf8')
      const res = spawnSync(bunBin, ['build', tmpIn, '--target=browser', '--minify', '--outfile', outFile], {
        cwd: ROOT,
        encoding: 'utf8',
      })
      if (res.status !== 0 || !existsSync(outFile)) {
        console.error(`[FATAL] Prebuilt Lite UI minify failed for ${name}: ${res.stderr || res.stdout || res.status}`)
        process.exit(1)
      }
    } else {
      writeFileSync(outFile, stripJsFallback(jsCode), 'utf8')
    }
    const minifiedBuf = readFileSync(outFile)
    try {
      new Script(minifiedBuf.toString('utf8'), { filename: `lite-prebuilt:${name}.min.js` })
    } catch (err) {
      console.error(`[FATAL] Prebuilt Lite UI syntax check failed for ${name}.min.js: ${err?.message || err}`)
      process.exit(1)
    }
    entries.push({
      path: `resources/src/ui/${name}.min.js`,
      ownerGroup: 'ui',
      rawB: rawLen,
      stagedB: minifiedBuf.length,
      gzip9B: gzipSync(minifiedBuf, { level: 9 }).length,
      sha256: sha256Hex(minifiedBuf),
    })
    return minifiedBuf.length
  }

  let consoleJsBytes = 0
  let petJsBytes = 0
  try {
    consoleJsBytes = minifyBundle('console', ui.js, ui.jsBuf.length)
    petJsBytes = minifyBundle('pet', pet.js, pet.jsBuf.length)
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }

  const consoleCssMin = minifyCssSafe(ui.css)
  const petCssMin = minifyCssSafe(pet.css)
  const consoleCssBuf = Buffer.from(consoleCssMin, 'utf8')
  const petCssBuf = Buffer.from(petCssMin, 'utf8')
  writeFileSync(join(stageRootDir, 'console.min.css'), consoleCssBuf)
  writeFileSync(join(stageRootDir, 'pet.min.css'), petCssBuf)

  entries.push({
    path: 'resources/src/ui/console.min.css',
    ownerGroup: 'ui',
    rawB: ui.cssBuf.length,
    stagedB: consoleCssBuf.length,
    gzip9B: gzipSync(consoleCssBuf, { level: 9 }).length,
    sha256: sha256Hex(consoleCssBuf),
  })
  entries.push({
    path: 'resources/src/ui/pet.min.css',
    ownerGroup: 'ui',
    rawB: pet.cssBuf.length,
    stagedB: petCssBuf.length,
    gzip9B: gzipSync(petCssBuf, { level: 9 }).length,
    sha256: sha256Hex(petCssBuf),
  })

  const stagedUiBytes = consoleJsBytes + consoleCssBuf.length + petJsBytes + petCssBuf.length
  const cssRawBytes = ui.cssBuf.length + pet.cssBuf.length
  const cssStagedBytes = consoleCssBuf.length + petCssBuf.length

  out['.lite-ui-stage/console.min.js'] = 'resources/src/ui/console.min.js'
  out['.lite-ui-stage/console.min.css'] = 'resources/src/ui/console.min.css'
  out['.lite-ui-stage/pet.min.js'] = 'resources/src/ui/pet.min.js'
  out['.lite-ui-stage/pet.min.css'] = 'resources/src/ui/pet.min.css'

  console.log(`[TRIM] Lite UI 预构建压缩 (${useBun ? 'bun' : 'pure-node'}): ${(origUiBytes / 1024).toFixed(1)} KB -> ${(stagedUiBytes / 1024).toFixed(1)} KB (省 ${((origUiBytes - stagedUiBytes) / 1024).toFixed(1)} KB; CSS ${(cssRawBytes / 1024).toFixed(1)} -> ${(cssStagedBytes / 1024).toFixed(1)} KB)`)
  return { resources: out, entries }
}

function reportLiteSizeBudget(filePath, entries = []) {
  if (!existsSync(filePath)) {
    console.error(`[FATAL] Lite installer missing: ${filePath}`)
    process.exit(1)
  }
  const seen = new Set()
  for (const e of entries) {
    if (!e?.path || seen.has(e.path)) {
      console.error(`[FATAL] Duplicate or empty ledger entry path: ${e?.path}`)
      process.exit(1)
    }
    if (/^[A-Za-z]:|Users[\\/]/i.test(e.path)) {
      console.error(`[FATAL] Absolute/PII path forbidden in ledger: ${e.path}`)
      process.exit(1)
    }
    seen.add(e.path)
  }
  entries.sort((a, b) => a.path.localeCompare(b.path))
  const installerBuf = readFileSync(filePath)
  const bytes = installerBuf.length
  const mb = (bytes / 1048576).toFixed(3)
  const installerName = `THZH-Alice-v${PKG.version}-x64-lite-setup.exe`
  const ledger = {
    generatedAt: new Date().toISOString(),
    version: PKG.version,
    commitSha: getCommitSha(),
    installerName,
    installerBytes: bytes,
    installerSha256: sha256Hex(installerBuf),
    redlineBytes: LITE_REDLINE_BYTES,
    internalCapBytes: LITE_INTERNAL_CAP_BYTES,
    baselineBytes: LITE_BASELINE_BYTES,
    deltaVsBaselineB: bytes - LITE_BASELINE_BYTES,
    headroomToRedlineB: LITE_REDLINE_BYTES - bytes,
    headroomToInternalCapB: LITE_INTERNAL_CAP_BYTES - bytes,
    pass: bytes <= LITE_REDLINE_BYTES,
    passInternalCap: bytes <= LITE_INTERNAL_CAP_BYTES,
    entries,
  }
  mkdirSync(STATE_DIR, { recursive: true })
  const staleDistLedger = join(DIST_DIR, 'lite-size-ledger.json')
  if (existsSync(staleDistLedger)) {
    try { rmSync(staleDistLedger, { force: true }) } catch {}
  }
  writeFileSync(join(STATE_DIR, 'lite-size-ledger.json'), JSON.stringify(ledger, null, 2) + '\n', 'utf8')
  if (bytes <= LITE_REDLINE_BYTES) {
    console.log(`[BUDGET OK] Lite 安装包 ${mb} MB (${bytes} B) <= ${LITE_REDLINE_BYTES} B（距红线余量 ${LITE_REDLINE_BYTES - bytes} B，距内控 ${LITE_INTERNAL_CAP_BYTES - bytes} B，相对基线 ${ledger.deltaVsBaselineB >= 0 ? '+' : ''}${ledger.deltaVsBaselineB} B）`)
  } else {
    console.error(`[BUDGET FAIL] Lite 安装包 ${mb} MB (${bytes} B) > ${LITE_REDLINE_BYTES} B 红线（超出 +${bytes - LITE_REDLINE_BYTES} B）`)
    process.exit(1)
  }
}

function assertCleanLiteNsi() {
  if (!IS_WIN) return
  const nsiPath = join(TAURI_DIR, 'target', 'release', 'nsis', 'x64', 'installer.nsi')
  if (!existsSync(nsiPath)) {
    console.error('[FATAL] Missing Lite installer.nsi — refusing silent pass')
    process.exit(1)
  }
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
  const useBun = hasBunBinary(bunBin)

  mkdirSync(BIN_DIR, { recursive: true })
  mkdirSync(DIST_DIR, { recursive: true })

  const baseConf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
  const platformIcons = buildPlatformBundleIcons(baseConf)
  const cleanResources = dedupeResources(baseConf.bundle.resources)

  // 1. Standalone（仅在需要 Standalone 时才编译 body-worker.bundle.mjs）
  if (buildStandalone) {
    console.log('[1/4] 编译自包含大载荷 Worker -> src/transport/body-worker.bundle.mjs')
    const wkRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'transport', 'body-worker.mjs'), '--target=node', '--format=esm', '--minify', '--outfile', workerBundlePath], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    if (wkRes.status !== 0) process.exit(wkRes.status || 1)
    console.log(`[OK] body-worker.bundle.mjs = ${(statSync(workerBundlePath).size / 1024).toFixed(1)} KB`)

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

  // 2. Lite（硬红线 <= 1,530,921 B，内控 <= 1,510,921 B）
  if (buildLite) {
    if (useBun) {
      console.log('[3/4] 编译极速轻量单文件核心 (Node >=18, bun minify) -> alice-core.bundle.mjs')
      const liteRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'sidecar-entry.mjs'), '--target=node', '--format=esm', '--minify', '--outfile', liteCoreBundlePath], {
        cwd: ROOT,
        stdio: 'inherit',
      })
      if (liteRes.status !== 0) process.exit(liteRes.status || 1)
    } else if (!existsSync(liteCoreBundlePath)) {
      console.error('[FATAL] Bun absent and prebuilt alice-core.bundle.mjs missing')
      process.exit(1)
    } else {
      console.log('[3/4] Bun 不可用，复用既有 alice-core.bundle.mjs（零 Bun 硬依赖）')
    }
    const liteCoreBuf = readFileSync(liteCoreBundlePath)
    console.log(`[OK] alice-core.bundle.mjs = ${(liteCoreBuf.length / 1024).toFixed(1)} KB`)

    const liteResources = dedupeResources(baseConf.bundle.resources, { lite: true })
    const stageRootDir = join(TAURI_DIR, '.lite-ui-stage')
    const staged = stagePrebuiltLiteUi(liteResources, stageRootDir, bunBin, useBun)
    staged.entries.push({
      path: 'resources/alice-core.bundle.mjs',
      ownerGroup: 'core',
      rawB: liteCoreBuf.length,
      stagedB: liteCoreBuf.length,
      gzip9B: gzipSync(liteCoreBuf, { level: 9 }).length,
      sha256: sha256Hex(liteCoreBuf),
    })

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
    reportLiteSizeBudget(liteOutPath, staged.entries)
  }
}

main()
