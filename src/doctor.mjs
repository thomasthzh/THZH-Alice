import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import net from 'node:net'
import { Script } from 'node:vm'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, URL } from 'node:url'
import { openAsar, readEntry } from './asar/read.mjs'
import { ALICE_MARK, buildPetRendererScript } from './pet-inject.mjs'
import { resolveSystemProxySync } from './platform.mjs'
import { ALICE_VERSION } from './proxy.mjs'
import { buildMainHookBlock, findAppAsar, loadInstallConfig } from './install.mjs'
import { atomicWriteJson, ensureIpcToken, safeLoadJson } from './state-store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const STATE_DIR = join(ROOT, 'state')
const HOME = homedir()

function httpGetJson(urlStr, headers = {}, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const u = new URL(urlStr)
    const req = httpRequest({
      host: u.hostname,
      port: Number(u.port || 80),
      path: u.pathname + (u.search || ''),
      method: 'GET',
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        try {
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        } catch {
          resolve({ ok: false, status: res.statusCode, data: null })
        }
      })
    })
    req.on('error', (e) => resolve({ ok: false, status: 0, error: e.message }))
    req.on('timeout', () => { try { req.destroy() } catch {} ; resolve({ ok: false, status: 0, error: 'timeout' }) })
    req.end()
  })
}

function probeTcpLatency(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const sock = net.connect({ host, port })
    let done = false
    const finish = (ok, err = '') => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      resolve({ ok, ms: Date.now() - t0, error: err })
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false, 'timeout'))
    sock.once('error', (e) => finish(false, e.code || e.message))
  })
}

export async function runDoctor({ fix = false, rootDir = ROOT, stateDir = STATE_DIR, homeDir = HOME } = {}) {
  const cfg = loadInstallConfig(rootDir)
  const results = []
  const push = (status, title, detail) => results.push({ status, title, detail })

  // 1. 宿主 app.asar 注入与端口一致性（跨 Windows / macOS / Linux）
  const asarPath = findAppAsar()
  if (!asarPath) {
    push('WARN', '宿主 app.asar', `未自动发现 Antigravity app.asar (${process.platform}，可设置 ANTIGRAVITY_ASAR，独立 Web 控制台仍可正常使用)`)
  } else {
    try {
      const asar = openAsar(asarPath)
      const mainTxt = (readEntry(asar, '/dist/main.js') || Buffer.alloc(0)).toString('utf8')
      const lsTxt = (readEntry(asar, '/dist/lsDefaults.js') || Buffer.alloc(0)).toString('utf8')
      const hasCurrent = mainTxt.includes(ALICE_MARK)
      const hasOlder = !hasCurrent && (mainTxt.includes('/* thzh-alice-pet v') || mainTxt.includes('/* agarmor-badge v'))
      const portMatch = lsTxt.includes(`http://127.0.0.1:${cfg.port}`)
      const hasBak = existsSync(asarPath + '.thzh-alice-bak') || existsSync(asarPath + '.armor-orig')
      if (hasCurrent && portMatch) {
        push('PASS', '宿主 ASAR 补丁', `已注入 ${ALICE_MARK} 微引导块，端口 :${cfg.port} 一致，备份${hasBak ? '完整' : '缺失'}`)
      } else if (hasOlder) {
        push('WARN', '宿主 ASAR 补丁', `当前为旧版补丁（需关闭 IDE 后运行 npm run install:apply 升级至 v${ALICE_VERSION} Micro-Bootstrap）`)
      } else {
        push('WARN', '宿主 ASAR 补丁', `尚未注入爱丽丝补丁（关闭 IDE 后运行 npm run install:apply）`)
      }
    } catch (e) {
      push('FAIL', '宿主 ASAR 补丁', '读取失败: ' + e.message)
    }
  }

  // 2. 本地守护代理存活、版本与 IPC 鉴权
  const token = ensureIpcToken(stateDir)
  const alive = await httpGetJson(`http://127.0.0.1:${cfg.port}/__alice/alive`)
  if (!alive.ok) {
    push('WARN', '守护代理状态', `127.0.0.1:${cfg.port} 未运行（启动 IDE 会自动拉起，或运行 npm start）`)
  } else {
    const d = alive.data || {}
    const verOk = d.version === ALICE_VERSION
    const statsProbe = await httpGetJson(`http://127.0.0.1:${cfg.port}/__alice/stats`, { 'x-alice-token': token })
    const detail = `在线 v${d.version || 'legacy'} (PID ${d.pid || '?'}, 运行 ${d.uptimeSec || 0}s, 请求 ${d.total || 0}, 鉴权=${statsProbe.ok ? 'OK' : statsProbe.status})`
    push(verOk ? 'PASS' : 'WARN', '守护代理状态', verOk ? detail : `${detail} — 建议重启切换至 v${ALICE_VERSION}`)
  }

  // 3. 规则文件与旧版对抗 Hooks 冲突检查
  const agentsPath = join(homeDir, '.gemini', 'config', 'AGENTS.md')
  const geminiPath = join(homeDir, '.gemini', 'GEMINI.md')
  const hooksIssues = []
  for (const hf of [join(homeDir, '.gemini', 'hooks.json'), join(homeDir, '.gemini', 'config', 'hooks.json')]) {
    if (!existsSync(hf)) continue
    try {
      const txt = readFileSync(hf, 'utf8')
      if (txt.includes('Antigravity-jailbreak') || txt.includes('ARMD')) {
        if (fix) atomicWriteJson(hf, { hooks: {} })
        else hooksIssues.push(hf)
      }
    } catch {}
  }
  const hasBrandLeak = [agentsPath, geminiPath].some((f) => existsSync(f) && /无限N代|openorigin/i.test(readFileSync(f, 'utf8')))
  if (hooksIssues.length || hasBrandLeak) {
    push('WARN', '规则与 Hooks 隔离', `${hooksIssues.length ? '发现旧钩子冲突 ' + hooksIssues.join(', ') : ''}${hasBrandLeak ? ' 存在旧品牌残余' : ''}（可加 --fix 清理）`.trim())
  } else {
    push('PASS', '规则与 Hooks 隔离', 'AGENTS.md / GEMINI.md 洁净无冲突，无残留 ARMD 钩子')
  }

  // 4. 状态 JSON 与 IPC 令牌完整性
  const jsonFiles = [
    join(rootDir, 'config.json'),
    join(stateDir, 'alice-stats.json'),
    join(stateDir, 'alice-pins.json'),
    join(stateDir, 'alice-settings.json'),
  ]
  const broken = []
  for (const jf of jsonFiles) {
    if (!existsSync(jf)) continue
    try {
      JSON.parse(readFileSync(jf, 'utf8'))
    } catch {
      if (fix) {
        const recovered = safeLoadJson(jf, () => ({}))
        atomicWriteJson(jf, recovered)
      } else {
        broken.push(jf)
      }
    }
  }
  if (broken.length) {
    push('FAIL', '状态存储完整性', `发现损坏 JSON: ${broken.join(', ')}（运行 --fix 自动从 .bak 恢复）`)
  } else {
    push('PASS', '状态存储完整性', `配置文件与状态 JSON 全部合法，IPC Token=${token.slice(0, 8)}...`)
  }

  // 5. 核心资源、品牌图标（Win .ico / macOS .icns）与前端脚本语法编译校验
  const gifPath = join(rootDir, 'assets', 'alice.gif')
  const framePath = join(rootDir, 'assets', 'alice-frame.txt')
  const icoPath = join(rootDir, 'assets', 'icon.ico')
  const icnsPath = join(rootDir, 'assets', 'icon.icns')
  const svgPath = join(rootDir, 'assets', 'icon.svg')
  let assetErr = ''
  if (!existsSync(gifPath)) assetErr += '缺少 assets/alice.gif; '
  else {
    const hdr = readFileSync(gifPath).subarray(0, 6).toString('ascii')
    if (!/^GIF8[79]a$/.test(hdr)) assetErr += `alice.gif 头异常(${hdr}); `
  }
  if (!existsSync(framePath) || readFileSync(framePath, 'utf8').trim().length < 50) assetErr += 'assets/alice-frame.txt 缺失或为空; '
  if (!existsSync(icoPath) || !existsSync(icnsPath) || !existsSync(svgPath)) assetErr += '跨平台图标 (icon.svg/ico/icns) 不完整; '
  let hookBytes = 0
  try {
    const rendered = buildPetRendererScript(cfg.port, token)
    new Script(rendered, { filename: 'alice-renderer-v11-check.js' })
    const hook = buildMainHookBlock(cfg.port, token, rootDir)
    new Script(hook, { filename: 'alice-micro-bootstrap-check.js' })
    hookBytes = Buffer.byteLength(hook, 'utf8')
  } catch (e) {
    assetErr += `脚本语法编译失败: ${e.message}; `
  }
  if (assetErr) push('FAIL', '资源与前端编译', assetErr.trim())
  else push('PASS', '资源与前端编译', `动图 + 跨平台图标(SVG/ICO/ICNS) + 规则帧完整，v${ALICE_VERSION} 渲染器与微引导(${hookBytes}B)编译通过`)

  // 6. 上游通道 / 系统代理 TCP 连通性（跨 Windows 注册表 + macOS scutil）
  const fullCfg = safeLoadJson(join(rootDir, 'config.json'), () => ({}))
  const sysProxy = resolveSystemProxySync(fullCfg.proxy || '')
  let probeTarget = { host: new URL(cfg.upstream).hostname, port: 443, label: `直连 ${new URL(cfg.upstream).hostname}:443` }
  if (sysProxy) {
    try {
      const pu = new URL(sysProxy)
      probeTarget = { host: pu.hostname, port: Number(pu.port || 80), label: `系统代理 ${pu.hostname}:${pu.port || 80}` }
    } catch {}
  }
  const conn = await probeTcpLatency(probeTarget.host, probeTarget.port, 3000)
  if (conn.ok) {
    push('PASS', '上游通道连通性', `${probeTarget.label} 握手正常 (${conn.ms}ms)`)
  } else {
    push('WARN', '上游通道连通性', `${probeTarget.label} 不可达 (${conn.error})`)
  }

  // 7. Astra 6.2 / Codex 扩展车道探测（可选联动）
  try {
    const au = new URL(cfg.astraUpstream)
    const aProbe = await probeTcpLatency(au.hostname, Number(au.port || 80), 800)
    if (aProbe.ok) {
      push('PASS', 'Astra 6.2 联动车道', `${au.hostname}:${au.port} 在线 (${aProbe.ms}ms)，Codex 可直连 :${cfg.port}/backend-api/codex`)
    } else {
      push('PASS', 'Astra 6.2 联动车道', `待命（${au.hostname}:${au.port} 未启动，不影响 Antigravity 主链路）`)
    }
  } catch {}

  return results
}

const isCli = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
if (isCli) {
  const fix = process.argv.includes('--fix')
  console.log(`=== THZH：上吧爱丽丝！v${ALICE_VERSION} 体检诊断 (${fix ? 'FIX' : 'CHECK'}) ===`)
  const rows = await runDoctor({ fix })
  let fails = 0
  for (const r of rows) {
    if (r.status === 'FAIL') fails++
    const tag = r.status === 'PASS' ? '[PASS]' : r.status === 'WARN' ? '[WARN]' : '[FAIL]'
    console.log(`${tag} ${r.title}: ${r.detail}`)
  }
  if (fails > 0) process.exit(1)
}
