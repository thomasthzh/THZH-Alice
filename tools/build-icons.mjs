/**
 * THZH：上吧爱丽丝！跨平台旗舰图标构建器
 * 从 assets/icon.svg 生成：
 *  - assets/icon-512.png & assets/icon-256.png
 *  - assets/icon.ico  (Windows 多分辨率内嵌 PNG: 16 / 32 / 48 / 256)
 *  - assets/icon.icns (macOS 多分辨率: ic07=128 / ic08=256 / ic09=512)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { findChromiumExe, launchCdpBrowser } from './cdp-browser.mjs'

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const ASSETS = join(ROOT, 'assets')
const SVG_PATH = join(ASSETS, 'icon.svg')

function tryLoadPlaywright() {
  const cands = [
    process.env.PLAYWRIGHT_CORE_PATH || '',
    'playwright-core',
    join(ROOT, 'node_modules', 'playwright-core', 'index.js'),
  ].filter(Boolean)
  for (const c of cands) {
    try { return require(c) } catch {}
  }
  return null
}

/** 打包原生多分辨率 Windows ICO（内嵌 PNG 帧：16 / 32 / 48 / 256） */
function buildIco(frames) {
  const count = frames.length
  const headerSize = 6 + count * 16
  let offset = headerSize
  const header = Buffer.alloc(headerSize)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(count, 4)
  for (let i = 0; i < count; i++) {
    const { size, png } = frames[i]
    const base = 6 + i * 16
    header.writeUInt8(size >= 256 ? 0 : size, base)
    header.writeUInt8(size >= 256 ? 0 : size, base + 1)
    header.writeUInt8(0, base + 2)
    header.writeUInt8(0, base + 3)
    header.writeUInt16LE(1, base + 4)
    header.writeUInt16LE(32, base + 6)
    header.writeUInt32LE(png.length, base + 8)
    header.writeUInt32LE(offset, base + 12)
    offset += png.length
  }
  return Buffer.concat([header, ...frames.map((f) => f.png)])
}

/** 打包原生 macOS ICNS（PNG chunks: ic07=128, ic08=256, ic09=512） */
function buildIcns(entries) {
  const chunks = entries.map(({ type, png }) => {
    const h = Buffer.alloc(8)
    h.write(type, 0, 4, 'ascii')
    h.writeUInt32BE(8 + png.length, 4)
    return Buffer.concat([h, png])
  })
  const totalLen = 8 + chunks.reduce((s, c) => s + c.length, 0)
  const fileHdr = Buffer.alloc(8)
  fileHdr.write('icns', 0, 4, 'ascii')
  fileHdr.writeUInt32BE(totalLen, 4)
  return Buffer.concat([fileHdr, ...chunks])
}

function extractIco256Png(icoPath) {
  if (!existsSync(icoPath)) return null
  try {
    const buf = readFileSync(icoPath)
    if (buf.length < 6) return null
    const count = buf.readUInt16LE(4)
    for (let i = 0; i < count; i++) {
      const base = 6 + i * 16
      if (base + 16 > buf.length) break
      const w = buf.readUInt8(base) === 0 ? 256 : buf.readUInt8(base)
      const h = buf.readUInt8(base + 1) === 0 ? 256 : buf.readUInt8(base + 1)
      const size = buf.readUInt32LE(base + 8)
      const offset = buf.readUInt32LE(base + 12)
      if (w === 256 && h === 256 && offset + size <= buf.length) {
        return buf.subarray(offset, offset + size)
      }
    }
  } catch {}
  return null
}

const pw = tryLoadPlaywright()
const svgContent = readFileSync(SVG_PATH, 'utf8')
const svg16Path = join(ASSETS, 'icon-16.svg')
const svg32Path = join(ASSETS, 'icon-32.svg')
const svgToUri = (raw) => 'data:image/svg+xml;base64,' + Buffer.from(raw, 'utf8').toString('base64')
const dataUri = svgToUri(svgContent)
const dataUri16 = existsSync(svg16Path) ? svgToUri(readFileSync(svg16Path, 'utf8')) : dataUri
const dataUri32 = existsSync(svg32Path) ? svgToUri(readFileSync(svg32Path, 'utf8')) : dataUri
const browser = pw
  ? await pw.chromium.launch({ headless: true, executablePath: findChromiumExe() })
  : await launchCdpBrowser({ headless: true, executablePath: findChromiumExe() })

try {
  const pngBySize = new Map()
  for (const size of [16, 32, 48, 128, 256, 512]) {
    const uri = size === 16 ? dataUri16 : (size === 32 ? dataUri32 : dataUri)
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 })
    await page.setContent(`<!doctype html><html><body style="margin:0;padding:0;background:transparent;overflow:hidden"><img src="${uri}" width="${size}" height="${size}" style="display:block"/></body></html>`)
    const png = await page.screenshot({ omitBackground: true, type: 'png' })
    pngBySize.set(size, png)
    await page.close()
  }

  writeFileSync(join(ASSETS, 'icon-512.png'), pngBySize.get(512))
  writeFileSync(join(ASSETS, 'icon-256.png'), pngBySize.get(256))
  const icoPath = join(ASSETS, 'icon.ico')
  let icoBuf = buildIco([16, 32, 48, 256].map((size) => ({ size, png: pngBySize.get(size) })))
  if (icoBuf.length > 22507) {
    const prev256 = extractIco256Png(icoPath)
    if (prev256) {
      icoBuf = buildIco([
        { size: 16, png: pngBySize.get(16) },
        { size: 32, png: pngBySize.get(32) },
        { size: 48, png: pngBySize.get(48) },
        { size: 256, png: prev256 },
      ])
    }
  }
  writeFileSync(icoPath, icoBuf)
  writeFileSync(join(ASSETS, 'icon.icns'), buildIcns([
    { type: 'ic07', png: pngBySize.get(128) },
    { type: 'ic08', png: pngBySize.get(256) },
    { type: 'ic09', png: pngBySize.get(512) },
  ]))

  // 额外输出多尺寸深/浅背景实景验收板到 state/icon-preview.png（gitignored）
  const stateDir = join(ROOT, 'state')
  mkdirSync(stateDir, { recursive: true })
  const sheet = await browser.newPage({ viewport: { width: 920, height: 420 }, deviceScaleFactor: 2 })
  await sheet.setContent(`<!doctype html><html><body style="margin:0;display:grid;grid-template-columns:1fr 1fr;height:100vh;font-family:-apple-system,Segoe UI,sans-serif">
    <div style="background:#0c0d11;color:#f2f4f8;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;padding:24px">
      <div style="font-size:13px;letter-spacing:.08em;opacity:.7">OBSIDIAN DARK · DOCK & TRAY</div>
      <div style="display:flex;align-items:end;gap:22px">
        <img src="${dataUri}" width="180" height="180"/>
        <img src="${dataUri}" width="64" height="64"/>
        <img src="${dataUri}" width="32" height="32"/>
        <img src="${dataUri}" width="16" height="16"/>
      </div>
    </div>
    <div style="background:#f4f2ec;color:#1c1a16;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;padding:24px">
      <div style="font-size:13px;letter-spacing:.08em;opacity:.7">ARCHIVE PAPER · LIGHT DESKTOP</div>
      <div style="display:flex;align-items:end;gap:22px">
        <img src="${dataUri}" width="180" height="180"/>
        <img src="${dataUri}" width="64" height="64"/>
        <img src="${dataUri}" width="32" height="32"/>
        <img src="${dataUri}" width="16" height="16"/>
      </div>
    </div>
  </body></html>`)
  await sheet.screenshot({ path: join(stateDir, 'icon-preview.png') })
  await sheet.close()

  console.log('ICONS BUILT:', {
    png512: pngBySize.get(512).length,
    ico: readFileSync(join(ASSETS, 'icon.ico')).length,
    icns: readFileSync(join(ASSETS, 'icon.icns')).length,
  })
} finally {
  await browser.close()
}
