import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import {
  validatePluginIconPath,
  validatePluginIconBuffer,
  validateBuiltinIconSvg,
  resolveAndValidatePluginIconFile,
} from '../src/kernel/plugin-icon.mjs'
import { createMarketInstaller } from '../src/kernel/market-installer.mjs'
import { createAliceKernel, safeErrMsg } from '../src/kernel/cordis.mjs'
import { createPluginLoader } from '../src/kernel/plugin-loader.mjs'
import { mountOfficialPlugins } from '../src/plugins/index.mjs'

const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>'

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const body = Buffer.concat([tag, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0, 0)
  return Buffer.concat([len, body, crc])
}

function makeMinimalPng(w, h) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc((w * 4 + 1) * h)
  const idat = deflateSync(raw)
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

function makeSignedEntry(id, filesMap, entry = 'index.mjs', icon = undefined) {
  const files = Object.keys(filesMap).sort().map((path) => {
    const b = Buffer.isBuffer(filesMap[path]) ? filesMap[path] : Buffer.from(String(filesMap[path]), 'utf8')
    return { path, sha256: createHash('sha256').update(b).digest('hex'), bytes: b.byteLength }
  })
  const digest = createHash('sha256').update(files.map((f) => `${f.path}:${f.sha256}\n`).join(''), 'utf8').digest('hex')
  return {
    id,
    version: '1.0.0',
    trustLevel: 'official',
    ...(icon !== undefined ? { icon } : {}),
    source: { entry },
    integrity: { algorithm: 'sha256', digest, files },
  }
}

test('plugin-icon path validation blocks traversal, remote URLs, data URIs, and reserved names', () => {
  assert.equal(validatePluginIconPath('').ok, false)
  assert.equal(validatePluginIconPath('../icon.svg').ok, false)
  assert.equal(validatePluginIconPath('assets/../../evil.svg').ok, false)
  assert.equal(validatePluginIconPath('https://evil.example/icon.svg').ok, false)
  assert.equal(validatePluginIconPath('data:image/svg+xml,<svg/>').ok, false)
  assert.equal(validatePluginIconPath('/abs/icon.svg').ok, false)
  assert.equal(validatePluginIconPath('C:\\icon.svg').ok, false)
  assert.equal(validatePluginIconPath('CON.svg').ok, false)
  assert.equal(validatePluginIconPath('icon.jpg').ok, false)
  assert.equal(validatePluginIconPath('icon.svg').ok, true)
  assert.equal(validatePluginIconPath('assets/logo-1.png').ok, true)
})

test('plugin-icon SVG validation enforces viewBox, <=16KB, and blocks XSS/entity/XXE vectors', () => {
  assert.equal(validatePluginIconBuffer('icon.svg', VALID_SVG).ok, true)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"><circle/></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg viewBox="0 0 24 24"><foreignObject/></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg viewBox="0 0 24 24" onload="alert(1)"></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg viewBox="0 0 24 24"><image href="https://evil.example/x.png"/></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg viewBox="0 0 24 24"><&#x73;cript>alert(1)</&#x73;cript></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<!DOCTYPE svg [<!ENTITY x "y">]><svg viewBox="0 0 24 24"></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg viewBox="0 0 24 24">' + 'a'.repeat(17000) + '</svg>').ok, false)
  assert.equal(validateBuiltinIconSvg('').ok, false)
  assert.equal(validateBuiltinIconSvg(VALID_SVG).ok, true)
})

test('plugin-icon PNG validation enforces magic, IHDR, square 32..512px, <=64KB', () => {
  assert.equal(validatePluginIconBuffer('icon.png', makeMinimalPng(64, 64)).ok, true)
  assert.equal(validatePluginIconBuffer('icon.png', makeMinimalPng(32, 32)).ok, true)
  assert.equal(validatePluginIconBuffer('icon.png', makeMinimalPng(512, 512)).ok, true)
  assert.equal(validatePluginIconBuffer('icon.png', makeMinimalPng(64, 32)).ok, false)
  assert.equal(validatePluginIconBuffer('icon.png', makeMinimalPng(16, 16)).ok, false)
  assert.equal(validatePluginIconBuffer('icon.png', makeMinimalPng(1024, 1024)).ok, false)
  assert.equal(validatePluginIconBuffer('icon.png', Buffer.from('not-a-png')).ok, false)
})

test('market-installer hard-rejects plugins missing icon or carrying unsafe icon, accepts valid icon', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'alice-icon-mkt-'))
  try {
    const inst = createMarketInstaller({ stateDir: join(tmp, 'state'), pluginsDir: join(tmp, 'plugins') })
    const noIconFiles = {
      'alice-plugin.json': JSON.stringify({ id: 'no-icon', version: '1.0.0', entry: 'index.mjs' }),
      'index.mjs': 'export default { name: "no-icon", apply() {} }\n',
    }
    const r1 = await inst.installPlugin({ pluginEntry: makeSignedEntry('no-icon', noIconFiles), filesMap: noIconFiles })
    assert.equal(r1.ok, false)
    assert.equal(r1.status, 400)
    assert.equal(r1.error, 'missing-plugin-icon')
    assert.equal(existsSync(join(tmp, 'plugins', 'pointers', 'no-icon', 'current.json')), false)

    const badSvgFiles = {
      'alice-plugin.json': JSON.stringify({ id: 'bad-icon', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }),
      'icon.svg': '<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>',
      'index.mjs': 'export default { name: "bad-icon", apply() {} }\n',
    }
    const r2 = await inst.installPlugin({ pluginEntry: makeSignedEntry('bad-icon', badSvgFiles, 'index.mjs', 'icon.svg'), filesMap: badSvgFiles })
    assert.equal(r2.ok, false)
    assert.equal(r2.status, 400)
    assert.match(r2.error, /invalid-plugin-icon/)

    const okFiles = {
      'alice-plugin.json': JSON.stringify({ id: 'good-icon', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }),
      'icon.svg': VALID_SVG,
      'index.mjs': 'export default { name: "good-icon", apply() {} }\n',
    }
    const r3 = await inst.installPlugin({ pluginEntry: makeSignedEntry('good-icon', okFiles, 'index.mjs', 'icon.svg'), filesMap: okFiles })
    assert.equal(r3.ok, true)
    assert.equal(r3.icon, 'icon.svg')
    assert.equal(r3.enabled, false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('all 10 official builtin plugins carry valid SVG icons and plugin-loader rejects iconless external plugin', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'alice-icon-ldr-'))
  try {
    const extDir = join(tmp, 'plugins')
    mkdirSync(join(extDir, 'missing-icon-ext'), { recursive: true })
    writeFileSync(join(extDir, 'missing-icon-ext', 'alice-plugin.json'), JSON.stringify({ id: 'missing-icon-ext', version: '1.0.0', entry: 'index.mjs' }))
    writeFileSync(join(extDir, 'missing-icon-ext', 'index.mjs'), 'export default { name: "missing-icon-ext", apply() {} }\n')

    const kernel = createAliceKernel()
    kernel.root.provide('pipeline', { registerTrack: () => () => {}, registerRefusalDetector: () => () => {}, registerRequestHook: () => () => {}, compileNow: () => true })
    kernel.root.provide('ui', { registerSurface: () => () => {}, registerTab: () => () => {}, registerStatusPill: () => () => {}, registerCard: () => () => {}, registerCommand: () => () => {}, registerWidget: () => () => {} })
    const loader = createPluginLoader({ kernel, stateDir: join(tmp, 'state'), pluginsDir: extDir })
    mountOfficialPlugins(loader, { headless: false })
    const list = loader.listPlugins()
    assert.equal(list.length, 10)
    for (const p of list) {
      assert.equal(p.hasIcon, true, `builtin plugin ${p.id} missing icon`)
      assert.match(p.iconUrl, new RegExp(`/__alice/plugins/${p.id}/icon\\?v=`))
      const ic = loader.getPluginIcon(p.id)
      assert.equal(ic?.mime, 'image/svg+xml')
      assert.ok(ic?.buf?.length > 40)
    }

    const scan = await loader.rescanExternal()
    assert.equal(loader.getPlugin('missing-icon-ext'), null)
    assert.ok(scan.errors.some((e) => e.id === 'missing-icon-ext' && /missing-plugin-icon/.test(e.error)))

    // Verify CSS scrollbar + color-scheme tokens present
    const tokens = readFileSync(new URL('../src/ui/tokens.css', import.meta.url), 'utf8')
    const comp = readFileSync(new URL('../src/ui/components.css', import.meta.url), 'utf8')
    assert.match(tokens, /color-scheme:\s*dark/)
    assert.match(tokens, /color-scheme:\s*light/)
    assert.match(comp, /::-webkit-scrollbar-thumb/)
    assert.match(comp, /scrollbar-width:\s*thin/)
    const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '')
    assert.equal(/!important/.test(stripCssComments(tokens + comp)), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('market-installer getCatalogIcon serves validated base64 SVG/PNG and rejects XSS/mismatched MIME', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'alice-cat-icon-'))
  try {
    const stateDir = join(tmp, 'state')
    mkdirSync(stateDir, { recursive: true })
    const okSvgUri = `data:image/svg+xml;base64,${Buffer.from(VALID_SVG, 'utf8').toString('base64')}`
    const okPngBuf = makeMinimalPng(64, 64)
    const okPngUri = `data:image/png;base64,${okPngBuf.toString('base64')}`
    const xssSvgUri = `data:image/svg+xml;base64,${Buffer.from('<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>', 'utf8').toString('base64')}`
    const mismatchUri = `data:image/png;base64,${Buffer.from(VALID_SVG, 'utf8').toString('base64')}`
    writeFileSync(join(stateDir, 'marketplace-catalog.json'), JSON.stringify({
      plugins: [
        { id: 'svg-ok', icon: 'icon.svg', iconDataUri: okSvgUri },
        { id: 'png-ok', icon: 'icon.png', iconDataUri: okPngUri },
        { id: 'svg-xss', icon: 'icon.svg', iconDataUri: xssSvgUri },
        { id: 'mime-bad', icon: 'icon.svg', iconDataUri: mismatchUri },
      ],
    }), 'utf8')
    const inst = createMarketInstaller({ stateDir, pluginsDir: join(tmp, 'plugins') })
    const rSvg = inst.getCatalogIcon('svg-ok')
    assert.equal(rSvg?.mime, 'image/svg+xml')
    assert.equal(rSvg?.buf.toString('utf8'), VALID_SVG)
    assert.match(rSvg?.sha256 || '', /^[0-9a-f]{64}$/)
    const rPng = inst.getCatalogIcon('png-ok')
    assert.equal(rPng?.mime, 'image/png')
    assert.equal(rPng?.buf.equals(okPngBuf), true)
    assert.equal(inst.getCatalogIcon('svg-xss'), null)
    assert.equal(inst.getCatalogIcon('mime-bad'), null)
    assert.equal(inst.getCatalogIcon('../evil'), null)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('plugin-icon SVG hardening blocks xml-stylesheet, CDATA, style, image, inline style, double-encoded entities, and oversize pre-read', () => {
  const vectors = [
    '<?xml-stylesheet type="text/xsl" href="x.xsl"?><svg viewBox="0 0 24 24"></svg>',
    '<svg viewBox="0 0 24 24"><![CDATA[<script>alert(1)</script>]]></svg>',
    '<svg viewBox="0 0 24 24"><style>rect{fill:url(https://evil.example/x)}</style></svg>',
    '<svg viewBox="0 0 24 24"><image href="https://evil.example/p.png"/></svg>',
    '<svg viewBox="0 0 24 24"><rect style="background:url(https://evil.example/x)"/></svg>',
    '<svg viewBox="0 0 24 24">&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;</svg>',
    '<svg viewBox="0 0 24 24"><a href="https://evil.example"><rect width="4" height="4"/></a></svg>',
  ]
  for (const v of vectors) {
    assert.equal(validatePluginIconBuffer('icon.svg', v).ok, false, `must reject vector: ${v}`)
  }
  const tmp = mkdtempSync(join(tmpdir(), 'alice-icon-big-'))
  try {
    writeFileSync(join(tmp, 'icon.svg'), `<svg viewBox="0 0 24 24">${'a'.repeat(20000)}</svg>`, 'utf8')
    const res = resolveAndValidatePluginIconFile(tmp, 'icon.svg')
    assert.equal(res.ok, false)
    assert.match(res.error, /^svg-icon-too-large:/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('red-team P1 regressions: NS prefix, PNG chunks/CRC/IEND/zTXt, decoy filesMap, safeErrMsg path redaction, icon cache', async () => {
  // P1-1: namespace prefix bypasses & external use href
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><s:script>alert(1)</s:script></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg viewBox="0 0 24 24"><use href="https://evil.example/x#a"/></svg>').ok, false)
  assert.equal(validatePluginIconBuffer('icon.svg', '<svg viewBox="0 0 24 24"><rect fill="url(#g)"/></svg>').ok, true)

  // P1-3: PNG truncation, bad CRC, trailing bytes, zTXt chunk
  const goodPng = makeMinimalPng(32, 32)
  assert.equal(validatePluginIconBuffer('icon.png', goodPng).ok, true)
  assert.equal(validatePluginIconBuffer('icon.png', goodPng.subarray(0, 33)).ok, false)
  assert.equal(validatePluginIconBuffer('icon.png', Buffer.concat([goodPng, Buffer.from('poly')])).ok, false)
  const badCrc = Buffer.from(goodPng)
  badCrc[badCrc.length - 1] ^= 0xff
  assert.equal(validatePluginIconBuffer('icon.png', badCrc).ok, false)
  const sig = goodPng.subarray(0, 8)
  const ihdr = goodPng.subarray(8, 33)
  const iend = goodPng.subarray(goodPng.length - 12)
  const idat = goodPng.subarray(33, goodPng.length - 12)
  assert.equal(validatePluginIconBuffer('icon.png', Buffer.concat([sig, ihdr, pngChunk('zTXt', Buffer.from('k\0\0x')), idat, iend])).ok, false)

  // P1-4: decoy raw filesMap icon ignored; case-insensitive duplicate rejected
  const tmp = mkdtempSync(join(tmpdir(), 'alice-p1-4-'))
  try {
    const inst = createMarketInstaller({ stateDir: join(tmp, 'state'), pluginsDir: join(tmp, 'plugins') })
    const signedSubset = {
      'alice-plugin.json': JSON.stringify({ id: 'decoy', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }),
      'index.mjs': 'export default { name: "decoy", apply() {} }\n',
    }
    const rDecoy = await inst.installPlugin({
      pluginEntry: makeSignedEntry('decoy', signedSubset, 'index.mjs', 'icon.svg'),
      filesMap: { ...signedSubset, 'icon.svg': VALID_SVG },
    })
    assert.equal(rDecoy.ok, false)
    assert.equal(rDecoy.error, 'missing-plugin-icon-file')

    const dupFiles = {
      'alice-plugin.json': JSON.stringify({ id: 'dup', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }),
      'icon.svg': VALID_SVG,
      'ICON.SVG': VALID_SVG,
      'index.mjs': 'export default { name: "dup", apply() {} }\n',
    }
    const rDup = await inst.installPlugin({
      pluginEntry: makeSignedEntry('dup', dupFiles, 'index.mjs', 'icon.svg'),
      filesMap: dupFiles,
    })
    assert.equal(rDup.ok, false)
    assert.match(rDup.error, /^duplicate-path:/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  // P1-5: safeErrMsg redacts absolute Windows & POSIX paths
  const redacted = safeErrMsg(new Error('ENOENT: C:\\Users\\secret\\foo.txt'))
  assert.equal(redacted.includes('secret'), false)
  assert.match(redacted, /<path>/)

  // P1-7: getPluginIcon caches repeated calls
  const tmp2 = mkdtempSync(join(tmpdir(), 'alice-p1-7-'))
  try {
    const kernel = createAliceKernel()
    kernel.root.provide('pipeline', { registerTrack: () => () => {}, registerRefusalDetector: () => () => {}, registerRequestHook: () => () => {}, compileNow: () => true })
    kernel.root.provide('ui', { registerSurface: () => () => {}, registerTab: () => () => {}, registerStatusPill: () => () => {}, registerCard: () => () => {}, registerCommand: () => () => {}, registerWidget: () => () => {} })
    const loader = createPluginLoader({ kernel, stateDir: join(tmp2, 'state'), pluginsDir: join(tmp2, 'plugins') })
    mountOfficialPlugins(loader, { headless: false })
    const a = loader.getPluginIcon('sword-ap')
    const b = loader.getPluginIcon('sword-ap')
    assert.strictEqual(a, b)
  } finally {
    rmSync(tmp2, { recursive: true, force: true })
  }
})
