/**
 * THZH：上吧爱丽丝！v24.0 — 零依赖原生 Chrome CDP 浏览器驱动（Node >= 22 内置 WebSocket）
 *
 * 位于 tools/，不进入任何发行包（Lite 0 B），零外部 npm 依赖。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function findChromiumExe() {
  const candidates = [
    process.env.CHROME_PATH || '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p))
}

function waitForWsEndpoint(proc, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`chrome-cdp-timeout: ${stderr.slice(-400)}`))
    }, timeoutMs)

    const onData = (chunk) => {
      stderr += chunk.toString('utf8')
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m && !settled) {
        settled = true
        clearTimeout(timer)
        resolve(m[1])
      }
    }
    proc.stderr.on('data', onData)
    proc.once('exit', (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`chrome-exited-early:${code}: ${stderr.slice(-400)}`))
      }
    })
    proc.once('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    })
  })
}

export async function launchCdpBrowser({ headless = true, executablePath } = {}) {
  const exe = executablePath || findChromiumExe()
  if (!exe) throw new Error('No Chromium/Chrome/Edge executable found')

  const profileDir = mkdtempSync(join(tmpdir(), 'alice-cdp-'))
  const args = [
    ...(headless ? ['--headless=new'] : []),
    '--remote-debugging-port=0',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-extensions',
    '--mute-audio',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ]

  const proc = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'] })
  const wsUrl = await waitForWsEndpoint(proc)
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    const onOpen = () => { cleanup(); resolve() }
    const onErr = (e) => { cleanup(); reject(new Error(`cdp-ws-error:${e?.message || e}`)) }
    const cleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onErr)
    }
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onErr)
  })

  let nextId = 1
  const pending = new Map()
  const listeners = new Map()

  ws.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(String(ev.data)) } catch { return }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`))
      else resolve(msg.result || {})
      return
    }
    if (msg.method) {
      const key = `${msg.sessionId || ''}:${msg.method}`
      for (const fn of listeners.get(key) || []) fn(msg.params || {})
      for (const fn of listeners.get(`*:${msg.method}`) || []) fn(msg.params || {}, msg.sessionId || '')
    }
  })

  const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    ws.send(JSON.stringify(payload))
  })

  const on = (method, fn, sessionId = '') => {
    const key = `${sessionId || '*'}:${method}`
    let set = listeners.get(key)
    if (!set) { set = new Set(); listeners.set(key, set) }
    set.add(fn)
    return () => set.delete(fn)
  }

  const newPage = async ({ viewport = { width: 1360, height: 820 }, deviceScaleFactor = 1 } = {}) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    await send('Page.enable', {}, sessionId)
    await send('Runtime.enable', {}, sessionId)
    await send('Network.enable', {}, sessionId)

    const pageErrors = []
    const consoleErrors = []
    const requests = []
    const requestListeners = new Set()

    const offs = [
      on('Runtime.exceptionThrown', (p) => {
        const d = p.exceptionDetails || {}
        pageErrors.push(d.exception?.description || d.text || 'exception')
      }, sessionId),
      on('Runtime.consoleAPICalled', (p) => {
        if (p.type === 'error') {
          consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? a.type).join(' '))
        }
      }, sessionId),
      on('Network.requestWillBeSent', (p) => {
        const url = p.request?.url || ''
        requests.push(url)
        for (const fn of requestListeners) fn(url)
      }, sessionId),
    ]

    const setViewport = async ({ width, height, deviceScaleFactor: dpr = deviceScaleFactor }) => {
      deviceScaleFactor = dpr
      await send('Emulation.setDeviceMetricsOverride', {
        width: Math.round(width),
        height: Math.round(height),
        deviceScaleFactor: dpr,
        mobile: false,
      }, sessionId)
    }

    await setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor })

    const emulateReducedMotion = async (reduce) => {
      await send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
      }, sessionId)
    }

    const evaluate = async (fnOrExpr, ...args) => {
      const expression = typeof fnOrExpr === 'function'
        ? `(${fnOrExpr.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`
        : String(fnOrExpr)
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId)
      if (res.exceptionDetails) {
        throw new Error(`page-eval-error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`)
      }
      return res.result?.value
    }

    const goto = async (url, timeoutMs = 15_000) => {
      let loadDone
      const loadPromise = new Promise((r) => { loadDone = r })
      const off = on('Page.loadEventFired', () => loadDone(), sessionId)
      const timer = setTimeout(loadDone, timeoutMs)
      try {
        await send('Page.navigate', { url }, sessionId)
        await loadPromise
      } finally {
        clearTimeout(timer)
        off()
      }
    }

    const setContent = async (html) => {
      const { frameTree } = await send('Page.getFrameTree', {}, sessionId)
      await send('Page.setDocumentContent', { frameId: frameTree.frame.id, html: String(html) }, sessionId)
    }

    const addScriptTag = async ({ url }) => {
      await evaluate((src) => new Promise((resolve, reject) => {
        const s = document.createElement('script')
        s.src = src
        s.onload = () => resolve(true)
        s.onerror = () => reject(new Error('script-load-failed:' + src))
        document.head.appendChild(s)
      }), url)
    }

    const waitForSelector = async (sel, timeoutOpt = 8000) => {
      const timeoutMs = typeof timeoutOpt === 'object' && timeoutOpt ? Number(timeoutOpt.timeout || 8000) : Number(timeoutOpt || 8000)
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await evaluate((s) => Boolean(document.querySelector(s)), sel)) return true
        await new Promise((r) => setTimeout(r, 60))
      }
      throw new Error(`waitForSelector timeout: ${sel}`)
    }

    const click = async (sel) => {
      const ok = await evaluate((s) => {
        const el = document.querySelector(s)
        if (!el) return false
        el.scrollIntoView?.({ block: 'center', inline: 'center' })
        el.click()
        return true
      }, sel)
      if (!ok) throw new Error(`click target not found: ${sel}`)
    }

    const fill = async (sel, value) => {
      const ok = await evaluate((s, v) => {
        const el = document.querySelector(s)
        if (!el) return false
        el.focus()
        el.value = v
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      }, sel, String(value))
      if (!ok) throw new Error(`fill target not found: ${sel}`)
    }

    const pressKey = async ({ key, code, modifiers = 0 }) => {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: code || key, modifiers }, sessionId)
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: code || key, modifiers }, sessionId)
    }

    const screenshot = async ({ path, omitBackground = false } = {}) => {
      if (omitBackground) {
        await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }, sessionId)
      }
      try {
        const res = await send('Page.captureScreenshot', { format: 'png' }, sessionId)
        const buf = Buffer.from(res.data || '', 'base64')
        if (path) writeFileSync(path, buf)
        return buf
      } finally {
        if (omitBackground) {
          await send('Emulation.setDefaultBackgroundColorOverride', {}, sessionId)
        }
      }
    }

    const close = async () => {
      for (const off of offs) off()
      try { await send('Target.closeTarget', { targetId }) } catch {}
    }

    return {
      pageErrors,
      consoleErrors,
      requests,
      onRequest: (fn) => { requestListeners.add(fn); return () => requestListeners.delete(fn) },
      setViewport,
      emulateReducedMotion,
      goto,
      setContent,
      addScriptTag,
      evaluate,
      waitForSelector,
      waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms)),
      click,
      fill,
      pressKey,
      screenshot,
      close,
    }
  }

  const close = async () => {
    try { ws.close() } catch {}
    try { proc.kill() } catch {}
    await new Promise((r) => setTimeout(r, 150))
    try { rmSync(profileDir, { recursive: true, force: true }) } catch {}
  }

  return { newPage, close, executablePath: exe }
}
