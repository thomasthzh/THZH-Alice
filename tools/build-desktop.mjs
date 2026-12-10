/**
 * THZH：上吧爱丽丝！Tauri 2 原生桌面端一键构建脚本 (Windows & macOS)
 *
 * 自动流程：
 *  1. 用 Bun 将 src/sidecar-entry.mjs 编译为免 Node.js 独立 Sidecar 二进制
 *  2. Windows 下自动发现 VS Build Tools (vcvars64.bat) 与 Cargo PATH
 *  3. 调用 @tauri-apps/cli@2 编译发布版原生 App + NSIS / DMG 安装包
 *  4. 将最终安装包及绿色便携版同步输出到 dist/ 并追加 SHA256SUMS.txt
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

function main() {
  const triple = getHostTriple()
  const ext = IS_WIN ? '.exe' : ''
  const sidecarPath = join(BIN_DIR, `alice-core-${triple}${ext}`)
  mkdirSync(BIN_DIR, { recursive: true })
  mkdirSync(DIST_DIR, { recursive: true })

  console.log(`[1/3] 编译零 Node 依赖 Sidecar -> ${sidecarPath}`)
  const bunBin = findBunBinary()
  const bunRes = spawnSync(bunBin, ['build', join(ROOT, 'src', 'sidecar-entry.mjs'), '--compile', '--outfile', sidecarPath], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (bunRes.status !== 0) process.exit(bunRes.status || 1)

  const cargoBin = join(homedir(), '.cargo', 'bin')
  const env = { ...process.env }
  if (existsSync(cargoBin)) {
    env.PATH = `${cargoBin}${IS_WIN ? ';' : ':'}${env.PATH || ''}`
  }

  console.log('[2/3] 编译 Tauri 2 原生桌面应用与安装包...')
  let buildRes
  if (IS_WIN) {
    const vcvars = findVcvars64()
    const tmpBat = join(tmpdir(), `thzh-alice-tauri-build-${process.pid}.cmd`)
    const lines = ['@echo off']
    if (vcvars) lines.push(`call "${vcvars}" >nul`)
    lines.push('npx --yes @tauri-apps/cli@2 build')
    writeFileSync(tmpBat, lines.join('\r\n') + '\r\n', 'utf8')
    try {
      buildRes = spawnSync('cmd.exe', ['/d', '/c', tmpBat], {
        cwd: DESKTOP_DIR,
        env,
        stdio: 'inherit',
      })
    } finally {
      try { rmSync(tmpBat, { force: true }) } catch {}
    }
  } else {
    buildRes = spawnSync('npx', ['--yes', '@tauri-apps/cli@2', 'build'], {
      cwd: DESKTOP_DIR,
      env,
      stdio: 'inherit',
    })
  }
  if (buildRes.status !== 0) process.exit(buildRes.status || 1)

  console.log('[3/3] 归集原生桌面发行产物 -> dist/')
  const bundleRoot = join(TAURI_DIR, 'target', 'release', 'bundle')
  if (IS_WIN) {
    const nsisDir = join(bundleRoot, 'nsis')
    if (existsSync(nsisDir)) {
      for (const f of readdirSync(nsisDir)) {
        if (f.endsWith('.exe') && f.includes(PKG.version)) {
          const outName = `THZH-Alice-v${PKG.version}-x64-setup.exe`
          copyFileSync(join(nsisDir, f), join(DIST_DIR, outName))
          const mb = (statSync(join(DIST_DIR, outName)).size / 1048576).toFixed(1)
          console.log(`[OK] Windows 原生安装程序: ${join(DIST_DIR, outName)} (${mb} MB)`)
        }
      }
    }
  } else if (IS_MAC) {
    const dmgDir = join(bundleRoot, 'dmg')
    if (existsSync(dmgDir)) {
      for (const f of readdirSync(dmgDir)) {
        if (f.endsWith('.dmg')) {
          const outName = `THZH-Alice-v${PKG.version}-${process.arch}.dmg`
          copyFileSync(join(dmgDir, f), join(DIST_DIR, outName))
          const mb = (statSync(join(DIST_DIR, outName)).size / 1048576).toFixed(1)
          console.log(`[OK] macOS 原生镜像: ${join(DIST_DIR, outName)} (${mb} MB)`)
        }
      }
    }
  }
}

main()
