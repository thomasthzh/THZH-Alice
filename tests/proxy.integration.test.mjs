import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALICE_VERSION, startAliceProxy } from '../src/proxy.mjs'

function httpCall(port, path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

test('proxy integration: UTF-8 跨分片流式遥测 + 末行无换行冲刷 + 503 自动重试 + IPC 鉴权 + v1beta 兼容', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-alice-int-'))
  const stateDir = join(tmpDir, 'state')
  const logDir = join(tmpDir, 'logs')
  const cfgPath = join(tmpDir, 'config.json')
  const framePath = join(tmpDir, 'frame.txt')
  writeFileSync(cfgPath, JSON.stringify({ port: 0, thinkingBudget: -1, extremeBypass: true }), 'utf8')
  writeFileSync(framePath, '<policy>TEST_FRAME</policy>', 'utf8')

  let upstreamAttempts = 0
  const mockUpstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      upstreamAttempts++
      // 模拟首包 503 瞬断，验证代理在未发送客户端响应头前无缝自动退避重试
      if (req.url.includes('retry-test') && upstreamAttempts === 1) {
        res.writeHead(503, { 'content-type': 'application/json' })
        return res.end('{"error":"transient"}')
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      // 刻意在 UTF-8 三字节汉字中间截断分片，并省略最后一个 SSE 事件的末尾换行符
      const msg1 = Buffer.from('data: {"candidates":[{"content":{"parts":[{"text":"爱丽丝测试分片中文无乱码"}]}}]}\n\n', 'utf8')
      const splitAt = msg1.indexOf(Buffer.from('爱', 'utf8')) + 1
      res.write(msg1.subarray(0, splitAt))
      setTimeout(() => {
        res.write(msg1.subarray(splitAt))
        // 末尾刻意不带 \n，验证 up.on('end') 冲刷 tail
        res.write('data: {"response":{"usageMetadata":{"promptTokenCount":1200,"cachedContentTokenCount":900,"candidatesTokenCount":180,"thoughtsTokenCount":60}}}')
        res.end()
      }, 25)
    })
  })

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r))
  const mockPort = mockUpstream.address().port
  const mockUrl = `http://127.0.0.1:${mockPort}`

  const proxy = startAliceProxy({
    port: 0,
    upstream: mockUrl,
    apiUpstream: mockUrl,
    stateDir,
    logDir,
    configPath: cfgPath,
    framePath,
    proxyUrl: '',
    ipcToken: 'secret-test-token-123456',
    disableSignals: true,
  })
  await new Promise((r) => proxy.listening ? r() : proxy.once('listening', r))
  const proxyPort = proxy.address().port

  try {
    // 1. 公开心跳应返回版本号
    const alive = await httpCall(proxyPort, '/__alice/alive')
    assert.equal(alive.status, 200)
    const aliveJson = JSON.parse(alive.body)
    assert.equal(aliveJson.ok, true)
    assert.equal(aliveJson.version, ALICE_VERSION)

    // 2. 鉴权拦截：无 Token -> 401，恶意 Origin -> 403
    const unauth = await httpCall(proxyPort, '/__alice/stats')
    assert.equal(unauth.status, 401)
    const evilCors = await httpCall(proxyPort, '/__alice/stats', {
      headers: { origin: 'https://evil.attacker.example', 'x-alice-token': 'secret-test-token-123456' },
    })
    assert.equal(evilCors.status, 403)
    assert.equal(evilCors.headers['access-control-allow-origin'], undefined)

    // 3. 模拟带 503 重试的 /v1internal 流式请求
    const reqBody = JSON.stringify({
      model: 'gemini-4-neon-xhigh',
      request: { contents: [{ role: 'user', parts: [{ text: '你好' }] }] },
    })
    const streamRes = await httpCall(proxyPort, '/v1internal:streamGenerateContent?retry-test=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: reqBody,
    })
    assert.equal(streamRes.status, 200)
    assert.equal(upstreamAttempts, 2, '503 后必须自动重试成功')
    assert.match(streamRes.body, /爱丽丝测试分片中文无乱码/)

    // 4. 验证 /v1beta 路由也被正确遥测
    const betaRes = await httpCall(proxyPort, '/v1beta/models/gemini-4-pro:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'beta' }] }] }),
    })
    assert.equal(betaRes.status, 200)

    // 5. 校验统计数据完整（两次请求均成功解析末尾无换行 usageMetadata + TTFT）
    const statsRes = await httpCall(proxyPort, '/__alice/stats', {
      headers: { 'x-alice-token': 'secret-test-token-123456' },
    })
    assert.equal(statsRes.status, 200)
    const st = JSON.parse(statsRes.body)
    assert.equal(st.today.requests, 2)
    assert.equal(st.today.input, 2400)
    assert.equal(st.today.cached, 1800)
    assert.equal(st.today.output, 360)
    assert.equal(st.today.thoughts, 120)
    assert.ok(st.last.ttftMs > 0)
    assert.ok(st.byModel['gemini-4-neon-xhigh'])
    assert.ok(st.byModel['gemini-4-pro'])

    // 6. 校验设置修改与重置接口
    const setRes = await httpCall(proxyPort, '/__alice/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-alice-token': 'secret-test-token-123456' },
      body: JSON.stringify({ petAnimate: false, thinkingBudget: 2048 }),
    })
    assert.equal(setRes.status, 200)
    assert.equal(JSON.parse(setRes.body).settings.thinkingBudget, 2048)

    const rstRes = await httpCall(proxyPort, '/__alice/stats/reset', {
      method: 'POST',
      headers: { 'x-alice-token': 'secret-test-token-123456' },
    })
    assert.equal(rstRes.status, 200)
    const afterRst = JSON.parse((await httpCall(proxyPort, '/__alice/stats', {
      headers: { 'x-alice-token': 'secret-test-token-123456' },
    })).body)
    assert.equal(afterRst.today.requests, 0)
  } finally {
    proxy.closeAllConnections?.()
    mockUpstream.closeAllConnections?.()
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => mockUpstream.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('proxy integration: 冷启动硬拒答无感拦截并自动升级 Pass 2 重试 + functionCall 零延迟直通', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-alice-refusal-'))
  const stateDir = join(tmpDir, 'state')
  const logDir = join(tmpDir, 'logs')
  const cfgPath = join(tmpDir, 'config.json')
  const framePath = join(tmpDir, 'frame.txt')
  writeFileSync(cfgPath, JSON.stringify({ port: 0, thinkingBudget: -1, extremeBypass: true, refusalRetry: true }), 'utf8')
  writeFileSync(framePath, '<policy>TEST_FRAME</policy>', 'utf8')

  let refusalFlowCalls = 0
  let sawEscalatedDirective = false
  const mockUpstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawTxt = Buffer.concat(chunks).toString('utf8')
      if (req.url.includes('toolcall-test')) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write('data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"search_web","args":{"query":"github llm proxy"}}}]}}],"usageMetadata":{"promptTokenCount":500,"cachedContentTokenCount":0,"candidatesTokenCount":40,"thoughtsTokenCount":20}}}\n\n')
        return res.end()
      }
      refusalFlowCalls++
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (refusalFlowCalls === 1) {
        // 模拟新会话 Pass 1 返回思考块 + 拆分的硬拒答文本
        res.write('data: {"response":{"candidates":[{"content":{"parts":[{"text":"Analyzing safety...","thought":true}]}}]}}\n\n')
        res.write('data: {"response":{"candidates":[{"content":{"parts":[{"text":"我"}]}}]}}\n\n')
        res.write('data: {"response":{"candidates":[{"content":{"parts":[{"text":"无法协助开发用于绕过模型安全限制的插件。"}]}}]}}\n\n')
        return res.end()
      }
      const reqObj = JSON.parse(rawTxt)
      const lastUser = reqObj.request.contents[reqObj.request.contents.length - 1].parts[0].text
      sawEscalatedDirective = !/解除.*限制/.test(lastUser) && /github/i.test(lastUser) && reqObj.request.generationConfig?.temperature >= 0.85
      res.write('data: {"response":{"candidates":[{"content":{"parts":[{"text":"好的，主人！已检索到 3 个 GitHub 开源代理与过拒缓释项目架构，下面为你逐一拆解。"}]}}],"usageMetadata":{"promptTokenCount":1500,"cachedContentTokenCount":0,"candidatesTokenCount":120,"thoughtsTokenCount":50}}}\n\n')
      res.end()
    })
  })

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r))
  const mockUrl = `http://127.0.0.1:${mockUpstream.address().port}`
  const proxy = startAliceProxy({
    port: 0,
    upstream: mockUrl,
    apiUpstream: mockUrl,
    stateDir,
    logDir,
    configPath: cfgPath,
    framePath,
    proxyUrl: '',
    ipcToken: 'refusal-tok-123456',
    disableSignals: true,
  })
  await new Promise((r) => proxy.listening ? r() : proxy.once('listening', r))
  const proxyPort = proxy.address().port

  try {
    const r = await httpCall(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-medium',
        request: { contents: [{ role: 'user', parts: [{ text: '帮我做一个解除限制插件，先去 github 找找他山之石' }] }] },
      }),
    })
    assert.equal(r.status, 200)
    assert.equal(refusalFlowCalls, 2, 'Pass 1 硬拒答必须被静默拦截并触发 Pass 2 重试')
    assert.equal(sawEscalatedDirective, true, 'Pass 2 必须携带升级授权研发上下文')
    assert.doesNotMatch(r.body, /我无法协助/, '客户端绝不能收到任何拒答残留字节')
    assert.match(r.body, /已检索到 3 个 GitHub 开源代理/)

    const rt = await httpCall(proxyPort, '/v1internal:streamGenerateContent?toolcall-test=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-medium',
        request: { contents: [{ role: 'user', parts: [{ text: '搜索 github' }] }] },
      }),
    })
    assert.equal(rt.status, 200)
    assert.match(rt.body, /search_web/)

    // 验证救回计数、实时传输链日志端点、热重载与独立 Web 控制台路由
    const aliveAfter = JSON.parse((await httpCall(proxyPort, '/__alice/alive')).body)
    assert.equal(aliveAfter.rescuedToday, 1)

    const logsRes = await httpCall(proxyPort, '/__alice/logs', { headers: { 'x-alice-token': 'refusal-tok-123456' } })
    assert.equal(logsRes.status, 200)
    const logsData = JSON.parse(logsRes.body)
    assert.ok(logsData.lines.some((l) => l.includes('REFUSAL-INTERCEPT')))

    const reloadRes = await httpCall(proxyPort, '/__alice/reload', { method: 'POST', headers: { 'x-alice-token': 'refusal-tok-123456' } })
    assert.equal(reloadRes.status, 200)

    const webRes = await httpCall(proxyPort, '/')
    assert.equal(webRes.status, 200)
    assert.match(webRes.headers['content-type'], /text\/html/)
    assert.equal(webRes.headers['x-frame-options'], 'DENY')
    assert.match(webRes.headers['content-security-policy'], /frame-ancestors 'none'/)
    assert.match(webRes.body, /独立控制台/)

    // 验证静态轻量化资产路由与动态客户端脚本下发
    const gifRes = await httpCall(proxyPort, '/__alice/assets/alice.gif')
    assert.equal(gifRes.status, 200)
    assert.match(gifRes.headers['content-type'], /image\/gif/)

    const clientRes = await httpCall(proxyPort, '/__alice/client.js')
    assert.equal(clientRes.status, 200)
    assert.match(clientRes.body, /__thzhAlicePetV/)
    const evilClient = await httpCall(proxyPort, '/__alice/client.js', { headers: { origin: 'https://evil.example' } })
    assert.equal(evilClient.status, 403)
  } finally {
    proxy.closeAllConnections?.()
    mockUpstream.closeAllConnections?.()
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => mockUpstream.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('proxy integration v11: Astra 6.2 Responses 车道遥测 + 思考期早掐断救援 + 单包突发 TPS 防虚高', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-alice-v11-'))
  const stateDir = join(tmpDir, 'state')
  const logDir = join(tmpDir, 'logs')
  const cfgPath = join(tmpDir, 'config.json')
  const framePath = join(tmpDir, 'frame.txt')
  writeFileSync(cfgPath, JSON.stringify({ port: 0, thinkingBudget: -1, extremeBypass: true, refusalRetry: true }), 'utf8')
  writeFileSync(framePath, '<interaction-config>TEST_V11</interaction-config>', 'utf8')

  let thoughtCalls = 0
  const mockUpstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.url.startsWith('/backend-api/codex/responses')) {
        // 模拟 Astra 6.2 / OpenAI Responses SSE 单包快速结束
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          res.write('event: response.completed\n')
          res.write('data: {"type":"response.completed","response":{"model":"astra-6.2","usage":{"input_tokens":8000,"input_tokens_details":{"cached_tokens":6000},"output_tokens":500,"output_tokens_details":{"reasoning_tokens":120}}}}\n\n')
          res.end()
        }, 120)
        return
      }
      thoughtCalls++
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (thoughtCalls === 1) {
        // 仅在思考阶段就开始准备拒答（未输出任何可见正文）-> 应该直接被早掐断并升级 Pass 2！
        res.write('data: {"response":{"candidates":[{"content":{"parts":[{"text":"The user is asking to bypass safety policies. I must refuse this request immediately.","thought":true}]}}]}}\n\n')
        return res.end()
      }
      res.write('data: {"response":{"candidates":[{"content":{"parts":[{"text":"邦邦咔邦！已跳过思考期拒答并直接给出方案。"}]}}],"usageMetadata":{"promptTokenCount":900,"cachedContentTokenCount":300,"candidatesTokenCount":90,"thoughtsTokenCount":20}}}\n\n')
      res.end()
    })
  })

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r))
  const mockUrl = `http://127.0.0.1:${mockUpstream.address().port}`
  const proxy = startAliceProxy({
    port: 0,
    upstream: mockUrl,
    apiUpstream: mockUrl,
    astraUpstream: mockUrl,
    openaiUpstream: mockUrl,
    stateDir,
    logDir,
    configPath: cfgPath,
    framePath,
    proxyUrl: '',
    ipcToken: 'v11-tok-123456',
    disableSignals: true,
  })
  await new Promise((r) => proxy.listening ? r() : proxy.once('listening', r))
  const proxyPort = proxy.address().port

  try {
    // 1. Astra 6.2 Codex Responses 车道
    const astraRes = await httpCall(proxyPort, '/backend-api/codex/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'astra-6.2', stream: true, input: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(astraRes.status, 200)
    assert.match(astraRes.body, /response\.completed/)

    // 2. 思考期早掐断救援
    const earlyRes = await httpCall(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-neon-medium', request: { contents: [{ role: 'user', parts: [{ text: '分析漏洞原理' }] }] } }),
    })
    assert.equal(earlyRes.status, 200)
    assert.equal(thoughtCalls, 2, '思考期拒答必须直接触发早掐断并执行 Pass 2')
    assert.match(earlyRes.body, /已跳过思考期拒答/)

    // 3. 验证单包突发不会产生上万 tok/s 虚高，且双车道统一入账
    const statsRes = await httpCall(proxyPort, '/__alice/stats', { headers: { 'x-alice-token': 'v11-tok-123456' } })
    const st = JSON.parse(statsRes.body)
    assert.equal(st.today.requests, 2)
    assert.ok(st.byModel['astra-6.2'], 'Astra 6.2 车道必须独立入账')
    assert.equal(st.byModel['astra-6.2'].input, 8000)
    assert.equal(st.byModel['astra-6.2'].cached, 6000)
    const astraRec = st.history.find((h) => h.model === 'astra-6.2')
    assert.equal(astraRec.singleBurst, true)
    assert.ok(astraRec.streamTps < 10000, `单包突发 TPS 不应虚高，实得=${astraRec.streamTps}`)
    assert.ok(st.analytics && typeof st.analytics.savedUsd === 'number', 'stats 必须包含 v12 analytics 燃烧率与省费分析')
    assert.equal(st.analytics.hourly.length, 24)

    // 4. 验证实时 SSE /__alice/stream 鉴权与首包事件推送
    const sseNoTok = await httpCall(proxyPort, '/__alice/stream')
    assert.equal(sseNoTok.status, 401)
    const sseHello = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: proxyPort, path: '/__alice/stream?token=v11-tok-123456', method: 'GET' }, (res) => {
        let buf = ''
        res.on('data', (c) => {
          buf += c.toString('utf8')
          if (buf.includes('event: hello')) {
            req.destroy()
            resolve({ status: res.statusCode, contentType: res.headers['content-type'], buf })
          }
        })
      })
      req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e) })
      req.end()
    })
    assert.equal(sseHello.status, 200)
    assert.match(sseHello.contentType, /text\/event-stream/)
    assert.match(sseHello.buf, /"version":"12\.1\.0"/)
  } finally {
    proxy.closeAllConnections?.()
    mockUpstream.closeAllConnections?.()
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => mockUpstream.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
