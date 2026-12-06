import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require('Z:\\Users\\thoma\\node_modules\\playwright-core\\index.js')

const HERE = dirname(fileURLToPath(import.meta.url))
const ASSETS = join(HERE, '..', 'assets')
const SVG_PATH = join(ASSETS, 'icon.svg')

function findChromiumExe() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  return candidates.find((p) => p && existsSync(p))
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

const svgContent = readFileSync(SVG_PATH, 'utf8')
const dataUri = 'data:image/svg+xml;base64,' + Buffer.from(svgContent, 'utf8').toString('base64')
const browser = await chromium.launch({ headless: true, executablePath: findChromiumExe() })

try {
  const pngBySize = new Map()
  for (const size of [16, 32, 48, 128, 256, 512]) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 })
    await page.setContent(`<!doctype html><html><body style="margin:0;padding:0;background:transparent;overflow:hidden"><img src="${dataUri}" width="${size}" height="${size}" style="display:block"/></body></html>`)
    const png = await page.screenshot({ omitBackground: true, type: 'png' })
    pngBySize.set(size, png)
    await page.close()
  }

  writeFileSync(join(ASSETS, 'icon-512.png'), pngBySize.get(512))
  writeFileSync(join(ASSETS, 'icon-256.png'), pngBySize.get(256))
  writeFileSync(join(ASSETS, 'icon.ico'), buildIco([16, 32, 48, 256].map((size) => ({ size, png: pngBySize.get(size) }))))
  writeFileSync(join(ASSETS, 'icon.icns'), buildIcns([
    { type: 'ic07', png: pngBySize.get(128) },
    { type: 'ic08', png: pngBySize.get(256) },
    { type: 'ic09', png: pngBySize.get(512) },
  ]))
  console.log('ICONS BUILT:', {
    png512: pngBySize.get(512).length,
    ico: readFileSync(join(ASSETS, 'icon.ico')).length,
    icns: readFileSync(join(ASSETS, 'icon.icns')).length,
  })
} finally {
  await browser.close()
}
