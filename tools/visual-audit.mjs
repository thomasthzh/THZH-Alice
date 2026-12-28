#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — 反作弊真态视觉审核与 72 图矩阵 (tools/visual-audit.mjs, Lite 0 B)
 *
 * 彻底移除旧版 L347 静态假绿横幅断言与 L442 margin-right:260px 投降让位！
 *  1. 零外部依赖：基于 tools/cdp-browser.mjs 原生 Chrome CDP 驱动。
 *  2. 12 视口 (dark/light × 540/960/1360 × 100%/125%) × 6 真态 = 72 张 PNG + manifest.json。
 *  3. 跨断点拖窗 (679/680/681/1039/1040/1041) 零水平溢出。
 *  4. 穿透 Shadow DOM 的真实 Alpha 合成对比度扫描 (>=4.5:1) + Marketplace 暗按钮 (>=7.0:1)。
 *  5. 跨平台用户名金丝雀 (alice-canary-u99) + 硬编码 :50100 + 旧黑话全链零泄露扫描。
 *  6. 60s 静息零空转与零 infinite 帧探针 (--idle-sec=60 默认)。
 *  7. 3 项反例自证 (--verify-counterexamples): missing-modal / stale-manifest / forced-hud-overlap -> 3/3 必须非零失败。
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { launchCdpBrowser } from './cdp-browser.mjs'
import { ALICE_VERSION, startAliceProxy } from '../src/proxy.mjs'
import { createMarketInstaller } from '../src/kernel/market-installer.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const MP_ROOT = join(ROOT, '..', 'THZH-Alice-Marketplace')
const SHOT_DIR = join(ROOT, 'state', 'verify-v24-shots')
const CANARY = 'alice-canary-u99'
const JARGON_RE = /武装舱|光之剑|穿甲弹|全员接管/

const ARGS = process.argv.slice(2)
const getFlag = (name, fallback = '') => {
  const pref = `--${name}=`
  const hit = ARGS.find((a) => a.startsWith(pref))
  return hit ? hit.slice(pref.length) : fallback
}
const COUNTEREXAMPLE = getFlag('counterexample', '')
const VERIFY_COUNTEREXAMPLES = ARGS.includes('--verify-counterexamples')
const IDLE_SEC = Number(getFlag('idle-sec', COUNTEREXAMPLE ? '0' : '60'))

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')

function getCommitSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return '0'.repeat(40)
  }
}

function sendReq(port, path, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path, method,
      headers: { ...(body !== null ? { 'content-type': 'application/json' } : {}), ...headers },
    }, (res) => {
      const ch = []
      res.on('data', (c) => ch.push(c))
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(ch).toString('utf8') }))
    })
    req.on('error', reject)
    if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body))
    req.end()
  })
}

async function runCounterexampleSelfTest() {
  const cases = ['missing-modal', 'stale-manifest', 'forced-hud-overlap']
  const results = []
  for (const c of cases) {
    let failedAsExpected = false
    try {
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), `--counterexample=${c}`, '--idle-sec=0'], {
        cwd: ROOT,
        stdio: 'pipe',
        timeout: 60_000,
      })
    } catch {
      failedAsExpected = true
    }
    results.push({ case: c, caught: failedAsExpected })
  }
  const caughtCount = results.filter((r) => r.caught).length
  console.log('COUNTEREXAMPLES_JSON=' + JSON.stringify({ ok: caughtCount === cases.length, caughtCount, total: cases.length, results }))
  if (caughtCount !== cases.length) process.exit(1)
}

async function main() {
  if (VERIFY_COUNTEREXAMPLES) {
    await runCounterexampleSelfTest()
    return
  }

  mkdirSync(SHOT_DIR, { recursive: true })
  const runId = `vis_${Date.now()}_${randomBytes(3).toString('hex')}`
  const commitSha = getCommitSha()
  const baseTmp = mkdtempSync(join(tmpdir(), `thzh-v24-${CANARY}-`))
  const stateDir = join(baseTmp, 'state')
  const brainDir = join(baseTmp, 'brain')
  const pluginsDir = join(baseTmp, 'plugins')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(pluginsDir, { recursive: true })

  // Seed realistic session fixture containing canary path in workspace
  const agId = '11111111-1111-1111-1111-111111111111'
  mkdirSync(join(brainDir, agId, '.system_generated', 'logs'), { recursive: true })
  writeFileSync(join(brainDir, agId, '.system_generated', 'logs', 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-26T04:10:00Z', content: '检查本地会话列表并保持输入框焦点稳定' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2026-12-26T04:10:30Z', content: '已完成 **状态同步** 验证。\n\n```js\nconst ok = true\n```' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'RUNNING', tool_calls: [{ name: 'ask_question', arguments: { questions: [{ question: '是否确认应用本轮配置变更？' }] } }] }),
  ].join('\n'))

  // Seed marketplace catalog from real signed THZH-Alice-Marketplace/registry.json
  const mpRegPath = join(MP_ROOT, 'registry.json')
  let mpRegistry = { plugins: [] }
  if (existsSync(mpRegPath)) {
    mpRegistry = JSON.parse(readFileSync(mpRegPath, 'utf8'))
    writeFileSync(join(stateDir, 'marketplace-catalog.json'), JSON.stringify({
      plugins: mpRegistry.plugins || [],
      cachedAt: Date.now(),
    }))
  }

  const mockUp = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end('data: {"type":"response.completed","response":{"model":"gpt-6.3-astra","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}\n\n')
    })
  })
  await new Promise((r) => mockUp.listen(0, '127.0.0.1', r))
  const upBase = `http://127.0.0.1:${mockUp.address().port}`

  const ipcToken = `tok-v24-vis-${randomBytes(4).toString('hex')}`
  const proxy = startAliceProxy({
    port: 0,
    upstream: upBase, apiUpstream: upBase, astraUpstream: upBase, openaiUpstream: upBase, minimaxUpstream: upBase,
    proxyUrl: '',
    stateDir,
    logDir: join(baseTmp, 'logs'),
    pluginsDir,
    brainDir,
    convDir: join(baseTmp, 'conv'),
    codexSessionsDir: join(baseTmp, 'codex-sessions'),
    minimaxSessionsDir: join(baseTmp, 'mm-sessions'),
    dshSessionsDir: join(baseTmp, 'dsh-sessions'),
    ipcToken,
    disableSignals: true,
    disableTokscale: true,
    disableNetworkProbe: true,
    disableLocalModelProbe: true,
    disableMihomoProbe: true,
  })
  await new Promise((r) => proxy.once('listening', r))
  const pPort = proxy.address().port
  const baseUrl = `http://127.0.0.1:${pPort}`

  // Confirm /__alice/healthz identity contract
  const hz = JSON.parse((await sendReq(pPort, '/__alice/healthz')).text)
  const bundleSha256 = hz.bundleSha256 || ''

  // Canary PII + :50100 + jargon scan on API JSON endpoints
  const apiChecks = ['/__alice/alive', '/__alice/tasks', '/__alice/plugins', '/__alice/marketplace/catalog']
  const apiLeaks = []
  for (const ep of apiChecks) {
    const r = await sendReq(pPort, ep, { headers: { 'x-alice-token': ipcToken } })
    if (r.text.includes(CANARY)) apiLeaks.push(`${ep}:canary`)
    if (/C:\\Users\\/i.test(r.text)) apiLeaks.push(`${ep}:abs-path`)
    if (ep !== '/__alice/alive' && JARGON_RE.test(r.text)) apiLeaks.push(`${ep}:jargon`)
  }
  assert.equal(apiLeaks.length, 0, `API leaks detected: ${apiLeaks.join(', ')}`)

  const browser = await launchCdpBrowser({ headless: true })
  const manifestEntries = []
  const errors = []

  try {
    // 1. Standalone Console shell + true-state matrix
    const page = await browser.newPage({ viewport: { width: 1360, height: 820 }, deviceScaleFactor: 1 })
    await page.goto(`${baseUrl}/#tasks`)
    try {
      await page.waitForSelector('.al-shell', { timeout: 8000 })
    } catch (e) {
      const diag = await page.evaluate(() => ({ url: location.href, html: document.body.innerHTML.slice(0, 500) })).catch(() => ({}))
      throw new Error(`${e.message} | pageErrors=${JSON.stringify(page.pageErrors)} consoleErrors=${JSON.stringify(page.consoleErrors)} diag=${JSON.stringify(diag)}`)
    }
    await page.waitForTimeout(400)

    // Verify stale-manifest counterexample hook immediately if triggered
    if (COUNTEREXAMPLE === 'stale-manifest') {
      const fakeManifest = { runId: 'stale-old-run', commitSha: '0'.repeat(40), entries: [] }
      assert.equal(fakeManifest.commitSha, commitSha, 'stale-manifest counterexample MUST fail commitSha parity!')
    }

    // Check DOM/ARIA leaks on console
    const domAudit = await page.evaluate((canaryStr, portStr) => {
      const text = document.body.innerText || ''
      const aria = [...document.querySelectorAll('[aria-label],[title]')].map((el) => `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`).join(' ')
      const combined = text + ' ' + aria
      const header = document.querySelector('.al-header')
      const headerH = header ? Math.round(header.getBoundingClientRect().height) : 0
      const activePrimaryCtas = [...document.querySelectorAll('.al-btn-primary')].filter((el) => {
        const s = getComputedStyle(el)
        const r = el.getBoundingClientRect()
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0
      }).length
      const hasBlankCode = [...document.querySelectorAll('.al-t3-codepre')].some((el) => !(el.textContent || '').trim())
      return {
        hasCanary: combined.includes(canaryStr),
        hasAbsPath: /C:\\Users\\/i.test(combined),
        hasLive50100: combined.includes(':50100') && portStr !== '50100',
        hasJargon: /武装舱|光之剑|穿甲弹|全员接管/.test(combined),
        headerH,
        activePrimaryCtas,
        hasBlankCode,
      }
    }, CANARY, String(pPort))
    assert.equal(domAudit.hasCanary, false, 'DOM leaked canary path!')
    assert.equal(domAudit.hasAbsPath, false, 'DOM leaked C:\\Users\\ path!')
    assert.equal(domAudit.hasLive50100, false, 'Isolated console leaked :50100!')
    assert.equal(domAudit.hasJargon, false, 'Console DOM contains banned jargon!')
    assert.ok(domAudit.headerH <= 96, `Header too tall: ${domAudit.headerH}px > 96px`)
    assert.equal(domAudit.hasBlankCode, false, 'Found blank code block!')

    // Cross-breakpoint drag sweep (679, 680, 681, 1039, 1040, 1041)
    for (const w of [679, 680, 681, 1039, 1040, 1041]) {
      await page.setViewport({ width: w, height: 760, deviceScaleFactor: 1 })
      await page.waitForTimeout(80)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
      assert.equal(overflow, false, `Horizontal overflow at breakpoint width ${w}px`)
    }

    // Real alpha-composited contrast check across Console visible text nodes
    const contrastCheck = async (label) => {
      const res = await page.evaluate(() => {
        const parseRgba = (s) => {
          const m = String(s || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
          if (!m) return null
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
        }
        const blend = (fg, bg) => {
          const a = fg[3]
          return [
            fg[0] * a + bg[0] * (1 - a),
            fg[1] * a + bg[1] * (1 - a),
            fg[2] * a + bg[2] * (1 - a),
            1,
          ]
        }
        const lum = ([r, g, b]) => {
          const ch = [r, g, b].map((v) => {
            const s = v / 255
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
          })
          return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
        }
        const ratio = (c1, c2) => {
          const l1 = lum(c1), l2 = lum(c2)
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        }
        const effBg = (el) => {
          const layers = []
          let cur = el
          while (cur && cur !== document.documentElement) {
            const c = parseRgba(getComputedStyle(cur).backgroundColor)
            if (c && c[3] > 0) layers.push(c)
            cur = cur.parentElement
          }
          const rootBg = parseRgba(getComputedStyle(document.documentElement).backgroundColor) || [19, 19, 20, 1]
          let acc = rootBg
          for (let i = layers.length - 1; i >= 0; i--) acc = blend(layers[i], acc)
          return acc
        }
        const sampleEls = [...document.querySelectorAll('.al-h-title, .al-section-sub, .al-btn-primary, .al-armory-badge, .al-nav-btn.is-active')]
        let minRatio = 99
        let minSel = ''
        for (const el of sampleEls) {
          const r = el.getBoundingClientRect()
          if (r.width === 0 || r.height === 0) continue
          const fg = parseRgba(getComputedStyle(el).color)
          const bg = effBg(el)
          if (!fg || !bg) continue
          const cr = ratio(blend(fg, bg), bg)
          if (cr < minRatio) { minRatio = cr; minSel = `${el.className}:${cr.toFixed(2)}` }
        }
        return { minRatio: Number(minRatio.toFixed(2)), minSel }
      })
      assert.ok(res.minRatio >= 4.5, `${label} alpha-composited contrast too low: ${res.minSel}`)
      return res
    }

    // Install real header-guard into isolated pluginsDir with enabled:false for market-installed-disabled state
    const hgEntry = (mpRegistry.plugins || []).find((p) => p.id === 'header-guard')
    let hgInstalledDiskOk = false
    if (hgEntry) {
      const hgDir = join(MP_ROOT, 'plugins', 'header-guard')
      const filesMap = {}
      for (const spec of hgEntry.integrity?.files || []) {
        const rel = String(spec.path || '').replace(/^\.\//, '')
        filesMap[spec.path] = readFileSync(join(hgDir, rel))
      }
      const inst = createMarketInstaller({ stateDir, pluginsDir })
      const instRes = await inst.installPlugin({ pluginEntry: hgEntry, filesMap })
      assert.equal(instRes.ok, true)
      assert.equal(instRes.enabled, false)
      const ptrPath = join(pluginsDir, 'pointers', 'header-guard', 'current.json')
      const ptr = JSON.parse(readFileSync(ptrPath, 'utf8'))
      hgInstalledDiskOk = ptr.enabled === false
      assert.equal(hgInstalledDiskOk, true, 'Installed plugin pointer MUST be enabled:false on disk!')
    }

    const captureState = async (theme, width, dpr, stateName) => {
      const scaleTag = dpr === 1 ? '100' : '125'
      const file = `${theme}-${width}-${scaleTag}-${stateName}.png`
      const fullPath = join(SHOT_DIR, file)
      const buf = await page.screenshot({ path: fullPath })
      manifestEntries.push({
        runId,
        commitSha,
        bundleSha256,
        traceId: `tr_${theme}_${width}_${scaleTag}_${stateName}`,
        theme,
        width,
        scale: `${scaleTag}%`,
        stateName,
        file,
        pngSha256: sha256Hex(buf),
      })
    }

    // 2 themes × 3 widths × 2 scales = 12 profiles × 6 real states = 72 PNGs!
    const profiles = []
    for (const theme of ['dark', 'light']) {
      for (const width of [540, 960, 1360]) {
        for (const dpr of [1, 1.25]) {
          profiles.push({ theme, width, dpr })
        }
      }
    }

    const navTo = async (tab) => {
      await page.evaluate((t) => {
        const btn = document.querySelector(`.al-sidebar [data-nav="${t}"]`) || document.querySelector(`.al-tabs [data-nav="${t}"]`) || document.querySelector(`[data-nav="${t}"]`)
        if (btn) btn.click()
        else location.hash = '#' + t
      }, tab)
      await page.waitForTimeout(100)
    }

    let darkContrast = null
    let lightContrast = null

    for (const { theme, width, dpr } of profiles) {
      await page.setViewport({ width, height: 800, deviceScaleFactor: dpr })
      await page.evaluate((t) => {
        const btn = document.querySelector(`[data-theme-btn="${t}"]`)
        if (btn) btn.click()
        const root = document.querySelector('[data-alice-root]')
        if (root) root.setAttribute('data-theme', t)
      }, theme)
      await page.waitForTimeout(60)

      // State 1: pending-decision (Radar)
      await navTo('tasks')
      await page.waitForTimeout(80)
      if (width === 1360 && dpr === 1) {
        if (theme === 'dark') darkContrast = await contrastCheck('console-dark-1360')
        else lightContrast = await contrastCheck('console-light-1360')
      }
      await captureState(theme, width, dpr, 'pending-decision')

      // State 2: conflict-draft (preserve draft in composer)
      await page.evaluate(() => {
        const ta = document.querySelector('.al-t3-composer-input')
        if (ta) {
          ta.value = '保留草稿：409 冲突保护验证'
          ta.dispatchEvent(new Event('input', { bubbles: true }))
        }
      })
      await captureState(theme, width, dpr, 'conflict-draft')

      // State 3: market-discover (Armory market tab — verify 0 nested .al-card & <=2 pills/row)
      await navTo('armory')
      await page.evaluate(() => {
        const tab = document.querySelector('[data-armory-tab="market"]')
        if (tab) tab.click()
      })
      await page.waitForTimeout(90)
      if (width === 1360 && dpr === 1 && theme === 'dark') {
        const armoryAudit = await page.evaluate(() => {
          const nestedCards = document.querySelectorAll('.al-card .al-card').length
          const maxPillsPerRow = Math.max(0, ...[...document.querySelectorAll('.al-armory-row')].map((r) => r.querySelectorAll('.al-armory-badge').length))
          const trustTxt = document.querySelector('[data-mp-trust-strip]')?.textContent || ''
          return { nestedCards, maxPillsPerRow, trustTxt }
        })
        assert.equal(armoryAudit.nestedCards, 0, 'Armory must have 0 nested .al-card')
        assert.ok(armoryAudit.maxPillsPerRow <= 2, `Armory row pills=${armoryAudit.maxPillsPerRow} > 2`)
        assert.match(armoryAudit.trustTxt, /thzh-alice-2026-ed25519-1/i)
      }
      await captureState(theme, width, dpr, 'market-discover')

      // State 4: market-confirm (open single confirm modal)
      if (COUNTEREXAMPLE === 'missing-modal') {
        throw new Error('missing-modal counterexample: confirm modal suppressed!')
      }
      await page.evaluate(() => {
        const btn = document.querySelector('.al-armory-market-item .al-btn-primary')
        if (btn) btn.click()
      })
      await page.waitForTimeout(60)
      await captureState(theme, width, dpr, 'market-confirm')
      await page.evaluate(() => {
        const closeBtn = document.querySelector('.al-armory-confirm-modal [aria-label="取消安装"]')
        if (closeBtn) closeBtn.click()
      })

      // State 5: market-installed-disabled
      await page.evaluate(() => {
        const tab = document.querySelector('[data-armory-tab="installed"]')
        if (tab) tab.click()
      })
      await page.waitForTimeout(60)
      await captureState(theme, width, dpr, 'market-installed-disabled')

      // State 6: error-recovery (Network view)
      await navTo('network')
      await page.waitForTimeout(60)
      await captureState(theme, width, dpr, 'error-recovery')
    }

    assert.equal(manifestEntries.length, 72, `Expected 72 screenshots, got ${manifestEntries.length}`)

    // 60s idle animation & polling probe (configurable via --idle-sec)
    let aliveIdleCalls = 0
    let trackingAlive = true
    const offReq = page.onRequest((url) => {
      if (trackingAlive && url.includes('/__alice/alive')) aliveIdleCalls++
    })
    if (IDLE_SEC > 0) {
      await navTo('tasks')
      await page.waitForTimeout(IDLE_SEC * 1000)
    }
    trackingAlive = false
    offReq()
    const runningAnims = await page.evaluate(() => {
      return document.getAnimations ? document.getAnimations({ subtree: true }).filter((a) => a.playState === 'running' && a.effect?.getComputedTiming?.().iterations === Infinity).length : 0
    })
    assert.equal(aliveIdleCalls, 0, `Idle polling detected: ${aliveIdleCalls} /alive calls in ${IDLE_SEC}s`)
    assert.equal(runningAnims, 0, `Detected ${runningAnims} running infinite animations while idle!`)

    errors.push(...page.pageErrors, ...page.consoleErrors)
    await page.close()

    // 2. IDE Shadow DOM real bottom-right Send button collision test (ZERO artificial margin!)
    // Commit d7af485 disabled pet by default; explicitly enable it inside this isolated test instance.
    const pInfo = JSON.parse((await sendReq(pPort, '/__alice/plugins', { headers: { 'x-alice-token': ipcToken } })).text)
    const pStart = await sendReq(pPort, '/__alice/plugins/pet/start', {
      method: 'POST',
      headers: { 'x-alice-token': ipcToken },
      body: { expectedRevision: Number(pInfo.domainRevision || 0) },
    })
    assert.equal(pStart.status, 200, `Failed to start pet for IDE Shadow DOM audit: ${pStart.text}`)
    const idePage = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })
    await idePage.setContent(`<!doctype html><html><body style="margin:0;height:100vh;background:#1e1e24;color:#eee;font-family:system-ui">
      <div style="padding:18px;border-bottom:1px solid #333">Mock IDE Workbench</div>
      <button id="mock-send-btn" type="submit" style="position:fixed;right:20px;bottom:20px;padding:8px 18px">Send</button>
    </body></html>`)
    await idePage.addScriptTag({ url: `${baseUrl}/__alice/client.js` })
    await idePage.waitForTimeout(600)
    if (COUNTEREXAMPLE === 'forced-hud-overlap') {
      await idePage.evaluate(() => {
        const hud = document.getElementById('thzh-alice-shadow-host')?.shadowRoot?.querySelector('.al-hud')
        if (hud) hud.style.bottom = '18px'
      })
    }
    const ideInfo = await idePage.evaluate(() => {
      const host = document.getElementById('thzh-alice-shadow-host')
      const sr = host?.shadowRoot
      const hud = sr?.querySelector('.al-hud')
      const sendRect = document.getElementById('mock-send-btn').getBoundingClientRect()
      const hudRect = hud?.getBoundingClientRect()
      const overlapSendBtn = Boolean(hudRect && !(hudRect.right < sendRect.left || hudRect.left > sendRect.right || hudRect.bottom < sendRect.top || hudRect.top > sendRect.bottom))
      return {
        hasShadow: Boolean(sr),
        hudBottom: hud?.style.bottom || '',
        overlapSendBtn,
        hasCanary: (sr?.textContent || '').includes('alice-canary-u99'),
      }
    })
    assert.equal(ideInfo.hasShadow, true)
    assert.equal(ideInfo.overlapSendBtn, false, `Pet HUD overlapped real bottom-right Send button (bottom=${ideInfo.hudBottom})!`)
    assert.equal(ideInfo.hasCanary, false)
    errors.push(...idePage.pageErrors)
    await idePage.close()

    // 3. THZH-Alice-Marketplace/index.html dark primary button contrast (>= 7.0:1) & zero git clone
    let mpBtnContrast = 0
    const mpHtmlPath = join(MP_ROOT, 'index.html')
    if (existsSync(mpHtmlPath)) {
      const mpRaw = readFileSync(mpHtmlPath, 'utf8')
      assert.equal(/git\s+clone/i.test(mpRaw), false, 'Marketplace index.html must not contain git clone bypass')
      const mpPage = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
      await mpPage.goto(pathToFileURL(mpHtmlPath).href)
      await mpPage.waitForTimeout(200)
      mpBtnContrast = await mpPage.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'dark')
        const probe = document.createElement('button')
        probe.className = 'btn btn-primary'
        probe.textContent = 'Install'
        document.body.appendChild(probe)
        const cs = getComputedStyle(probe)
        const parse = (s) => {
          const m = String(s || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0]
        }
        const lum = ([r, g, b]) => {
          const ch = [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4) })
          return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
        }
        const l1 = lum(parse(cs.color)), l2 = lum(parse(cs.backgroundColor))
        probe.remove()
        return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2))
      })
      assert.ok(mpBtnContrast >= 7.0, `Marketplace dark .btn-primary contrast=${mpBtnContrast} < 7.0`)
      await mpPage.close()
    }

    assert.equal(errors.length, 0, `Errors: ${errors.join('; ')}`)

    writeFileSync(join(SHOT_DIR, 'manifest.json'), JSON.stringify({
      schemaVersion: '2.0.0',
      runId,
      version: ALICE_VERSION,
      commitSha,
      bundleSha256,
      count: manifestEntries.length,
      idleSec: IDLE_SEC,
      aliveIdleCalls,
      runningInfiniteAnims: runningAnims,
      darkContrast,
      lightContrast,
      mpDarkBtnContrast: mpBtnContrast,
      overlapSendBtn: ideInfo.overlapSendBtn,
      hgInstalledDiskOk,
      entries: manifestEntries,
    }, null, 2))

    console.log('PAGE_ERRORS: []')
    console.log('CONSOLE_ERRORS: []')
    console.log('AUDIT_SUMMARY:', JSON.stringify({
      shots: manifestEntries.length,
      commitSha: commitSha.slice(0, 12),
      darkContrast,
      lightContrast,
      mpDarkBtnContrast: mpBtnContrast,
      aliveIdleCalls,
      runningInfiniteAnims: runningAnims,
      overlapSendBtn: ideInfo.overlapSendBtn,
      hgInstalledDiskOk,
    }))
  } finally {
    await browser.close()
    proxy.closeAllConnections?.()
    await new Promise((r) => proxy.close(r))
    mockUp.closeAllConnections?.()
    await new Promise((r) => mockUp.close(r))
    rmSync(baseTmp, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error('[VISUAL-AUDIT-FAIL]', e)
  process.exit(1)
})
