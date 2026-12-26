/**
 * THZH-Alice Watching v2.0 — Zero-Dependency Deterministic ISO/IEC 18004 QR SVG Renderer
 *
 * Strictly enforces PROTOCOL_V2.md §2.2:
 *  - Error correction level M (15% recovery)
 *  - Pure black (#000000) / pure white (#FFFFFF) square modules
 *  - Quiet zone >= 4 modules on all four sides
 *  - Zero rounded modules, zero logo overlay, zero animation, zero <script>/event handlers (CSP-safe)
 *  - Computes physical modulePx = floor(width / (size + 2 * quietZone)); sets needsEnlargeModal when < 4
 *  - Supports Byte-mode versions 1..15 (up to 412 UTF-8 bytes at EC Level M, covering signed Protocol v2 URIs)
 */

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(ecLen) {
  let poly = [1]
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function rsComputeEcc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen)
  const rem = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1]
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor)
      }
    }
  }
  return rem
}

/**
 * ISO/IEC 18004 EC Level M table for Versions 1..15:
 * [version, totalCodewords, ecPerBlock, [[groupBlocks, dataCodewordsPerBlock], ...]]
 */
const QR_M_TABLE = [
  null,
  [1, 26, 10, [[1, 16]]],
  [2, 44, 16, [[1, 28]]],
  [3, 70, 26, [[1, 44]]],
  [4, 100, 18, [[2, 32]]],
  [5, 134, 24, [[2, 43]]],
  [6, 172, 16, [[4, 27]]],
  [7, 196, 18, [[4, 31]]],
  [8, 242, 22, [[2, 38], [2, 39]]],
  [9, 292, 22, [[3, 36], [2, 37]]],
  [10, 346, 26, [[4, 43], [1, 44]]],
  [11, 404, 30, [[1, 50], [4, 51]]],
  [12, 466, 22, [[6, 36], [2, 37]]],
  [13, 532, 22, [[8, 37], [1, 38]]],
  [14, 581, 24, [[4, 40], [5, 41]]],
  [15, 655, 24, [[5, 41], [5, 42]]],
]

const ALIGNMENT_CENTERS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
]

// Precomputed 15-bit format info for EC Level M (indicator 00) across mask patterns 0..7
// Masked with 0x5412 per ISO/IEC 18004 Annex C
const FORMAT_INFO_M = [
  0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0,
]

// Precomputed 18-bit version info for Versions 7..15 (ISO/IEC 18004 Annex D)
const VERSION_INFO = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
  11: 0x0bbf6,
  12: 0x0c762,
  13: 0x0d847,
  14: 0x0e60d,
  15: 0x0f928,
}

function selectVersionM(byteLen) {
  for (let v = 1; v < QR_M_TABLE.length; v++) {
    const groups = QR_M_TABLE[v][3]
    const totalDataBytes = groups.reduce((acc, [cnt, dc]) => acc + cnt * dc, 0)
    const countBits = v < 10 ? 8 : 16
    const overheadBits = 4 + countBits
    const capacityBytes = Math.floor((totalDataBytes * 8 - overheadBits) / 8)
    if (byteLen <= capacityBytes) return { version: v, totalDataBytes, entry: QR_M_TABLE[v] }
  }
  throw new Error(`QR payload too large for Version 15-M (${byteLen} bytes > 412 max)`)
}

function encodeByteData(bytes, version, totalDataBytes) {
  const bits = []
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }

  // Mode indicator 0100 (Byte mode)
  pushBits(0b0100, 4)
  pushBits(bytes.length, version < 10 ? 8 : 16)
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8)

  const totalBits = totalDataBytes * 8
  const terminatorLen = Math.min(4, totalBits - bits.length)
  pushBits(0, terminatorLen)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords = new Uint8Array(totalDataBytes)
  let cwIdx = 0
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]
    codewords[cwIdx++] = b
  }
  const padBytes = [0xec, 0x11]
  let padToggle = 0
  while (cwIdx < totalDataBytes) {
    codewords[cwIdx++] = padBytes[padToggle++ & 1]
  }
  return codewords
}

function interleaveBlocks(dataCodewords, entry) {
  const [, totalCodewords, ecPerBlock, groups] = entry
  const dataBlocks = []
  const ecBlocks = []
  let offset = 0
  let maxDataLen = 0

  for (const [blockCount, dataLen] of groups) {
    maxDataLen = Math.max(maxDataLen, dataLen)
    for (let b = 0; b < blockCount; b++) {
      const slice = dataCodewords.subarray(offset, offset + dataLen)
      offset += dataLen
      dataBlocks.push(slice)
      ecBlocks.push(rsComputeEcc(slice, ecPerBlock))
    }
  }

  const out = new Uint8Array(totalCodewords)
  let pos = 0
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out[pos++] = blk[i]
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      out[pos++] = ec[i]
    }
  }
  return out
}

function makeMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size))
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size))
  return { size, modules, isFunc }
}

function setFunc(grid, r, c, dark) {
  if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) return
  grid.modules[r][c] = dark ? 1 : 0
  grid.isFunc[r][c] = 1
}

function drawFinder(grid, top, left) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr
      const c = left + dc
      if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) continue
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
      const dark = inOuter && (
        dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
      )
      setFunc(grid, r, c, dark)
    }
  }
}

function drawAlignment(grid, cr, cc) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc))
      setFunc(grid, cr + dr, cc + dc, dist !== 1)
    }
  }
}

function placeFunctionPatterns(grid, version) {
  const n = grid.size
  // Timing patterns
  for (let i = 0; i < n; i++) {
    setFunc(grid, 6, i, i % 2 === 0)
    setFunc(grid, i, 6, i % 2 === 0)
  }
  // 3 Finder patterns + separators
  drawFinder(grid, 0, 0)
  drawFinder(grid, 0, n - 7)
  drawFinder(grid, n - 7, 0)

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] || []
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const isCorner = (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      if (!isCorner) drawAlignment(grid, centers[i], centers[j])
    }
  }

  // Reserve format info slots
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(grid, 8, i, false)
      setFunc(grid, i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) setFunc(grid, 8, n - 1 - i, false)
  for (let i = 0; i < 7; i++) setFunc(grid, n - 1 - i, 8, false)
  // Dark module
  setFunc(grid, n - 8, 8, true)

  // Version info for >= 7
  if (version >= 7 && VERSION_INFO[version]) {
    const bits = VERSION_INFO[version]
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1
      const a = n - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(grid, b, a, dark)
      setFunc(grid, a, b, dark)
    }
  }
}

function placeDataBits(grid, codewords) {
  const n = grid.size
  let bitIdx = 0
  const totalBits = codewords.length * 8
  let upward = true

  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step
      for (let colOff = 0; colOff < 2; colOff++) {
        const c = right - colOff
        if (grid.isFunc[r][c]) continue
        let dark = false
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >>> 3]
          dark = ((byte >>> (7 - (bitIdx & 7))) & 1) === 1
          bitIdx++
        }
        grid.modules[r][c] = dark ? 1 : 0
      }
    }
    upward = !upward
  }
}

function maskPredicate(maskId, r, c) {
  switch (maskId) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

function writeFormatInfo(modules, size, maskId) {
  const bits = FORMAT_INFO_M[maskId]
  // Bit 0 is LSB, bit 14 is MSB
  for (let i = 0; i <= 5; i++) modules[8][i] = (bits >>> (14 - i)) & 1
  modules[8][7] = (bits >>> 8) & 1
  modules[8][8] = (bits >>> 7) & 1
  modules[7][8] = (bits >>> 6) & 1
  for (let i = 9; i < 15; i++) modules[14 - i][8] = (bits >>> (14 - i)) & 1

  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = (bits >>> i) & 1
  for (let i = 0; i < 7; i++) modules[size - 1 - i][8] = (bits >>> (14 - i)) & 1
  modules[size - 8][8] = 1
}

function computePenalty(modules, size) {
  let score = 0
  // N1: 5+ consecutive same-colored modules in row or col
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0]
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = modules[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c]
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = modules[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }
  // N2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c]
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3
      }
    }
  }
  // N3: finder-like 1:1:3:1:1 with 4 light modules on either side
  const checkLine = (getVal) => {
    for (let i = 0; i <= size - 11; i++) {
      const p1 =
        getVal(i) === 1 && getVal(i + 1) === 0 && getVal(i + 2) === 1 && getVal(i + 3) === 1 &&
        getVal(i + 4) === 1 && getVal(i + 5) === 0 && getVal(i + 6) === 1 &&
        getVal(i + 7) === 0 && getVal(i + 8) === 0 && getVal(i + 9) === 0 && getVal(i + 10) === 0
      const p2 =
        getVal(i) === 0 && getVal(i + 1) === 0 && getVal(i + 2) === 0 && getVal(i + 3) === 0 &&
        getVal(i + 4) === 1 && getVal(i + 5) === 0 && getVal(i + 6) === 1 &&
        getVal(i + 7) === 1 && getVal(i + 8) === 1 && getVal(i + 9) === 0 && getVal(i + 10) === 1
      if (p1 || p2) score += 40
    }
  }
  for (let r = 0; r < size; r++) checkLine((c) => modules[r][c])
  for (let c = 0; c < size; c++) checkLine((r) => modules[r][c])
  // N4: dark module balance
  let dark = 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) dark += modules[r][c]
  }
  const total = size * size
  const pct = (dark * 100) / total
  const k = Math.floor(Math.abs(pct - 50) / 5)
  score += k * 10
  return score
}

const UTF8_ENCODER = new TextEncoder()

export function buildQrMatrix(text) {
  const str = String(text ?? '')
  if (!str) throw new Error('QR text must be non-empty')
  const bytes = UTF8_ENCODER.encode(str)
  const { version, totalDataBytes, entry } = selectVersionM(bytes.length)
  const dataCodewords = encodeByteData(bytes, version, totalDataBytes)
  const finalCodewords = interleaveBlocks(dataCodewords, entry)

  const size = version * 4 + 17
  const base = makeMatrix(size)
  placeFunctionPatterns(base, version)
  placeDataBits(base, finalCodewords)

  let bestMask = 0
  let bestPenalty = Infinity
  let bestModules = null

  for (let maskId = 0; maskId < 8; maskId++) {
    const candidate = base.modules.map((row) => new Uint8Array(row))
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!base.isFunc[r][c] && maskPredicate(maskId, r, c)) {
          candidate[r][c] ^= 1
        }
      }
    }
    writeFormatInfo(candidate, size, maskId)
    const pen = computePenalty(candidate, size)
    if (pen < bestPenalty) {
      bestPenalty = pen
      bestMask = maskId
      bestModules = candidate
    }
  }

  return {
    version,
    ecLevel: 'M',
    mask: bestMask,
    size,
    modules: bestModules,
  }
}

/**
 * Render pure black/white square SVG QR per PROTOCOL_V2.md §2.2 & P0-04.
 * Enforces integer physical pixel sizing:
 *   N = size + 2 * quietZone
 *   p = floor(min(physW, physH) / N)
 *   needsEnlargeModal = p < 4, canRenderQr = p >= 4
 *   If enlarged modal still yields p < 4, revokes SVG output (never degrades to blurry QR).
 */
export function renderQrSvg(
  text,
  { targetWidthPx = 280, targetHeightPx = undefined, dpr = 1, quietZone = 4, enlarged = false } = {},
) {
  const qz = Math.max(4, Math.floor(Number(quietZone) || 4))
  const safeDpr = Number.isFinite(Number(dpr)) && Number(dpr) > 0 ? Number(dpr) : 1
  const widthInput = Math.max(1, Math.floor(Number(targetWidthPx) || 280))
  const heightInput = targetHeightPx !== undefined ? Math.max(1, Math.floor(Number(targetHeightPx))) : widthInput
  const physW = Math.max(1, Math.floor(widthInput * safeDpr))
  const physH = Math.max(1, Math.floor(heightInput * safeDpr))

  const qr = buildQrMatrix(text)
  const totalModules = qr.size + qz * 2
  const modulePx = Math.floor(Math.min(physW, physH) / totalModules)
  const needsEnlargeModal = modulePx < 4
  const canRenderQr = modulePx >= 4
  const revoked = Boolean(enlarged && !canRenderQr)
  const renderModulePx = Math.max(1, modulePx)
  const svgSizePx = totalModules * renderModulePx
  const cssSizePx = canRenderQr ? Number(((totalModules * modulePx) / safeDpr).toFixed(4)) : 0

  if (revoked) {
    return {
      ok: true,
      version: qr.version,
      ecLevel: 'M',
      mask: qr.mask,
      size: qr.size,
      quietZone: qz,
      totalModules,
      dpr: safeDpr,
      modulePx,
      svgSizePx: 0,
      cssSizePx: 0,
      needsEnlargeModal: true,
      canRenderQr: false,
      revoked: true,
      revokedReason: 'viewport_too_small',
      svg: '',
      matrix: qr.modules,
    }
  }

  const pathParts = []
  for (let r = 0; r < qr.size; r++) {
    let c = 0
    while (c < qr.size) {
      if (!qr.modules[r][c]) {
        c++
        continue
      }
      const start = c
      while (c < qr.size && qr.modules[r][c]) c++
      const run = c - start
      pathParts.push(`M${start + qz} ${r + qz}h${run}v1h-${run}z`)
    }
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalModules} ${totalModules}" width="${svgSizePx}" height="${svgSizePx}" shape-rendering="crispEdges" role="img" aria-label="AliceIsWatching Pairing QR">`,
    `<rect width="${totalModules}" height="${totalModules}" fill="#FFFFFF"/>`,
    `<path d="${pathParts.join('')}" fill="#000000"/>`,
    '</svg>',
  ].join('')

  return {
    ok: true,
    version: qr.version,
    ecLevel: 'M',
    mask: qr.mask,
    size: qr.size,
    quietZone: qz,
    totalModules,
    dpr: safeDpr,
    modulePx,
    svgSizePx,
    cssSizePx,
    needsEnlargeModal,
    canRenderQr,
    revoked: false,
    revokedReason: '',
    svg,
    matrix: qr.modules,
  }
}
