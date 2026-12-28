/**
 * THZH：上吧爱丽丝！v24.2 — 强制插件图标标准 v1 与纵深安全校验器 (PluginIcon, 零外部依赖)
 *
 * 铁律：
 *  1. 每个内置/外部/市场插件必须声明并携带合法 `icon`（.svg 或正方形 .png）；
 *  2. 严禁绝对路径、路径穿越、符号链接/Junction、外链 URL、data: URI、Win32 保留名；
 *  3. SVG 强制 <= 16 KB、UTF-8、合法 `<svg ... viewBox="...">`、禁 DOCTYPE/ENTITY/script/foreignObject/事件属性/外链引用（同步对实体解码文本二次复检）；
 *  4. PNG 强制 <= 64 KB、合法魔数 + IHDR 块、正方形 32x32..512x512。
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { crc32 } from 'node:zlib'

export const PLUGIN_ICON_SPEC = Object.freeze({
  maxSvgBytes: 16384,
  maxPngBytes: 65536,
  minPngPx: 32,
  maxPngPx: 512,
  allowedExts: Object.freeze(['.svg', '.png']),
})

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WIN32_RESERVED_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9])\s*(?:\..*)?$/i
const VALID_PNG_BITS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
const FORBIDDEN_SVG_PATTERNS = [
  /<!\s*(?:doctype|entity)\b/i,
  /<!\[CDATA\[/i,
  /<\?xml-stylesheet\b/i,
  /<\?(?!xml\s)/i,
  /<\s*(?:[a-z0-9_.-]+:)?(?:script|foreignobject|iframe|embed|object|audio|video|link|meta|base|style|image|feimage|a|handler|listener)\b/i,
  /<\s*(?:[a-z0-9_.-]+:)?(?:animate|animatetransform|animatemotion|set)\b(?:"[^"]*"|'[^']*'|[^>])*\b(?:xlink:)?href\s*=/i,
  /\bon[a-z]+\s*=/i,
  /\bstyle\s*=/i,
  /\b(?:javascript|vbscript)\s*:/i,
  /\bdata\s*:\s*text\/html/i,
  /\b(?:xlink:)?href\s*=\s*["']\s*(?!#)/i,
  /@import\b/i,
  /\burl\(\s*["']?\s*(?!#)/i,
]

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')

function isInsideReal(baseReal, targetReal) {
  const rel = relative(baseReal, targetReal)
  return Boolean(rel) && !rel.startsWith('..') && !rel.includes(':') && resolve(baseReal, rel) === targetReal
}

function decodeXmlEntities(raw) {
  let cur = String(raw || '')
  for (let pass = 0; pass < 2; pass++) {
    const next = cur
      .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
        const cp = parseInt(hex, 16)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      })
      .replace(/&#([0-9]+);?/g, (_, dec) => {
        const cp = parseInt(dec, 10)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      })
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
    if (next === cur) break
    cur = next
  }
  return cur
}

export function validatePluginIconPath(iconRel) {
  if (typeof iconRel !== 'string') return { ok: false, error: 'missing-plugin-icon' }
  const rel = iconRel.trim()
  if (!rel) return { ok: false, error: 'missing-plugin-icon' }
  if (/^(?:https?:|data:|file:|\/\/)/i.test(rel)) return { ok: false, error: `remote-or-data-icon-forbidden:${rel.slice(0, 24)}` }
  if (rel.includes('\\') || rel.includes(':') || rel.includes('\0') || rel.startsWith('/')) {
    return { ok: false, error: `unsafe-icon-path:${rel}` }
  }
  const parts = rel.split('/')
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return { ok: false, error: `icon-path-traversal:${rel}` }
    if (seg.endsWith(' ') || seg.endsWith('.')) return { ok: false, error: `unsafe-icon-segment:${seg}` }
    if (WIN32_RESERVED_RE.test(seg)) return { ok: false, error: `win32-reserved-icon-name:${seg}` }
  }
  const ext = extname(rel).toLowerCase()
  if (!PLUGIN_ICON_SPEC.allowedExts.includes(ext)) return { ok: false, error: `unsupported-icon-ext:${ext || 'none'}` }
  const mime = ext === '.svg' ? 'image/svg+xml' : 'image/png'
  return { ok: true, relPath: parts.join('/'), parts, ext, mime }
}

export function validatePluginIconBuffer(iconRel, input) {
  const pathCheck = validatePluginIconPath(iconRel)
  if (!pathCheck.ok) return pathCheck
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')
  if (!buf.byteLength) return { ok: false, error: 'empty-icon-file' }

  if (pathCheck.ext === '.svg') {
    if (buf.byteLength > PLUGIN_ICON_SPEC.maxSvgBytes) return { ok: false, error: `svg-icon-too-large:${buf.byteLength}` }
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    } catch {
      return { ok: false, error: 'svg-icon-invalid-utf8' }
    }
    const stripped = text.replace(/^\uFEFF/, '').trim()
    if (/<!--(?![\s\S]*-->)/.test(stripped)) return { ok: false, error: 'svg-icon-unclosed-comment' }
    const noComments = stripped.replace(/<!--[\s\S]*?-->/g, '')
    if (noComments.includes('<!--') || noComments.includes('-->')) return { ok: false, error: 'svg-icon-unclosed-comment' }
    if (/<!\[CDATA\[/i.test(noComments)) return { ok: false, error: 'svg-icon-cdata-forbidden' }
    const rootBody = noComments.replace(/^<\?xml\s+version=["']1\.0["'][^?]*\?>\s*/i, '').trim()
    if (/<\?/.test(rootBody)) return { ok: false, error: 'svg-icon-pi-forbidden' }
    if (!/^<svg\b/i.test(rootBody) || !/<\/svg\s*>$/i.test(rootBody)) return { ok: false, error: 'svg-icon-missing-root' }
    if (!/\bviewBox\s*=\s*["'][^"']+["']/i.test(rootBody)) return { ok: false, error: 'svg-icon-missing-viewbox' }
    if (/<\s*[a-z0-9_.-]+:[a-z]/i.test(rootBody)) return { ok: false, error: 'svg-icon-ns-prefix-forbidden' }
    if ((rootBody.match(/<\s*use\b/gi) || []).length > 8) return { ok: false, error: 'svg-icon-too-many-use' }
    const decoded = decodeXmlEntities(rootBody)
    const compact = decoded.replace(/[\x00-\x1f]+/g, '')
    for (const pat of FORBIDDEN_SVG_PATTERNS) {
      if (pat.test(noComments) || pat.test(decoded) || pat.test(compact)) {
        return { ok: false, error: `svg-icon-unsafe-content:${pat.source.slice(0, 24)}` }
      }
    }
    return {
      ok: true,
      relPath: pathCheck.relPath,
      ext: '.svg',
      mime: 'image/svg+xml',
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
    }
  }

  // PNG validation: full chunk walk, IHDR metadata, CRC32, >=1 IDAT, exact IEND, reject text/trailing bytes
  if (buf.byteLength < 57 || buf.byteLength > PLUGIN_ICON_SPEC.maxPngBytes) return { ok: false, error: `png-icon-bad-size:${buf.byteLength}` }
  if (!buf.subarray(0, 8).equals(PNG_SIG)) return { ok: false, error: 'png-icon-invalid-magic' }
  let off = 8, width = 0, height = 0, idatCount = 0, sawIend = false
  while (off + 12 <= buf.byteLength) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const dataEnd = off + 8 + len
    if (dataEnd + 4 > buf.byteLength) return { ok: false, error: 'png-icon-truncated' }
    if ((crc32(buf.subarray(off + 4, dataEnd)) >>> 0) !== (buf.readUInt32BE(dataEnd) >>> 0)) return { ok: false, error: `png-icon-bad-crc:${type}` }
    if (off === 8) {
      if (type !== 'IHDR' || len !== 13) return { ok: false, error: 'png-icon-invalid-ihdr' }
      width = buf.readUInt32BE(off + 8)
      height = buf.readUInt32BE(off + 12)
      const [bd, ct, cp, fl, il] = [buf[off + 16], buf[off + 17], buf[off + 18], buf[off + 19], buf[off + 20]]
      if (!VALID_PNG_BITS[ct]?.includes(bd) || cp !== 0 || fl !== 0 || il > 1) return { ok: false, error: 'png-icon-invalid-ihdr' }
      if (width < PLUGIN_ICON_SPEC.minPngPx || width > PLUGIN_ICON_SPEC.maxPngPx || height < PLUGIN_ICON_SPEC.minPngPx || height > PLUGIN_ICON_SPEC.maxPngPx || width !== height) {
        return { ok: false, error: `png-icon-invalid-dimensions:${width}x${height}` }
      }
    } else if (type === 'IHDR') return { ok: false, error: 'png-icon-dup-ihdr' }
    else if (type === 'IDAT') idatCount++
    else if (type === 'zTXt' || type === 'iTXt' || type === 'tEXt') return { ok: false, error: `png-icon-bad-chunk:${type}` }
    else if (type === 'IEND') {
      if (len !== 0 || dataEnd + 4 !== buf.byteLength) return { ok: false, error: 'png-icon-trailing-bytes' }
      sawIend = true
      break
    }
    off = dataEnd + 4
  }
  if (!sawIend || idatCount < 1) return { ok: false, error: 'png-icon-incomplete' }
  return {
    ok: true,
    relPath: pathCheck.relPath,
    ext: '.png',
    mime: 'image/png',
    width,
    height,
    bytes: buf.byteLength,
    sha256: sha256Hex(buf),
  }
}

export function validateBuiltinIconSvg(svgStr) {
  if (typeof svgStr !== 'string' || !svgStr.trim()) return { ok: false, error: 'missing-plugin-icon' }
  return validatePluginIconBuffer('builtin.svg', Buffer.from(svgStr.trim(), 'utf8'))
}

export function resolveAndValidatePluginIconFile(dirPath, iconRel, extRootReal = '') {
  const pathCheck = validatePluginIconPath(iconRel)
  if (!pathCheck.ok) return pathCheck
  let dirReal
  try {
    if (lstatSync(dirPath).isSymbolicLink()) return { ok: false, error: 'symlink-plugin-dir' }
    dirReal = realpathSync.native(dirPath)
    if (extRootReal && !isInsideReal(extRootReal, dirReal)) return { ok: false, error: 'plugin-dir-escape' }
  } catch {
    return { ok: false, error: 'plugin-dir-unreadable' }
  }
  let cur = dirReal
  for (let i = 0; i < pathCheck.parts.length; i++) {
    cur = join(cur, pathCheck.parts[i])
    let st
    try {
      st = lstatSync(cur)
    } catch {
      return { ok: false, error: `missing-plugin-icon-file:${pathCheck.relPath}` }
    }
    if (st.isSymbolicLink()) return { ok: false, error: `symlink-icon-forbidden:${pathCheck.relPath}` }
    const isLast = i === pathCheck.parts.length - 1
    if (isLast ? !st.isFile() : !st.isDirectory()) return { ok: false, error: `invalid-icon-entry:${pathCheck.relPath}` }
    const curReal = realpathSync.native(cur)
    if (!isInsideReal(dirReal, curReal)) return { ok: false, error: `icon-path-escape:${pathCheck.relPath}` }
    if (isLast) {
      const maxBytes = pathCheck.ext === '.svg' ? PLUGIN_ICON_SPEC.maxSvgBytes : PLUGIN_ICON_SPEC.maxPngBytes
      if (st.size > maxBytes) return { ok: false, error: `${pathCheck.ext.slice(1)}-icon-too-large:${st.size}` }
    }
  }
  let buf
  try {
    buf = readFileSync(cur)
  } catch {
    return { ok: false, error: `icon-unreadable:${pathCheck.relPath}` }
  }
  const check = validatePluginIconBuffer(pathCheck.relPath, buf)
  if (!check.ok) return check
  return { ...check, absPath: cur, buf }
}

export function encodeIconDataUri(mime, buf) {
  return `data:${mime};base64,${Buffer.from(buf).toString('base64')}`
}
