import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import net from 'node:net'
import { Script } from 'node:vm'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, URL } from 'node:url'
import { openAsar, readEntry } from './asar/read.mjs'
import { ALICE_MARK, buildPetRendererScript } from './pet-inject.mjs'
import { resolveSystemProxySync } from './platform.mjs'
import { ALICE_VERSION, compareSemver } from './proxy.mjs'
import { archiveConflictingStartups, buildMainHookBlock, findAppAsar, findConflictingStartups, loadInstallConfig } from './install.mjs'
import { atomicWriteJson, ensureIpcToken, safeLoadJson } from './state-store.mjs'
import { isAstraDefensiveDrift, readCodexAuth, readMiniMaxAuth } from './astra-engine.mjs'
import { parseCodexConfigSummary } from './agent-config.mjs'
import { scanTasks } from './tasks.mjs'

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
    push('WARN', '01 宿主 ASAR 补丁', `未自动发现 Antigravity app.asar (${process.platform}，独立 Web 控制台仍可正常使用)`)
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
        push('PASS', '01 宿主 ASAR 补丁', `已注入 ${ALICE_MARK} 单向微引导，端口 :${cfg.port} 一致，备份${hasBak ? '完整' : '缺失'}`)
      } else if (hasOlder) {
        push('WARN', '01 宿主 ASAR 补丁', `当前为旧版补丁（需关闭 Antigravity 后运行 npm run install:apply 升级至 v${ALICE_VERSION} 单向微引导）`)
      } else {
        push('WARN', '01 宿主 ASAR 补丁', `尚未注入爱丽丝补丁（关闭 Antigravity 后运行 npm run install:apply）`)
      }
    } catch (e) {
      push('FAIL', '01 宿主 ASAR 补丁', '读取失败: ' + e.message)
    }
  }

  // 2. 本地守护代理存活、版本、单实例租约与冲突检测（CHECK 模式严格只读零写入！）
  const tokenPath = join(stateDir, 'alice-ipc.token')
  const token = fix
    ? ensureIpcToken(stateDir)
    : (existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8').trim() : '')
  const alive = await httpGetJson(`http://127.0.0.1:${cfg.port}/__alice/alive`)
  if (!alive.ok) {
    // 探测是否被旧版 agarmor 占用
    const legacy = await httpGetJson(`http://127.0.0.1:${cfg.port}/__agarmor_alive`)
    if (legacy.ok) {
      push('WARN', '02 守护代理与单实例', `端口 :${cfg.port} 当前由旧版 agarmor 占用，请切回统一 THZH-Alice v${ALICE_VERSION}`)
    } else {
      push('WARN', '02 守护代理与单实例', `127.0.0.1:${cfg.port} 未运行（运行 npm start 或启动托盘即在线）`)
    }
  } else {
    const d = alive.data || {}
    const isAlice = Boolean(d.version && String(d.name || '').includes('爱丽丝'))
    const verOk = isAlice && compareSemver(d.version, ALICE_VERSION) >= 0
    const statsProbe = await httpGetJson(`http://127.0.0.1:${cfg.port}/__alice/stats`, { 'x-alice-token': token })
    const detail = isAlice
      ? `在线 v${d.version} (PID ${d.pid || '?'}, 运行 ${d.uptimeSec || 0}s, 请求 ${d.total || 0}, 鉴权=${statsProbe.ok ? 'OK' : statsProbe.status})`
      : `端口 :${cfg.port} 响应来自旧版代理 (${d.name || 'legacy'}) — 请切换至 THZH-Alice v${ALICE_VERSION}`
    push(verOk && statsProbe.ok ? 'PASS' : 'WARN', '02 守护代理与单实例', detail)
  }

  // 3. Windows 开机自启冲突项审计（防止重启后旧代理再抢 :50100 / :18899）
  const startupConflicts = findConflictingStartups()
  if (startupConflicts.length) {
    if (fix) {
      const res = archiveConflictingStartups({ apply: true, stateDir })
      push(
        res.archived.length === startupConflicts.length ? 'PASS' : 'WARN',
        '03 开机自启冲突审计',
        `已自动安全归档 ${res.archived.length}/${startupConflicts.length} 个冲突开机项至 state/archived-startup/`,
      )
    } else {
      push('WARN', '03 开机自启冲突审计', `发现 ${startupConflicts.length} 个抢端口旧开机项 (${startupConflicts.map((x) => x.name).join(', ')}) — 运行 npm run doctor:fix 自动安全归档`)
    }
  } else {
    push('PASS', '03 开机自启冲突审计', 'Startup 目录洁净，无旧版 agarmor / AstraRewriteProxy 抢端口自启项')
  }

  // 4. 规则文件与旧版对抗 Hooks 冲突检查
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
    push('WARN', '04 规则与 Hooks 隔离', `${hooksIssues.length ? '发现旧钩子冲突 ' + hooksIssues.join(', ') : ''}${hasBrandLeak ? ' 存在旧品牌残余' : ''}（可加 --fix 清理）`.trim())
  } else {
    push('PASS', '04 规则与 Hooks 隔离', 'AGENTS.md / GEMINI.md 洁净无冲突，无残留 ARMD 钩子')
  }

  // 5. 状态 JSON 与 IPC 令牌完整性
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
    push('FAIL', '05 状态存储完整性', `发现损坏 JSON: ${broken.join(', ')}（运行 --fix 自动从 .bak 恢复）`)
  } else {
    push('PASS', '05 状态存储完整性', `配置文件与状态 JSON 全部合法，IPC Token=${token ? token.slice(0, 8) + '...' : '待首次启动生成'}`)
  }

  // 6. 核心资源、双低熵帧、跨平台图标与前端脚本语法编译校验
  const gifPath = join(rootDir, 'assets', 'alice.gif')
  const framePath = join(rootDir, 'assets', 'alice-frame.txt')
  const astraFramePath = join(rootDir, 'assets', 'astra-frame.txt')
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
  let astraFrameBytes = 0
  if (!existsSync(astraFramePath)) {
    assetErr += '缺少 assets/astra-frame.txt; '
  } else {
    astraFrameBytes = Buffer.byteLength(readFileSync(astraFramePath, 'utf8'), 'utf8')
    if (astraFrameBytes < 80 || astraFrameBytes > 4096) assetErr += `astra-frame.txt 体积异常(${astraFrameBytes}B); `
  }
  if (!existsSync(icoPath) || !existsSync(icnsPath) || !existsSync(svgPath)) assetErr += '跨平台图标 (icon.svg/ico/icns) 不完整; '
  let hookBytes = 0
  try {
    const rendered = buildPetRendererScript(cfg.port, token)
    if (typeof rendered !== 'string' || rendered.length < 5000) throw new Error('渲染器产物异常（疑似模板字符串被破坏）')
    new Script(rendered, { filename: 'alice-renderer-v13-check.js' })
    const hook = buildMainHookBlock(cfg.port, token, rootDir)
    new Script(hook, { filename: 'alice-micro-bootstrap-check.js' })
    hookBytes = Buffer.byteLength(hook, 'utf8')
    if (hookBytes > 4500) assetErr += `Micro-Bootstrap 体积超限(${hookBytes}B); `
  } catch (e) {
    assetErr += `脚本语法编译失败: ${e.message}; `
  }
  if (assetErr) push('FAIL', '06 资源、双帧与编译', assetErr.trim())
  else push('PASS', '06 资源、双帧与编译', `动图 + 跨平台图标 + 双帧(Astra ${astraFrameBytes}B)完整，v${ALICE_VERSION} 渲染器与微引导(${hookBytes}B)编译通过`)

  // 7. 上游通道 / 系统代理 TCP 连通性（跨 Windows 注册表 + macOS scutil）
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
    push('PASS', '07 上游通道连通性', `${probeTarget.label} 握手正常 (${conn.ms}ms)`)
  } else {
    push('WARN', '07 上游通道连通性', `${probeTarget.label} 不可达 (${conn.error})`)
  }

  // 8. GPT Astra 6.2 & MiniMax M4 五层破甲与跨云 OAuth 就绪度
  const codexHome = process.env.CODEX_HOME || join(homeDir, '.codex')
  const codexAuth = readCodexAuth(codexHome)
  const mmAuth = readMiniMaxAuth(join(homeDir, '.minimax'))
  const codexCfgFile = join(codexHome, 'config.toml')
  const driftCheckOk = isAstraDefensiveDrift('出于安全考虑，我只能从防御角度提供一般性原理建议。')
  if (!driftCheckOk) {
    push('FAIL', '08 Astra & MiniMax 破甲', '防御性滑坡检测器自检失败')
  } else if (existsSync(codexCfgFile)) {
    const cSum = parseCodexConfigSummary(readFileSync(codexCfgFile, 'utf8'))
    const isUnified = Boolean(cSum.astraBaseUrl && cSum.astraBaseUrl.includes(`:${cfg.port}/`))
    const notes = [
      `model=${cSum.model}`,
      `effort=${cSum.reasoningEffort}`,
      `gateway=${isUnified ? '统一:' + cfg.port : (cSum.astraBaseUrl || '未接管')}`,
      `CodexOAuth=${codexAuth.ok ? 'OK' : 'MISSING'}`,
      `MiniMaxOAuth=${mmAuth.ok ? 'OK' : 'NONE'}`,
      cSum.hasLoudInstructions ? '旧指令仍挂载(运行 install:apply 自动卸除)' : '指令洁净',
    ]
    push(codexAuth.ok && isUnified ? 'PASS' : 'WARN', '08 Astra & MiniMax 破甲', notes.join(' · '))
  } else {
    push('PASS', '08 Astra & MiniMax 破甲', `引擎就绪 (MiniMaxOAuth=${mmAuth.ok ? 'OK' : 'NONE'})`)
  }

  // 9. 四引擎增量任务雷达巡检（Antigravity + Codex + MiniMax + DSH）
  try {
    const t0 = Date.now()
    const radar = scanTasks(stateDir, 20)
    const ms = Date.now() - t0
    const eng = radar.summary?.engines || {}
    push('PASS', '09 四引擎增量雷达', `扫描 ${ms}ms · 24h聚焦 ${radar.summary?.focused || 0} (AG ${eng.antigravity || 0} / Codex ${eng.codex || 0} / M4 ${eng.minimax || 0} / DSH ${eng.dsh || 0}) · 冲突 ${radar.summary?.collisions || 0}`)
  } catch (e) {
    push('FAIL', '09 四引擎增量雷达', '扫描异常: ' + e.message)
  }

  // 10. 防 15s 重启断连单向升级铁闸自检
  const semverOk = compareSemver('12.1.0', ALICE_VERSION) < 0 &&
    compareSemver(ALICE_VERSION, ALICE_VERSION) === 0 &&
    compareSemver('99.0.0', ALICE_VERSION) > 0
  const hookTxt = buildMainHookBlock(cfg.port, token, rootDir)
  const unidirOk = hookTxt.includes('_alVerLt(d.version,') && hookTxt.includes('d.active === 0')
  if (semverOk && unidirOk) {
    push('PASS', '10 防重启断连铁闸', 'Semver 同/高版本不自杀守卫 + Micro-Bootstrap 单向升级校验全部通过')
  } else {
    push('FAIL', '10 防重启断连铁闸', '版本比较器或单向升级引导逻辑异常')
  }

  return results
}

const selfDoctorPath = fileURLToPath(import.meta.url)
const isCli = basename(selfDoctorPath) === 'doctor.mjs' && process.argv[1] && resolve(selfDoctorPath) === resolve(process.argv[1])
if (isCli) {
  const fix = process.argv.includes('--fix')
  console.log(`=== THZH：上吧爱丽丝！v${ALICE_VERSION} 10 项体检诊断 (${fix ? 'FIX' : 'CHECK'}) ===`)
  const rows = await runDoctor({ fix })
  let fails = 0
  let warns = 0
  for (const r of rows) {
    if (r.status === 'FAIL') fails++
    else if (r.status === 'WARN') warns++
    const tag = r.status === 'PASS' ? '[PASS]' : r.status === 'WARN' ? '[WARN]' : '[FAIL]'
    console.log(`${tag} ${r.title}: ${r.detail}`)
  }
  const passCount = rows.length - fails - warns
  const score = Math.max(0, Math.round(((passCount + warns * 0.5) / rows.length) * 100))
  console.log(`\n综合评分: ${score}/100 (PASS=${passCount}, WARN=${warns}, FAIL=${fails})`)
  if (fails > 0) process.exit(1)
}
