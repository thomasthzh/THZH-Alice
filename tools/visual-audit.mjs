import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { buildPetRendererScript } from '../src/pet-inject.mjs'
import { ALICE_VERSION, computeTelemetryAnalytics } from '../src/proxy.mjs'
import { buildStandaloneConsoleHtml } from '../src/standalone-html.mjs'

const require = createRequire(import.meta.url)
// 复用本机已安装的 playwright-core，零额外依赖
const { chromium } = require('Z:\\Users\\thoma\\node_modules\\playwright-core\\index.js')

function findChromiumExe() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1228', 'chrome-win64', 'chrome.exe'),
  ]
  return candidates.find((p) => p && existsSync(p))
}

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const OUT_DIR = join(ROOT, 'state', 'visual-audit')
mkdirSync(OUT_DIR, { recursive: true })

const MOCK_TOKEN = 'visual-audit-token-123456'
const NOW = Date.now()

const MOCK_TASKS = {
  summary: {
    running: 2, asking: 1, done: 1, total: 4,
    subagents: 2, subagentsRunning: 1,
    focused: 4, archived: 12,
    engines: { antigravity: 2, codex: 2 },
  },
  workspaces: [
    { key: 'genmap', name: 'GenMap', path: 'Z:\\Users\\thoma\\Desktop\\GenMap', color: '#38bdf8', count: 2 },
    { key: 'thzh-alice', name: 'THZH-Alice', path: 'C:\\Users\\thoma\\Desktop\\1234\\THZH-Alice', color: '#a78bfa', count: 2 },
  ],
  tasks: [
    {
      id: '19dfdde1-0000-0000-0000-000000000001',
      title: 'THZH：上吧爱丽丝！v13 五层破甲与 Magpie 多 Agent 控制面落地',
      workspace: 'THZH-Alice', workspacePath: 'C:\\Users\\thoma\\Desktop\\1234\\THZH-Alice', workspaceKey: 'thzh-alice',
      branch: 'main', gitDirty: 6, color: '#a78bfa',
      engine: 'antigravity', engineLabel: 'Antigravity',
      mtime: NOW - 15000, turns: 48, state: 'running', isRecentDone: false, stateNote: '编辑代码',
      lastTool: '编辑代码', recentTools: ['编辑代码', '终端执行'], isSubagent: false, pinned: true,
    },
    {
      id: 'codex:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      title: 'GPT Astra 6.2 Responses 流式三通道早掐断与 Pass 3 跨云协议转译验证',
      workspace: 'THZH-Alice', workspacePath: 'C:\\Users\\thoma\\Desktop\\1234\\THZH-Alice', workspaceKey: 'thzh-alice',
      branch: 'main', gitDirty: 6, color: '#a78bfa',
      engine: 'codex', engineLabel: 'Codex · Astra',
      mtime: NOW - 35000, turns: 19, state: 'running', isRecentDone: false, stateNote: '终端执行',
      lastTool: '终端执行', recentTools: ['终端执行'], isSubagent: false, pinned: false,
    },
    {
      id: '68708e37-0000-0000-0000-000000000002',
      title: 'GenMap 地图渲染管线与自定义瓦片缓存策略确认',
      workspace: 'GenMap', workspacePath: 'Z:\\Users\\thoma\\Desktop\\GenMap', workspaceKey: 'genmap',
      branch: 'feat/tile-cache', gitDirty: 3, color: '#38bdf8',
      engine: 'antigravity', engineLabel: 'Antigravity',
      mtime: NOW - 120000, turns: 26, state: 'asking', isRecentDone: false, stateNote: '等待你的选择',
      lastTool: '等待决策', recentTools: ['等待决策'], isSubagent: false, pinned: false,
    },
    {
      id: 'codex:bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      title: 'Codex 离线协议还原与二进制特征比对脚本生成',
      workspace: 'GenMap', workspacePath: 'Z:\\Users\\thoma\\Desktop\\GenMap', workspaceKey: 'genmap',
      branch: 'feat/tile-cache', gitDirty: 3, color: '#38bdf8',
      engine: 'codex', engineLabel: 'Codex · Astra',
      mtime: NOW - 900000, turns: 14, state: 'done', isRecentDone: true, stateNote: '',
      lastTool: '编辑代码', recentTools: ['编辑代码'], isSubagent: false, pinned: false,
    },
  ],
}

const MOCK_OPS = {
  ok: true,
  internalHidden: 9,
  services: [
    { port: 50100, addr: '127.0.0.1', exposed: false, pid: 18204, name: 'node', stack: 'Alice Core', stackId: 'alice', stackColor: '#bfafff', category: 'agent', roleNote: '统一代理内核与指挥舱', httpOpenable: true, project: 'THZH-Alice', mem: 42, cpu: 14.2, cmdPreview: 'node C:\\Users\\thoma\\Desktop\\1234\\THZH-Alice\\src\\proxy.mjs', self: true },
    { port: 18899, addr: '127.0.0.1', exposed: false, pid: 18204, name: 'node', stack: 'Astra 6.2', stackId: 'astra', stackColor: '#38bdf8', category: 'agent', roleNote: 'Codex Responses 改写通道', httpOpenable: false, project: 'THZH-Alice', mem: 42, cpu: 14.2, cmdPreview: 'THZH-Alice v13 unified compat listener :18899', self: false },
    { port: 19387, addr: '127.0.0.1', exposed: false, pid: 24910, name: 'DeepSeek Harness', stack: 'DSH', stackId: 'dsh', stackColor: '#38bdf8', category: 'agent', roleNote: 'DeepSeek Harness 桌面宿主', httpOpenable: false, project: '', mem: 118, cpu: 12.8, cmdPreview: 'dsh-desktop-host.exe --profile desktop', self: false },
    { port: 7897, addr: '127.0.0.1', exposed: false, pid: 8820, name: 'mihomo', stack: 'Proxy', stackId: 'proxy', stackColor: '#f2c574', category: 'agent', roleNote: '上游网络加速隧道', httpOpenable: false, project: '', mem: 36, cpu: 19.1, cmdPreview: 'mihomo.exe -d clash-verge', self: false },
    { port: 5173, addr: '0.0.0.0', exposed: true, pid: 9932, name: 'node', stack: 'Vite', stackId: 'vite', stackColor: '#a78bfa', category: 'dev', roleNote: '前端热更新预览服务', httpOpenable: true, project: 'GenMap', mem: 214, cpu: 48.6, cmdPreview: 'node ./node_modules/vite/bin/vite.js --host 0.0.0.0 --port 5173', self: false },
    { port: 8000, addr: '127.0.0.1', exposed: false, pid: 31108, name: 'python', stack: 'Python Web', stackId: 'pyweb', stackColor: '#facc15', category: 'dev', roleNote: 'Python Web API 服务', httpOpenable: true, project: 'AI拓客项目', mem: 138, cpu: 22.1, cmdPreview: 'uvicorn app.main:app --reload --port 8000', self: false },
  ],
}

const MOCK_AGENTS = {
  ok: true,
  port: 50100,
  compatPort: 18899,
  tailscaleHost: 'zhou12600kf.tailb8f499.ts.net',
  remoteTailscale: false,
  agents: [
    { id: 'antigravity', name: 'Antigravity', engine: 'Gemini 4 Neon', installed: true, online: true, route: 'native', thinkingBudget: -1, extremeBypass: true, refusalRetry: true, crossCloudFallback: true, warning: '' },
    { id: 'codex', name: 'Codex · Astra', engine: 'gpt-6.2-astra', installed: true, online: true, oauthOk: true, reasoningEffort: 'ultra', provider: 'astra-local', gatewayMode: 'alice-unified', hasLoudInstructions: true, mcpCount: 3, warning: '仍挂载 11.7KB 旧版高危指令文件，建议一键切换低熵内核帧' },
    { id: 'dsh', name: 'DeepSeek Harness', engine: 'DSH Desktop', installed: true, online: true, port: 19387, pid: 24910, warning: '' },
    { id: 'local-llm', name: 'Local LLM 兜底槽', engine: 'qwen2.5:14b', installed: false, online: false, baseUrl: '', warning: '' },
  ],
}

const RAW_MOCK_STATS = {
  date: '2026-12-07',
  today: { input: 148177199, cached: 132197629, output: 873945, thoughts: 314976, requests: 575, rescued: 4 },
  byModel: {
    'gemini-4-neon-xhigh': { input: 91642590, cached: 81579983, output: 575219, thoughts: 195735, requests: 329 },
    'gpt-6.2-astra': { input: 32347707, cached: 28438860, output: 137350, thoughts: 73556, requests: 132 },
    'gemini-4-neon-medium': { input: 24186902, cached: 22178786, output: 161376, thoughts: 45685, requests: 114 },
  },
  hourly: Array.from({ length: 24 }, (_, h) => {
    const activeHours = { 9: [18, 420000], 10: [35, 980000], 11: [42, 1260000], 13: [26, 610000], 14: [54, 1890000], 15: [62, 2340000], 16: [48, 1620000], 20: [39, 1140000], 21: [71, 2950000], 22: [88, 3420000], 23: [44, 1580000] }
    const hit = activeHours[h]
    return { hour: h, requests: hit ? hit[0] : 0, net: hit ? hit[1] : 0 }
  }),
  quota: {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.94, resetTime: new Date(NOW + (4 * 60 + 35) * 60000).toISOString() },
          { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.88, resetTime: new Date(NOW + (6 * 24 + 7) * 3600000).toISOString() },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.11, resetTime: new Date(NOW + 50 * 60000).toISOString() },
          { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.55, resetTime: new Date(NOW + (4 * 60 + 53) * 60000).toISOString() },
        ],
      },
    ],
  },
  dailyArchive: [
    { date: '2026-12-05', today: { input: 68400000, cached: 64900000, output: 386000, thoughts: 144000, requests: 262 } },
    { date: '2026-12-06', today: { input: 99100000, cached: 92400000, output: 518000, thoughts: 261000, requests: 391 } },
  ],
  history: Array.from({ length: 16 }, (_, i) => ({
    at: NOW - (16 - i) * 180000,
    model: i % 3 === 0 ? 'gpt-6.2-astra' : 'gemini-4-neon-xhigh',
    input: 240000 + i * 24000,
    cached: 224000 + i * 22800,
    output: 900 + (i % 5) * 650,
    thoughts: 600 + (i % 4) * 520,
    tps: 62 + (i % 6) * 14,
    streamTps: 76 + (i % 6) * 16,
    ttftMs: 920 + (i % 5) * 280,
    elapsedMs: 4200 + (i % 4) * 1100,
    singleBurst: i === 10,
  })),
  last: {
    at: NOW,
    model: 'gpt-6.2-astra',
    input: 412800,
    cached: 388200,
    output: 1460,
    thoughts: 780,
    tps: 124,
    streamTps: 142,
    ttftMs: 980,
    elapsedMs: 4800,
    singleBurst: false,
  },
}
const MOCK_ANALYTICS = computeTelemetryAnalytics(RAW_MOCK_STATS, NOW)
const MOCK_STATS = { ...RAW_MOCK_STATS, analytics: MOCK_ANALYTICS }

const MOCK_SETTINGS = {
  showChatTokenBar: true,
  showBubbleToken: true,
  petAnimate: false,
  extremeBypass: true,
  refusalRetry: true,
  crossCloudFallback: true,
  stripOfficialSystem: true,
  remoteTailscale: false,
  thinkingBudget: -1,
  neonRoute: 'native',
}

const MOCK_LOGS = [
  '2026-12-07T01:46:19.695Z ASTRA-STRIP-LOUD-DIRECTIVE',
  '2026-12-07T01:46:19.696Z ASTRA-SHAPE responses model=gpt-6.2-astra ins=1340B',
  '2026-12-07T01:46:24.153Z REFUSAL-INTERCEPT [Pass1->Pass2] "[refusal-evt]" -> AUTO-ESCALATE',
  '2026-12-07T01:46:24.154Z ASTRA-RESCUE-SHAPE reframed=2 decouple=prev_resp_id+store=false+cache_key',
  '2026-12-07T01:46:31.210Z PASS3-CROSSCLOUD-RESCUE lane=astra via=gemini-crosscloud chars=3420',
  '2026-12-07T01:47:02.333Z USAGE model=gpt-6.2-astra in=412800(cache=388200) out=1460 think=780 ttft=980ms 142tok/s',
]

function makeMockWorkbenchHtml(theme = 'dark', composerWidth = 760) {
  const isLight = theme === 'light'
  const bg = isLight ? '#f5f6f8' : '#111318'
  const fg = isLight ? '#181b22' : '#e6e9ef'
  const cardBg = isLight ? '#ffffff' : '#181b22'
  const cardBd = isLight ? '#d8dde6' : '#2a2f3a'
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>THZH-Alice - Antigravity</title>
<style>
  html,body{margin:0;padding:0;width:100%;height:100%;background:${bg};color:${fg};font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;overflow:hidden}
  .wb{display:flex;height:100vh;width:100vw}
  .sidebar{width:220px;border-right:1px solid ${cardBd};padding:14px;box-sizing:border-box;font-size:12px;opacity:.7;display:${composerWidth < 500 ? 'none' : 'block'}}
  .main{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;padding:16px 16px 28px;box-sizing:border-box;position:relative}
  .chat-log{flex:1;width:min(${composerWidth}px,100%);overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end;gap:12px;padding-bottom:14px}
  .msg{padding:12px 14px;border-radius:10px;background:${cardBg};border:1px solid ${cardBd};font-size:13px;line-height:1.6}
  .composer{width:min(${composerWidth}px,100%);background:${cardBg};border:1px solid ${cardBd};border-radius:12px;padding:10px 12px;box-sizing:border-box;display:flex;flex-direction:column;gap:8px}
  .composer textarea{width:100%;min-height:44px;resize:none;border:none;outline:none;background:transparent;color:${fg};font:13px/1.5 inherit}
  .composer-bar{display:flex;align-items:center;justify-content:space-between;font-size:12px;opacity:.85}
  .send-btn{width:28px;height:28px;border-radius:50%;border:none;background:#3b82f6;color:#fff;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
</style>
</head>
<body>
<div class="wb">
  <div class="sidebar"><b>THZH-Alice</b><br/><br/>src/<br/>assets/<br/>tests/</div>
  <div class="main">
    <div class="chat-log">
      <div class="msg">模拟 Antigravity 聊天画布 (${theme} / composer=${composerWidth}px) —— 验证 v${ALICE_VERSION} 多 Agent 旗舰指挥舱视觉回归。</div>
    </div>
    <div class="composer">
      <textarea placeholder="Ask anything, @ to mention, / for actions"></textarea>
      <div class="composer-bar">
        <span>+ Gemini 4 Neon Extra High</span>
        <div style="display:flex;gap:8px;align-items:center">
          <span>Turbo</span>
          <button type="submit" class="send-btn" aria-label="Send">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
          </button>
        </div>
      </div>
    </div>
  </div>
</div>
</body>
</html>`
}

let opsCallCount = 0
const sseConns = new Set()
const server = createServer((req, res) => {
  const origin = req.headers.origin || ''
  const cors = {
    'access-control-allow-origin': origin || '*',
    'access-control-allow-headers': 'content-type, x-alice-token',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'content-type': 'application/json; charset=utf-8',
  }
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end() }
  if (req.url === '/__alice/assets/alice.gif') {
    const buf = readFileSync(join(ROOT, 'assets', 'alice.gif'))
    res.writeHead(200, { 'content-type': 'image/gif', 'access-control-allow-origin': '*' })
    return res.end(buf)
  }
  if (req.url === '/__alice/assets/icon.svg') {
    const buf = readFileSync(join(ROOT, 'assets', 'icon.svg'))
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'access-control-allow-origin': '*' })
    return res.end(buf)
  }
  if (req.url.startsWith('/__alice/stream')) {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'access-control-allow-origin': '*' })
    res.write(`event: hello\ndata: {"version":"${ALICE_VERSION}"}\n\n`)
    sseConns.add(res)
    req.on('close', () => sseConns.delete(res))
    return
  }
  if (req.url === '/__alice/alive') {
    res.writeHead(200, cors)
    return res.end(JSON.stringify({
      ok: true, version: ALICE_VERSION, pid: 41916, name: 'THZH：上吧爱丽丝！',
      active: 1, total: 575, uptimeSec: 842,
      proxyMode: 'system-proxy', proxyHost: '127.0.0.1:7897',
      frameBytes: 2420, astraFrameBytes: 1340, rescuedToday: 4, codexOauthOk: true,
      last: MOCK_STATS.last, today: MOCK_STATS.today,
      contextGauge: MOCK_ANALYTICS.contextGauge,
      savedUsd: MOCK_ANALYTICS.savedUsd,
      costUsd: MOCK_ANALYTICS.costUsd,
      burnNetTokPerMin: MOCK_ANALYTICS.burnNetTokPerMin,
      taskMeta: { summary: MOCK_TASKS.summary, activeProjects: ['THZH-Alice'], askingProjects: ['GenMap'] },
      settings: MOCK_SETTINGS,
    }))
  }
  if (req.url === '/__alice/agents') { res.writeHead(200, cors); return res.end(JSON.stringify(MOCK_AGENTS)) }
  if (req.url === '/__alice/agents/update') { res.writeHead(200, cors); return res.end(JSON.stringify(MOCK_AGENTS)) }
  if (req.url === '/__alice/pair') {
    res.writeHead(200, cors)
    return res.end(JSON.stringify({
      ok: true,
      code: 'a1b2c3d4e5f6a1b2c3d4e5f6',
      expiresAt: NOW + 600000,
      remoteTailscale: true,
      localUrl: `http://127.0.0.1:${port}/?pair=a1b2c3d4e5f6a1b2c3d4e5f6`,
      tailscaleUrl: `http://zhou12600kf.tailb8f499.ts.net:${port}/?pair=a1b2c3d4e5f6a1b2c3d4e5f6`,
    }))
  }
  if (req.url === '/__alice/logs') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, lines: MOCK_LOGS })) }
  if (req.url === '/__alice/reload') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, frameBytes: 2420, settings: MOCK_SETTINGS })) }
  if (req.url.startsWith('/__alice/tasks')) { res.writeHead(200, cors); return res.end(JSON.stringify(MOCK_TASKS)) }
  if (req.url.startsWith('/__alice/ops')) {
    opsCallCount++
    const list = MOCK_OPS.services.map((s) => s.port === 5173 && opsCallCount >= 2 ? { ...s, pid: 14880 } : s)
    res.writeHead(200, cors)
    return res.end(JSON.stringify({ ok: true, services: list, internalHidden: MOCK_OPS.internalHidden }))
  }
  if (req.url === '/__alice/stats') { res.writeHead(200, cors); return res.end(JSON.stringify(MOCK_STATS)) }
  if (req.url === '/__alice/settings') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, settings: MOCK_SETTINGS })) }
  if (req.url === '/dark') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(makeMockWorkbenchHtml('dark', 760)) }
  if (req.url === '/light-wide') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(makeMockWorkbenchHtml('light', 760)) }
  if (req.url === '/standalone') {
    const html = buildStandaloneConsoleHtml({ version: ALICE_VERSION, port, rendererScript: buildPetRendererScript(port, MOCK_TOKEN) })
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    return res.end(html)
  }
  res.writeHead(404); res.end()
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const rendererJs = buildPetRendererScript(port, MOCK_TOKEN)

const browser = await chromium.launch({ headless: true, executablePath: findChromiumExe() })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  await page.goto(`http://127.0.0.1:${port}/dark`, { waitUntil: 'networkidle' })
  await page.evaluate(rendererJs)
  await page.waitForTimeout(450)

  const geom = await page.evaluate(() => {
    const hud = document.getElementById('thzh-alice-tokenbar').getBoundingClientRect()
    const send = document.querySelector('.send-btn').getBoundingClientRect()
    const img = document.querySelector('#thzh-alice-avatar img')
    const overlap = !(hud.right <= send.left || hud.left >= send.right || hud.bottom <= send.top || hud.top >= send.bottom)
    return { overlapSendBtn: overlap, gifLoaded: Boolean(img && img.complete && img.naturalWidth > 0) }
  })
  console.log('GEOM_DARK:', JSON.stringify(geom))

  // 1. 多引擎 Agent 任务雷达（分组视图含 Codex·Astra 徽标 + Git +6改）
  await page.click('#thzh-alice-avatar')
  await page.waitForTimeout(260)
  await page.click('.al-flt:first-child')
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(OUT_DIR, '01_v13_radar_multi_agent.png') })

  await page.click('#thzh-btn-grid')
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(OUT_DIR, '02_v13_radar_grid.png') })
  await page.click('#thzh-btn-grid')

  // 2. 双分区 AI Agent 服务栈（Agent 核心栈 + 项目预览 + 静默 9 个随机端口提示条）
  await page.click('.al-tab[data-tab="ops"]')
  await page.waitForTimeout(280)
  await page.click('#thzh-ops-ref')
  await page.waitForTimeout(280)
  await page.screenshot({ path: join(OUT_DIR, '03_v13_ops_agent_stack.png') })

  // 3. Token 遥测
  await page.click('.al-tab[data-tab="tokens"]')
  await page.waitForTimeout(280)
  await page.screenshot({ path: join(OUT_DIR, '04_v13_tokens_telemetry.png') })

  // 4. 控制中心顶部（Magpie 多 Agent 矩阵 + 五层破甲 + Pass 3 跨云互救）
  await page.click('.al-tab[data-tab="settings"]')
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(OUT_DIR, '05_v13_settings_magpie_top.png') })

  // 5. 控制中心底部（Tailscale 手机配对码生成 + LIVE SSE 日志抽屉）
  await page.click('#thzh-cfg-pair')
  await page.waitForTimeout(200)
  await page.click('#thzh-cfg-logs')
  await page.waitForTimeout(240)
  await page.evaluate(() => { const b = document.querySelector('#thzh-alice-panel .al-body'); if (b) b.scrollTop = b.scrollHeight })
  await page.waitForTimeout(160)
  await page.screenshot({ path: join(OUT_DIR, '06_v13_settings_pair_logs.png') })

  // 6. 独立桌面级控制台：深墨态（引擎矩阵与控制）+ 暖纸态（Agent 服务栈 & Agent 雷达）
  const stand = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2 })
  stand.on('pageerror', (e) => pageErrors.push(e.message))
  await stand.goto(`http://127.0.0.1:${port}/standalone#settings`, { waitUntil: 'domcontentloaded' })
  await stand.waitForTimeout(550)
  await stand.screenshot({ path: join(OUT_DIR, '07_v13_standalone_magpie_dark.png') })

  await stand.click('[data-sh-theme="light"]')
  await stand.waitForTimeout(240)
  await stand.click('[data-sh-tab="ops"]')
  await stand.waitForTimeout(300)
  await stand.screenshot({ path: join(OUT_DIR, '08_v13_standalone_ops_paper.png') })

  await stand.click('[data-sh-tab="tasks"]')
  await stand.waitForTimeout(300)
  await stand.screenshot({ path: join(OUT_DIR, '09_v13_standalone_radar_paper.png') })

  console.log('PAGE_ERRORS:', JSON.stringify(pageErrors))
  console.log('SCREENSHOTS_DIR:', OUT_DIR)
  if (pageErrors.length) process.exitCode = 1
} finally {
  for (const c of sseConns) { try { c.end() } catch {} }
  await browser.close()
  server.close()
}
