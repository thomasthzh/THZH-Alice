#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — ICO 成品原寸像素反解验证器（tools/verify-icons.mjs，Lite 0 B）
 * 校验：
 *  1. assets/icon.ico <= 22,507 B，且包含 {16, 32, 48, 256} 四帧 PNG。
 *  2. 纯 Node zlib 反解 16×16 帧为 RGBA 像素：前景描边 >= 1px，且透明内孔连通域 >= 3（对应三环光学母版）。
 */
import { readFileSync, statSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const ICO_PATH = join(ROOT, 'assets', 'icon.ico')
const MAX_ICO_BYTES = 22_507

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function decodePngRgba(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  if (buf.length < 24 || !buf.subarray(0, 8).equals(sig)) throw new Error('invalid-png-signature')
  let off = 8
  let width = 0, height = 0, bitDepth = 0, colorType = 0
  const idats = []
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const data = buf.subarray(off + 8, off + 8 + len)
    off += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data.readUInt8(8)
      colorType = data.readUInt8(9)
    } else if (type === 'IDAT') {
      idats.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported-png-format: bitDepth=${bitDepth} colorType=${colorType}`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const raw = inflateSync(Buffer.concat(idats))
  const stride = width * bpp
  const out = Buffer.alloc(width * height * 4)
  const prev = Buffer.alloc(stride)
  const cur = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const rowStart = y * (stride + 1) + 1
    for (let x = 0; x < stride; x++) {
      const v = raw[rowStart + x]
      const a = x >= bpp ? cur[x - bpp] : 0
      const b = prev[x]
      const c = x >= bpp ? prev[x - bpp] : 0
      if (filter === 0) cur[x] = v
      else if (filter === 1) cur[x] = (v + a) & 255
      else if (filter === 2) cur[x] = (v + b) & 255
      else if (filter === 3) cur[x] = (v + ((a + b) >> 1)) & 255
      else if (filter === 4) cur[x] = (v + paeth(a, b, c)) & 255
      else throw new Error(`unknown-png-filter:${filter}`)
    }
    for (let px = 0; px < width; px++) {
      const si = px * bpp
      const di = (y * width + px) * 4
      out[di] = cur[si]
      out[di + 1] = cur[si + 1]
      out[di + 2] = cur[si + 2]
      out[di + 3] = bpp === 4 ? cur[si + 3] : 255
    }
    cur.copy(prev)
  }
  return { width, height, rgba: out }
}

function countInteriorHoles(width, height, rgba) {
  // Classify bright cyan optical ring pixels (works over both transparent and dark #131726 rounded-rect backgrounds)
  const isRing = (x, y) => {
    const i = (y * width + x) * 4
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3]
    return a >= 100 && (g >= 140 || b >= 160) && (b >= r)
  }
  const visited = new Uint8Array(width * height)
  const queue = []
  let holes = 0
  let fgCount = 0

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isRing(x, y)) fgCount++
    }
  }

  const bfs = (sx, sy) => {
    let touchesEdge = false
    let area = 0
    visited[sy * width + sx] = 1
    queue.length = 0
    queue.push(sx, sy)
    while (queue.length > 0) {
      const y = queue.pop()
      const x = queue.pop()
      area++
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesEdge = true
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
      for (const [dx, dy] of dirs) {
        const nx = x + dx, ny = y + dy
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
        const idx = ny * width + nx
        if (visited[idx] || isRing(nx, ny)) continue
        visited[idx] = 1
        queue.push(nx, ny)
      }
    }
    return { touchesEdge, area }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x
      if (visited[idx] || isRing(x, y)) continue
      const res = bfs(x, y)
      if (!res.touchesEdge && res.area >= 1) holes++
    }
  }
  return { fgCount, holes }
}

const icoSize = statSync(ICO_PATH).size
const icoBuf = readFileSync(ICO_PATH)
const frameCount = icoBuf.readUInt16LE(4)
const frames = []
for (let i = 0; i < frameCount; i++) {
  const base = 6 + i * 16
  const w = icoBuf.readUInt8(base) === 0 ? 256 : icoBuf.readUInt8(base)
  const h = icoBuf.readUInt8(base + 1) === 0 ? 256 : icoBuf.readUInt8(base + 1)
  const size = icoBuf.readUInt32LE(base + 8)
  const offset = icoBuf.readUInt32LE(base + 12)
  frames.push({ size: w, h, bytes: size, png: icoBuf.subarray(offset, offset + size) })
}

const frameSizes = frames.map((f) => f.size)
const required = [16, 32, 48, 256]
const missing = required.filter((s) => !frameSizes.includes(s))
const f16 = frames.find((f) => f.size === 16)
const dec16 = f16 ? decodePngRgba(f16.png) : null
const stats16 = dec16 ? countInteriorHoles(dec16.width, dec16.height, dec16.rgba) : { fgCount: 0, holes: 0 }

const result = {
  ok: icoSize <= MAX_ICO_BYTES && missing.length === 0 && stats16.fgCount >= 24 && stats16.holes >= 3,
  icoBytes: icoSize,
  maxIcoBytes: MAX_ICO_BYTES,
  frameSizes,
  missing,
  frame16: {
    width: dec16?.width || 0,
    height: dec16?.height || 0,
    fgPixels: stats16.fgCount,
    interiorHoles: stats16.holes,
  },
}
console.log('ICONS_VERIFY_JSON=' + JSON.stringify(result))
if (!result.ok) process.exit(1)
