/**
 * THZH：上吧爱丽丝！v15.2 Tauri 2 双轨原生桌面端一键构建脚本 (Windows & macOS)
 *
 * 自动流程：
 *  1. 编译自包含 12KB 大载荷 Worker (src/transport/body-worker.bundle.mjs)，根治打包版相对依赖缺失
 *  2. 构建双轨核心运行时：
 *     - standalone 轨：Bun --compile --minify 免 Node.js 独立二进制
 *     - lite 轨：Bun --target=node --format=esm --minify 单文件 ~220KB 极速轻量包（安装包 < 4 MB！）
 *  3. 调用 @tauri-apps/cli@2 依次产出 standalone 与 lite 原生安装程序并归集到 dist/
 *
 * 支持参数：
 *  --standalone-only   仅构建免 Node 全内置版
 *  --lite-only         仅构建极速轻量 Node >=18 版
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const DESKTOP_DIR = join(ROOT, 'desktop')
const TAURI_DIR = join(DESKTOP_DIR, 'src-tauri')
const BIN_DIR = join(TAURI_DIR, 'binaries')
const DIST_DIR = join(ROOT, 'dist')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'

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
    join(process.env.LOCALAPPDATA || '', 'bun', 'bin', 'bun.exe'),
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return 'bun.exe'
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

function collectBundleOutput(suffix = '') {
  const bundleRoot = join(TAURI_DIR, 'target', 'release', 'bundle')
  if (IS_WIN) {
    const nsisDir = join(bundleRoot, 'nsis')
    if (existsSync(nsisDir)) {
      for (const f of readdirSync(nsisDir)) {
        if (f.endsWith('.exe') && f.includes(PKG.version)) {
          const outName = `THZH-Alice-v${PKG.version}-x64${suffix}-setup.exe`
          copyFileSync(join(nsisDir, f), join(DIST_DIR, outName))
          const mb = (statSync(join(DIST_DIR, outName)).size / 1048576).toFixed(2)
          console.log(`[OK] Windows 原生安装程序${suffix || ' (standalone)'}: ${join(DIST_DIR, outName)} (${mb} MB)`)
        }
      }
    }
  } else if (IS_MAC) {
    const dmgDir = join(bundleRoot, 'dmg')
    if (existsSync(dmgDir)) {
      for (const f of readdirSync(dmgDir)) {
        if (f.endsWith('.dmg')) {
          const outName = `THZH-Alice-v${PKG.version}-${process.arch}${suffix}.dmg`
          copyFileSync(join(dmgDir, f), join(DIST_DIR, outName))
          const mb = (statSync(join(DIST_DIR, outName)).size / 1048576).toFixed(2)
          console.log(`[OK] macOS 原生镜像${suffix || ' (standalone)'}: ${join(DIST_DIR, outName)} (${mb} MB)`)
        }
      }
    }
  }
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

  // 1. 编译自包含 Worker (~12KB)，彻底根治打包态相对依赖缺失
  console.log('[1/4] 编译自包含大载荷 Worker -> src/transport/body-worker.bundle.mjs')
  const wkRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'transport', 'body-worker.mjs'), '--target=node', '--format=esm', '--minify', '--outfile', workerBundlePath], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (wkRes.status !== 0) process.exit(wkRes.status || 1)
  console.log(`[OK] body-worker.bundle.mjs = ${(statSync(workerBundlePath).size / 1024).toFixed(1)} KB`)

  // 2. 构建 Standalone（免 Node.js 全内置版）
  if (buildStandalone) {
    console.log(`[2/4] 编译免 Node 压缩 Sidecar (--minify) -> ${sidecarPath}`)
    const bunRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'sidecar-entry.mjs'), '--compile', '--minify', '--outfile', sidecarPath], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    if (bunRes.status !== 0) process.exit(bunRes.status || 1)
    console.log('[2/4] 编译 Tauri 2 Standalone 安装包...')
    runTauriBuild()
    collectBundleOutput('')
  }

  // 3. 构建 Lite（极速轻量 Node >=18 原生版，< 4 MB！）
  if (buildLite) {
    console.log('[3/4] 编译极速轻量单文件核心 (Node >=18) -> alice-core.bundle.mjs')
    const liteRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'sidecar-entry.mjs'), '--target=node', '--format=esm', '--minify', '--outfile', liteCoreBundlePath], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    if (liteRes.status !== 0) process.exit(liteRes.status || 1)
    console.log(`[OK] alice-core.bundle.mjs = ${(statSync(liteCoreBundlePath).size / 1024).toFixed(1)} KB`)

    const baseConf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'))
    const liteConf = {
      bundle: {
        externalBin: [],
        resources: {
          ...baseConf.bundle.resources,
          'alice-core.bundle.mjs': 'resources/alice-core.bundle.mjs',
        },
      },
    }
    const liteConfPath = join(TAURI_DIR, 'tauri.lite.conf.json')
    writeFileSync(liteConfPath, JSON.stringify(liteConf, null, 2), 'utf8')
    try {
      console.log('[4/4] 编译 Tauri 2 Lite 极速轻量安装包 (<4 MB 目标)...')
      runTauriBuild(liteConfPath)
      collectBundleOutput('-lite')
    } finally {
      try { rmSync(liteConfPath, { force: true }) } catch {}
    }
  }
}

main()
