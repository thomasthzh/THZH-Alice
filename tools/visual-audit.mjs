/**
 * THZH：上吧爱丽丝！v14 — 真实 Chromium 交互硬断言 + WCAG AA 对比度 + 2× Retina 视觉审核
 *
 * 绝不碰运行中的 :50100 主代理！在隔离端口 0 + 临时状态目录中运行完整真实浏览器验收：
 *  1. 独立控制台 HTML 壳 <4KB + 带内容哈希外部 .css/.js 加载
 *  2. 侧边栏点击切页后，Ctrl+K 独立 Command Palette 与 Esc 100% 可用，侧边栏/顶栏状态完全同步
 *  3. 服务页搜索框中间打字 + 中文 IME composition 事件不重建 DOM 节点、光标不跳末尾
 *  4. 遥测页按稳定 requestId 锁定旧柱条，注入新请求后锁定 ID 绝不漂移
 *  5. SSE 健康期间 3.5 秒静默期定期 /__alice/alive 轮询调用次数 === 0
 *  6. 1360×820 / 960×760 / 540×720（Dark & Light）零水平溢出 + WCAG AA >= 4.5:1 对比度实测
 *  7. IDE Shadow DOM 宿主模式：shadowRoot 隔离、HUD 拆分为窗/缓、Alt+J 打开抽屉、dispose() 彻底清空
 *  8. 输出 8 张 2× Retina 截图至 state/verify-v14-shots/
 */
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startAliceProxy } from '../src/proxy.mjs'

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SHOT_DIR = join(ROOT, 'state', 'verify-v14-shots')

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH || '',
    'playwright-core',
    join(homedir(), 'node_modules', 'playwright-core', 'index.js'),
    join(ROOT, 'node_modules', 'playwright-core', 'index.js'),
  ]
  const userName = process.env.USERNAME || process.env.USER || ''
  if (process.platform === 'win32' && userName) {
    for (const drv of ['C:', 'D:', 'E:', 'Z:']) {
      candidates.push(join(`${drv}\\`, 'Users', userName, 'node_modules', 'playwright-core', 'index.js'))
    }
  }
  for (const c of candidates.filter(Boolean)) {
    try { return require(c) } catch {}
  }
  throw new Error('playwright-core not found')
}

function findChrome() {
  const cands = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  return cands.find((p) => existsSync(p)) || undefined
}

function sendPost(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      const ch = []
      res.on('data', (c) => ch.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(ch).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(typeof body === 'string' ? body : JSON.stringify(body))
  })
}

function parseRgb(str) {
  const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}
function relLum([r, g, b]) {
  const ch = [r, g, b].map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}
function contrastRatio(rgb1, rgb2) {
  const l1 = relLum(rgb1), l2 = relLum(rgb2)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

async function main() {
  mkdirSync(SHOT_DIR, { recursive: true })
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v14-visual-'))
  const wsReal = ROOT

  // 准备 4 引擎真实结构夹具（含 Collision Guard 冲突 + Attention Inbox 待决问题）
  const brainDir = join(dir, 'brain')
  const codexSessionsDir = join(dir, 'codex-sessions', '2026', '12', '07')
  const minimaxSessionsDir = join(dir, 'mm-sessions', '2026', '12', '07', '12-10-00-session_demo01')
  const dshSessionsDir = join(dir, 'dsh-sessions', '--C-Users-demo-Desktop-THZH-Alice--', 'session-33333333-3333-3333-3333-333333333333')
  const agId1 = '11111111-1111-1111-1111-111111111111'
  const agId2 = '22222222-2222-2222-2222-222222222222'
  mkdirSync(join(brainDir, agId1, '.system_generated', 'logs'), { recursive: true })
  mkdirSync(join(brainDir, agId2, '.system_generated', 'logs'), { recursive: true })
  mkdirSync(codexSessionsDir, { recursive: true })
  mkdirSync(minimaxSessionsDir, { recursive: true })
  mkdirSync(dshSessionsDir, { recursive: true })

  writeFileSync(join(brainDir, agId1, '.system_generated', 'logs', 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-16T04:10:00Z', content: `重构 \`${wsReal}\` T3 Code 三栏会话工作台` }),
    JSON.stringify({ type: 'VIEW_FILE', source: 'MODEL', status: 'DONE', created_at: '2026-12-16T04:10:15Z', tool_calls: [{ name: 'read_file' }] }),
    JSON.stringify({ type: 'EDIT_FILE', source: 'MODEL', status: 'DONE', created_at: '2026-12-16T04:10:40Z', tool_calls: [{ name: 'edit_file' }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-16T04:11:05Z', content: '已完成 **T3 Code × AliceIsWatching** 三栏会话工作台重构：\n- 左栏支持按项目分组、标题过滤与跨会话全文检索\n- 中栏支持实时对话阅读、折叠工具活动组与 `/` `@` Composer\n- 右栏可一键展开 Git Diff 审查与任务成果抽屉\n\n```js\nconst res = await transport.loadThread(taskId)\n```' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'RUNNING', tool_calls: [{ name: 'ask_question', arguments: { questions: [{ question: '是否直接启用 Archive Paper 暖纸主题并发布 v22.0.0？' }] } }] }),
  ].join('\n'))
  writeFileSync(join(brainDir, agId1, 'task.md'), '# 任务清单\n- [x] 完成四引擎反向游标阅读器\n- [x] 完成零 PowerShell Git Diff 服务\n- [/] 验证 T3 Code 三栏工作台视觉门禁\n- [ ] 构建 v22.0.0 桌面安装包\n', 'utf8')
  writeFileSync(join(brainDir, agId2, '.system_generated', 'logs', 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `审计 ${wsReal}\\src\\proxy.mjs 零 499 SSE 保活通道` }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '已完成零 499 保活测试并通过 24 项用例。' }),
  ].join('\n'))
  writeFileSync(join(codexSessionsDir, 'rollout-2026-12-07-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { cwd: wsReal, model: 'gpt-6.3-astra' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'xhigh' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T04:12:00Z', payload: { type: 'user_message', message: '压力测试 Responses 与 Chat Completions 四方言转译矩阵' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T04:12:15Z', payload: { type: 'exec_command_end', exit_code: 0 } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T04:12:30Z', payload: { type: 'agent_message', message: '已通过全部四方言流式压测，零 499 中断，KV-Cache 命中率 78%。' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command' } }),
  ].join('\n'))
  writeFileSync(join(minimaxSessionsDir, 'manifest.json'), JSON.stringify({ sessionId: 'mvs_visual_01', createdAtMs: Date.now(), updatedAtMs: Date.now() }))
  writeFileSync(join(minimaxSessionsDir, 'messages.jsonl'), [
    JSON.stringify({ message_id: '1', message: { role: 'user', content: `评审 ${wsReal} 暖纸对比度与双端排版` } }),
    JSON.stringify({ message_id: '2', message: { role: 'assistant', content: [{ type: 'text', text: '建议次级标签统一提升至 WCAG AA 5.8:1 以上。' }] } }),
  ].join('\n'))
  writeFileSync(join(dshSessionsDir, 'session.jsonl'), [
    JSON.stringify({ type: 'session', id: '3333', cwd: wsReal }),
    JSON.stringify({ type: 'user/message', data: { content: '检查 DeepSeek Harness 端口与会话同步' } }),
    JSON.stringify({ type: 'turn/end', data: {} }),
  ].join('\n'))

  // 预置 3 笔带唯一 requestId 的遥测历史与上游双轨配额
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const now = Date.now()
  const seedStats = {
    date: new Date().toLocaleDateString('sv-SE'),
    today: { input: 248000, cached: 186000, output: 14200, thoughts: 9800, requests: 18, rescued: 3 },
    total: { input: 248000, cached: 186000, output: 14200, thoughts: 9800, requests: 18, rescued: 3 },
    byModel: {
      'gpt-6.2-astra': { input: 160000, cached: 120000, output: 9200, thoughts: 6400, requests: 11 },
      'gemini-4-neon-xhigh': { input: 88000, cached: 66000, output: 5000, thoughts: 3400, requests: 7 },
    },
    dailyArchive: [],
    hourly: Array.from({ length: 24 }, (_, h) => ({ requests: h === new Date().getHours() ? 18 : (h % 5 === 0 ? 3 : 0), net: h === new Date().getHours() ? 86000 : (h % 5 === 0 ? 14000 : 0) })),
    history: [
      { requestId: 'req_seed_alpha_001', at: now - 180000, model: 'gpt-6.2-astra', servedBy: 'primary', input: 42000, cached: 31000, output: 2400, thoughts: 1200, tps: 88, streamTps: 94, ttftMs: 420, elapsedMs: 3900 },
      { requestId: 'req_seed_beta_002', at: now - 90000, model: 'gpt-6.2-astra', servedBy: 'pass2_rescued', input: 68000, cached: 52000, output: 3800, thoughts: 2100, tps: 76, streamTps: 82, ttftMs: 510, elapsedMs: 6200 },
      { requestId: 'req_seed_gamma_003', at: now - 20000, model: 'gemini-4-neon-xhigh', servedBy: 'primary', input: 138000, cached: 103000, output: 8000, thoughts: 6500, tps: 105, streamTps: 112, ttftMs: 360, elapsedMs: 8400 },
    ],
    last: { requestId: 'req_seed_gamma_003', at: now - 20000, model: 'gemini-4-neon-xhigh', servedBy: 'primary', input: 138000, cached: 103000, output: 8000, thoughts: 6500, tps: 105, streamTps: 112, ttftMs: 360, elapsedMs: 8400 },
    quality: { totalSettled: 18, pass1Complete: 14, pass2Rescued: 2, pass3Failover: 1, eofTruncated: 1, clientCancel: 0, upstreamError: 0, explicitRefusalSeen: 2, thoughtRefusalSeen: 1, driftHeuristicSeen: 0, byLane: {} },
    quota: {
      groups: [
        { displayName: 'Gemini 4 Neon Models', buckets: [{ window: '5h', remainingFraction: 0.78, resetTime: new Date(now + 2.5 * 3600000).toISOString() }, { window: 'week', remainingFraction: 0.64, resetTime: new Date(now + 4 * 86400000).toISOString() }] },
        { displayName: 'Claude and GPT Astra', buckets: [{ window: '5h', remainingFraction: 0.52, resetTime: new Date(now + 1.8 * 3600000).toISOString() }] },
      ],
    },
  }
  writeFileSync(join(stateDir, 'alice-stats.json'), JSON.stringify(seedStats))

  // 预置 Rust Tokscale 全机跨引擎缓存，保证 2x 截图秒级渲染丰富真实数据结构
  const seedTokscale = {
    ok: true,
    source: 'tokscale-rust',
    range: 'today',
    updatedAt: now,
    processingTimeMs: 42,
    totals: { input: 1420000, output: 198000, cacheRead: 11850000, cacheWrite: 64000, messages: 1628, cost: 24.86 },
    byClient: [
      { agent: 'codex', label: 'Codex · Astra', input: 680000, output: 94000, cacheRead: 6920000, reasoning: 42000, messages: 812, cost: 12.40, models: 2 },
      { agent: 'antigravity', label: 'Antigravity', input: 440000, output: 62000, cacheRead: 3420000, reasoning: 28000, messages: 520, cost: 8.64, models: 2 },
      { agent: 'dsh', label: 'DeepSeek Harness', input: 180000, output: 26000, cacheRead: 980000, reasoning: 11000, messages: 196, cost: 2.38, models: 1 },
      { agent: 'minimax', label: 'MiniMax · M4', input: 120000, output: 16000, cacheRead: 530000, reasoning: 8000, messages: 100, cost: 1.44, models: 1 },
    ],
    entries: [
      { agent: 'codex', client: 'codex', clientLabel: 'Codex · Astra', model: 'gpt-6.2-astra', provider: 'openai', input: 680000, output: 94000, cacheRead: 6920000, cacheWrite: 0, reasoning: 42000, messages: 812, cost: 12.40, msPer1K: 11200 },
      { agent: 'antigravity', client: 'antigravity-extension', clientLabel: 'Antigravity', model: 'gemini-4-neon-xhigh', provider: 'google', input: 440000, output: 62000, cacheRead: 3420000, cacheWrite: 0, reasoning: 28000, messages: 520, cost: 8.64, msPer1K: 9400 },
      { agent: 'dsh', client: 'dsh', clientLabel: 'DeepSeek Harness', model: 'deepseek-reasoner', provider: 'deepseek', input: 180000, output: 26000, cacheRead: 980000, cacheWrite: 0, reasoning: 11000, messages: 196, cost: 2.38, msPer1K: 14100 },
      { agent: 'minimax', client: 'mcode', clientLabel: 'MiniMax · M4', model: 'MiniMax-M4-Max', provider: 'minimax', input: 120000, output: 16000, cacheRead: 530000, cacheWrite: 64000, reasoning: 8000, messages: 100, cost: 1.44, msPer1K: 10300 },
    ],
  }
  writeFileSync(join(stateDir, 'tokscale-cache-today.json'), JSON.stringify(seedTokscale))

  // Mock 上游用于验证“注入新请求后 lockedRequestId 不漂移”
  const mockUpstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write('data: {"type":"response.output_text.delta","delta":"Fresh live request verified in Playwright telemetry lock test! "}\n\n')
      res.write('data: {"type":"response.completed","response":{"model":"gpt-6.2-astra","status":"completed","usage":{"input_tokens":50000,"input_tokens_details":{"cached_tokens":40000},"output_tokens":1200,"output_tokens_details":{"reasoning_tokens":200}}}}\n\n')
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
    stateDir,
    logDir: join(dir, 'logs'),
    brainDir,
    convDir: join(dir, 'conv'),
    codexSessionsDir: join(dir, 'codex-sessions'),
    minimaxSessionsDir: join(dir, 'mm-sessions'),
    dshSessionsDir: join(dir, 'dsh-sessions'),
    ipcToken: 'tok-visual-v14',
    disableSignals: true,
    disableTokscale: true,
    disableNetworkProbe: true,
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port
  const baseUrl = `http://127.0.0.1:${pPort}`

  const { chromium } = loadPlaywright()
  const browser = await chromium.launch({ executablePath: findChrome(), headless: true })

  const pageErrors = []
  const consoleErrors = []
  let aliveCallsAfterReady = 0
  let trackingAlive = false

  try {
    // 1. 独立控制台壳体大小校验 (<4KB + 外部哈希资产)
    const rawHtml = await fetch(baseUrl + '/').then((r) => r.text())
    assert.ok(rawHtml.length < 4096, `Standalone HTML shell should be <4KB, got ${rawHtml.length}B`)
    assert.match(rawHtml, /\/__alice\/assets\/alice-ui\.[a-f0-9]+\.css/)
    assert.match(rawHtml, /\/__alice\/assets\/alice-ui\.[a-f0-9]+\.js/)

    const ctx = await browser.newContext({ viewport: { width: 1360, height: 820 }, deviceScaleFactor: 2 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()) })
    page.on('request', (req) => {
      if (trackingAlive && req.url().includes('/__alice/alive')) aliveCallsAfterReady++
    })

    await page.goto(baseUrl + '/#tasks', { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.al-task-row', { timeout: 8000 })
    await page.waitForTimeout(450)

    // 断言 A: 零周期 /alive 轮询（SSE 健康连接后静默观察 3.5 秒）
    trackingAlive = true
    await page.waitForTimeout(3500)
    trackingAlive = false
    assert.equal(aliveCallsAfterReady, 0, `Expected 0 periodic /__alice/alive calls while SSE healthy, got ${aliveCallsAfterReady}`)

    // 截图 1: 独立控制台 Dark - 01 T3 Code 三栏会话工作台 + Diff/任务抽屉 + Vibe 项目看板截图
    const radarIcons = await page.locator('.al-task-row .al-agent-ico').count()
    assert.ok(radarIcons >= 4, `Expected >=4 per-agent SVG icons in Radar rows, got ${radarIcons}`)
    await page.waitForSelector('.al-t3-chat .al-t3-msg', { timeout: 6000 })
    await page.waitForSelector('.al-t3-composer .al-t3-textarea', { timeout: 6000 })
    // 展开右侧 Diff/任务成果抽屉验证三栏无溢出并截全貌
    await page.click('[data-t3-act="toggle-drawer"]')
    await page.waitForSelector('.al-t3-drawer', { timeout: 6000 })
    await page.waitForTimeout(350)
    await page.screenshot({ path: join(SHOT_DIR, '01-console-dark-radar.png') })
    await page.click('[data-t3-act="toggle-drawer"]')
    await page.waitForTimeout(150)

    await page.click('[data-act="toggle-vibe-board"]')
    await page.waitForSelector('.al-vibe-card', { timeout: 6000 })
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(SHOT_DIR, '10-console-dark-vibe-board.png') })
    await page.click('[data-act="toggle-vibe-board"]')
    await page.waitForTimeout(150)

    // 断言 B: 点击侧边栏切换页签后，Ctrl+K 独立命令面板仍能秒开、Esc 关闭，且侧边栏高亮同步！
    await page.click('.al-sidebar [data-nav="ops"]')
    await page.waitForSelector('#al-ops-search', { timeout: 6000 })
    await page.waitForTimeout(450)
    const opsTitle = await page.textContent('[data-h-title]')
    assert.equal(opsTitle.trim(), 'Vibe 端口与服务栈')
    await page.keyboard.press('Control+k')
    await page.waitForTimeout(150)
    const palOpen = await page.evaluate(() => !document.querySelector('.al-palette-mask').classList.contains('is-hidden'))
    assert.equal(palOpen, true, 'Ctrl+K must open standalone Command Palette modal even after clicking sidebar!')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(120)
    const palClosed = await page.evaluate(() => document.querySelector('.al-palette-mask').classList.contains('is-hidden'))
    assert.equal(palClosed, true)

    // 断言 C: 服务页搜索框中间打字 + 中文 IME 不重建 DOM 节点、光标不跳末尾！
    const imeCheck = await page.evaluate(() => {
      const inp = document.getElementById('al-ops-search')
      window.__alOrigInputRef = inp
      inp.focus()
      inp.value = 'node123'
      inp.setSelectionRange(4, 4)
      inp.dispatchEvent(new CompositionEvent('compositionstart', { data: '爱' }))
      inp.value = 'node爱123'
      inp.setSelectionRange(5, 5)
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      inp.dispatchEvent(new CompositionEvent('compositionend', { data: '爱' }))
      return true
    })
    assert.equal(imeCheck, true)
    await page.waitForTimeout(150)
    const inputPreserved = await page.evaluate(() => {
      const cur = document.getElementById('al-ops-search')
      return {
        sameNode: cur === window.__alOrigInputRef,
        isFocused: document.activeElement === cur,
        selStart: cur.selectionStart,
        value: cur.value,
      }
    })
    assert.equal(inputPreserved.sameNode, true, 'Ops search <input> must NEVER be destroyed & recreated on input')
    assert.equal(inputPreserved.isFocused, true, 'Ops search <input> must keep focus')
    assert.equal(inputPreserved.selStart, 5, 'Caret must stay at mid-string position 5, not jump to end!')
    // 清空搜索词后等待真实 PID 聚合服务行渲染完毕再截服务页图
    await page.fill('#al-ops-search', '')
    await page.waitForSelector('.al-ops-row', { timeout: 6000 }).catch(() => {})
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(SHOT_DIR, '02-console-dark-ops.png') })

    // 截图 9: v21 网络一体化分析 + Clash Verge/Mihomo 单 Agent 节点路由面板 (Dark)
    await page.click('.al-sidebar [data-nav="network"]')
    await page.waitForSelector('.al-net-grid', { timeout: 6000 })
    await page.waitForSelector('.al-mihomo-card', { timeout: 6000 })
    const mihomoRows = await page.locator('.al-mihomo-row').count()
    assert.ok(mihomoRows >= 4, `Expected >=4 per-Agent Mihomo router rows in Network view, got ${mihomoRows}`)
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(SHOT_DIR, '09-console-dark-network.png') })

    // 断言 D0 (v21.0 武装舱点击硬断言): 点击侧边栏「武装舱·插件」必须零报错渲染 9 插件与 12 轨 FST
    await page.click('.al-sidebar [data-nav="armory"]')
    await page.waitForSelector('.al-armory-item', { timeout: 6000 })
    await page.waitForTimeout(300)
    const armoryTitle = await page.textContent('[data-h-title]')
    assert.match(armoryTitle.trim(), /武装舱/)
    const armoryItems = await page.locator('.al-armory-item').count()
    assert.ok(armoryItems >= 9, `Expected >=9 official plugins in Armory (incl. clash-mihomo), got ${armoryItems}`)
    const morphPills = await page.locator('.al-nav > .al-morph-pill').count()
    assert.equal(morphPills, 1, 'Expected FLIP liquid morph pill mounted inside sidebar .al-nav')
    const mpTrustTxt = await page.textContent('[data-mp-trust-strip]')
    assert.match(mpTrustTxt || '', /thzh-alice-2026-ed25519-1/i, 'Armory trust strip must show pinned Ed25519 keyId')
    assert.match(mpTrustTxt || '', /ed25519/i, 'Armory trust strip must mention ed25519')
    await page.screenshot({ path: join(SHOT_DIR, '11-console-dark-armory.png') })

    // 断言 D: 遥测页按稳定 requestId 锁定旧柱条 -> 注入新请求后锁定 ID 绝不漂移！
    await page.click('.al-sidebar [data-nav="tokens"]')
    await page.waitForSelector('.al-bar-col', { timeout: 6000 })
    await page.waitForTimeout(250)
    await page.click('.al-bar-col[data-al-key="req_seed_alpha_001"]')
    await page.waitForTimeout(150)
    const lockedBefore = await page.getAttribute('[data-locked-rid]', 'data-locked-rid')
    assert.equal(lockedBefore, 'req_seed_alpha_001')

    // 向代理注入一笔新的真实流式请求触发 SSE pulse + stats 刷新
    const liveReq = await sendPost(pPort, '/backend-api/codex/responses', { model: 'gpt-6.2-astra', stream: true, input: [{ role: 'user', content: 'ping' }] }, { accept: 'text/event-stream' })
    assert.equal(liveReq.status, 200)
    await page.waitForTimeout(500)
    const lockedAfter = await page.getAttribute('[data-locked-rid]', 'data-locked-rid')
    assert.equal(lockedAfter, 'req_seed_alpha_001', 'Locked telemetry requestId MUST remain pinned when new requests arrive!')
    const tokClientCards = await page.locator('.al-tok-client-card').count()
    assert.ok(tokClientCards >= 4, `Expected >=4 Rust Tokscale client cards in Telemetry, got ${tokClientCards}`)
    await page.screenshot({ path: join(SHOT_DIR, '03-console-dark-telemetry.png') })

    // 截图 4: 引擎矩阵与控制 (Dark) + 校验“无击穿选项（常开自动击穿）”与 4-Agent 专属图标
    await page.click('.al-sidebar [data-nav="settings"]')
    await page.waitForSelector('.al-agent-card', { timeout: 6000 })
    await page.waitForTimeout(300)
    const matrixBypassToggles = await page.locator('[data-setting="extremeBypass"], [data-setting="refusalRetry"], [data-setting="crossCloudFallback"]').count()
    assert.equal(matrixBypassToggles, 0, 'v14.2 Matrix UI must NOT expose breakthrough/bypass toggle switches!')
    const matrixAgentIcons = await page.locator('.al-agent-card .al-agent-ico').count()
    assert.ok(matrixAgentIcons >= 4, `Expected >=4 per-agent SVG icons in Matrix cards, got ${matrixAgentIcons}`)
    await page.screenshot({ path: join(SHOT_DIR, '04-console-dark-matrix.png') })

    // 断言 E: WCAG AA 对比度 + 零水平溢出（Dark + Light Archive Paper）
    const checkContrastAndOverflow = async (label) => {
      const res = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth
        const surfBg = getComputedStyle(document.querySelector('.al-card') || document.querySelector('.al-agent-card')).backgroundColor
        const ink1 = getComputedStyle(document.querySelector('[data-alice-root]')).color
        const subEl = document.querySelector('.al-section-sub') || document.querySelector('.al-agent-eng') || document.querySelector('.al-h-sub')
        const ink3 = subEl ? getComputedStyle(subEl).color : ink1
        return { overflow, surfBg, ink1, ink3 }
      })
      assert.equal(res.overflow, false, `Horizontal overflow detected in ${label}`)
      const c1 = contrastRatio(parseRgb(res.ink1), parseRgb(res.surfBg))
      const c3 = contrastRatio(parseRgb(res.ink3), parseRgb(res.surfBg))
      assert.ok(c1 >= 7.0, `${label} primary ink contrast too low: ${c1.toFixed(2)}`)
      assert.ok(c3 >= 4.5, `${label} muted label contrast below WCAG AA 4.5:1: ${c3.toFixed(2)} (${res.ink3} on ${res.surfBg})`)
      return { c1: Number(c1.toFixed(2)), c3: Number(c3.toFixed(2)) }
    }

    const darkContrast = await checkContrastAndOverflow('console-dark-1360')

    // 切换暖纸 Archive Paper 浅色主题并截 2 张核心图
    await page.click('[data-theme-btn="light"]')
    await page.waitForTimeout(250)
    const lightContrast = await checkContrastAndOverflow('console-light-1360')
    await page.screenshot({ path: join(SHOT_DIR, '05-console-light-matrix.png') })
    await page.click('.al-sidebar [data-nav="tokens"]')
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(SHOT_DIR, '06-console-light-telemetry.png') })

    // 960px 窄宽自适应（侧边栏折为 64px 图标栏 + 零溢出）
    await page.setViewportSize({ width: 960, height: 760 })
    await page.click('[data-theme-btn="dark"]')
    await page.click('.al-sidebar [data-nav="tasks"]')
    await page.waitForTimeout(250)
    await checkContrastAndOverflow('console-dark-960')
    await page.screenshot({ path: join(SHOT_DIR, '07-console-dark-960-radar.png') })

    // 540px 超窄屏自适应（顶栏 Tab + 网络 Mihomo 路由零溢出）
    await page.setViewportSize({ width: 540, height: 720 })
    await page.click('.al-tabs [data-nav="network"]')
    await page.waitForSelector('.al-mihomo-card', { timeout: 6000 })
    await page.waitForTimeout(250)
    await checkContrastAndOverflow('console-dark-540-network')

    // 390×844 移动端视口 + prefers-reduced-motion 零溢出零报错验收
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.click('.al-tabs [data-nav="armory"]')
    await page.waitForSelector('[data-mp-trust-strip]', { timeout: 6000 })
    await page.waitForTimeout(200)
    await checkContrastAndOverflow('console-dark-390-reduced-motion')

    await ctx.close()

    // 断言 F: IDE 宿主 Shadow DOM + Constructable Stylesheets + Alt+J + HUD 拆分 + dispose() 清理
    const ideCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })
    const idePage = await ideCtx.newPage()
    idePage.on('pageerror', (e) => pageErrors.push('IDE:' + String(e)))
    await idePage.setContent(`<!doctype html><html><body style="margin:0;height:100vh;background:#1e1e24;color:#eee;font-family:system-ui;display:flex;flex-direction:column">
      <div style="padding:18px;border-bottom:1px solid #333">Mock IDE Workbench (Host Style Isolation Test)</div>
      <div style="margin-top:auto;padding:14px 20px;display:flex;justify-content:flex-end;border-top:1px solid #333">
        <button id="mock-send-btn" style="padding:8px 16px;margin-right:260px">Send</button>
      </div>
    </body></html>`)
    await idePage.addScriptTag({ url: baseUrl + '/__alice/client.js' })
    await idePage.waitForTimeout(600)

    const ideInfo = await idePage.evaluate(() => {
      const host = document.getElementById('thzh-alice-shadow-host')
      const sr = host?.shadowRoot
      const hud = sr?.querySelector('.al-hud')
      const ctxTxt = sr?.querySelector('[data-hud-ctx]')?.textContent || ''
      const hitTxt = sr?.querySelector('[data-hud-hit]')?.textContent || ''
      const sendRect = document.getElementById('mock-send-btn').getBoundingClientRect()
      const hudRect = hud?.getBoundingClientRect()
      const overlapSendBtn = Boolean(hudRect && !(hudRect.right < sendRect.left || hudRect.left > sendRect.right || hudRect.bottom < sendRect.top || hudRect.top > sendRect.bottom))
      return { hasShadow: Boolean(sr), ctxTxt, hitTxt, overlapSendBtn }
    })
    assert.equal(ideInfo.hasShadow, true, 'IDE overlay must mount inside Shadow DOM')
    assert.match(ideInfo.ctxTxt, /窗/, 'HUD must display split Context Window metric')
    assert.match(ideInfo.hitTxt, /缓/, 'HUD must display split Cache Hit metric')
    assert.equal(ideInfo.overlapSendBtn, false, 'HUD must not overlap IDE send button')

    // 物理键码 Alt+J 打开抽屉
    await idePage.keyboard.press('Alt+KeyJ')
    await idePage.waitForTimeout(350)
    const openedViaAltJ = await idePage.evaluate(() => {
      const sr = document.getElementById('thzh-alice-shadow-host')?.shadowRoot
      return Boolean(sr?.querySelector('.al-shell.is-open'))
    })
    assert.equal(openedViaAltJ, true, 'Alt+J must open Shadow DOM compact drawer')
    await idePage.screenshot({ path: join(SHOT_DIR, '08-ide-shadow-overlay.png') })

    // dispose() 彻底清理
    const disposedClean = await idePage.evaluate(() => {
      window.__THZH_ALICE__.dispose()
      return !document.getElementById('thzh-alice-shadow-host') && !window.__THZH_ALICE__
    })
    assert.equal(disposedClean, true, 'window.__THZH_ALICE__.dispose() must remove Shadow host cleanly')
    await ideCtx.close()

    console.log('PAGE_ERRORS:', JSON.stringify(pageErrors))
    console.log('CONSOLE_ERRORS:', JSON.stringify(consoleErrors))
    console.log('AUDIT_SUMMARY:', JSON.stringify({
      htmlBytes: rawHtml.length,
      aliveCallsDuringHealthySse: aliveCallsAfterReady,
      darkContrast,
      lightContrast,
      overlapSendBtn: ideInfo.overlapSendBtn,
      shotsDir: SHOT_DIR,
    }))
    assert.equal(pageErrors.length, 0, 'PAGE_ERRORS must be empty: ' + pageErrors.join('; '))
    assert.equal(consoleErrors.length, 0, 'CONSOLE_ERRORS must be empty: ' + consoleErrors.join('; '))
  } finally {
    await browser.close()
    await new Promise((r) => proxy.close(r))
    await new Promise((r) => mockUpstream.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error('[VISUAL-AUDIT-FAIL]', e)
  process.exit(1)
})
