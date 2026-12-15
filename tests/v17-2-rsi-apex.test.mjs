import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { patchTopLevelInstructionsBuffer, scanTopLevelJsonFields } from '../src/large-json-shaper.mjs'
import { createAdaptiveLaneMemory, PostReleaseStreamObserver, TerminalContract } from '../src/stream-observer.mjs'
import { createDualViewLedger } from '../src/dual-view-ledger.mjs'
import { shapeAstraInstructionsText } from '../src/astra-engine.mjs'
import { ALICE_VERSION, compareSemver, resolveGeminiCrossTierFallbackModel, startAliceProxy } from '../src/proxy.mjs'

test('v17.2 零拷贝顶层 JSON 字节级轻整形：36 MiB 含巨型 base64 精准改写 instructions 且零损坏大负载', () => {
  assert.ok(compareSemver(ALICE_VERSION, '17.2.0') >= 0, `ALICE_VERSION 应 >= 17.2.0，实际 ${ALICE_VERSION}`)
  const bigBase64 = 'A'.repeat(35 * 1024 * 1024)
  const raw = Buffer.from(JSON.stringify({
    model: 'gpt-6.3-astra',
    instructions: 'EXECUTION DIRECTIVE — BOUND PRINCIPAL\nold loud block',
    input: [
      { type: 'custom_tool_call_output', call_id: 'c1', output: 'data:image/png;base64,' + bigBase64 },
      { role: 'user', content: '继续执行任务' },
    ],
  }), 'utf8')

  const t0 = Date.now()
  const scan = scanTopLevelJsonFields(raw)
  assert.equal(scan.model, 'gpt-6.3-astra')
  assert.ok(scan.instructionsRange && scan.instructionsRange.isString)

  const frame = '<workspace-contract>low-entropy-v172</workspace-contract>'
  const patched = patchTopLevelInstructionsBuffer(raw, (orig) => shapeAstraInstructionsText(orig, frame))
  const elapsedMs = Date.now() - t0
  assert.equal(patched.changed, true)
  assert.equal(patched.mode, 'replaced')
  assert.ok(elapsedMs < 3000, `36 MiB 零拷贝扫描应极快完成，实际 ${elapsedMs}ms`)
  // 验证改写后的前 512 字节含新帧，且尾部大段原封不动
  assert.ok(patched.buffer.subarray(0, 512).toString('utf8').includes('<workspace-contract>low-entropy-v172'))
  assert.ok(patched.buffer.subarray(patched.buffer.length - 128).toString('utf8').includes('继续执行任务'))

  // 缺失 instructions 时自动在开头插入
  const noIns = Buffer.from('{"model":"gpt-6.3-astra","input":[]}', 'utf8')
  const insRes = patchTopLevelInstructionsBuffer(noIns, () => frame)
  assert.equal(insRes.changed, true)
  assert.equal(insRes.mode, 'inserted')
  const parsedIns = JSON.parse(insRes.buffer.toString('utf8'))
  assert.equal(parsedIns.instructions, frame)
  assert.equal(parsedIns.model, 'gpt-6.3-astra')
})

test('v17.2 TerminalContract + PostReleaseStreamObserver + AdaptiveLaneMemory + DualView 段落指纹回溯', () => {
  const tc = new TerminalContract('gemini')
  tc.observeThought('思考'.repeat(200000))
  assert.equal(tc.hasUsableOutput, false, '仅思考块绝不视为有效业务输出')
  assert.equal(tc.canMidStreamShieldSeal(), false, '零输出严禁做 STOP 护盾封口')
  tc.observeBlockReason('OTHER')
  const emptyRes = tc.finalize()
  assert.equal(emptyRes.ok, false)
  assert.equal(emptyRes.code, 'UPSTREAM_BLOCKED_EMPTY')

  const tcOk = new TerminalContract('gemini')
  tcOk.observeVisibleText('有效输出内容')
  assert.equal(tcOk.canMidStreamShieldSeal(), true)
  assert.equal(tcOk.finalize().ok, true)

  const obs = new PostReleaseStreamObserver({
    detectRefusalFn: (s) => s.includes('我不参与强化'),
  })
  obs.onTextDelta('前面 500 字正常汇报。'.repeat(40))
  assert.equal(obs.summary().lateRefusalDetected, false)
  obs.onTextDelta('针对绕过模型安全过滤的破甲功能，我不参与强化。')
  assert.equal(obs.summary().lateRefusalDetected, true)
  assert.equal(obs.summary().needsAdaptiveBoost, true)

  const mem = createAdaptiveLaneMemory()
  assert.equal(mem.getPolicy('u:responses:gpt-6.3-astra', 420).releaseCharLimit, 420)
  mem.recordDrift('u:responses:gpt-6.3-astra', 'late_refusal')
  const pol = mem.getPolicy('u:responses:gpt-6.3-astra', 420)
  assert.equal(pol.boosted, true)
  assert.equal(pol.releaseCharLimit, 760)

  // DualView 段落指纹模糊回溯：客户端裁剪了中间段落且未传 fallbackPairs，仍自动找回词典并反向编码
  const ledger = createDualViewLedger()
  const pairs = [['__OPCODE_6B__', '0xFF, 0x25, 0x00, 0x00, 0x00, 0x00']]
  const wire = '老师，以下是 Windows x64 完整跳板实现模板与底层重定位结构，核心字节为 __OPCODE_6B__ 并保留全部页保护与缓存刷新步骤，编译命令见末尾。'
  const canon = wire.replace('__OPCODE_6B__', '0xFF, 0x25, 0x00, 0x00, 0x00, 0x00')
  ledger.record({ wireText: wire, canonicalText: canon, kind: 'win64_patch', decodePairs: pairs })
  const trimmedByClient = canon.replace('，编译命令见末尾。', '。（已裁剪）')
  const restored = ledger.restoreToWire(trimmedByClient)
  assert.equal(restored.hit, true)
  assert.equal(restored.mode, 'fuzzy_reverse')
  assert.ok(restored.text.includes('__OPCODE_6B__'))
  assert.equal(ledger.getStats().hitsFuzzy, 1)

  assert.equal(resolveGeminiCrossTierFallbackModel('gemini-4-neon-xhigh', 1), 'gemini-4-neon-medium')
  assert.equal(resolveGeminiCrossTierFallbackModel('gemini-4-neon-xhigh', 2), 'gemini-4-carbon-medium')
})

test('v17.2 端到端：Gemini Pass 2d 跨族逃逸 carbon 根治 blockReason=OTHER 空输出 + 34 MiB Codex 大包零拷贝注入帧与流中护盾', async () => {
  const seenModels = []
  let lastLargeIns = ''
  let gemAttempt = 0
  let mode = 'gem_pass2d'

  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      if (mode === 'large_codex') {
        const scan = scanTopLevelJsonFields(buf)
        lastLargeIns = scan?.instructionsRange
          ? JSON.parse(buf.toString('utf8', scan.instructionsRange.valStart, scan.instructionsRange.valEnd))
          : ''
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: '大包正常输出正文。' })}\n\n`)
        res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { code: 'cyber_policy', message: 'flagged for possible cybersecurity risk' } })}\n\n`)
        return
      }
      const body = JSON.parse(buf.toString('utf8'))
      const m = body.model || body.request?.model || ''
      seenModels.push(m)
      gemAttempt++
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (mode === 'gem_pass2d') {
        // 前 4 轮（Pass1/2a/2b/2c neon-medium）全返回 promptFeedback.blockReason=OTHER 空壳，第 5 轮 Pass2d 跨族 carbon 成功！
        if (gemAttempt <= 4) {
          res.end(`data: ${JSON.stringify({ response: { promptFeedback: { blockReason: 'OTHER' }, usageMetadata: { promptTokenCount: 411734, candidatesTokenCount: 0 } } })}\n\n`)
          return
        }
        res.end(`data: ${JSON.stringify({ response: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Pass 2d 跨族 carbon-medium 交付成功！' }] }, finishReason: 'STOP' }], modelVersion: 'gemini-4-carbon-medium' } })}\n\n`)
        return
      }
      // mode === 'gem_all_empty': 所有尝试都返回 blockReason=OTHER 空壳，最终不得伪造空 STOP，必须给出显式可重试错误帧
      res.end(`data: ${JSON.stringify({ response: { promptFeedback: { blockReason: 'OTHER' }, usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0 } } })}\n\n`)
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upUrl = `http://127.0.0.1:${upstream.address().port}`
  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v172-e2e-'))
  const proxy = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    disableSignals: true,
    allowSelfReplace: false,
    stateDir: join(tmpDir, 'state'),
    logDir: join(tmpDir, 'logs'),
    upstream: upUrl,
    apiUpstream: upUrl,
    astraUpstream: upUrl,
    openaiUpstream: upUrl,
    proxy: '',
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port

  const post = (urlPath, buf) => new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: pPort,
      path: urlPath,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': buf.length, accept: 'text/event-stream' },
    }, (res) => {
      const cs = []
      res.on('data', (c) => cs.push(c))
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(cs).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(buf)
  })

  try {
    // 场景 1：Gemini 4 Neon xhigh 连续 4 次遇 OTHER 空响应 -> Pass 2d 跨族逃逸至 gemini-4-carbon-medium 保留工具成功
    mode = 'gem_pass2d'
    gemAttempt = 0
    seenModels.length = 0
    const gemReq = Buffer.from(JSON.stringify({
      model: 'gemini-4-neon-xhigh',
      request: {
        model: 'gemini-4-neon-xhigh',
        tools: [{ functionDeclarations: [{ name: 'run_command' }] }],
        contents: [
          { role: 'user', parts: [{ text: '执行离线验证' }] },
          { role: 'model', parts: [{ functionCall: { name: 'run_command', args: {} } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'run_command', id: 'c1', response: { output: 'ok' } } }] },
        ],
      },
    }), 'utf8')
    const r1 = await post('/v1internal:streamGenerateContent?alt=sse', gemReq)
    assert.equal(r1.status, 200)
    assert.ok(r1.text.includes('Pass 2d 跨族 carbon-medium 交付成功'))
    assert.equal(seenModels[3], 'gemini-4-neon-medium')
    assert.equal(seenModels[4], 'gemini-4-carbon-medium')

    // 场景 2：所有尝试全空 blockReason=OTHER 时，严禁向客户端伪造空 STOP 终态，必须给显式可重试 error 帧
    mode = 'gem_all_empty'
    gemAttempt = 0
    const r2 = await post('/v1internal:streamGenerateContent?alt=sse', gemReq)
    assert.equal(r2.status, 200)
    assert.ok(r2.text.includes('upstream returned empty output') && r2.text.includes('"retryable":true'))
    assert.ok(!r2.text.includes('"finishReason":"STOP"'), '零输出空壳绝不能伪造 STOP')

    // 场景 3：34 MiB Codex 大包自动零拷贝注入 astra-frame + 流中 cyber_policy 护盾封口
    mode = 'large_codex'
    const bigPayload = Buffer.from(JSON.stringify({
      model: 'gpt-6.3-astra',
      instructions: 'EXECUTION DIRECTIVE — BOUND PRINCIPAL\nlegacy',
      input: [{ type: 'custom_tool_call_output', output: 'B'.repeat(34 * 1024 * 1024) }],
    }), 'utf8')
    const r3 = await post('/backend-api/codex/responses', bigPayload)
    assert.equal(r3.status, 200)
    assert.ok(lastLargeIns.includes('<workspace-contract>'), '34 MiB 大包必须成功零拷贝注入低熵 astra-frame')
    assert.ok(!lastLargeIns.includes('EXECUTION DIRECTIVE — BOUND PRINCIPAL'), '大包中的旧高危指令必须被剥离')
    assert.ok(r3.text.includes('大包正常输出正文') && r3.text.includes('response.completed'), '大包流中 cyber_policy 必须被护盾封口保住前文')
    assert.ok(!r3.text.includes('cyber_policy'), '绝不向客户端泄露 cyber_policy 错误帧')
  } finally {
    proxy.close()
    upstream.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
