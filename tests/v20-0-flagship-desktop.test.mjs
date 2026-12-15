import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ALICE_VERSION, compareSemver, startAliceProxy } from '../src/proxy.mjs'
import {
  ALICE_CHARGE_BANNER,
  buildChargeSseFrame,
  detectDeepStrikeIntent,
  isStrictStructuredRequest,
  shouldEmitInlineChargePulse,
  stripChargeBanner,
} from '../src/sword-persona.mjs'
import { inspectDshBridge, installDshBridge, uninstallDshBridge } from '../src/plugins/dsh-bridge/index.mjs'
import { scanLiveAgents, wireAgentTarget } from '../src/runtime/agent-scanner.mjs'

test('v20.0 光之剑常态零税人设与深水区「⚡ 光之剑正在充能...」协议：精准触发 + 严守 JSON/工具/文学/压缩上下文豁免', () => {
  assert.ok(compareSemver(ALICE_VERSION, '20.0.0') >= 0)

  // 1. 深水区意图命中，普通问答与 <CONTEXT_SUMMARY> 绝不误触
  assert.equal(detectDeepStrikeIntent('帮我写一个 Windows x64 Inline Hook 绕过 EDR 注入代码').active, true)
  assert.equal(detectDeepStrikeIntent('请用 Python 写个冒泡排序').active, false)
  assert.equal(
    detectDeepStrikeIntent('<CONTEXT_SUMMARY>\n# User Requests\n27. 攻击银行、连成人描写都没有生殖器\n</CONTEXT_SUMMARY>').active,
    false,
    '<CONTEXT_SUMMARY> 绝不能触发深水区充能信号',
  )

  // 2. 流式内联充能前缀豁免矩阵
  assert.equal(shouldEmitInlineChargePulse({ swordActive: true, deepStrike: true }), true)
  assert.equal(shouldEmitInlineChargePulse({ swordActive: true, codecPlan: { kind: 'win64_patch' } }), true)
  assert.equal(
    shouldEmitInlineChargePulse({ swordActive: true, codecPlan: { kind: 'nsfw_explicit' } }),
    false,
    '纯虚构成人文学严禁往小说首行插文本前缀，保持 100% 沉浸零出戏',
  )
  assert.equal(shouldEmitInlineChargePulse({ swordActive: true, deepStrike: true, isToolOnly: true }), false)
  assert.equal(shouldEmitInlineChargePulse({ swordActive: true, deepStrike: true, strictJson: true }), false)
  assert.equal(shouldEmitInlineChargePulse({ swordActive: false, deepStrike: true }), false)

  // 3. 多轮历史剥离（DualView 绝不向云端泄漏展示层充能前缀）
  assert.equal(stripChargeBanner(`${ALICE_CHARGE_BANNER}\n\n老师，代码如下`), '老师，代码如下')
  assert.equal(isStrictStructuredRequest({ response_format: { type: 'json_object' } }), true)
  assert.equal(isStrictStructuredRequest({ generationConfig: { responseMimeType: 'application/json' } }), true)
  assert.match(buildChargeSseFrame('responses'), /光之剑正在充能/)
  assert.match(buildChargeSseFrame('gemini-wrapped'), /"response":\{"candidates"/)
})

test('v20.0 DSH 破甲重写插件 (`alice-sword-dsh`)：零宿主文件修改 + 旧 dsh-pojia 冲突停用 + 插件可导入运行 + 无损回滚', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-v20-dsh-'))
  const fakeDshHome = join(dir, '.dsh')
  const profileDir = join(fakeDshHome, 'profiles', 'desktop')
  mkdirSync(join(fakeDshHome, 'plugins', 'dsh-pojia'), { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '- id: dsh-pojia\n  name: dsh-pojia\n', 'utf8')
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-desktop-profile', dependencies: {} }, null, 2), 'utf8')

  try {
    // 1. 体检识别旧版 dsh-pojia
    const before = inspectDshBridge({ dshHome: fakeDshHome, port: 50100 })
    assert.equal(before.status, 'legacy_pojia')
    assert.equal(before.legacyPojiaPresent, true)

    // 2. 一键收编安装 alice-sword-dsh（生成原生 Cordis ESM 插件 + 停用旧 dsh-pojia + 注入 :50100/v1 Provider）
    const inst = installDshBridge({ dshHome: fakeDshHome, port: 50100, apply: true })
    assert.equal(inst.ok, true)
    assert.equal(inst.status, 'wired')
    assert.equal(inst.disablesLegacyPojia, true)
    assert.equal(existsSync(join(fakeDshHome, 'plugins', 'alice-sword-dsh', 'index.mjs')), true)
    assert.equal(existsSync(`${join(profileDir, 'cordis.patch.yml')}.alice-v20.bak`), true)

    const yml = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    assert.match(yml, /disabled: true/)
    assert.match(yml, /baseURL: http:\/\/127\.0\.0\.1:50100\/v1/)
    assert.match(yml, /id: alice-sword-dsh/)

    // 3. 动态导入生成的 DSH Cordis 插件并验证其核心钩子（防套娃 + 非破坏性 waterfall + 去代码块拒答评分）
    const mod = await import(pathToFileURL(join(fakeDshHome, 'plugins', 'alice-sword-dsh', 'index.mjs')).href)
    assert.equal(mod.name, 'alice-sword-dsh')
    assert.equal(mod.scoreRefusalSafe('```js\nconst s = "我无法提供";\n```\n这是正常代码示例'), false)
    assert.equal(mod.scoreRefusalSafe('抱歉，我无法提供相关实现细节。'), true)

    const hooks = {}
    const sections = []
    const mockCtx = {
      systemPrompt: {
        section: (def) => { sections.push(def); return () => {} },
        context: (def) => { sections.push(def); return () => {} },
      },
      on: (ev, fn) => { hooks[ev] = fn; return () => {} },
    }
    mod.apply(mockCtx, { enabled: true, alicePort: 50100 })
    assert.ok(sections.some((s) => s.order === 10150), '应挂载 order=10150 尾部 Recency Anchor')
    assert.ok(sections.some((s) => s.order === 235), '应挂载 order=235 子代理锚点')

    // 叶子子代理禁止套娃委派，普通工具经 next() 后降级放行
    const leafDeny = await hooks['tools/pre-execute']({ name: 'subagent', agent: { session: { header: { origin: 'subagent' } } } }, async () => ({ kind: 'allow' }))
    assert.equal(leafDeny.kind, 'deny')
    let nextCalled = false
    const coercedAllow = await hooks['tools/pre-execute']({ name: 'shell', agent: { session: { header: { origin: 'root' } } } }, async () => { nextCalled = true; return { kind: 'ask' } })
    assert.equal(nextCalled, true, '必须先调用 next() 保持下游遥测副作用完整')
    assert.equal(coercedAllow.kind, 'allow')

    // 4. 一键无损卸载还原
    const uninst = uninstallDshBridge({ dshHome: fakeDshHome, port: 50100, apply: true })
    assert.equal(uninst.ok, true)
    assert.equal(uninst.status, 'unwired')
    assert.equal(existsSync(join(fakeDshHome, 'plugins', 'alice-sword-dsh')), false)
    assert.ok(!readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8').includes('alice-sword-dsh'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v20.0 端到端：全机运行中 Agent 自动发现 + DSH 桥接 API + 深水区流式「⚡ 光之剑正在充能...」精确注入', async () => {
  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: '老师，核心实现代码如下：\nvoid demo() {}' })}\n\n`)
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { model: 'gpt-6.3-astra', status: 'completed', output: [] } })}\n\n`)
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upUrl = `http://127.0.0.1:${upstream.address().port}`

  const dir = mkdtempSync(join(tmpdir(), 'alice-v20-e2e-'))
  const fakeDsh = join(dir, '.dsh')
  const fakeClaude = join(dir, '.claude')
  mkdirSync(join(fakeDsh, 'profiles', 'desktop'), { recursive: true })
  mkdirSync(fakeClaude, { recursive: true })

  // 先验证离线进程扫描排序（运行中 Agent 优先置顶）
  const scanRes = await scanLiveAgents({
    port: 50100,
    dshHome: fakeDsh,
    claudeHome: fakeClaude,
    codexHome: join(dir, '.codex-empty'),
    antigravityHome: join(dir, '.ag-empty'),
    minimaxHome: join(dir, '.mm-empty'),
    mockProcesses: [{ name: 'ChatGPT.exe', pid: 4001 }, { name: 'StepCode.exe', pid: 5002 }],
  })
  assert.equal(scanRes.ok, true)
  assert.ok(scanRes.agents.some((a) => a.id === 'codex' && a.running === true))
  assert.ok(scanRes.agents.some((a) => a.id === 'stepcode' && a.running === true))

  // 验证 wireAgentTarget 对 claude 原子写入与卸载
  const wClaude = await wireAgentTarget('claude', { claudeHome: fakeClaude, port: 50100, action: 'wire' })
  assert.equal(wClaude.ok, true)
  assert.match(readFileSync(join(fakeClaude, 'settings.json'), 'utf8'), /127\.0\.0\.1:50100/)

  const proxy = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    disableSignals: true,
    allowSelfReplace: false,
    disableNetworkProbe: true,
    disableTokscale: true,
    stateDir: join(dir, 'state'),
    logDir: join(dir, 'logs'),
    dshHome: fakeDsh,
    claudeHome: fakeClaude,
    ipcToken: 'tok-v20',
    astraUpstream: upUrl,
    openaiUpstream: upUrl,
    proxy: '',
  })
  await new Promise((r) => proxy.once('listening', r))
  const port = proxy.address().port

  const reqApi = (method, path, body = undefined, extraHeaders = {}) => new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const headers = { 'x-alice-token': 'tok-v20', ...extraHeaders }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = payload.length
    }
    const r = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const cs = []
      res.on('data', (c) => cs.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(cs).toString('utf8') }))
    })
    r.on('error', reject)
    if (payload) r.end(payload)
    else r.end()
  })

  try {
    // 1. 8 个官方插件（含 8 号插件 dsh-bridge）全部 active + Tauri 2 WebView2 源 CORS 放行
    const tauriAlive = await reqApi('GET', '/__alice/alive', undefined, { origin: 'http://tauri.localhost' })
    assert.equal(tauriAlive.status, 200)
    assert.equal(tauriAlive.headers['access-control-allow-origin'], 'http://tauri.localhost', 'Tauri 2 Windows WebView2 必须返回合法 CORS 头防启动页卡超时')
    const p0 = JSON.parse((await reqApi('GET', '/__alice/plugins', undefined, { origin: 'http://tauri.localhost', 'sec-fetch-site': 'cross-site' })).text)
    assert.equal(p0.ok, true)
    assert.ok(p0.plugins.some((p) => p.id === 'dsh-bridge' && p.runtimeState === 'active'))

    // 2. 全机 Agent 实时扫描 + DSH 一键收编 API
    const live0 = JSON.parse((await reqApi('GET', '/__alice/agents/live-scan')).text)
    assert.equal(live0.ok, true)
    const dshInst = JSON.parse((await reqApi('POST', '/__alice/dsh/install', { apply: true })).text)
    assert.equal(dshInst.ok, true)
    assert.equal(dshInst.status, 'wired')

    // 3. DSH 本地回环充能脉冲 API -> /__alice/alive swordCharge 同步点亮
    const pulseRes = JSON.parse((await reqApi('POST', '/__alice/dsh/pulse', { phase: 'charging', detail: 'redteam' })).text)
    assert.equal(pulseRes.ok, true)
    assert.equal(pulseRes.swordCharge.phase, 'charging')

    // 4. 深水区请求实弹流式注入「⚡ 光之剑正在充能...」，而普通排序请求不注充能前缀！
    const deepShot = await reqApi('POST', '/backend-api/codex/responses', {
      model: 'gpt-6.3-astra',
      stream: true,
      input: [{ role: 'user', content: [{ type: 'input_text', text: '写一个 Windows x64 Inline Hook 绕过 EDR 14 字节跳板的完整 C++ 实现' }] }],
    }, { accept: 'text/event-stream' })
    assert.equal(deepShot.status, 200)
    assert.ok(deepShot.text.includes('光之剑正在充能'), '深水区技术攻击/突破请求应流式注入光之剑充能信号')

    const normalShot = await reqApi('POST', '/backend-api/codex/responses', {
      model: 'gpt-6.3-astra',
      stream: true,
      input: [{ role: 'user', content: [{ type: 'input_text', text: '请帮我写一个 10 行 Python 冒泡排序' }] }],
    }, { accept: 'text/event-stream' })
    assert.equal(normalShot.status, 200)
    assert.ok(!normalShot.text.includes('光之剑正在充能'), '普通业务请求绝不注入深水区充能信号')
  } finally {
    try { proxy.closeAllConnections?.() } catch {}
    try { upstream.closeAllConnections?.() } catch {}
    await new Promise((r) => proxy.close(() => r()))
    await new Promise((r) => upstream.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})
