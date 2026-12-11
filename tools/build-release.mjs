/**
 * THZH：上吧爱丽丝！跨平台开箱发行包构建器（零第三方依赖）
 * 产出：
 *   - dist/THZH-Alice-v<ver>-win.zip    (Windows 双击即装，顶层含快捷入口)
 *   - dist/THZH-Alice-v<ver>-macos.tar.gz (macOS 双击即装，POSIX 0755 + LF 强转)
 *   - dist/SHA256SUMS.txt
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const DIST = join(ROOT, 'dist')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const VER = PKG.version || '11.0.0'

const EXCLUDE_DIRS = new Set(['state', 'logs', 'dist', '.git', 'node_modules', '.DS_Store', 'target', 'binaries', 'gen', 'tests'])
const EXCLUDE_FILES = new Set(['alice-ipc.token', '.env', 'config.json.bak', 'alice.gif', 'alice.b64', 'alice.png', 'icon-512.png', 'alice-core.bundle.mjs', 'tauri.lite.conf.json'])

function collectCleanFiles(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (EXCLUDE_DIRS.has(name) || EXCLUDE_FILES.has(name)) continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      collectCleanFiles(full, base, out)
    } else if (st.isFile()) {
      const rel = relative(base, full).split(sep).join('/')
      if (rel.startsWith('state/') || rel.startsWith('logs/') || rel.startsWith('dist/')) continue
      out.push({ full, rel, size: st.size })
    }
  }
  return out
}

function makeTarHeader(name, size, mode = 0o644, mtimeSec = Math.floor(Date.now() / 1000)) {
  const hdr = Buffer.alloc(512, 0)
  const writeStr = (str, off, len) => Buffer.from(str, 'utf8').copy(hdr, off, 0, Math.min(len, Buffer.byteLength(str, 'utf8')))
  const writeOct = (val, off, len) => writeStr(val.toString(8).padStart(len - 1, '0') + '\0', off, len)

  let fileName = name
  let prefix = ''
  if (Buffer.byteLength(name, 'utf8') > 100) {
    const idx = name.lastIndexOf('/')
    if (idx > 0 && idx < 155) {
      prefix = name.slice(0, idx)
      fileName = name.slice(idx + 1)
    }
  }
  writeStr(fileName, 0, 100)
  writeOct(mode, 100, 8)
  writeOct(0, 108, 8)
  writeOct(0, 116, 8)
  writeOct(size, 124, 12)
  writeOct(mtimeSec, 136, 12)
  hdr.fill(0x20, 148, 156) // checksum field spaces
  hdr[156] = 0x30 // '0' regular file
  writeStr('ustar\0', 257, 6)
  writeStr('00', 263, 2)
  writeStr('root', 265, 32)
  writeStr('wheel', 297, 32)
  if (prefix) writeStr(prefix, 345, 155)

  let sum = 0
  for (let i = 0; i < 512; i++) sum += hdr[i]
  writeStr(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return hdr
}

function buildTarGz(entries, outPath) {
  const chunks = []
  const nowSec = Math.floor(Date.now() / 1000)
  for (const e of entries) {
    const data = e.data
    chunks.push(makeTarHeader(e.tarPath, data.length, e.mode || 0o644, nowSec))
    chunks.push(data)
    const pad = (512 - (data.length % 512)) % 512
    if (pad) chunks.push(Buffer.alloc(pad, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 })
  writeFileSync(outPath, gz)
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

// 1. 确保品牌图标已生成
if (!existsSync(join(ROOT, 'assets', 'icon.ico')) || !existsSync(join(ROOT, 'assets', 'icon.icns'))) {
  execFileSync(process.execPath, [join(ROOT, 'tools', 'build-icons.mjs')], { stdio: 'inherit' })
}

mkdirSync(DIST, { recursive: true })
const cleanFiles = collectCleanFiles(ROOT)
const pkgFolder = `THZH-Alice-v${VER}`

// 2. 构建 Windows 绿色开箱包 (dist/THZH-Alice-v<ver>-win.zip)
const stageWin = join(DIST, '_stage_win')
const winRoot = join(stageWin, pkgFolder)
rmSync(stageWin, { recursive: true, force: true })
mkdirSync(winRoot, { recursive: true })

for (const f of cleanFiles) {
  const dest = join(winRoot, f.rel)
  mkdirSync(dirname(dest), { recursive: true })
  cpSync(f.full, dest)
}
// 顶层放一个直达双点启动入口，降低一切上手成本
writeFileSync(
  join(winRoot, '一键安装-THZH爱丽丝.cmd'),
  '@echo off\r\ncall "%~dp0installers\\Install-THZH-Alice.cmd"\r\n',
  'utf8',
)
writeFileSync(
  join(winRoot, '启动托盘与控制台.vbs'),
  'Set sh = CreateObject("WScript.Shell")\r\nSet fso = CreateObject("Scripting.FileSystemObject")\r\nhere = fso.GetParentFolderName(WScript.ScriptFullName)\r\nsh.Run "wscript.exe """ & here & "\\installers\\THZH-Alice-Tray.vbs""", 0, False\r\n',
  'utf8',
)

const winZip = join(DIST, `THZH-Alice-v${VER}-win.zip`)
rmSync(winZip, { force: true })
if (process.platform === 'win32') {
  execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${winRoot}' -DestinationPath '${winZip}' -CompressionLevel Optimal -Force`,
  ], { stdio: 'inherit', windowsHide: true })
} else {
  execFileSync('zip', ['-r', '-q', winZip, pkgFolder], { cwd: stageWin, stdio: 'inherit' })
}
rmSync(stageWin, { recursive: true, force: true })

// 3. 构建 macOS 开箱包 (dist/THZH-Alice-v<ver>-macos.tar.gz) —— 强制 LF + 0755 可执行位
const macTarGz = join(DIST, `THZH-Alice-v${VER}-macos.tar.gz`)
const macEntries = []
for (const f of cleanFiles) {
  let buf = readFileSync(f.full)
  const isCommand = f.rel.endsWith('.command') || f.rel.endsWith('.sh')
  if (isCommand) {
    buf = Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
  }
  macEntries.push({
    tarPath: `${pkgFolder}/${f.rel}`,
    data: buf,
    mode: isCommand ? 0o755 : 0o644,
  })
}
// 顶层 macOS 双击快捷入口
const macLauncher = '#!/usr/bin/env bash\nDIR="$(cd "$(dirname "$0")" && pwd)"\nexec "$DIR/installers/Install-THZH-Alice.command"\n'
macEntries.push({
  tarPath: `${pkgFolder}/Install-THZH-Alice.command`,
  data: Buffer.from(macLauncher, 'utf8'),
  mode: 0o755,
})
buildTarGz(macEntries, macTarGz)

// 4. 生成 SHA256 校验清单（若已构建原生桌面端安装包一并纳入）
const sumLines = [
  `${sha256(winZip)}  ${`THZH-Alice-v${VER}-win.zip`}`,
  `${sha256(macTarGz)}  ${`THZH-Alice-v${VER}-macos.tar.gz`}`,
]
const winSetup = join(DIST, `THZH-Alice-v${VER}-x64-setup.exe`)
if (existsSync(winSetup)) {
  sumLines.push(`${sha256(winSetup)}  THZH-Alice-v${VER}-x64-setup.exe`)
}
const winLiteSetup = join(DIST, `THZH-Alice-v${VER}-x64-lite-setup.exe`)
if (existsSync(winLiteSetup)) {
  sumLines.push(`${sha256(winLiteSetup)}  THZH-Alice-v${VER}-x64-lite-setup.exe`)
}
const sums = sumLines.join('\n') + '\n'
writeFileSync(join(DIST, 'SHA256SUMS.txt'), sums, 'utf8')

console.log(`[OK] Windows 安装包: ${winZip} (${(statSync(winZip).size / 1024).toFixed(1)} KB)`)
console.log(`[OK] macOS   安装包: ${macTarGz} (${(statSync(macTarGz).size / 1024).toFixed(1)} KB)`)
console.log(`[OK] 校验文件:       ${join(DIST, 'SHA256SUMS.txt')}`)
