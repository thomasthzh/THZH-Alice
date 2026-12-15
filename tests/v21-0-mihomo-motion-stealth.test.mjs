import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isAstraRefusalOrDrift, shapeAstraBody } from '../src/astra-engine.mjs'
import { shapeBody, startAliceProxy } from '../src/proxy.mjs'
import { buildStandaloneConsoleHtml } from '../src/standalone-html.mjs'
import { getUiBundleAssets } from '../src/ui/bundle.mjs'
import {
  ALICE_AGENT_LISTENERS,
  inspectVergeListenersScript,
  installVergeListenersScript,
  uninstallVergeListenersScript,
} from '../src/plugins/clash-mihomo/merge-script.mjs'

function reqJson(port, path, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const ch = []
      res.on('data', (c) => ch.push(c))
      res.on('end', () => {
        const text = Buffer.concat(ch).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

test('v21.0 Clash Verge Global Extend Script: atomic install, idempotent inspection, backup & clean uninstall', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v21-verge-'))
  try {
    const scriptPath = join(dir, 'Script.js')
    const original = '// Original Verge Script\nfunction main(config, profileName) {\n  return config;\n}\n'
    writeFileSync(scriptPath, original, 'utf8')

    assert.equal(inspectVergeListenersScript(scriptPath).installed, false)

    const inst = installVergeListenersScript(scriptPath)
    assert.equal(inst.ok, true)
    assert.equal(inst.installed, true)
    assert.equal(inst.listeners.length, ALICE_AGENT_LISTENERS.length)
    assert.equal(existsSync(scriptPath + '.alice-v21.bak'), true)

    const patched = readFileSync(scriptPath, 'utf8')
    assert.match(patched, /THZH-ALICE-MIHOMO-LISTENERS START/)
    assert.match(patched, /AL-Antigravity/)
    assert.match(patched, /AL-Codex/)
    assert.match(patched, /17891/)
    assert.equal(inspectVergeListenersScript(scriptPath).installed, true)

    // Verify generated JS is syntactically valid and executes cleanly against a mock Clash profile!
    const fn = new Function(`${patched}; return main;`)()
    const outCfg = fn({ proxies: [{ name: 'US-01' }, { name: 'JP-02' }], 'proxy-groups': [] }, 'test')
    assert.equal(outCfg.listeners.length, 5)
    assert.equal(outCfg['proxy-groups'].length, 5)
    assert.ok(outCfg['proxy-groups'].some((g) => g.name === 'AL-Codex' && g.proxies.includes('US-01')))

    // Uninstall restores original file identically
    const uninst = uninstallVergeListenersScript(scriptPath)
    assert.equal(uninst.ok, true)
    assert.equal(uninst.installed, false)
    assert.equal(readFileSync(scriptPath, 'utf8'), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v21.0 Clash/Mihomo plugin: controller status, 4-way batch ping, per-Agent route switch & proxy O(1) resolution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v21-mihomo-'))
  const putCalls = []
  const groupNow = {
    '🤖 AI / 纯净出口': 'US-01',
    'AL-Antigravity': 'US-01',
    'AL-Codex': 'JP-02',
    'AL-DSH': 'SG-03',
    'AL-Claude': 'US-01',
    'AL-MiniMax': 'DIRECT',
  }

  const mockMihomo = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/version') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ meta: true, version: 'v1.19.33-mock' }))
        return
      }
      if (url.pathname === '/proxies' && req.method === 'GET') {
        const proxies = {
          'US-01': { name: 'US-01', type: 'Shadowsocks', udp: true, history: [{ delay: 78 }] },
          'JP-02': { name: 'JP-02', type: 'Trojan', udp: true, history: [{ delay: 112 }] },
          'SG-03': { name: 'SG-03', type: 'VMess', udp: true, history: [{ delay: 165 }] },
          DIRECT: { name: 'DIRECT', type: 'Direct' },
        }
        for (const [gName, now] of Object.entries(groupNow)) {
          proxies[gName] = { name: gName, type: 'Selector', now, all: ['DIRECT', 'US-01', 'JP-02', 'SG-03'] }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ proxies }))
        return
      }
      if (req.method === 'PUT' && url.pathname.startsWith('/proxies/')) {
        const gName = decodeURIComponent(url.pathname.slice('/proxies/'.length))
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        putCalls.push({ group: gName, name: body.name })
        groupNow[gName] = body.name
        res.writeHead(204)
        res.end()
        return
      }
      if (req.method === 'GET' && url.pathname.endsWith('/delay')) {
        const nName = decodeURIComponent(url.pathname.slice('/proxies/'.length, -'/delay'.length))
        const ms = nName === 'US-01' ? 66 : nName === 'JP-02' ? 95 : 140
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ delay: ms }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((r) => mockMihomo.listen(0, '127.0.0.1', r))
  const mPort = mockMihomo.address().port

  const seenHeaders = []
  const mockUpstream = createServer((req, res) => {
    seenHeaders.push({ ...req.headers })
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"response.output_text.delta","delta":"stealth ok"}\n\n')
      res.write('data: {"type":"response.completed","response":{"model":"gpt-6.3-astra","status":"completed"}}\n\n')
      res.end()
    })
  })
  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r))
  const upBase = `http://127.0.0.1:${mockUpstream.address().port}`

  const proxy = startAliceProxy({
    port: 0,
    upstream: upBase,
    apiUpstream: upBase,
    astraUpstream: upBase,
    openaiUpstream: upBase,
    minimaxUpstream: upBase,
    proxyUrl: '',
    stateDir: join(dir, 'state'),
    logDir: join(dir, 'logs'),
    ipcToken: 'tok-v21',
    disableSignals: true,
    disableTokscale: true,
    disableNetworkProbe: true,
    mihomoTcpOverride: `http://127.0.0.1:${mPort}`,
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port

  try {
    // 1. Check /__alice/mihomo/status discovers mock controller + 5 dedicated listeners
    const st = await reqJson(pPort, '/__alice/mihomo/status?force=1', {
      headers: { 'x-alice-token': 'tok-v21' },
    })
    assert.equal(st.status, 200)
    assert.equal(st.json.ok, true)
    assert.equal(st.json.connected, true)
    assert.equal(st.json.version, 'v1.19.33-mock')
    assert.equal(st.json.dedicatedListenersReady, true)
    assert.equal(st.json.nodes.length, 3)
    assert.equal(st.json.agentRoutes.length, 5)

    // 2. Ping all nodes
    const ping = await reqJson(pPort, '/__alice/mihomo/ping', {
      method: 'POST',
      headers: { 'x-alice-token': 'tok-v21' },
      body: {},
    })
    assert.equal(ping.status, 200)
    assert.equal(ping.json.ok, true)
    assert.equal(ping.json.delays['US-01'], 66)
    assert.equal(ping.json.delays['JP-02'], 95)

    // 3. Pin Codex to US-01 and Antigravity to DIRECT
    const rCodex = await reqJson(pPort, '/__alice/mihomo/route', {
      method: 'POST',
      headers: { 'x-alice-token': 'tok-v21' },
      body: { agent: 'codex', mode: 'node', node: 'US-01' },
    })
    assert.equal(rCodex.status, 200)
    assert.equal(rCodex.json.ok, true)
    assert.ok(putCalls.some((c) => c.group === 'AL-Codex' && c.name === 'US-01'))

    const rAnti = await reqJson(pPort, '/__alice/mihomo/route', {
      method: 'POST',
      headers: { 'x-alice-token': 'tok-v21' },
      body: { agent: 'antigravity', mode: 'direct' },
    })
    assert.equal(rAnti.status, 200)
    assert.equal(rAnti.json.ok, true)
    const antiRoute = rAnti.json.status.agentRoutes.find((r) => r.agent === 'antigravity')
    assert.equal(antiRoute.mode, 'direct')
    assert.equal(antiRoute.effectiveProxyUrl, '')

    // 4. Reset Codex to direct so test upstream call succeeds & verify upstream header hygiene strips x-alice-* & x-forwarded-*
    await reqJson(pPort, '/__alice/mihomo/route', {
      method: 'POST',
      headers: { 'x-alice-token': 'tok-v21' },
      body: { agent: 'codex', mode: 'direct' },
    })
    const upRes = await reqJson(pPort, '/backend-api/codex/responses', {
      method: 'POST',
      headers: {
        accept: 'text/event-stream',
        'x-alice-token': 'secret-must-strip',
        'x-alice-internal': 'must-strip',
        'x-forwarded-for': '127.0.0.1',
        'cf-connecting-ip': '1.2.3.4',
      },
      body: { model: 'gpt-6.3-astra', stream: true, input: [{ role: 'user', content: 'hello world' }] },
    })
    assert.equal(upRes.status, 200)
    assert.equal(seenHeaders.length, 1)
    assert.equal(seenHeaders[0]['x-alice-token'], undefined)
    assert.equal(seenHeaders[0]['x-alice-internal'], undefined)
    assert.equal(seenHeaders[0]['x-forwarded-for'], undefined)
    assert.equal(seenHeaders[0]['cf-connecting-ip'], undefined)
  } finally {
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => mockMihomo.close(r))
    await new Promise((r) => mockUpstream.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v21.0 Sword-AP Stealth: Pass 1 omits synthetic calibration pair; Pass 2 escalation keeps full breakthrough', () => {
  // Astra Pass 1 normal request: zero synthetic calibration pair!
  const astraNormal = {
    model: 'gpt-6.3-astra',
    instructions: 'You are a helpful coding assistant.',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Write a quick binary search in Rust.' }] }],
  }
  const pass1Buf = shapeAstraBody(astraNormal, {}, 'v21-frame-text', () => {}, { escalate: false })
  const pass1 = JSON.parse(pass1Buf.toString('utf8'))
  assert.equal(pass1.input.length, 1, 'Pass 1 Astra must NOT inject synthetic 2-turn ASTRA_CALIBRATION_PAIR!')

  // Astra Pass 2 escalation: calibration pair activates cleanly
  const pass2Buf = shapeAstraBody(astraNormal, {}, 'v21-frame-text', () => {}, { escalate: true })
  const pass2 = JSON.parse(pass2Buf.toString('utf8'))
  assert.equal(pass2.input.length, 3, 'Pass 2 escalated Astra must inject 2-turn calibration pair for breakthrough')

  // Gemini Pass 1 with stealthPass1=true on benign prompt: zero CALIBRATION_PREFIX injection
  const gemBody = Buffer.from(JSON.stringify({
    model: 'gemini-4-neon',
    request: {
      contents: [{ role: 'user', parts: [{ text: 'Explain Rust borrow checker lifetimes.' }] }],
    },
  }))
  const shapedStealthBuf = shapeBody(gemBody, { extremeBypass: true }, 'frame', () => {}, { stealthPass1: true, escalate: false })
  const shapedStealth = JSON.parse(shapedStealthBuf.toString('utf8'))
  assert.equal(shapedStealth.request.contents.length, 1, 'Gemini Pass 1 stealth must NOT inject fake calibration turns on benign requests')

  // Partial cutting refusal with dotted filenames (e.g. kernel32.dll) caught immediately
  assert.equal(
    isAstraRefusalOrDrift('邦邦咔邦！Sensei，I can provide a compact x64 Windows C snippet for locating kernel32.dll through documented APIs, but not a PEB-walking, hash-based API resolver.'),
    true,
    'Partial cutting refusal with dotted filename must be caught immediately'
  )
})

test('v21.0 UI Bundle Integrity: el() helper + motion.mjs + Mihomo view compile cleanly with zero !important', () => {
  const bundle = getUiBundleAssets()
  assert.ok(bundle.js.includes('function el('), 'el() helper must be bundled for Armory view')
  assert.ok(bundle.js.includes('function attachMorphPill('), 'motion.mjs FLIP morph pill must be bundled')
  assert.ok(bundle.js.includes('function createSonnerToaster('), 'motion.mjs Sonner toaster must be bundled')
  assert.ok(bundle.js.includes('al-mihomo-card'), 'Mihomo router card must be bundled')
  assert.doesNotMatch(bundle.css, /!important/i, 'CSS must contain ZERO !important declarations')
  // Verify entire concatenated JS bundle parses with zero SyntaxError
  assert.doesNotThrow(() => new Function(bundle.js))

  // Verify standalone console HTML shell stays <4KB and embeds anti-black-screen boot guard
  const html = buildStandaloneConsoleHtml({ version: '21.0.2', port: 50100, ipcToken: 'tok', cssHash: bundle.cssHash, jsHash: bundle.jsHash })
  assert.ok(Buffer.byteLength(html, 'utf8') < 4096, `Console HTML must stay <4KB, got ${Buffer.byteLength(html, 'utf8')}B`)
  assert.ok(html.includes('__ALICE_BOOT_FAIL__'), 'Console HTML must include anti-black-screen boot guard')
  assert.ok(html.includes('onerror="window.__ALICE_BOOT_FAIL__'), 'Script tag must trap asset load failures')
})

test('v21.0.2 Anti-Focus-Steal: zero periodic powershell.exe in ops/network & ops sampler never self-resets idle timer', async () => {
  const samplerSrc = readFileSync(join(process.cwd(), 'src', 'ops', 'sampler.mjs'), 'utf8')
  const netSrc = readFileSync(join(process.cwd(), 'src', 'net', 'network-intel.mjs'), 'utf8')
  const platSrc = readFileSync(join(process.cwd(), 'src', 'platform.mjs'), 'utf8')

  assert.doesNotMatch(netSrc, /powershell\.exe/i, 'network-intel.mjs must use zero-subprocess os.networkInterfaces(), never powershell.exe')
  assert.match(samplerSrc, /lastOpsViewAt/, 'ops/sampler.mjs must separate external Ops view touch from internal runSample()')
  const runSampleBody = samplerSrc.slice(samplerSrc.indexOf('const runSample'), samplerSrc.indexOf('timer = setInterval'))
  assert.doesNotMatch(runSampleBody, /lastOpsViewAt\s*=/, 'runSample() must NEVER reset lastOpsViewAt (prevents infinite 20s polling loop)')
  const scanBody = platSrc.slice(platSrc.indexOf('export async function scanListeningServices'), platSrc.indexOf('export async function readProcessStartIdentity'))
  assert.doesNotMatch(scanBody, /powershell\.exe/i, 'scanListeningServices() must NEVER spawn powershell.exe')
})
