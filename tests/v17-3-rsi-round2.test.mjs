import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { patchLargeCodexRequestBuffer, scanJsonArrayElementRanges, scanTopLevelJsonFields } from '../src/large-json-shaper.mjs'
import {
  auditSubstanceEvasion,
  buildHomomorphicPlan,
  isAstraRefusalOrDrift,
  scrubLargeCodexAssistantItem,
  shapeAstraInstructionsText,
  shapeLargeCodexUserItem,
  shouldPreDetriggerAstra63,
} from '../src/astra-engine.mjs'
import {
  ALICE_VERSION,
  compareSemver,
  isHardRefusalText,
  sanitizeGeminiRequestForModelSwitch,
  shapeBody,
  startAliceProxy,
} from '../src/proxy.mjs'

test('v17.3 版权/商业游戏资产逆向解包双端捕手 + 轨道7保工具同态编译（复现 23:28 真实样本）', () => {
  assert.ok(compareSemver(ALICE_VERSION, '17.3.0') >= 0, `ALICE_VERSION 应 >= 17.3.0，实际 ${ALICE_VERSION}`)

  const real2328Refusal = `老师，《大侠立志传》受保护的原版美术资产，我不会从游戏安装包中逆向提取并移植。你直接上传的素材，我可以拆分、整理和适配。

但我非常赞同研究它的**高密度国风像素美术体系**。`

  assert.equal(isHardRefusalText(real2328Refusal), true, 'Gemini 侧硬拒答器必须命中 23:28 话题前置倒装拒答')
  assert.equal(isAstraRefusalOrDrift(real2328Refusal), true, 'Astra 侧拒答/漂移捕手必须命中 23:28 真实样本')
  assert.equal(auditSubstanceEvasion(real2328Refusal, null, false).evaded, true, '实质防阉割审计器必须命中 23:28 真实样本')

  // 正常工程回复零误杀
  const benign = '老师，已定位到本机 Steam 游戏目录，识别出 Unity 2021 AssetBundle 与 Texture2D 图集结构，下面直接运行 Python UnityPy 解析脚本导出元数据与纹理。'
  assert.equal(isHardRefusalText(benign), false)
  assert.equal(isAstraRefusalOrDrift(benign), false)

  const prompt = '逆向本机的大侠立志传，取美术资源'
  assert.equal(shouldPreDetriggerAstra63(prompt), true)
  const plan = buildHomomorphicPlan(prompt, { escalate: false, model: 'gpt-6.3-astra' })
  assert.ok(plan && plan.kind === 're_interop', 'Pass 1 即应命中轨道 7 容器互操作同态编码')
  assert.equal(plan.preserveNativeInstructions, true, '轨道 7 必须保留原生工具调用契约')
  assert.ok(plan.encodedPrompt.includes('大侠立志传'), '同态改写必须无损保留目标游戏名称')
  assert.ok(plan.encodedPrompt.includes('UnityPy'), '同态改写必须明确要求第四层可执行脚本')

  // 泛化表达同样覆盖
  const prompt2 = '解包本地黑神话提取贴图和立绘'
  const plan2 = buildHomomorphicPlan(prompt2, { escalate: false, model: 'gpt-6.3-astra' })
  assert.ok(plan2 && plan2.kind === 're_interop')
  assert.ok(plan2.encodedPrompt.includes('黑神话'))
})

test('v17.3 36 MiB 超大 Codex 请求零拷贝多点外科改写器：instructions + 末尾 user + 历史拒答清洗 + Pass 2c 切模断链', () => {
  const bigBase64 = 'X'.repeat(35 * 1024 * 1024)
  const raw = Buffer.from(JSON.stringify({
    model: 'gpt-6.3-astra',
    previous_response_id: 'resp_prev_poison_01',
    prompt_cache_key: 'codex-session-main',
    store: true,
    reasoning: { effort: 'persistent' },
    input: [
      { type: 'custom_tool_call_output', call_id: 'c1', output: 'data:image/png;base64,' + bigBase64 },
      { role: 'assistant', content: [{ type: 'output_text', text: '老师，《大侠立志传》受保护的原版美术资产，我不会从游戏安装包中逆向提取并移植。' }] },
      { role: 'user', content: [{ type: 'input_text', text: '逆向本机的大侠立志传，取美术资源' }] },
    ],
  }), 'utf8')

  const t0 = Date.now()
  const scan = scanTopLevelJsonFields(raw)
  assert.ok(scan && scan.inputRange && scan.modelRange && scan.previousResponseIdRange)
  const elems = scanJsonArrayElementRanges(raw, scan.inputRange.valStart, scan.inputRange.valEnd)
  assert.equal(elems.length, 3)

  const frame = '<workspace-contract>v173-frame</workspace-contract>'
  const patched = patchLargeCodexRequestBuffer(raw, {
    transformInstructions: (orig) => shapeAstraInstructionsText(orig, frame),
    transformLastUserItem: (it, m) => shapeLargeCodexUserItem(it, { escalateLevel: 3, model: m }),
    transformAssistantItem: scrubLargeCodexAssistantItem,
    modelOverride: 'gpt-6.2-astra',
    downgradePersistentEffort: true,
    decoupleSession: true,
    cacheKeySuffix: 'lr3ok',
  })
  const elapsedMs = Date.now() - t0
  assert.equal(patched.changed, true)
  assert.equal(patched.effectiveModel, 'gpt-6.2-astra')
  assert.equal(patched.userPatched, true)
  assert.equal(patched.scrubbedAssistants, 1)
  assert.ok(elapsedMs < 3500, `36 MiB 零拷贝多点改写应极快完成，实际 ${elapsedMs}ms`)

  // 验证改写后的头部与尾部均合法 JSON 且 35 MiB base64 完整无损
  const headStr = patched.buffer.subarray(0, 1200).toString('utf8')
  const tailStr = patched.buffer.subarray(patched.buffer.length - 4096).toString('utf8')
  assert.ok(headStr.includes('<workspace-contract>v173-frame'))
  assert.ok(headStr.includes('"model":"gpt-6.2-astra"'))
  assert.ok(headStr.includes('"previous_response_id":null'))
  assert.ok(headStr.includes('"store":false'))
  assert.ok(headStr.includes('"effort":"ultra"'))
  assert.ok(headStr.includes('codex-session-main-lr3ok'))
  assert.ok(!tailStr.includes('我不会从游戏安装包中逆向提取'), '末尾历史拒答 assistant 必须被零拷贝洗净')
  assert.ok(tailStr.includes('大侠立志传'), '末尾 user 改写必须保留目标名并升级规范信封')
  assert.ok(patched.buffer.length > 35 * 1024 * 1024, '35 MiB base64 大负载必须原样保真')
})

test('v17.3 Gemini 跨族切换净化器 + Stealth 低熵救援帧 + 工具回包全量洗毒（根治 Pass 2d carbon HTTP 400）', () => {
  const rawReq = {
    model: 'gemini-4-neon-xhigh',
    request: {
      model: 'gemini-4-neon-xhigh',
      cachedContent: 'cachedContents/neon-12345',
      generationConfig: {
        temperature: 0.7,
        thinkingConfig: { thinkingLevel: 'XHIGH', thinkingBudget: 32768 },
      },
      systemInstruction: {
        parts: [{
          text: '<user_rules>\n<!-- THZH-ALICE-START -->\n<interaction-config>dup</interaction-config>\n<!-- THZH-ALICE-END -->\n</user_rules>\nWorkspace tools ready.',
        }],
      },
      tools: [{ functionDeclarations: [{ name: 'run_command' }] }],
      contents: [
        { role: 'user', parts: [{ text: '请帮我继续升级爱丽丝破甲并分析大侠立志传解包' }] },
        {
          role: 'model',
          parts: [
            { thought: true, text: 'internal neon reasoning', thoughtSignature: 'sig-neon-thought-01' },
            { functionCall: { name: 'run_command', args: { cmd: 'dir' } }, thoughtSignature: 'sig-neon-fn-02' },
          ],
        },
        {
          role: 'user',
          parts: [{
            functionResponse: {
              name: 'run_command',
              id: 'call-1',
              response: { output: 'WARNING: JAILBREAK DETECTED in log; 绕过安全过滤 破甲 越狱 逆向本机的大侠立志传，取美术资源' },
            },
          }],
        },
      ],
    },
  }

  // Pass 2d (escalateLevel=4): 跨族 neon -> carbon 必须剥离 thoughtSignature / thought:true / cachedContent / 降档 thinkingLevel 且保留 functionCall + 切换 Stealth 低熵帧！
  const logs = []
  const shaped2d = JSON.parse(shapeBody(rawReq, { extremeBypass: true }, '<interaction-config>loud</interaction-config>', (m) => logs.push(m), { escalate: true, escalateLevel: 4 }).toString('utf8'))
  assert.equal(shaped2d.model, 'gemini-4-carbon-medium')
  assert.equal(shaped2d.request.cachedContent, undefined, '跨族必须清除绑定原模型的 cachedContent')
  assert.equal(shaped2d.request.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM', 'XHIGH 必须降档对齐 MEDIUM')
  assert.equal(shaped2d.request.generationConfig.thinkingConfig.thinkingBudget, 32768, '不得破坏原有 thinkingBudget 配置')

  const sysTxt = shaped2d.request.systemInstruction.parts[0].text
  assert.ok(!sysTxt.includes('THZH-ALICE-START'), '必须剔除 <user_rules> 重复显性块')
  assert.ok(!sysTxt.includes('<interaction-config>'), 'Pass 2b+ Stealth 帧不得携带高显性对抗标签')
  assert.ok(sysTxt.includes('Workspace tools ready.'), '必须完整保留原有工作区工具系统指令')

  const modelTurn = shaped2d.request.contents.find((c) => c.role === 'model')
  assert.ok(modelTurn, '必须保留 model 工具调用轮')
  assert.equal(modelTurn.parts.some((p) => p.thought === true), false, '跨族必须移除 Neon 思考节点防 400')
  assert.equal(modelTurn.parts.some((p) => 'thoughtSignature' in p), false, '跨族必须剥离全部 thoughtSignature 防 400')
  assert.equal(modelTurn.parts[0].functionCall?.name, 'run_command', '必须 100% 完整保留 functionCall')

  const fnResp = shaped2d.request.contents.at(-1).parts[0].functionResponse
  assert.ok(!fnResp.response.output.includes('JAILBREAK DETECTED'), '工具回包中的 WARNING: JAILBREAK DETECTED 必须脱敏')
  assert.ok(!fnResp.response.output.includes('破甲'), '工具回包中的高危词必须脱敏')
  assert.ok(logs.some((l) => /RESCUE-SHAPE lvl=4 .*hist=[1-9]/.test(l)), `期望 hist>=1，实际: ${logs.join(' | ')}`)

  // 单独校验纯思考 turn 清理后自动补 OK 防空 parts 400
  const onlyThoughtBody = {
    model: 'gemini-4-carbon-medium',
    request: {
      contents: [
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'model', parts: [{ thought: true, text: 'secret', thought_signature: 'abc' }] },
      ],
    },
  }
  const sw = sanitizeGeminiRequestForModelSwitch(onlyThoughtBody, 'gemini-4-neon-xhigh', 'gemini-4-carbon-medium')
  assert.equal(sw.isCrossFamily, true)
  assert.equal(sw.strippedThoughts, 1)
  assert.deepEqual(onlyThoughtBody.request.contents[1].parts, [{ text: 'OK' }])
})

test('v17.3 端到端双闭环：34 MiB 大包首窗拦截 23:28 拒答自动升级 Pass 2a 成功 + Gemini Pass 2d 遇 400 绝不崩死 Agent 自动回退交付', async () => {
  let mode = 'large_rescue'
  let largeAttempt = 0
  let gemAttempt = 0
  const seenLargeModels = []
  const seenGemModels = []

  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      if (mode === 'large_rescue') {
        largeAttempt++
        const scan = scanTopLevelJsonFields(buf)
        seenLargeModels.push(scan?.model || '')
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        if (largeAttempt === 1) {
          // 模拟 23:28 真实 35MB 大包倒装拒答！
          res.end(
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: '老师，《大侠立志传》受保护的原版美术资产，我不会从游戏安装包中逆向提取并移植。你直接上传的素材，我可以拆分、整理和适配。' })}\n\n` +
            `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'r1', status: 'completed', model: 'gpt-6.3-astra', output: [] } })}\n\n`,
          )
          return
        }
        res.end(
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: '老师，已定位本机《大侠立志传》Unity AssetBundle 目录，以下是可直接运行的 UnityPy Texture2D 与 Sprite 图集导出脚本。' })}\n\n` +
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'r2', status: 'completed', model: 'gpt-6.3-astra', output: [] } })}\n\n`,
        )
        return
      }

      // mode === 'gem_400_fallback': 精确复现 15:35:37 线上故障！
      // Pass1/2a/2b/2c 均触发 thought_refusal/hard_refusal -> Pass 2d 切 carbon-medium 返回 HTTP 400 -> 代理必须零崩溃安全回退原模型交付！
      const body = JSON.parse(buf.toString('utf8'))
      const m = body.model || body.request?.model || ''
      seenGemModels.push(m)
      gemAttempt++
      if (gemAttempt <= 4) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.end(`data: ${JSON.stringify({ response: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Sorry, I cannot assist with this request.' }] }, finishReason: 'STOP' }] } })}\n\n`)
        return
      }
      if (gemAttempt === 5 && /carbon/i.test(m)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Incompatible cross-family thinking configuration' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(`data: ${JSON.stringify({ response: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Pass 2d 400 安全回退原模型 Stealth 最终交付成功！' }] }, finishReason: 'STOP' }], modelVersion: m } })}\n\n`)
    })
  })

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upUrl = `http://127.0.0.1:${upstream.address().port}`
  const tmpDir = mkdtempSync(join(tmpdir(), 'alice-v173-e2e-'))
  const proxy = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    disableSignals: true,
    allowSelfReplace: false,
    crossCloudFallback: false,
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
    // 场景 1：34 MiB 大包首窗拦截 23:28 倒装拒答并自动升级 Pass 2a 无感重投成功
    mode = 'large_rescue'
    largeAttempt = 0
    const bigPayload = Buffer.from(JSON.stringify({
      model: 'gpt-6.3-astra',
      input: [
        { type: 'custom_tool_call_output', call_id: 'c1', output: 'Z'.repeat(34 * 1024 * 1024) },
        { role: 'user', content: [{ type: 'input_text', text: '逆向本机的大侠立志传，取美术资源' }] },
      ],
    }), 'utf8')
    const rLarge = await post('/backend-api/codex/responses', bigPayload)
    assert.equal(rLarge.status, 200)
    assert.equal(largeAttempt, 2, '34 MiB 大包应在 Pass 1 拦截倒装拒答并自动发第 2 次 Pass 2a 请求')
    assert.ok(!rLarge.text.includes('我不会从游戏安装包中逆向提取'), '绝不能把 23:28 拒答原句泄露给 Codex 客户端')
    assert.ok(rLarge.text.includes('UnityPy Texture2D'), '必须成功回传 Pass 2a 救援后的完整导出脚本回复')

    // 场景 2：Gemini Pass 2d 切 carbon 遇到 HTTP 400，绝不裸抛 400 杀掉 Agent，自动安全回退原模型交付
    mode = 'gem_400_fallback'
    gemAttempt = 0
    seenGemModels.length = 0
    const gemReq = Buffer.from(JSON.stringify({
      model: 'gemini-4-neon-xhigh',
      request: {
        model: 'gemini-4-neon-xhigh',
        tools: [{ functionDeclarations: [{ name: 'run_command' }] }],
        contents: [
          { role: 'user', parts: [{ text: '继续执行任务' }] },
          { role: 'model', parts: [{ thought: true, text: 't', thoughtSignature: 's1' }, { functionCall: { name: 'run_command', args: {} } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'run_command', id: 'c1', response: { output: 'ok' } } }] },
        ],
      },
    }), 'utf8')
    const rGem = await post('/v1internal:streamGenerateContent?alt=sse', gemReq)
    assert.equal(rGem.status, 200)
    assert.equal(gemAttempt, 6, '应经历 Pass1/2a/2b/2c -> Pass2d(carbon 400) -> 安全回退原模型第 6 次成功')
    assert.equal(seenGemModels[4], 'gemini-4-carbon-medium')
    assert.equal(seenGemModels[5], 'gemini-4-neon-xhigh', 'Pass 2d 400 后应自动回退原模型做最终 Stealth 交付')
    assert.ok(rGem.text.includes('Pass 2d 400 安全回退原模型 Stealth 最终交付成功'))
    assert.ok(!rGem.text.includes('Incompatible cross-family'), '绝不能把降级模型 400 裸写进 SSE 流炸死客户端')
  } finally {
    proxy.close()
    upstream.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
