import { existsSync } from 'node:fs'
import { execFile, execSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join } from 'node:path'

const execFileAsync = promisify(execFile)

export const IS_WIN = process.platform === 'win32'
export const IS_MAC = process.platform === 'darwin'

export const PROTECTED_PROCS = /^(?:system|idle|csrss|smss|wininit|winlogon|services|lsass|svchost|explorer|dwm|antigravity|language_server.*|launchd|windowserver|finder|dock|loginwindow|systemd|init)$/i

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

export async function scanListeningServices(selfPort = 50100) {
  const importantPorts = new Set([selfPort, 7890, 7897, 9222, 18899, 3000, 3001, 4000, 5173, 5174, 8000, 8080, 8888, 19387])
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
      '    $p[$_.ProcessId]=@{n=$_.Name;cmd=$_.CommandLine;mem=[math]::Round($_.WorkingSetSize/1MB)}',
      '  }',
      '}',
      '$out=$c|ForEach-Object{$info=$p[$_.OwningProcess];[PSCustomObject]@{port=$_.LocalPort;addr=$_.LocalAddress;pid=$_.OwningProcess;name=if($info){$info.n}else{"unknown"};cmd=if($info){$info.cmd}else{""};mem=if($info){$info.mem}else{0}}};',
      'if($null -eq $out){"[]"}else{$out|ConvertTo-Json -Compress}',
    ].join(' ')
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 5000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
    const parsed = JSON.parse((stdout || '[]').trim() || '[]')
    rawItems.push(...(Array.isArray(parsed) ? parsed : [parsed]))
  } else {
    // macOS / Linux: 使用 lsof + ps 轻量扫描监听端口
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
        const { stdout: psOut } = await execFileAsync('ps', ['-o', 'pid=,rss=,command=', '-p', [...pidSet].join(',')], { timeout: 3000 })
        for (const ln of psOut.split('\n')) {
          const m = ln.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
          if (m) psMap.set(Number(m[1]), { mem: Math.round(Number(m[2]) / 1024), cmd: m[3] })
        }
      } catch {}
    }
    for (const l of listeners) {
      const info = psMap.get(l.pid) || { mem: 0, cmd: '' }
      rawItems.push({ port: l.port, addr: l.addr, pid: l.pid, name: l.name, cmd: info.cmd, mem: info.mem })
    }
  }

  const seen = new Set()
  const services = []
  for (const item of rawItems) {
    if (!item || !item.port || !item.pid) continue
    const dedupKey = `${item.port}:${item.pid}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const name = String(item.name || '').replace(/\.exe$/i, '')
    const cmd = String(item.cmd || '')
    const isImportant = importantPorts.has(item.port) || /node|python|clash|mihomo|antigravity|language_server|go|java|uvicorn|vite|next|codex/i.test(name)
    if (!isImportant) continue
    let project = ''
    const pm = cmd.match(/([A-Za-z0-9_.\-\u4e00-\u9fff]+)[\\\/](?:src|app|dist|package\.json|server|vite|proxy\.mjs|manage\.py|main\.py)/i)
    if (pm) project = pm[1]
    const addr = String(item.addr || '127.0.0.1')
    const exposed = addr === '0.0.0.0' || addr === '::' || addr === '*'
    services.push({ port: item.port, addr, exposed, pid: item.pid, name, project, mem: item.mem || 0, self: item.pid === process.pid })
  }
  services.sort((a, b) => a.port - b.port || a.pid - b.pid)
  return services
}

export async function killLocalProcess(pid) {
  const nPid = Number(pid)
  if (!Number.isInteger(nPid) || nPid === process.pid || nPid <= 4) {
    throw new Error('protected-pid')
  }
  if (IS_WIN) {
    await execFileAsync('taskkill.exe', ['/PID', String(nPid), '/F'], { timeout: 3500, windowsHide: true })
  } else {
    process.kill(nPid, 'SIGTERM')
    setTimeout(() => { try { process.kill(nPid, 'SIGKILL') } catch {} }, 800).unref?.()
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
    if (!/^http:\/\/127\.0\.0\.1:\d+\/?/.test(safeUrl)) throw new Error('invalid-local-url')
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
