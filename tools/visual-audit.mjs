import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { buildPetRendererScript } from '../src/pet-inject.mjs'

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

const MOCK_TASKS = {
  summary: { running: 1, asking: 2, done: 1, total: 4 },
  workspaces: [
    { key: 'genmap', name: 'GenMap', path: 'Z:\\Users\\thoma\\Desktop\\GenMap', color: '#38bdf8', count: 2 },
    { key: 'ai拓客项目', name: 'AI拓客项目', path: 'C:\\Users\\thoma\\Desktop\\AI拓客项目', color: '#a78bfa', count: 2 },
  ],
  tasks: [
    { id: '19dfdde1-0000-0000-0000-000000000001', title: 'THZH：上吧爱丽丝！v11 跨平台旗舰发布与微引导重构', workspace: 'GenMap', workspacePath: 'Z:\\Users\\thoma\\Desktop\\GenMap', workspaceKey: 'genmap', branch: 'main', color: '#38bdf8', mtime: Date.now() - 20000, turns: 735, state: 'running', isRecentDone: false, stateNote: '正在执行步骤', pinned: true },
    { id: '68708e37-0000-0000-0000-000000000002', title: 'B站增强助手逆向分析与本地签算脚本验证', workspace: 'GenMap', workspacePath: 'Z:\\Users\\thoma\\Desktop\\GenMap', workspaceKey: 'genmap', branch: 'v2/clean-slate', color: '#38bdf8', mtime: Date.now() - 120000, turns: 26, state: 'asking', isRecentDone: false, stateNote: '等待你的选择', pinned: false },
    { id: '31b4de6e-0000-0000-0000-000000000003', title: 'Astra 6.2 Codex 双车道统一遥测与拒答救援联调', workspace: 'AI拓客项目', workspacePath: 'C:\\Users\\thoma\\Desktop\\AI拓客项目', workspaceKey: 'ai拓客项目', branch: 'release/v11', color: '#a78bfa', mtime: Date.now() - 360000, turns: 182, state: 'asking', isRecentDone: false, stateNote: '等待你确认决策', pinned: false },
    { id: '75a8fd06-0000-0000-0000-000000000004', title: '前端浅色珠白主题与窄屏右上角避让像素验收', workspace: 'AI拓客项目', workspacePath: 'C:\\Users\\thoma\\Desktop\\AI拓客项目', workspaceKey: 'ai拓客项目', branch: 'main', color: '#a78bfa', mtime: Date.now() - 1200000, turns: 64, state: 'done', isRecentDone: true, stateNote: '', pinned: false },
  ],
}

const MOCK_OPS = {
  ok: true,
  services: [
    { port: 3000, addr: '0.0.0.0', exposed: true, pid: 9932, name: 'node', project: 'GenMap', mem: 214, self: false },
    { port: 18899, addr: '127.0.0.1', exposed: false, pid: 26636, name: 'node', project: 'Astra-6.2', mem: 54, self: false },
    { port: 50100, addr: '127.0.0.1', exposed: false, pid: 18204, name: 'node', project: 'THZH-Alice', mem: 42, self: true },
  ],
}

const MOCK_STATS = {
  date: '2026-12-06',
  today: { input: 36600000, cached: 35800000, output: 142000, thoughts: 98000, requests: 108, rescued: 3 },
  byModel: {
    'gemini-4-neon-xhigh': { input: 24100000, cached: 23600000, output: 94000, thoughts: 78000, requests: 64 },
    'astra-6.2': { input: 12500000, cached: 12200000, output: 48000, thoughts: 20000, requests: 44 },
  },
  // 真实上游 retrieveUserQuotaSummary 结构：groups[].buckets[]
  quota: {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'five_hour', displayName: '5h Window', remainingFraction: 0.78 },
          { bucketId: 'weekly', displayName: 'Weekly Limit', remainingFraction: 0.92 },
        ],
      },
      {
        displayName: 'Claude & GPT',
        buckets: [
          { bucketId: 'five_hour', displayName: '5h Window', remainingFraction: 0.22 },
          { bucketId: 'weekly', displayName: 'Weekly Limit', remainingFraction: 0.64 },
        ],
      },
    ],
  },
  dailyArchive: [
    { date: '2026-12-04', today: { input: 18400000, cached: 17900000, output: 86000, thoughts: 44000, requests: 62 } },
    { date: '2026-12-05', today: { input: 29100000, cached: 28400000, output: 118000, thoughts: 61000, requests: 91 } },
  ],
  history: Array.from({ length: 16 }, (_, i) => ({
    at: Date.now() - (16 - i) * 60000,
    model: i % 3 === 0 ? 'astra-6.2' : 'gemini-4-neon-xhigh',
    input: 180000 + i * 18000,
    cached: 170000 + i * 17200,
    output: 900 + (i % 5) * 650,
    thoughts: 600 + (i % 4) * 520,
    tps: 62 + (i % 6) * 11,
    streamTps: 78 + (i % 6) * 12,
    ttftMs: 920 + (i % 5) * 280,
    elapsedMs: 4200 + (i % 4) * 1100,
    singleBurst: i === 10,
  })),
  last: {
    at: Date.now(),
    model: 'gemini-4-neon-xhigh',
    input: 417200,
    cached: 412800,
    output: 1280,
    thoughts: 940,
    tps: 74,
    streamTps: 92,
    ttftMs: 1120,
    elapsedMs: 5100,
    singleBurst: false,
  },
}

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
  '2026-12-06T13:19:23.333Z USAGE model=gemini-4-neon-xhigh in=274472(cache=267991) out=368 think=134 ttft=978ms 92tok/s',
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
      <div class="msg">模拟 Antigravity 聊天画布 (${theme} / composer=${composerWidth}px) —— 验证 v11 静态路由动图、深浅双主题、窄屏右上角避让与真实配额条。</div>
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
  if (req.url === '/__alice/alive') {
    res.writeHead(200, cors)
    return res.end(JSON.stringify({
      ok: true, version: '11.0.0', pid: 41916, name: 'THZH：上吧爱丽丝！',
      active: 1, total: 108, uptimeSec: 362,
      proxyMode: 'system-proxy', proxyHost: '127.0.0.1:7897', frameBytes: 2420, rescuedToday: 3,
      last: MOCK_STATS.last, today: MOCK_STATS.today,
      taskMeta: { summary: MOCK_TASKS.summary, activeProjects: ['GenMap'], askingProjects: ['GenMap', 'AI拓客项目'] },
      settings: MOCK_SETTINGS,
    }))
  }
  if (req.url === '/__alice/logs') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, lines: MOCK_LOGS })) }
  if (req.url === '/__alice/reload') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, frameBytes: 2420, settings: MOCK_SETTINGS })) }
  if (req.url.startsWith('/__alice/tasks')) { res.writeHead(200, cors); return res.end(JSON.stringify(MOCK_TASKS)) }
  if (req.url.startsWith('/__alice/ops')) {
    opsCallCount++
    const list = MOCK_OPS.services.map((s) => s.port === 3000 && opsCallCount >= 2 ? { ...s, pid: 14880 } : s)
    res.writeHead(200, cors)
    return res.end(JSON.stringify({ ok: true, services: list }))
  }
  if (req.url === '/__alice/stats') { res.writeHead(200, cors); return res.end(JSON.stringify(MOCK_STATS)) }
  if (req.url === '/__alice/settings') { res.writeHead(200, cors); return res.end(JSON.stringify({ ok: true, settings: MOCK_SETTINGS })) }
  if (req.url === '/dark') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(makeMockWorkbenchHtml('dark', 760)) }
  if (req.url === '/light') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(makeMockWorkbenchHtml('light', 360)) }
  if (req.url === '/light-wide') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(makeMockWorkbenchHtml('light', 760)) }
  res.writeHead(404); res.end()
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const rendererJs = buildPetRendererScript(port, MOCK_TOKEN)

const browser = await chromium.launch({ headless: true, executablePath: findChromiumExe() })
try {
  // 1. 桌面宽屏深色：验证静态路由动图加载 + HUD 零遮挡 + 4 个 Tab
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
    return {
      overlapSendBtn: overlap,
      gifLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
    }
  })
  console.log('GEOM_DARK:', JSON.stringify(geom))

  await page.click('#thzh-alice-avatar')
  await page.waitForTimeout(300)
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(120)
  await page.screenshot({ path: join(OUT_DIR, '01_dark_tasks_and_hud.png') })

  await page.click('.al-tab[data-tab="ops"]')
  await page.waitForTimeout(300)
  await page.click('#thzh-ops-ref')
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(OUT_DIR, '02_dark_ops.png') })

  await page.click('.al-tab[data-tab="tokens"]')
  await page.waitForTimeout(300)
  await page.click('.tk-slot[data-hidx="10"]')
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(OUT_DIR, '03_dark_tokens.png') })

  await page.click('.al-tab[data-tab="settings"]')
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(OUT_DIR, '04_dark_settings.png') })
  await page.click('#thzh-cfg-logs')
  await page.waitForTimeout(260)
  await page.evaluate(() => { const b = document.querySelector('#thzh-alice-panel .al-body'); if (b) b.scrollTop = b.scrollHeight })
  await page.waitForTimeout(120)
  await page.screenshot({ path: join(OUT_DIR, '06_dark_settings_logs.png') })

  // 2. 浅色窄侧栏 (420x700)：验证 .thzh-light 珠白玻璃 HUD + .corner-tuck 右上角 34px 徽章避让
  const narrow = await browser.newPage({ viewport: { width: 420, height: 700 }, deviceScaleFactor: 2 })
  narrow.on('pageerror', (e) => pageErrors.push(e.message))
  await narrow.goto(`http://127.0.0.1:${port}/light`, { waitUntil: 'networkidle' })
  await narrow.evaluate(rendererJs)
  await narrow.waitForTimeout(450)
  const narrowGeom = await narrow.evaluate(() => {
    const r = document.getElementById('thzh-alice-root')
    const av = document.getElementById('thzh-alice-avatar').getBoundingClientRect()
    const msg = document.querySelector('.msg').getBoundingClientRect()
    return {
      isLight: r.classList.contains('thzh-light'),
      cornerTucked: r.classList.contains('corner-tuck'),
      overlapsMsg: !(av.right <= msg.left || av.left >= msg.right || av.bottom <= msg.top || av.top >= msg.bottom),
    }
  })
  console.log('GEOM_NARROW_LIGHT:', JSON.stringify(narrowGeom))
  await narrow.screenshot({ path: join(OUT_DIR, '05_light_narrow_hud.png') })

  // 3. 浅色宽屏面板 (1280x820)：验证 .thzh-light 珠白玻璃面板与配额条可读性
  const lightWide = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 })
  lightWide.on('pageerror', (e) => pageErrors.push(e.message))
  await lightWide.goto(`http://127.0.0.1:${port}/light-wide`, { waitUntil: 'networkidle' })
  await lightWide.evaluate(rendererJs)
  await lightWide.waitForTimeout(350)
  await lightWide.click('#thzh-alice-avatar')
  await lightWide.waitForTimeout(260)
  await lightWide.click('.al-tab[data-tab="tokens"]')
  await lightWide.waitForTimeout(280)
  await lightWide.screenshot({ path: join(OUT_DIR, '07_light_panel_tokens.png') })

  console.log('PAGE_ERRORS:', JSON.stringify(pageErrors))
  console.log('SCREENSHOTS_DIR:', OUT_DIR)
  if (pageErrors.length) process.exitCode = 1
} finally {
  await browser.close()
  server.close()
}
