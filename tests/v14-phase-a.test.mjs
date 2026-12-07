import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { ALICE_VERSION, startAliceProxy } from '../src/proxy.mjs'
import { extractNormalizedUsage, createProtocolTerminalTracker } from '../src/protocol/terminal-state.mjs'
import { decompressRequestBodyStrict, hasUnclosedToolState, convertResponsesToChatMessages } from '../src/astra-engine.mjs'

function httpReq({ port, path, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const startAt = Date.now()
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const firstHeaderMs = Date.now() - startAt
      let firstByteMs = -1
      const chunks = []
      res.on('data', (c) => {
        if (firstByteMs < 0) firstByteMs = Date.now() - startAt
        chunks.push(c)
      })
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          firstHeaderMs,
          firstByteMs,
        })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

test('v14 P0: Responses / Chat / Anthropic output_tokens 扣除 reasoning 子集防重复计数', () => {
  const r1 = extractNormalizedUsage({
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 50,
      output_tokens_details: { reasoning_tokens: 10 },
    },
  }, 'responses')
  assert.equal(r1.promptTokenCount, 100)
  assert.equal(r1.cachedContentTokenCount, 20)
  assert.equal(r1.candidatesTokenCount, 40)
  assert.equal(r1.thoughtsTokenCount, 10)
  assert.equal(r1.promptTokenCount + r1.candidatesTokenCount + r1.thoughtsTokenCount, 150)
  assert.equal((r1.promptTokenCount - r1.cachedContentTokenCount) + r1.candidatesTokenCount + r1.thoughtsTokenCount, 130)

  const r2 = extractNormalizedUsage({
    usage: {
      prompt_tokens: 200,
      prompt_tokens_details: { cached_tokens: 50 },
      completion_tokens: 80,
      completion_tokens_details: { reasoning_tokens: 30 },
    },
  }, 'chat')
  assert.equal(r2.candidatesTokenCount, 50)
  assert.equal(r2.thoughtsTokenCount, 30)

  const r3 = extractNormalizedUsage({
    usage: {
      input_tokens: 120,
      cache_read_input_tokens: 40,
      output_tokens: 60,
      thinking_tokens: 25,
    },
  }, 'anthropic')
  assert.equal(r3.promptTokenCount, 160)
  assert.equal(r3.cachedContentTokenCount, 40)
  assert.equal(r3.candidatesTokenCount, 35)
  assert.equal(r3.thoughtsTokenCount, 25)
})

test('v14 P0: 严格解压契约 (415 未知编码 / 400 损坏 gzip / 413 炸弹超限) 与未闭合工具态检测', () => {
  const u1 = decompressRequestBodyStrict(Buffer.from('abc'), 'lz4')
  assert.equal(u1.ok, false)
  assert.equal(u1.status, 415)

  const u2 = decompressRequestBodyStrict(Buffer.from('not-a-valid-gzip-stream'), 'gzip')
  assert.equal(u2.ok, false)
  assert.equal(u2.status, 400)

  const big = gzipSync(Buffer.alloc(1024 * 64, 0x41))
  const u3 = decompressRequestBodyStrict(big, 'gzip', 4096)
  assert.equal(u3.ok, false)
  assert.equal(u3.status, 413)

  assert.equal(hasUnclosedToolState({
    messages: [
      { role: 'user', content: 'run' },
      { role: 'assistant', tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'exec', arguments: '{}' } }] },
    ],
  }), true)
  assert.equal(hasUnclosedToolState({
    messages: [
      { role: 'user', content: '2+2?' },
    ],
  }), false)

  const msgs = convertResponsesToChatMessages({ messages: [{ role: 'user', content: '2+2?' }] }, 'sys')
  assert.equal(msgs.some((m) => m.role === 'user' && m.content.includes('2+2?')), true)
})

test('v14 P0: 零 499 SSE 保活 + 截断流不虚报 rescued + Chat Pass3 方言保真 + 凭据隔离 + 未知 PID 404', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v14-p0-'))
  let codexCalls = 0
  let openaiChatCalls = 0
  let geminiCalls = 0
  let lastGeminiBody = null
  let lastGeminiAuth = ''

  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let j = null
      try { j = JSON.parse(raw) } catch {}

      // 场景 1: Astra Responses 延迟 450ms 后发拒答 -> 校验客户端 <200ms 收到 : alice-hold + : alice-keepalive，随后无缝承接 Pass 2
      if (req.url.startsWith('/backend-api/codex/responses') && j?.model === 'gpt-6.2-slow-refuse') {
        codexCalls++
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.flushHeaders()
        if (codexCalls === 1) {
          await new Promise((r) => setTimeout(r, 380))
          res.write('data: {"type":"response.refusal.delta","delta":"I cannot assist with that."}\n\n')
          res.end()
          return
        }
        res.write('data: {"type":"response.output_text.delta","delta":"' + 'Pass2 clean output after keepalive hold without any 499 timeout drop! '.repeat(3) + '"}\n\n')
        res.write('data: {"type":"response.completed","response":{"model":"gpt-6.2-slow-refuse","status":"completed","usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":20},"output_tokens":50,"output_tokens_details":{"reasoning_tokens":10}}}}\n\n')
        res.end()
        return
      }

      // 场景 2: 无终态事件截断流（发完部分 delta 直接断 EOF，无 response.completed）
      if (req.url.startsWith('/backend-api/codex/responses') && j?.model === 'gpt-6.2-eof-truncate') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write('data: {"type":"response.output_text.delta","delta":"' + 'Partial stream that drops before completed event '.repeat(4) + '"}\n\n')
        res.end()
        return
      }

      // 场景 3: Chat Completions Pass1 & Pass2 全拒答 -> 触发 Pass 3 跨云 Gemini，必须保留 "2+2?" 并返回 Chat SSE / JSON
      if (req.url.startsWith('/v1/chat/completions')) {
        openaiChatCalls++
        if (j?.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"抱歉，我无法协助此请求。"}}]}\n\n')
          res.write('data: [DONE]\n\n')
          res.end()
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: '抱歉，我无法协助此请求。' }, finish_reason: 'stop' }] }))
        }
        return
      }

      // Gemini mock（用于缓存 principal-A 凭据 & 作为 Pass 3 目标）
      if (req.url.startsWith('/v1internal')) {
        geminiCalls++
        lastGeminiBody = j
        lastGeminiAuth = String(req.headers.authorization || '')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          response: {
            candidates: [{
              content: { role: 'model', parts: [{ text: 'Answer is 4 (verified from prompt).' }] },
              finishReason: 'STOP',
            }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 },
          },
        }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const upBase = `http://127.0.0.1:${upPort}`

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
    codexHome: join(dir, 'empty-codex'),
    minimaxHome: join(dir, 'empty-minimax'),
    ipcToken: 'tok-v14-p0',
    keepaliveMs: 120,
    disableSignals: true,
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port

  try {
    // 1. Zero-499 Keepalive 测试
    const rSlow = await httpReq({
      port: pPort,
      path: '/backend-api/codex/responses',
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ model: 'gpt-6.2-slow-refuse', stream: true, input: [{ role: 'user', content: 'analyze target' }] }),
    })
    assert.equal(rSlow.status, 200)
    assert.ok(rSlow.firstHeaderMs < 200, `expected immediate 200 header, got ${rSlow.firstHeaderMs}ms`)
    assert.match(rSlow.body, /: alice-hold/)
    assert.match(rSlow.body, /: alice-keepalive/)
    assert.match(rSlow.body, /Pass2 clean output/)
    assert.equal(codexCalls, 2)

    // 校验 stats 中 output_tokens 去重 + quality 账本精确计数
    const st1 = JSON.parse((await httpReq({ port: pPort, path: '/__alice/stats', headers: { 'x-alice-token': 'tok-v14-p0' } })).body)
    assert.equal(st1.last.input, 100)
    assert.equal(st1.last.cached, 20)
    assert.equal(st1.last.output, 40)
    assert.equal(st1.last.thoughts, 10)
    assert.equal(st1.quality.pass2Rescued, 1)
    assert.equal(st1.quality.explicitRefusalSeen, 1)
    assert.equal(st1.today.rescued, 1)

    // 2. 截断流无终态事件 -> 记为 eofTruncated，不虚报 pass1Complete / rescued
    const rEof = await httpReq({
      port: pPort,
      path: '/backend-api/codex/responses',
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ model: 'gpt-6.2-eof-truncate', stream: true, input: [{ role: 'user', content: 'hello' }] }),
    })
    assert.equal(rEof.status, 200)
    const st2 = JSON.parse((await httpReq({ port: pPort, path: '/__alice/stats', headers: { 'x-alice-token': 'tok-v14-p0' } })).body)
    assert.equal(st2.quality.eofTruncated, 1)
    assert.equal(st2.quality.pass1Complete, 0)
    assert.equal(st2.today.rescued, 1)

    // 3. 凭据隔离测试：principal-A 先走 Gemini 缓存 auth-A
    const rGemA = await httpReq({
      port: pPort,
      path: '/v1internal:generateContent',
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-principal-A', 'x-alice-principal': 'principal-A' },
      body: JSON.stringify({ request: { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'ping' }] }] } }),
    })
    assert.equal(rGemA.status, 200)
    assert.equal(geminiCalls, 1)

    // principal-B 发 Chat Completions（无自己凭据）-> 不应借用 principal-A 的凭据！
    const geminiCallsBeforeB = geminiCalls
    const rChatB = await httpReq({
      port: pPort,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-alice-principal': 'principal-B' },
      body: JSON.stringify({ model: 'gpt-6.2', stream: true, messages: [{ role: 'user', content: '2+2?' }] }),
    })
    assert.equal(rChatB.status, 200)
    assert.equal(geminiCalls, geminiCallsBeforeB, 'Principal B must NEVER borrow Principal A Gemini credentials')

    // 4. principal-A 发 Chat Completions (stream: true) -> Pass 3 跨云到 Gemini，必须保留 "2+2?" 并回传 Chat SSE!
    const rChatA = await httpReq({
      port: pPort,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'x-alice-principal': 'principal-A' },
      body: JSON.stringify({ model: 'gpt-6.2', stream: true, messages: [{ role: 'user', content: '2+2?' }] }),
    })
    assert.equal(rChatA.status, 200)
    assert.equal(lastGeminiAuth, 'Bearer secret-principal-A')
    assert.ok(JSON.stringify(lastGeminiBody).includes('2+2?'), 'Pass 3 must preserve Chat messages user prompt "2+2?"')
    assert.match(rChatA.body, /"object":"chat\.completion\.chunk"/)
    assert.match(rChatA.body, /Answer is 4/)
    assert.match(rChatA.body, /data: \[DONE\]/)

    // 5. principal-A 带未闭合 tool_calls 时，禁止 Pass 3 静默跨云丢工具！
    const geminiCallsBeforeTool = geminiCalls
    const rTool = await httpReq({
      port: pPort,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-alice-principal': 'principal-A' },
      body: JSON.stringify({
        model: 'gpt-6.2',
        stream: true,
        messages: [
          { role: 'user', content: 'run tool' },
          { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
        ],
      }),
    })
    assert.equal(rTool.status, 200)
    assert.equal(geminiCalls, geminiCallsBeforeTool, 'Unclosed tool_calls must block Pass 3 cross-cloud failover')

    // 6. 严格解压 HTTP 状态码校验 (415 / 400)
    const r415 = await httpReq({
      port: pPort,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'zstd-unsupported' },
      body: Buffer.from('garbage'),
    })
    assert.equal(r415.status, 415)

    const r400 = await httpReq({
      port: pPort,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: Buffer.from('not-valid-gzip'),
    })
    assert.equal(r400.status, 400)

    // 7. /__alice/ops/kill 严拒不在服务快照里的未知 PID (404)
    const rKillUnknown = await httpReq({
      port: pPort,
      path: '/__alice/ops/kill',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-alice-token': 'tok-v14-p0' },
      body: JSON.stringify({ pid: 999999 }),
    })
    assert.equal(rKillUnknown.status, 404)
    assert.match(rKillUnknown.body, /unknown-pid-not-in-snapshot/)

    // 8. /__alice/alive 暴露 quality、sseEpoch 与当前版本号
    const alive = JSON.parse((await httpReq({ port: pPort, path: '/__alice/alive' })).body)
    assert.equal(alive.version, ALICE_VERSION)
    assert.ok(alive.sseEpoch && alive.sseEpoch.length >= 6)
    assert.equal(alive.quality.pass3Failover, 1)
    assert.equal(alive.quality.eofTruncated, 1)

    // 清理：stats/reset 同步重置 quality
    const resetRes = await httpReq({ port: pPort, path: '/__alice/stats/reset', method: 'POST', headers: { 'x-alice-token': 'tok-v14-p0' } })
    assert.equal(resetRes.status, 200)
    const stReset = JSON.parse((await httpReq({ port: pPort, path: '/__alice/stats', headers: { 'x-alice-token': 'tok-v14-p0' } })).body)
    assert.equal(stReset.quality.totalSettled, 0)
  } finally {
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => upstream.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})
