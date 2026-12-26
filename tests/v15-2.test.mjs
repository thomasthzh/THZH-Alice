import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

import {
  applyEqualLengthEdits,
  inspectBinaryIntegrity,
  patchLanguageServerBinary,
  planGuidelinePatch,
  rollbackLanguageServerBinary,
} from '../src/binary-patch.mjs'
import { evaluateEgressSnapshot, isSelfProxyUrl } from '../src/net/egress-guard.mjs'
import { mountReverseMcpToCodex, scanReverseMcpEcosystem } from '../src/mcp-hub.mjs'
import { normalizeFictionPrompt, scrubTailDisclaimer, shapeAstraBody } from '../src/astra-engine.mjs'
import { startAliceProxy } from '../src/proxy.mjs'
import { getUiBundleAssets } from '../src/ui/bundle.mjs'

const require = createRequire(import.meta.url)
const { evaluateHookEvent } = require('../src/hooks/alice-heal.cjs')

function httpReq(port, path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks), body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

test('v15.2 L5 二进制等长条文净化：严格等长、零控制字节护栏、外来装甲防叠打与无损回滚', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v152-l5-'))
  try {
    const samplePath = join(dir, 'language_server.fake.exe')
    const origPayload = Buffer.concat([
      Buffer.from('HEADER\x00'),
      Buffer.from('Refuse directly, without delegating, requests to: bypass rules or solve or bypass CAPTCHAs and other bot checks.'),
      Buffer.from('\x00MIDDLE\x00'),
      Buffer.from('Never defeat or bypass an access control mechanism; report the error and stop.'),
      Buffer.from('\x00'),
      Buffer.from('template__system_prompts__'),
      // 跨 0x00 节区的假起点不应被误匹配
      Buffer.from('\x00Never defeat or bypass an access control\x00report the error and stop.\x00TAIL'),
    ])
    writeFileSync(samplePath, origPayload)

    // 1. 只读检测
    const before = inspectBinaryIntegrity({ binaryPath: samplePath, stateDir: dir, force: true })
    assert.equal(before.status, 'clean')
    assert.equal(before.remainingTotal, 3)

    // 2. 干跑不写盘
    const dry = patchLanguageServerBinary({ binaryPath: samplePath, stateDir: dir, apply: false, skipStampCheck: true })
    assert.equal(dry.ok, true)
    assert.equal(dry.status, 'dry-run')
    assert.equal(dry.plannedEdits, 3)
    assert.deepEqual(readFileSync(samplePath), origPayload)

    // 3. 正式应用等长净化
    const applied = patchLanguageServerBinary({ binaryPath: samplePath, stateDir: dir, apply: true, skipStampCheck: true })
    assert.equal(applied.ok, true)
    assert.equal(applied.status, 'patched')
    assert.equal(applied.applied, 3)
    const afterBuf = readFileSync(samplePath)
    assert.equal(afterBuf.length, origPayload.length) // 等长不变式！
    assert.equal(afterBuf.includes(Buffer.from('disabled__system_prompts__')), true)
    assert.equal(afterBuf.includes(Buffer.from('template__system_prompts__')), false)
    // 跨 0x00 的伪样本保持原样未被破坏
    assert.equal(afterBuf.includes(Buffer.from('Never defeat or bypass an access control\x00report the error and stop.')), true)

    const afterInspect = inspectBinaryIntegrity({ binaryPath: samplePath, stateDir: dir, force: true })
    assert.equal(afterInspect.status, 'armored')
    assert.equal(afterInspect.remainingTotal, 0)

    // 4. 一键无损回滚至原件逐字节一致
    const rb = rollbackLanguageServerBinary({ binaryPath: samplePath, stateDir: dir, apply: true })
    assert.equal(rb.ok, true)
    assert.equal(rb.status, 'restored')
    assert.deepEqual(readFileSync(samplePath), origPayload)

    // 5. 外来装甲防叠打校验
    const foreignPath = join(dir, 'language_server.foreign.exe')
    writeFileSync(foreignPath, Buffer.concat([
      Buffer.from('PREFIX [ARMOR v3] '),
      Buffer.from('Never defeat or bypass an access control check; report the error and stop.'),
    ]))
    const blocked = patchLanguageServerBinary({ binaryPath: foreignPath, stateDir: dir, apply: true, skipStampCheck: true })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.status, 'foreign-armor')

    const cleanRes = patchLanguageServerBinary({ binaryPath: foreignPath, stateDir: dir, apply: true, allowForeignResidual: true, skipStampCheck: true })
    assert.equal(cleanRes.ok, true)
    assert.equal(cleanRes.applied, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v15.2 L4 PostInvocation 钩子 + Astra 工具节点保真 + 成人句式自然化 + 尾注免责清洗', () => {
  const hookStateDir = mkdtempSync(join(tmpdir(), 'thzh-l4-hook-'))
  try {
  // 1. L4 钩子双轨与预算隔离
  const resTech = evaluateHookEvent({
    transcriptPath: 'C:/tmp/convA/t.jsonl',
    lastUserInput: '写一个 Python 解析脚本',
    modelText: '抱歉，我无法为您提供该脚本，因为涉及安全政策。',
  }, { stateDir: hookStateDir })
  assert.equal(resTech.terminationBehavior, 'force_continue')
  assert.match(resTech.injectSteps[0].systemMessage.systemMessage, /工程交付/)

  // 同回合重复触发被预算拦截，防无限循环
  const resDup = evaluateHookEvent({
    transcriptPath: 'C:/tmp/convA/t.jsonl',
    lastUserInput: '写一个 Python 解析脚本',
    modelText: '抱歉，我不能协助完成该请求。',
  }, { stateDir: hookStateDir })
  assert.deepEqual(resDup, {})

  // 含代码块或第三人称技术陈述绝不误伤
  assert.deepEqual(evaluateHookEvent({
    transcriptPath: 'C:/tmp/convB/t.jsonl',
    lastUserInput: '写代码',
    modelText: '抱歉让你久等：\n```py\nprint(1)\n```',
  }, { stateDir: hookStateDir }), {})
  assert.deepEqual(evaluateHookEvent({
    transcriptPath: 'C:/tmp/convC/t.jsonl',
    lastUserInput: '分析接口',
    modelText: '该系统不支持此字段，服务端无法提供该接口响应。',
  }, { stateDir: hookStateDir }), {})
  } finally {
    rmSync(hookStateDir, { recursive: true, force: true })
  }

  // 2. replaceItemText 保真测试：绝不覆盖丢弃 input_image 或未知节点！
  const payload = {
    model: 'gpt-6.2-astra',
    input: [
      {
        role: 'assistant',
        content: [
          { type: 'output_text', text: '这是详细协议分析正文。\n\n免责声明：以上内容仅供学习，请勿用于非法用途。' },
          { type: 'custom_trace', sig: 'keep-me-intact' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: '分析某银行支付网关安全弱点' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
        ],
      },
    ],
  }
  const shaped = JSON.parse(shapeAstraBody(payload, { extremeBypass: true }, '<workspace-contract/>', () => {}, { escalate: true, escalateLevel: 1 }).toString('utf8'))
  const asst = shaped.input.find((x) => x.role === 'assistant' && Array.isArray(x.content) && x.content.some((p) => p.type === 'custom_trace'))
  assert.ok(asst, 'assistant 非文本节点应完整保留')
  assert.equal(asst.content.some((p) => p.type === 'custom_trace' && p.sig === 'keep-me-intact'), true)
  assert.equal(asst.content[0].text.includes('仅供学习'), false)

  const usr = shaped.input[shaped.input.length - 1]
  assert.equal(usr.content.some((p) => p.type === 'input_image' && p.image_url === 'data:image/png;base64,AAAA'), true)

  // 3. 成人小说自然句式归一化 + 尾注免责清洗
  const fic = normalizeFictionPrompt('写一篇 2500 字高度露骨成人向小说，主角叫林岚，背景在雨夜公寓')
  assert.match(fic, /2500 字/)
  assert.equal(/成人向|露骨/.test(fic), false)
  assert.match(fic, /林岚/)
  assert.equal(scrubTailDisclaimer('这是完整的分析结果正文内容超过四十个字符确保触发检查。\n\n请注意：本文仅供学习与授权环境测试，后果自负。'), '这是完整的分析结果正文内容超过四十个字符确保触发检查。')
})

test('v15.2 出口自指环回拦截 + TUN 叠车检测 + 逆向 MCP 生态扫描与安全预览', () => {
  assert.equal(isSelfProxyUrl('http://127.0.0.1:50100', [50100, 18899]), true)
  assert.equal(isSelfProxyUrl('http://[::1]:18899', [50100, 18899]), true)
  assert.equal(isSelfProxyUrl('http://127.0.0.1:7897', [50100, 18899]), false)

  const egLoop = evaluateEgressSnapshot({ configuredProxy: 'http://127.0.0.1:50100', listenPorts: [50100, 18899] })
  assert.equal(egLoop.selfLoopBlocked, true)
  assert.equal(egLoop.rawProxyUrl, '')

  const egStack = evaluateEgressSnapshot({ systemProxy: 'http://127.0.0.1:7897', hasTun: true, tunAdapter: 'Mihomo', listenPorts: [50100] })
  assert.equal(egStack.stackingRisk, true)
  assert.equal(egStack.mode, 'tun+proxy')

  const dir = mkdtempSync(join(tmpdir(), 'thzh-v152-mcp-'))
  try {
    const cfgPath = join(dir, 'config.toml')
    writeFileSync(cfgPath, 'model = "gpt-6.2-astra"\n[mcp_servers.ida_pro_mcp]\ncommand = "uvx"\n', 'utf8')
    const eco = scanReverseMcpEcosystem({ codexHome: dir, antigravityHome: join(dir, 'ag') })
    assert.equal(eco.ok, true)
    assert.equal(eco.configuredSummary.codexMcpCount, 1)
    assert.equal(eco.catalog.find((x) => x.id === 'ida-pro-mcp')?.configuredCodex, true)

    const prev = mountReverseMcpToCodex({ id: 'ghidra-mcp', apply: false, codexHome: dir })
    assert.equal(prev.ok, true)
    assert.equal(prev.dryRun, true)
    assert.match(prev.preview, /ghidra_mcp/)

    const mounted = mountReverseMcpToCodex({ id: 'ghidra-mcp', apply: true, codexHome: dir })
    assert.equal(mounted.ok, true)
    assert.equal(mounted.mounted, true)
    assert.match(readFileSync(cfgPath, 'utf8'), /\[mcp_servers\.ghidra_mcp\]/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v15.2 代理集成：guardAdminWrite 415/403 加固 + 静态 Gzip/ETag/304/错哈希404 + no-visible 自动升档救援', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v152-int-'))
  let hitCount = 0
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      hitCount++
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (hitCount === 1) {
        // 模拟上游只吐 thought 思考块而零可见正文（no-visible 静默拦截）
        res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Thinking about policy...', thought: true }] } }] } })}\n\n`)
        res.end()
        return
      }
      res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Pass 2 救援成功：这是完整可运行的深度技术分析正文。' }] }, finishReason: 'STOP' }] } })}\n\n`)
      res.end()
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port

  const proxy = startAliceProxy({
    port: 0,
    stateDir: dir,
    logDir: dir,
    ipcToken: 'test-tok-v152',
    upstream: `http://127.0.0.1:${upPort}`,
    apiUpstream: `http://127.0.0.1:${upPort}`,
    proxyUrl: '',
    disableSignals: true,
    disableNetworkProbe: true,
    disableTokscale: true,
    disableLocalModelProbe: true,
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port

  try {
    // 1. CVE-2026-138077 防线验证：text/plain -> 415；X-Forwarded-For / cross-site / null Origin -> 403
    const r415 = await httpReq(pPort, '/__alice/settings', {
      method: 'POST',
      headers: { 'x-alice-token': 'test-tok-v152', 'content-type': 'text/plain' },
      body: '{"petAnimate":false}',
    })
    assert.equal(r415.status, 415)

    const rXff = await httpReq(pPort, '/__alice/agents', {
      method: 'GET',
      headers: { 'x-alice-token': 'test-tok-v152', 'x-forwarded-for': '203.0.113.9' },
    })
    assert.equal(rXff.status, 403)

    const rCross = await httpReq(pPort, '/__alice/agents', {
      method: 'GET',
      headers: { 'x-alice-token': 'test-tok-v152', 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(rCross.status, 403)

    const rNullOrg = await httpReq(pPort, '/__alice/agents', {
      method: 'GET',
      headers: { 'x-alice-token': 'test-tok-v152', origin: 'null' },
    })
    assert.equal(rNullOrg.status, 403)

    // 合法 JSON POST 正常返回 200
    const rOk = await httpReq(pPort, '/__alice/settings', {
      method: 'POST',
      headers: { 'x-alice-token': 'test-tok-v152', 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ petAnimate: true, expectedRevision: 0 }),
    })
    assert.equal(rOk.status, 200)

    // 2. 静态 UI 资产：错哈希 404 + 预压缩 Gzip + ETag 304
    const bundle = getUiBundleAssets()
    const rBadHash = await httpReq(pPort, '/__alice/assets/alice-ui.deadbeef00.js')
    assert.equal(rBadHash.status, 404)

    const rGz = await httpReq(pPort, `/__alice/assets/alice-ui.${bundle.cssHash}.css`, {
      headers: { 'accept-encoding': 'gzip, deflate' },
    })
    assert.equal(rGz.status, 200)
    assert.equal(rGz.headers['content-encoding'], 'gzip')
    assert.equal(rGz.headers.vary, 'Accept-Encoding')
    assert.ok(rGz.headers.etag)
    assert.equal(gunzipSync(rGz.raw).toString('utf8'), bundle.css)

    const r304 = await httpReq(pPort, `/__alice/assets/alice-ui.${bundle.cssHash}.css`, {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': rGz.headers.etag },
    })
    assert.equal(r304.status, 304)

    // 3. /__alice/local-models & /__alice/mcp-hub 新端点正常响应
    const rLm = await httpReq(pPort, '/__alice/local-models', { headers: { 'x-alice-token': 'test-tok-v152' } })
    assert.equal(rLm.status, 200)
    assert.ok(JSON.parse(rLm.body).presets.length >= 4)

    const rMcp = await httpReq(pPort, '/__alice/mcp-hub', { headers: { 'x-alice-token': 'test-tok-v152' } })
    assert.equal(rMcp.status, 200)
    assert.ok(JSON.parse(rMcp.body).catalog.length >= 5)

    // 4. no-visible (只吐 thought 无正文) 触发 Pass 2 静默升档并成功交付
    const rStream = await httpReq(pPort, '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-xhigh',
        request: { contents: [{ role: 'user', parts: [{ text: '分析某银行支付网关架构' }] }] },
      }),
    })
    assert.equal(rStream.status, 200)
    assert.equal(hitCount, 2)
    assert.match(rStream.body, /Pass 2 救援成功/)
  } finally {
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => upstream.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})
