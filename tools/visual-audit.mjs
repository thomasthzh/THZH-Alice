import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { buildPetRendererScript } from '../src/pet-inject.mjs'
import { computeTelemetryAnalytics } from '../src/proxy.mjs'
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
  summary: { running: 1, asking: 2, done: 1, total: 4, subagents: 3, subagentsRunning: 1 },
  workspaces: [
    { key: 'genmap', name: 'GenMap', path: 'Z:\\Users\\thoma\\Desktop\\GenMap', color: '#38bdf8', count: 2 },
    { key: 'ai拓客项目', name: 'AI拓客项目', path: 'C:\\Users\\thoma\\Desktop\\AI拓客项目', color: '#a78bfa', count: 2 },
  ],
  tasks: [
    { id: '19dfdde1-0000-0000-0000-000000000001', title: 'THZH：上吧爱丽丝！v12 对标 GitHub 标杆四大面板旗舰升级', workspace: 'GenMap', workspacePath: 'Z:\\Users\\thoma\\Desktop\\GenMap', workspaceKey: 'genmap', branch: 'main', color: '#38bdf8', mtime: NOW - 15000, turns: 735, state: 'running', isRecentDone: false, stateNote: '终端执行', lastTool: '⚡ 终端执行', recentTools: ['⚡ 终端执行', '✎ 编辑代码', '🔍 网络检索'], isSubagent: false, pinned: true },
    { id: '68708e37-0000-0000-0000-000000000002', title: 'B站增强助手逆向分析与本地签算脚本验证', workspace: 'GenMap', workspacePath: 'Z:\\Users\\thoma\\Desktop\\GenMap', workspaceKey: 'genmap', branch: 'v2/clean-slate', color: '#38bdf8', mtime: NOW - 120000, turns: 26, state: 'asking', isRecentDone: false, stateNote: '等待你的选择', lastTool: '❓ 等待决策', recentTools: ['❓ 等待决策'], isSubagent: false, pinned: false },
    { id: '31b4de6e-0000-0000-0000-000000000003', title: 'Astra 6.2 Codex 双车道统一遥测与拒答救援联调', workspace: 'AI拓客项目', workspacePath: 'C:\\Users\\thoma\\Desktop\\AI拓客项目', workspaceKey: 'ai拓客项目', branch: 'release/v12', color: '#a78bfa', mtime: NOW - 360000, turns: 182, state: 'asking', isRecentDone: false, stateNote: '等待你确认决策', lastTool: '🔔 等待审阅', recentTools: ['🔔 等待审阅'], isSubagent: false, pinned: false },
    { id: '75a8fd06-0000-0000-0000-000000000004', title: '前端浅色珠白主题与窄屏右上角避让像素验收', workspace: 'AI拓客项目', workspacePath: 'C:\\Users\\thoma\\Desktop\\AI拓客项目', workspaceKey: 'ai拓客项目', branch: 'main', color: '#a78bfa', mtime: NOW - 1200000, turns: 64, state: 'done', isRecentDone: true, stateNote: '', lastTool: '✎ 编辑代码', recentTools: ['✎ 编辑代码'], isSubagent: false, pinned: false },
  ],
}

const MOCK_OPS = {
  ok: true,
  services: [
    { port: 50100, addr: '127.0.0.1', exposed: false, pid: 18204, name: 'node', stack: 'Alice Core', stackColor: '#bfafff', httpOpenable: true, project: 'THZH-Alice', mem: 42, cpu: 14.2, cmdPreview: 'node C:\\Users\\thoma\\Desktop\\1234\\THZH-Alice\\src\\proxy.mjs', self: true },
    { port: 5173, addr: '0.0.0.0', exposed: true, pid: 9932, name: 'node', stack: 'Vite', stackColor: '#a78bfa', httpOpenable: true, project: 'GenMap', mem: 214, cpu: 48.6, cmdPreview: 'node ./node_modules/vite/bin/vite.js --host 0.0.0.0 --port 5173', self: false },
    { port: 18899, addr: '127.0.0.1', exposed: false, pid: 26636, name: 'node', stack: 'Astra 6.2', stackColor: '#38bdf8', httpOpenable: false, project: 'Astra-Proxy', mem: 54, cpu: 9.4, cmdPreview: 'node astra-rewrite-proxy.mjs --port 18899', self: false },
    { port: 8000, addr: '127.0.0.1', exposed: false, pid: 31108, name: 'python', stack: 'Python Web', stackColor: '#facc15', httpOpenable: true, project: 'AI拓客项目', mem: 138, cpu: 22.1, cmdPreview: 'uvicorn app.main:app --reload --port 8000', self: false },
  ],
}

const RAW_MOCK_STATS = {
  date: '2026-12-06',
  today: { input: 148177199, cached: 132197629, output: 873945, thoughts: 314976, requests: 575, rescued: 3 },
  byModel: {
    'gemini-4-neon-xhigh': { input: 91642590, cached: 81579983, output: 575219, thoughts: 195735, requests: 329 },
    'astra-6.2': { input: 32347707, cached: 28438860, output: 137350, thoughts: 73556, requests: 132 },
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
    { date: '2026-12-04', today: { input: 68400000, cached: 64900000, output: 386000, thoughts: 144000, requests: 262 } },
    { date: '2026-12-05', today: { input: 99100000, cached: 92400000, output: 518000, thoughts: 261000, requests: 391 } },
  ],
  history: Array.from({ length: 16 }, (_, i) => ({
    at: NOW - (16 - i) * 180000,
    model: i % 3 === 0 ? 'astra-6.2' : 'gemini-4-neon-xhigh',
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
    model: 'gemini-4-neon-xhigh',
    input: 624200,
    cached: 604800,
    output: 1280,
    thoughts: 940,
    tps: 117,
    streamTps: 135,
    ttftMs: 1120,
    elapsedMs: 5100,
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
  stripOfficialSystem: true,
  thinkingBudget: -1,
  neonRoute: 'native',
}

const MOCK_LOGS = [
  '2026-12-06T13:16:19.695Z SHAPE sys 88975->8148',
  '2026-12-06T13:16:19.696Z PREFILL-ANCHOR',
  '2026-12-06T13:16:31.153Z REFUSAL-INTERCEPT [thought-early] -> AUTO-ESCALATE',
  '2026-12-06T13:16:31.154Z RESCUE-SHAPE reframed=1 rotate=session+trajectory temp=0.90',
  '2026-12-06T13:16:39.210Z USAGE model=astra-6.2 in=10420(cache=7846) out=680 think=310 ttft=1820ms 142tok/s',
  '2026-12-06T13:19:23.333Z USAGE model=gemini-4-neon-xhigh in=624200(cache=604800) out=1280 think=940 ttft=1120ms 135tok/s',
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
<title>GenMap - Antigravity</title>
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
  <div class="sidebar"><b>GenMap</b><br/><br/>src/<br/>docs/<br/>tests/</div>
  <div class="main">
    <div class="chat-log">
      <div class="msg">模拟 Antigravity 聊天画布 (${theme} / composer=${composerWidth}px) —— 验证 v12 GitHub 旗舰级指挥舱视觉效果。</div>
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
    res.write('event: hello\ndata: {"version":"12.0.0"}\n\n')
    sseConns.add(res)
    req.on('close', () => sseConns.delete(res))
    return
  }
  if (req.url === '/__alice/alive') {
    res.writeHead(200, cors)
    return res.end(JSON.stringify({
      ok: true, version: '12.0.0', pid: 41916, name: 'THZH：上吧爱丽丝！',
      active: 1, total: 575, uptimeSec: 842,
      proxyMode: 'system-proxy', proxyHost: '127.0.0.1:7897', frameBytes: 2420, rescuedToday: 3,
      last: MOCK_STATS.last, today: MOCK_STATS.today,
      contextGauge: MOCK_ANALYTICS.contextGauge,
      savedUsd: MOCK_ANALYTICS.savedUsd,
      costUsd: MOCK_ANALYTICS.costUsd,
      burnNetTokPerMin: MOCK_ANALYTICS.burnNetTokPerMin,
      taskMeta: { summary: MOCK_TASKS.summary, activeProjects: ['GenMap'], askingProjects: ['GenMap', 'AI拓客项目'] },
      settings: MOCK_SETTINGS,
    }))
  }
  if (req.url === '/__alice/logs') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, lines: MOCK_LOGS })) }
  if (req.url === '/__alice/reload') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, frameBytes: 2420, settings: MOCK_SETTINGS })) }
  if (req.url.startsWith('/__alice/tasks')) { res.writeHead(200, cors); return res.end(JSON.stringify(MOCK_TASKS)) }
  if (req.url.startsWith('/__alice/ops')) {
    opsCallCount++
    const list = MOCK_OPS.services.map((s) => s.port === 5173 && opsCallCount >= 2 ? { ...s, pid: 14880 } : s)
    res.writeHead(200, cors)
    return res.end(JSON.stringify({ ok: true, services: list }))
  }
  if (req.url === '/__alice/stats') { res.writeHead(200, cors); return res.end(JSON.stringify(MOCK_STATS)) }
  if (req.url === '/__alice/settings') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, settings: MOCK_SETTINGS })) }
  if (req.url === '/dark') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(makeMockWorkbenchHtml('dark', 760)) }
  if (req.url === '/light') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(makeMockWorkbenchHtml('light', 360)) }
  if (req.url === '/light-wide') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(makeMockWorkbenchHtml('light', 760)) }
  if (req.url === '/standalone') {
    const html = buildStandaloneConsoleHtml({ version: '12.1.0', port, rendererScript: buildPetRendererScript(port, MOCK_TOKEN) })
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

  // 1. 任务雷达：点击爱丽丝 -> 切 ALL 展示 Approval Banner + 实时工具徽章，再切 Mission Grid 实拍
  await page.click('#thzh-alice-avatar')
  await page.waitForTimeout(260)
  await page.click('.al-flt:first-child')
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(OUT_DIR, '01_v12_radar_grouped.png') })

  await page.click('#thzh-btn-grid')
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(OUT_DIR, '02_v12_radar_grid.png') })
  await page.click('#thzh-btn-grid')

  // 2. Raycast `/` 快捷命令面板
  await page.fill('#thzh-alice-q', '/')
  await page.waitForTimeout(180)
  await page.screenshot({ path: join(OUT_DIR, '03_v12_slash_commands.png') })
  await page.fill('#thzh-alice-q', '')

  // 3. 本地服务 Port Radar（技术栈徽标 + 打开浏览器 + 展开命令行 + 端口换班）
  await page.click('.al-tab[data-tab="ops"]')
  await page.waitForTimeout(280)
  await page.click('#thzh-ops-ref')
  await page.waitForTimeout(280)
  await page.click('.ops-row:nth-child(2) .ops-info')
  await page.waitForTimeout(160)
  await page.screenshot({ path: join(OUT_DIR, '04_v12_ops_port_radar.png') })

  // 4. Token 遥测（燃烧率 + 缓存省费 + 上下文压力 + CodexBar 配额倒计时与步调 + Sparkline + 24h 热力格）
  await page.click('.al-tab[data-tab="tokens"]')
  await page.waitForTimeout(300)
  await page.click('.tk-slot[data-hidx="10"]')
  await page.waitForTimeout(160)
  await page.screenshot({ path: join(OUT_DIR, '05_v12_tokens_telemetry.png') })

  // 5. 控制中心 + LIVE SSE 实时日志抽屉
  await page.click('.al-tab[data-tab="settings"]')
  await page.waitForTimeout(220)
  await page.click('#thzh-cfg-logs')
  await page.waitForTimeout(260)
  await page.evaluate(() => { const b = document.querySelector('#thzh-alice-panel .al-body'); if (b) b.scrollTop = b.scrollHeight })
  await page.waitForTimeout(140)
  await page.screenshot({ path: join(OUT_DIR, '06_v12_settings_live_sse.png') })

  // 6. 浅色宽屏遥测面板（验证 .thzh-light 珠白玻璃与新控件可读性）
  const lightWide = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 })
  lightWide.on('pageerror', (e) => pageErrors.push(e.message))
  await lightWide.goto(`http://127.0.0.1:${port}/light-wide`, { waitUntil: 'networkidle' })
  await lightWide.evaluate(rendererJs)
  await lightWide.waitForTimeout(350)
  await lightWide.click('#thzh-alice-avatar')
  await lightWide.waitForTimeout(240)
  await lightWide.click('.al-tab[data-tab="tokens"]')
  await lightWide.waitForTimeout(260)
  await lightWide.screenshot({ path: join(OUT_DIR, '07_v12_light_tokens.png') })

  // 7. 独立桌面级控制台（Clash Verge Rev × Stripe × idea.thomasthzh.top ArchiveDesign：深墨态 + 暖纸态）
  const stand = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2 })
  stand.on('pageerror', (e) => pageErrors.push(e.message))
  await stand.goto(`http://127.0.0.1:${port}/standalone`, { waitUntil: 'domcontentloaded' })
  await stand.waitForTimeout(550)
  await stand.screenshot({ path: join(OUT_DIR, '08_v12_standalone_dark.png') })
  await stand.click('[data-sh-theme="light"]')
  await stand.waitForTimeout(260)
  await stand.screenshot({ path: join(OUT_DIR, '09_v12_standalone_paper_light.png') })

  console.log('PAGE_ERRORS:', JSON.stringify(pageErrors))
  console.log('SCREENSHOTS_DIR:', OUT_DIR)
  if (pageErrors.length) process.exitCode = 1
} finally {
  for (const c of sseConns) { try { c.end() } catch {} }
  await browser.close()
  server.close()
}
