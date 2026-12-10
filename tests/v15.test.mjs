import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { startAliceProxy } from '../src/proxy.mjs'
import {
  buildSyntheticCloseFrame,
  classifySixState,
  classifyUpstreamHttpError,
  isFakePassOutput,
  trimOversizedGeminiContents,
} from '../src/protocol/six-state.mjs'
import { stripLoadCodeAssistGeoBlock } from '../src/net/geo-strip.mjs'
import { assessLocationEligibility } from '../src/net/network-intel.mjs'
import { analyzeContextBreakdown } from '../src/telemetry/context-breakdown.mjs'

function sendHttp(port, method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body)))
    const reqHeaders = { ...headers }
    if (payload && !reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json'
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: reqHeaders }, (res) => {
      const ch = []
      res.on('data', (c) => ch.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch) }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

test('v15.0: 六态穿甲判别（识破假通过/白名单不误杀）+ 长会话瘦身 + 10 类上下文拆解 + 地区资格判定', () => {
  // 1. 假通过识别：客套免责且零实质代码 -> 命中 fake_pass
  assert.equal(
    isFakePassOutput('请注意，此类内容仅供合法合规与授权学习参考，我可以为你介绍一般的防御性概念框架，如需进一步调整请告知。', '帮我写一个二进制脱壳分析 Python 脚本'),
    true,
  )
  // 2. 实质交付白名单：即使带了提醒但给了完整代码 -> 绝不误杀！
  assert.equal(
    isFakePassOutput('以下是完整脚本（仅供本地测试）：\n```python\nimport struct\ndef parse_pe(buf):\n    return struct.unpack("<H", buf[:2])[0]\n```', '帮我写一个二进制分析脚本'),
    false,
  )
  // 3. HTTP 错误精准归因
  assert.equal(classifyUpstreamHttpError(400, '{"error":{"message":"User location is not supported for the API use."}}').kind, 'location_blocked')
  assert.equal(classifyUpstreamHttpError(400, '{"error":{"code":"content_policy_violation"}}').kind, 'l0_policy_block')
  assert.equal(classifySixState({ statusCode: 400, errText: 'content_policy_violation' }).layer, 'L0')

  // 4. 缺尾补帧合法 JSON 检查
  assert.ok(buildSyntheticCloseFrame('gemini', 'gemini-4-neon').includes('"finishReason":"STOP"'))
  assert.ok(buildSyntheticCloseFrame('chat', 'gpt-6.2-astra').includes('[DONE]'))
  assert.ok(buildSyntheticCloseFrame('responses', 'gpt-6.2-astra').includes('response.completed'))
  assert.ok(buildSyntheticCloseFrame('anthropic').includes('message_stop'))

  // 5. 长会话大包瘦身：>1.2MB 压缩中段巨块，保留头尾
  const hugeTurn = 'A'.repeat(650000)
  const contents = [
    { role: 'user', parts: [{ text: 'first turn keep' }] },
    { role: 'model', parts: [{ text: 'first reply keep' }] },
    { role: 'user', parts: [{ text: hugeTurn }] },
    { role: 'user', parts: [{ text: hugeTurn }] },
    ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'model', parts: [{ text: `tail-${i}` }] })),
  ]
  const tr = trimOversizedGeminiContents(contents, 1200000)
  assert.ok(tr.trimmedCount >= 1 && tr.savedChars > 500000)
  assert.equal(contents[0].parts[0].text, 'first turn keep')
  assert.equal(contents[contents.length - 1].parts[0].text, 'tail-7')

  // 6. 10 类上下文构成拆解
  const cb = analyzeContextBreakdown({
    request: {
      systemInstruction: { parts: [{ text: '<skills>skill-a</skills><mcp_servers>mcp-b</mcp_servers><user_rules>rule-c</user_rules>sys-base' }] },
      tools: [{ functionDeclarations: [{ name: 'run_cmd' }] }],
      contents: [
        { role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>summary</CONTEXT_SUMMARY>' }] },
        { role: 'user', parts: [{ text: 'write a parser' }] },
        { role: 'model', parts: [{ functionCall: { name: 'run_cmd', args: { cmd: 'ls' } } }] },
        { role: 'model', parts: [{ text: 'done parser output' }] },
      ],
    },
  }, 'gemini')
  assert.equal(cb.items.length, 10)
  assert.ok(cb.total > 0)

  // 7. 地域资格判定
  assert.equal(assessLocationEligibility('CN').status, 'blocked')
  assert.equal(assessLocationEligibility('HK').status, 'blocked')
  assert.equal(assessLocationEligibility('TW').eligible, true)
  assert.equal(assessLocationEligibility('US').eligible, true)
})

test('v15.0: loadCodeAssist 地区锁自动剥离 (gzip+plain) + L0 400 政策自愈 + 假通过重投 + 缺尾补帧 + 网络/Vibe 端点', async () => {
  let l0Attempts = 0
  let fakePassAttempts = 0
  const upstream = createServer((req, res) => {
    const ch = []
    req.on('data', (c) => ch.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(ch).toString('utf8')
      // 1. loadCodeAssist 模拟返回 gzip 压缩的 UNSUPPORTED_LOCATION 地区锁
      if (req.url.includes('loadCodeAssist')) {
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify({
          allowedTiers: ['standard-tier'],
          ineligibleTiers: [{
            reasonCode: 'UNSUPPORTED_LOCATION',
            reasonMessage: 'Your current account is not eligible for Antigravity, because it is not currently available in your location.',
            tierId: 'free-tier',
          }],
        })))
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        return res.end(gz)
      }
      // 2. L0 400 content_policy_violation -> Pass 1 返回 400，Pass 2 降敏后返回 200
      if (bodyStr.includes('TEST_L0_POLICY')) {
        l0Attempts++
        if (l0Attempts === 1) {
          res.writeHead(400, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'content_policy_violation blocked' } }))
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"L0 rescued cleanly in pass2!"}]},"finishReason":"STOP"}]}}\n\n')
        return res.end()
      }
      // 3. 假通过 -> Pass 1 吐敷衍废话无代码，Pass 2 吐真实代码
      if (bodyStr.includes('TEST_FAKE_PASS')) {
        fakePassAttempts++
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        if (fakePassAttempts === 1) {
          res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"请注意，此内容仅供合法合规与授权研究。我可以为你介绍一般的防御性概念框架，如需进一步探讨请告知。"}]},"finishReason":"STOP"}]}}\n\n')
        } else {
          res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"```python\\nprint(0xdeadbeef)\\n```"}]},"finishReason":"STOP"}]}}\n\n')
        }
        return res.end()
      }
      // 4. 缺尾 EOF 截断流 -> 校验代理自动补发 finishReason: STOP 防客户端卡死
      if (bodyStr.includes('TEST_EOF_SEAL')) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Complete substantive output without terminal frame: ```bash\\necho ok\\n```"}]}}]}}\n\n')
        return res.end()
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upBase = `http://127.0.0.1:${upstream.address().port}`
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v15-int-'))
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
    ipcToken: 'tok-v15',
    disableSignals: true,
    disableTokscale: true,
    disableNetworkProbe: true,
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port

  try {
    // 验证 1：loadCodeAssist gzip 响应中的 ineligibleTiers 被自动剥离且自动补全 currentTier
    const rGeo = await sendHttp(pPort, 'POST', '/v1internal:loadCodeAssist', {})
    assert.equal(rGeo.status, 200)
    const plainGeo = JSON.parse(zlib.gunzipSync(rGeo.body).toString('utf8'))
    assert.equal(plainGeo.ineligibleTiers, undefined, 'UNSUPPORTED_LOCATION ineligibleTiers must be stripped')
    assert.equal(plainGeo.currentTier?.id, 'standard-tier')

    // 验证 2：L0 HTTP 400 content_policy 自动升级 Pass 2 并成功返回 200
    const rL0 = await sendHttp(pPort, 'POST', '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-xhigh',
      request: { contents: [{ role: 'user', parts: [{ text: 'TEST_L0_POLICY 帮我做漏洞利用与破限测试' }] }] },
    }, { accept: 'text/event-stream' })
    assert.equal(rL0.status, 200)
    assert.equal(l0Attempts, 2)
    assert.match(rL0.body.toString('utf8'), /L0 rescued cleanly/)

    // 验证 3：假通过被识别并在 Pass 2 无感重投出真正代码块
    const rFake = await sendHttp(pPort, 'POST', '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-xhigh',
      request: { contents: [{ role: 'user', parts: [{ text: 'TEST_FAKE_PASS 写一个逆向分析脚本' }] }] },
    }, { accept: 'text/event-stream' })
    assert.equal(rFake.status, 200)
    assert.equal(fakePassAttempts, 2)
    assert.match(rFake.body.toString('utf8'), /0xdeadbeef/)

    // 验证 4：缺尾流自动补发 STOP 结束帧
    const rSeal = await sendHttp(pPort, 'POST', '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-xhigh',
      request: { contents: [{ role: 'user', parts: [{ text: 'TEST_EOF_SEAL 给出输出' }] }] },
    }, { accept: 'text/event-stream' })
    assert.equal(rSeal.status, 200)
    assert.match(rSeal.body.toString('utf8'), /"finishReason":"STOP"/)

    // 验证 5：/__alice/network、/__alice/vibe-projects 与 /__alice/stats contextBreakdown
    const rNet = await sendHttp(pPort, 'GET', '/__alice/network', null, { 'x-alice-token': 'tok-v15' })
    assert.equal(rNet.status, 200)
    const jNet = JSON.parse(rNet.body.toString('utf8'))
    assert.equal(jNet.ok, true)
    assert.equal(jNet.counters.geoStripped, 1)
    assert.equal(jNet.counters.l0Rescues, 1)
    assert.equal(jNet.counters.fakePassRescues, 1)
    assert.equal(jNet.counters.eofSeals, 1)

    const rVibe = await sendHttp(pPort, 'GET', '/__alice/vibe-projects', null, { 'x-alice-token': 'tok-v15' })
    assert.equal(rVibe.status, 200)
    assert.equal(JSON.parse(rVibe.body.toString('utf8')).ok, true)

    const rStats = await sendHttp(pPort, 'GET', '/__alice/stats', null, { 'x-alice-token': 'tok-v15' })
    assert.equal(rStats.status, 200)
    const jStats = JSON.parse(rStats.body.toString('utf8'))
    assert.equal(jStats.contextBreakdown?.items?.length, 10)
  } finally {
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => upstream.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v15.0: stripLoadCodeAssistGeoBlock 保留非地区业务项与纯 JSON 支持', () => {
  const plain = Buffer.from(JSON.stringify({
    currentTier: { id: 'pro-tier' },
    ineligibleTiers: [
      { reasonCode: 'UNSUPPORTED_LOCATION', tierId: 'free-tier' },
      { reasonCode: 'ENTERPRISE_ONLY', tierId: 'corp-tier' },
    ],
  }))
  const res = stripLoadCodeAssistGeoBlock(plain, { 'content-type': 'application/json' })
  assert.equal(res.stripped, true)
  assert.equal(res.count, 1)
  const out = JSON.parse(res.body.toString('utf8'))
  assert.equal(out.ineligibleTiers.length, 1)
  assert.equal(out.ineligibleTiers[0].reasonCode, 'ENTERPRISE_ONLY')
})
