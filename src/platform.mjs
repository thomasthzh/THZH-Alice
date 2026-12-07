import { existsSync } from 'node:fs'
import { execFile, execSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'

const execFileAsync = promisify(execFile)

export const IS_WIN = process.platform === 'win32'
export const IS_MAC = process.platform === 'darwin'

export const PROTECTED_PROCS = /^(?:system|idle|csrss|smss|wininit|winlogon|services|lsass|svchost|explorer|dwm|antigravity|language_server.*|deepseek\s*harness|launchd|windowserver|finder|dock|loginwindow|systemd|init)$/i

let CURRENT_USER = ''
try { CURRENT_USER = String(userInfo().username || '').toLowerCase() } catch {}
const FAKE_PROJECT_NAMES = new Set([
  'users', 'home', 'appdata', 'local', 'roaming', 'programs', 'program files',
  'program files (x86)', 'windowsapps', 'resources', 'bin', 'lib', 'node_modules',
  'temp', 'tmp', 'desktop', 'documents', 'downloads', '.codex', '.gemini', '.dsh',
  ...(CURRENT_USER ? [CURRENT_USER] : []),
])

export function findHostAsarCandidates() {
  const envCustom = process.env.ANTIGRAVITY_ASAR || ''
  const home = homedir()
  if (IS_MAC) {
    return [
      envCustom,
      '/Applications/Antigravity.app/Contents/Resources/app.asar',
      join(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app.asar'),
    ].filter(Boolean)
  }
  if (IS_WIN) {
    return [
      envCustom,
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'resources', 'app.asar'),
      'C:\\Program Files\\Antigravity\\resources\\app.asar',
      'C:\\Program Files (x86)\\Antigravity\\resources\\app.asar',
      join(home, 'AppData', 'Local', 'Programs', 'Antigravity', 'resources', 'app.asar'),
    ].filter(Boolean)
  }
  return [
    envCustom,
    '/usr/share/antigravity/resources/app.asar',
    '/opt/Antigravity/resources/app.asar',
    join(home, '.local', 'share', 'Antigravity', 'resources', 'app.asar'),
  ].filter(Boolean)
}

function parseWinProxyServer(srvOut) {
  const m = String(srvOut || '').match(/ProxyServer\s+REG_SZ\s+(.+)/i)
  if (!m) return ''
  let val = m[1].trim()
  if (val.includes('https=')) val = val.match(/https=([^;]+)/)?.[1] || val
  else if (val.includes('http=')) val = val.match(/http=([^;]+)/)?.[1] || val
  if (!val) return ''
  return /^https?:\/\//i.test(val) ? val : 'http://' + val
}

function parseMacScutilProxy(out) {
  const s = String(out || '')
  const parsePair = (enKey, hostKey, portKey) => {
    const en = new RegExp(`${enKey}\\s*:\\s*1`).test(s)
    if (!en) return ''
    const host = s.match(new RegExp(`${hostKey}\\s*:\\s*(\\S+)`))?.[1]
    const port = s.match(new RegExp(`${portKey}\\s*:\\s*(\\d+)`))?.[1]
    if (host && port) return `http://${host}:${port}`
    return ''
  }
  return parsePair('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort') || parsePair('HTTPEnable', 'HTTPProxy', 'HTTPPort') || ''
}

export function resolveSystemProxySync(cfgProxy = '') {
  if (cfgProxy) return cfgProxy.trim()
  const env = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  if (env) return env.trim()
  if (IS_WIN) {
    try {
      const out = execSync('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable', { encoding: 'utf8', timeout: 2000, windowsHide: true })
      if (/0x1/.test(out)) {
        const srv = execSync('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer', { encoding: 'utf8', timeout: 2000, windowsHide: true })
        return parseWinProxyServer(srv)
      }
    } catch {}
  } else if (IS_MAC) {
    try {
      const out = execSync('scutil --proxy', { encoding: 'utf8', timeout: 2000 })
      return parseMacScutilProxy(out)
    } catch {}
  }
  return ''
}

export async function resolveSystemProxyAsync(cfgProxy = '') {
  if (cfgProxy) return cfgProxy.trim()
  const env = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  if (env) return env.trim()
  if (IS_WIN) {
    try {
      const { stdout: en } = await execFileAsync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'], { timeout: 2000, windowsHide: true })
      if (/0x1/.test(en)) {
        const { stdout: srv } = await execFileAsync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { timeout: 2000, windowsHide: true })
        return parseWinProxyServer(srv)
      }
    } catch {}
  } else if (IS_MAC) {
    try {
      const { stdout } = await execFileAsync('scutil', ['--proxy'], { timeout: 2000 })
      return parseMacScutilProxy(stdout)
    } catch {}
  }
  return ''
}

/** 脱敏命令行摘要，防止在 UI 中暴露凭据参数 */
function sanitizeCmdPreview(cmd) {
  const s = String(cmd || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s
    .replace(/(--?(?:token|password|passwd|secret|key|auth)[=\s]+)\S+/gi, '$1***')
    .slice(0, 140)
}

/** 提取真实项目名（严防把当前用户名 thoma / Users / AppData 错当成项目名） */
function extractRealProject(cmd) {
  const s = String(cmd || '')
  const patterns = [
    /[\\\/]([^\\\/\s"':]+)[\\\/](?:src|app|dist|package\.json|server|vite|proxy\.mjs|manage\.py|main\.py|index\.(?:js|mjs|ts))/i,
    /--cwd[=\s]+["']?[^"']*[\\\/]([^\\\/\s"']+)/i,
  ]
  for (const re of patterns) {
    const m = s.match(re)
    if (m && m[1] && !FAKE_PROJECT_NAMES.has(m[1].toLowerCase())) return m[1]
  }
  return ''
}

/**
 * 聚焦 AI Agent 的服务指纹识别：
 * category: 'agent' (AI Agent 核心基础设施) | 'dev' (Agent 拉起的开发预览服务) | 'internal' (IDE 随机内部 IPC 端口)
 */
export function detectServiceStack(name, cmd, port, isSelf = false) {
  const n = String(name || '').toLowerCase()
  const c = String(cmd || '').toLowerCase()
  if (isSelf || /thzh-alice|alice.*proxy\.mjs/.test(c)) {
    return { id: 'alice', label: 'Alice Core', color: '#bfafff', category: 'agent', httpOpenable: true, roleNote: '统一代理内核与指挥舱' }
  }
  if (/agarmor\.mjs|antigravity-jailbreak/.test(c)) {
    return { id: 'legacy-proxy', label: '旧版代理(待切)', color: '#fb7185', category: 'agent', httpOpenable: false, roleNote: '冲突旧版 agarmor，建议切回 Alice' }
  }
  if (/astra-rewrite|codex.*proxy/.test(c) || port === 18899) {
    return { id: 'astra', label: 'Astra 6.2', color: '#38bdf8', category: 'agent', httpOpenable: false, roleNote: 'Codex Responses 改写通道' }
  }
  if (/deepseek\s*harness|dsh-desktop-host/.test(n + ' ' + c) || port === 19387) {
    return { id: 'dsh', label: 'DSH', color: '#38bdf8', category: 'agent', httpOpenable: false, roleNote: 'DeepSeek Harness 桌面宿主' }
  }
  if (/minimax|mcode-tools|mavis/.test(n + ' ' + c)) {
    return { id: 'minimax', label: 'MiniMax M4', color: '#f472b6', category: 'agent', httpOpenable: false, roleNote: 'MiniMax Code (M4 Max) 引擎宿主' }
  }
  if (/ollama|llama-server|vllm/.test(n + ' ' + c) || port === 11434) {
    return { id: 'local-llm', label: 'Local LLM', color: '#34d399', category: 'agent', httpOpenable: false, roleNote: '本地离线大模型兜底' }
  }
  if (port === 9222 && /antigravity|chrome|edge|electron/.test(n + ' ' + c)) {
    return { id: 'cdp', label: 'Agent CDP', color: '#a78bfa', category: 'agent', httpOpenable: true, roleNote: '浏览器/IDE 自动化调试端口' }
  }
  if (/clash|mihomo|sing-box|v2ray|xray/.test(n) || port === 7890 || port === 7897) {
    return { id: 'proxy', label: 'Proxy', color: '#f2c574', category: 'agent', httpOpenable: false, roleNote: '上游网络加速隧道' }
  }
  if (/mcp|modelcontextprotocol/.test(c)) {
    return { id: 'mcp', label: 'MCP Server', color: '#f472b6', category: 'agent', httpOpenable: false, roleNote: 'Agent 工具扩展服务' }
  }
  // Antigravity / language_server 在高位动态区间开的内部随机通信端口默认归类 internal 降噪
  if (/antigravity|language_server|codex-computer-use/.test(n) && port >= 49152) {
    return { id: 'ide-ipc', label: 'IDE IPC', color: '#64748b', category: 'internal', httpOpenable: false, roleNote: 'IDE 内部随机通信端口' }
  }
  if (/vite\b/.test(c) || port === 5173 || port === 5174) {
    return { id: 'vite', label: 'Vite', color: '#a78bfa', category: 'dev', httpOpenable: true, roleNote: '前端热更新预览服务' }
  }
  if (/next\b|next-server/.test(c)) {
    return { id: 'next', label: 'Next.js', color: '#e2e8f0', category: 'dev', httpOpenable: true, roleNote: 'Next.js 全栈预览' }
  }
  if (/nuxt|webpack|rspack|astro|svelte|remix/.test(c)) {
    return { id: 'web', label: 'Web Dev', color: '#38bdf8', category: 'dev', httpOpenable: true, roleNote: 'Web 开发服务器' }
  }
  if (/uvicorn|fastapi|gunicorn|flask|django|manage\.py|streamlit|gradio/.test(c)) {
    return { id: 'pyweb', label: 'Python Web', color: '#facc15', category: 'dev', httpOpenable: true, roleNote: 'Python Web API 服务' }
  }
  if (/postgres|psql/.test(n) || port === 5432) {
    return { id: 'postgres', label: 'PostgreSQL', color: '#60a5fa', category: 'dev', httpOpenable: false, roleNote: '本地数据库' }
  }
  if (/redis/.test(n) || port === 6379) {
    return { id: 'redis', label: 'Redis', color: '#fb7185', category: 'dev', httpOpenable: false, roleNote: '本地缓存服务' }
  }
  if (/mysql|mariadb|mongod/.test(n) || port === 3306 || port === 27017) {
    return { id: 'db', label: 'Database', color: '#34d399', category: 'dev', httpOpenable: false, roleNote: '本地数据库' }
  }
  if (/docker|com\.docker|orbstack|containerd/.test(n) || /docker/.test(c)) {
    return { id: 'docker', label: 'Docker', color: '#38bdf8', category: 'dev', httpOpenable: false, roleNote: '容器运行环境' }
  }
  if (/antigravity|language_server|code|electron/.test(n)) {
    return { id: 'ide-ipc', label: 'IDE / LSP', color: '#64748b', category: 'internal', httpOpenable: false, roleNote: 'IDE 进程端口' }
  }
  if (/python/.test(n)) {
    return { id: 'python', label: 'Python', color: '#facc15', category: 'dev', httpOpenable: port >= 3000 && port <= 9999, roleNote: 'Python 本地服务' }
  }
  if (/node|bun|deno/.test(n)) {
    const httpLike = [3000, 3001, 4000, 4173, 5000, 5173, 5174, 8000, 8080, 8765, 8888, 9000].includes(port) || /serve|server|dev|express|koa|hono|http/.test(c)
    return { id: 'node', label: /bun/.test(n) ? 'Bun' : /deno/.test(n) ? 'Deno' : 'Node.js', color: '#34d399', category: 'dev', httpOpenable: httpLike, roleNote: 'Node 本地服务' }
  }
  if (/go|java|rust|cargo/.test(n)) {
    return { id: 'backend', label: n.toUpperCase().slice(0, 6), color: '#fb923c', category: 'dev', httpOpenable: port >= 3000 && port <= 9999, roleNote: '后端本地服务' }
  }
  return { id: 'tcp', label: 'TCP', color: '#94a3b8', category: 'dev', httpOpenable: [3000, 5173, 8000, 8080, 8888].includes(port), roleNote: '本地监听端口' }
}

export async function scanListeningServices(selfPort = 50100, { includeInternal = false } = {}) {
  const importantPorts = new Set([selfPort, 7890, 7897, 9222, 11434, 18899, 19387, 3000, 3001, 4000, 4173, 5000, 5173, 5174, 5432, 6379, 8000, 8080, 8765, 8888, 9000])
  const rawItems = []

  if (IS_WIN) {
    const psScript = [
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;',
      '$c=@(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue|Where-Object{$_.LocalPort -ge 1024});',
      '$pids=@($c.OwningProcess|Sort-Object -Unique);',
      '$p=@{};',
      'if($pids.Count -gt 0){',
      '  $flt=($pids|ForEach-Object{"ProcessId=$_"}) -join " OR ";',
      '  Get-CimInstance Win32_Process -Filter $flt -ErrorAction SilentlyContinue|ForEach-Object{',
      '    $cpuSec=[math]::Round(([double]$_.KernelModeTime+[double]$_.UserModeTime)/1e7,1);',
      '    $st=if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString("o")}else{""};',
      '    $p[$_.ProcessId]=@{n=$_.Name;cmd=$_.CommandLine;mem=[math]::Round($_.WorkingSetSize/1MB);cpu=$cpuSec;st=$st}',
      '  }',
      '}',
      '$out=$c|ForEach-Object{$info=$p[$_.OwningProcess];[PSCustomObject]@{port=$_.LocalPort;addr=$_.LocalAddress;pid=$_.OwningProcess;name=if($info){$info.n}else{"unknown"};cmd=if($info){$info.cmd}else{""};mem=if($info){$info.mem}else{0};cpu=if($info){$info.cpu}else{0};startTime=if($info){$info.st}else{""}}};',
      'if($null -eq $out){"[]"}else{$out|ConvertTo-Json -Compress}',
    ].join(' ')
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 5000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
    const parsed = JSON.parse((stdout || '[]').trim() || '[]')
    rawItems.push(...(Array.isArray(parsed) ? parsed : [parsed]))
  } else {
    const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'], { timeout: 4000, maxBuffer: 2 * 1024 * 1024 })
    let curPid = 0
    let curName = ''
    const pidSet = new Set()
    const listeners = []
    for (const line of stdout.split('\n')) {
      if (!line) continue
      const tag = line[0]
      const val = line.slice(1)
      if (tag === 'p') { curPid = Number(val) || 0; pidSet.add(curPid) }
      else if (tag === 'c') curName = val
      else if (tag === 'n' && curPid > 0) {
        const m = val.match(/^(.+):(\d+)$/)
        if (!m) continue
        const port = Number(m[2])
        if (port < 1024) continue
        const addr = m[1] === '*' ? '0.0.0.0' : m[1].replace(/^\[|\]$/g, '')
        listeners.push({ pid: curPid, name: curName, addr, port })
      }
    }
    const psMap = new Map()
    if (pidSet.size > 0) {
      try {
        const { stdout: psOut } = await execFileAsync('ps', ['-o', 'pid=,rss=,%cpu=,command=', '-p', [...pidSet].join(',')], { timeout: 3000 })
        for (const ln of psOut.split('\n')) {
          const m = ln.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/)
          if (m) psMap.set(Number(m[1]), { mem: Math.round(Number(m[2]) / 1024), cpu: Number(m[3]) || 0, cmd: m[4] })
        }
      } catch {}
    }
    for (const l of listeners) {
      const info = psMap.get(l.pid) || { mem: 0, cpu: 0, cmd: '' }
      rawItems.push({ port: l.port, addr: l.addr, pid: l.pid, name: l.name, cmd: info.cmd, mem: info.mem, cpu: info.cpu })
    }
  }

  const seen = new Set()
  const services = []
  let internalHidden = 0
  for (const item of rawItems) {
    if (!item || !item.port || !item.pid) continue
    const dedupKey = `${item.port}:${item.pid}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const name = String(item.name || '').replace(/\.exe$/i, '')
    const cmd = String(item.cmd || '')
    const isImportant = importantPorts.has(item.port) || /node|bun|deno|python|clash|mihomo|antigravity|language_server|deepseek|ollama|go|java|uvicorn|vite|next|codex|redis|postgres|docker/i.test(name)
    if (!isImportant) continue
    const addr = String(item.addr || '127.0.0.1')
    const exposed = addr === '0.0.0.0' || addr === '::' || addr === '*'
    const isSelf = item.pid === process.pid
    const stack = detectServiceStack(name, cmd, item.port, isSelf)
    // 默认彻底隐藏 IDE 随机内部通信端口与 clash-verge 高位 IPC 杂项
    if (stack.category === 'internal' || (/clash-verge/i.test(name) && item.port > 40000)) {
      internalHidden++
      if (!includeInternal) continue
    }
    const project = extractRealProject(cmd)
    services.push({
      port: item.port,
      addr,
      exposed,
      pid: item.pid,
      startTime: String(item.startTime || ''),
      name,
      project,
      mem: item.mem || 0,
      cpu: Number(item.cpu || 0),
      stackId: stack.id,
      stack: stack.label,
      stackColor: stack.color,
      category: stack.category,
      roleNote: stack.roleNote || '',
      httpOpenable: stack.httpOpenable,
      cmdPreview: sanitizeCmdPreview(cmd),
      self: isSelf,
    })
  }
  // 标注共享同一 PID 的全部监听端口，让 UI 与操作确认清楚提示“此进程共承载 N 个端口”
  const portsByPid = new Map()
  for (const s of services) {
    if (!portsByPid.has(s.pid)) portsByPid.set(s.pid, [])
    portsByPid.get(s.pid).push(s.port)
  }
  for (const s of services) {
    const arr = portsByPid.get(s.pid) || [s.port]
    s.listenerPorts = arr
    s.listenerCount = arr.length
  }
  const catRank = (c) => (c === 'agent' ? 0 : c === 'dev' ? 1 : 2)
  services.sort((a, b) => Number(b.self) - Number(a.self) || catRank(a.category) - catRank(b.category) || a.port - b.port)
  services.internalHidden = internalHidden
  return services
}

/** 实时校验进程当前启动时间指纹，防止 PID 复用导致误杀无辜进程 */
export async function readProcessStartIdentity(pid) {
  const nPid = Number(pid)
  if (!Number.isInteger(nPid) || nPid <= 4) return null
  try {
    if (IS_WIN) {
      const ps = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${nPid}" -ErrorAction SilentlyContinue; if($p){[PSCustomObject]@{name=$p.Name;startTime=if($p.CreationDate){$p.CreationDate.ToUniversalTime().ToString("o")}else{""}}|ConvertTo-Json -Compress}`
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 2500, windowsHide: true })
      const t = (stdout || '').trim()
      return t ? JSON.parse(t) : null
    }
    const { stdout } = await execFileAsync('ps', ['-o', 'lstart=,comm=', '-p', String(nPid)], { timeout: 2000 })
    const line = (stdout || '').trim()
    if (!line) return null
    return { name: line.split(/\s+/).pop() || '', startTime: line }
  } catch {
    return null
  }
}

/** 连根终结进程树（v14：强制先实时复核进程身份与保护名单，杜绝 PID 竞态误杀） */
export async function killLocalProcess(pid, { tree = true, expectedStartTime = '' } = {}) {
  const nPid = Number(pid)
  if (!Number.isInteger(nPid) || nPid === process.pid || nPid <= 4) {
    throw new Error('protected-pid')
  }
  const live = await readProcessStartIdentity(nPid)
  if (!live) throw new Error('process-not-found')
  const liveName = String(live.name || '').replace(/\.exe$/i, '')
  if (PROTECTED_PROCS.test(liveName)) throw new Error('protected-process')
  if (expectedStartTime && live.startTime && live.startTime !== expectedStartTime) {
    throw new Error('process-identity-changed')
  }
  if (IS_WIN) {
    const args = ['/PID', String(nPid), '/F']
    if (tree) args.push('/T')
    await execFileAsync('taskkill.exe', args, { timeout: 3500, windowsHide: true })
  } else {
    if (tree) {
      try { await execFileAsync('pkill', ['-TERM', '-P', String(nPid)], { timeout: 1200 }) } catch {}
    }
    process.kill(nPid, 'SIGTERM')
    setTimeout(async () => {
      const again = await readProcessStartIdentity(nPid)
      if (!again) return
      if (expectedStartTime && again.startTime && again.startTime !== expectedStartTime) return
      if (tree) { execFile('pkill', ['-KILL', '-P', String(nPid)], () => {}) }
      try { process.kill(nPid, 'SIGKILL') } catch {}
    }, 800).unref?.()
  }
}

/** 防 UNC 路径泄密（阻止 \\attacker\share 触发 NTLM 外泄）及路径合法性校验 */
export function isSafeLocalDirectory(p) {
  const s = String(p || '').trim()
  if (!s) return false
  if (s.startsWith('\\\\') || s.startsWith('//')) return false
  if (IS_WIN && !/^[A-Za-z]:\\/.test(s)) return false
  if (!IS_WIN && !s.startsWith('/')) return false
  return existsSync(s)
}

export function openLocalTarget({ mode, path: targetPath, url: targetUrl }) {
  if (mode === 'web') {
    const safeUrl = String(targetUrl || '').trim()
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/.*)?$/i.test(safeUrl)) throw new Error('invalid-local-url')
    if (IS_WIN) {
      spawn('cmd.exe', ['/c', 'start', '', safeUrl], { detached: true, windowsHide: true, stdio: 'ignore' }).unref?.()
    } else if (IS_MAC) {
      spawn('open', [safeUrl], { detached: true, stdio: 'ignore' }).unref?.()
    } else {
      spawn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' }).unref?.()
    }
    return
  }

  if (!isSafeLocalDirectory(targetPath)) throw new Error('unsafe-or-missing-path')
  if (mode === 'explorer') {
    if (IS_WIN) {
      spawn('explorer.exe', [targetPath], { detached: true, stdio: 'ignore' }).unref?.()
    } else if (IS_MAC) {
      spawn('open', [targetPath], { detached: true, stdio: 'ignore' }).unref?.()
    } else {
      spawn('xdg-open', [targetPath], { detached: true, stdio: 'ignore' }).unref?.()
    }
    return
  }

  if (IS_WIN) {
    const agyExe = join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'Antigravity.exe')
    const bin = existsSync(agyExe) ? agyExe : 'explorer.exe'
    spawn(bin, [targetPath], { detached: true, stdio: 'ignore' }).unref?.()
  } else if (IS_MAC) {
    spawn('open', ['-a', 'Antigravity', targetPath], { detached: true, stdio: 'ignore' }).unref?.()
  } else {
    spawn('xdg-open', [targetPath], { detached: true, stdio: 'ignore' }).unref?.()
  }
}
