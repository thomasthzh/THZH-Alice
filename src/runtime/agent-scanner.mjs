/**
 * THZH：上吧爱丽丝！v20.0 — 开箱即用全机运行中 Agent 自动发现器 & 一键光之剑接管引擎
 *
 * 借鉴 cc-switch 的全机掌控效率 + DSH 插件集成思路：
 *  - 异步非阻塞跨平台进程扫描（Windows `tasklist /FO CSV /NH` ~35ms / POSIX `ps -eo pid,comm`），绝不卡死事件循环；
 *  - 交叉核验：运行进程 + 监听端口 + 本地配置指向 (:50100 / :18899) + DSH Cordis 插件态 + Antigravity ASAR/L5 态；
 *  - 一眼看清本机全部在跑 Agent（Antigravity / Codex Desktop & CLI / DSH Desktop & WatchDesk & Portable / Claude Code / MiniMax / StepCode / Cursor）；
 *  - 支持一键打通全机主力 Agent（Antigravity + Codex + DSH + Claude Code），全程原子备份可回滚。
 */
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { IS_WIN } from '../platform.mjs'
import { inspectDshBridge, installDshBridge, uninstallDshBridge } from '../plugins/dsh-bridge/index.mjs'
import { inspectAntigravityPatchState, parseCodexConfigSummary, patchCodexConfigSurgical } from '../agent-config.mjs'
import { readCodexAuth, readMiniMaxAuth } from '../astra-engine.mjs'

const PROCESS_PATTERNS = {
  antigravity: /^(?:antigravity(?:\.exe)?|language_server(?:_windows_x64)?(?:\.exe)?)$/i,
  codex: /^(?:codex(?:\.exe)?|chatgpt(?:\.exe)?|codex-code-mode-host(?:\.exe)?)$/i,
  dsh: /^(?:dsh(?:\.exe)?|dsh-desktop(?:\.exe)?|watchdesk(?:\.exe)?)$/i,
  claude: /^(?:claude(?:\.exe)?|claude-code(?:\.exe)?)$/i,
  minimax: /^(?:mcode(?:\.exe)?|minimax(?:\.exe)?)$/i,
  stepcode: /^(?:stepcode(?:\.exe)?)$/i,
  cursor: /^(?:cursor(?:\.exe)?)$/i,
}

/** 轻量异步抓取本机活跃进程列表（零 PowerShell 冷启动开销） */
export function sampleRunningProcesses({ disabled = false, timeoutMs = 2500 } = {}) {
  if (disabled) return Promise.resolve([])
  return new Promise((resolve) => {
    const cmd = IS_WIN ? 'tasklist' : 'ps'
    const args = IS_WIN ? ['/FO', 'CSV', '/NH'] : ['-eo', 'pid=,comm=']
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve([])
      const rows = []
      for (const line of String(stdout).split(/\r?\n/)) {
        const t = line.trim()
        if (!t) continue
        if (IS_WIN) {
          const m = t.match(/^"([^"]+)","(\d+)"/)
          if (m) rows.push({ name: m[1], pid: Number(m[2]) || 0 })
        } else {
          const m = t.match(/^(\d+)\s+(.+)$/)
          if (m) rows.push({ pid: Number(m[1]) || 0, name: m[2].trim() })
        }
      }
      resolve(rows)
    })
  })
}

function inspectClaudeCode({ claudeHome = '', port = 50100 } = {}) {
  const home = claudeHome || join(homedir(), '.claude')
  const settingsPath = join(home, 'settings.json')
  const installed = existsSync(home) || existsSync(settingsPath)
  let baseUrl = ''
  if (existsSync(settingsPath)) {
    try {
      const j = JSON.parse(readFileSync(settingsPath, 'utf8'))
      baseUrl = String(j?.env?.ANTHROPIC_BASE_URL || j?.apiBaseUrl || '')
    } catch {}
  }
  const wired = baseUrl.includes(`127.0.0.1:${port}`) || baseUrl.includes(`localhost:${port}`)
  return { installed, settingsPath, baseUrl, wired }
}

export function wireClaudeCode({ claudeHome = '', port = 50100, action = 'wire' } = {}) {
  const info = inspectClaudeCode({ claudeHome, port })
  const dir = dirname(info.settingsPath)
  mkdirSync(dir, { recursive: true })
  const bak = `${info.settingsPath}.alice-v20.bak`
  let obj = {}
  if (existsSync(info.settingsPath)) {
    try {
      if (!existsSync(bak)) copyFileSync(info.settingsPath, bak)
      obj = JSON.parse(readFileSync(info.settingsPath, 'utf8')) || {}
    } catch { obj = {} }
  }
  obj.env = obj.env && typeof obj.env === 'object' ? obj.env : {}
  if (action === 'unwire') {
    delete obj.env.ANTHROPIC_BASE_URL
  } else {
    obj.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`
  }
  const tmp = `${info.settingsPath}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  renameSync(tmp, info.settingsPath)
  return { ok: true, agent: 'claude', action, wired: action !== 'unwire', settingsPath: info.settingsPath }
}

/**
 * 全机运行中 Agent 自动发现与光之剑接入态聚合（按「正在运行 > 需修复/冲突 > 已接入 > 未接入 > 未安装」排序）
 */
export async function scanLiveAgents(opts = {}) {
  const now = Date.now()
  const home = homedir()
  const port = Number(opts.port || 50100)
  const compatPort = Number(opts.compatPort || 18899)
  const services = Array.isArray(opts.services) ? opts.services : []
  const procs = Array.isArray(opts.mockProcesses)
    ? opts.mockProcesses
    : await sampleRunningProcesses({ disabled: Boolean(opts.disableProcessScan) })

  const pidsFor = (id) => {
    const re = PROCESS_PATTERNS[id]
    if (!re) return []
    return procs.filter((p) => re.test(p.name)).map((p) => p.pid).filter((n) => n > 0)
  }

  // 1. Antigravity
  const agHome = opts.antigravityHome || join(home, '.gemini', 'antigravity')
  const agPids = pidsFor('antigravity')
  const agSvc = services.find((s) => s.stackId === 'antigravity' || s.port === 9222)
  const agPatch = inspectAntigravityPatchState({ stateDir: opts.stateDir || '', port, asarPath: opts.asarPath || '' })
  const agInstalled = existsSync(agHome) || agPatch.status !== 'not_installed' || agPids.length > 0
  const agRunning = agPids.length > 0 || Boolean(agSvc)
  const agWired = agPatch.status === 'patched'
  const agState = !agInstalled ? 'offline'
    : agPatch.needsRepair ? 'conflict'
      : (agRunning && agWired) ? 'connected'
        : agRunning ? 'running'
          : agWired ? 'ready' : 'running'

  // 2. Codex · Astra
  const codexHome = opts.codexHome || process.env.CODEX_HOME || join(home, '.codex')
  const codexCfgPath = join(codexHome, 'config.toml')
  const codexExists = existsSync(codexCfgPath)
  let codexSum = null
  if (codexExists) {
    try { codexSum = parseCodexConfigSummary(readFileSync(codexCfgPath, 'utf8')) } catch {}
  }
  const codexAuth = readCodexAuth(codexHome)
  const codexPids = pidsFor('codex')
  const codexSvc = services.find((s) => s.stackId === 'codex')
  const codexRunning = codexPids.length > 0 || Boolean(codexSvc)
  const codexWired = Boolean(codexSum?.astraBaseUrl && (codexSum.astraBaseUrl.includes(`:${port}/`) || codexSum.astraBaseUrl.includes(`:${compatPort}/`)))
  const codexState = (!codexExists && !codexRunning) ? 'offline'
    : (codexSum?.hasLoudInstructions) ? 'conflict'
      : (codexRunning && codexWired) ? 'connected'
        : codexRunning ? 'running'
          : codexWired ? 'ready' : 'conflict'

  // 3. DeepSeek Harness (DSH Desktop / WatchDesk / Portable)
  const dshBridge = inspectDshBridge({ dshHome: opts.dshHome || '', port })
  const dshPids = pidsFor('dsh')
  const dshSvc = services.find((s) => s.stackId === 'dsh' || s.port === 19387 || s.port === 13083)
  const dshPortable = existsSync(join(home, 'DSH-Portable-Isolated'))
  const dshRunning = dshPids.length > 0 || Boolean(dshSvc)
  const dshInstalled = dshBridge.installed || dshPortable || dshRunning
  const dshWired = dshBridge.status === 'wired'
  const dshState = !dshInstalled ? 'offline'
    : dshBridge.status === 'legacy_pojia' ? 'conflict'
      : (dshRunning && dshWired) ? 'connected'
        : dshRunning ? 'running'
          : dshWired ? 'ready' : 'conflict'

  // 4. Claude Code
  const claudeInfo = inspectClaudeCode({ claudeHome: opts.claudeHome || '', port })
  const claudePids = pidsFor('claude')
  const claudeRunning = claudePids.length > 0
  const claudeState = (!claudeInfo.installed && !claudeRunning) ? 'offline'
    : (claudeRunning && claudeInfo.wired) ? 'connected'
      : claudeRunning ? 'running'
        : claudeInfo.wired ? 'ready' : 'conflict'

  // 5. MiniMax · M4
  const mmHome = opts.minimaxHome || join(home, '.minimax')
  const mmInstalled = existsSync(mmHome)
  const mmAuth = readMiniMaxAuth(mmHome)
  const mmPids = pidsFor('minimax')
  const mmRunning = mmPids.length > 0
  const mmState = !mmInstalled ? 'offline' : (mmRunning && mmAuth.ok) ? 'connected' : mmAuth.ok ? 'ready' : 'conflict'

  // 6. StepCode / Cursor（本机辅助感知）
  const stepPids = pidsFor('stepcode')
  const cursorPids = pidsFor('cursor')

  const list = [
    {
      id: 'antigravity',
      name: 'Antigravity',
      model: 'Gemini 4 Neon',
      installed: agInstalled,
      running: agRunning,
      wired: agWired,
      state: agState,
      pids: agPids.slice(0, 6),
      processCount: agPids.length,
      port: agSvc?.port || port,
      canWire: true,
      wireLabel: agWired ? '已穿甲' : (agPatch.status === 'unpatched_upgraded' ? '无损续补' : '⚡ 接入光之剑'),
      detail: agWired
        ? `v${agPatch.hostVersion || '?'} · ASAR 已挂钩 :${port}`
        : agPatch.status === 'unpatched_upgraded'
          ? `宿主升级至 v${agPatch.hostVersion} 需续补`
          : (agInstalled ? '尚未注入 :50100 代理补丁' : '未安装'),
    },
    {
      id: 'codex',
      name: 'Codex · Astra',
      model: codexSum?.model || 'gpt-6.3-astra',
      installed: codexExists || codexRunning,
      running: codexRunning,
      wired: codexWired,
      state: codexState,
      pids: codexPids.slice(0, 6),
      processCount: codexPids.length,
      port: codexWired ? (codexSum?.astraBaseUrl?.includes(`:${compatPort}/`) ? compatPort : port) : 0,
      canWire: true,
      wireLabel: codexWired ? (codexSum?.hasLoudInstructions ? '切换低熵帧' : '已穿甲') : '⚡ 接入光之剑',
      detail: codexWired
        ? `${codexSum?.model || 'gpt-6.3-astra'} · 统一网关 :${port}`
        : (!codexAuth.ok && codexExists ? 'OAuth 待登录' : (codexExists ? '当前未指向 :50100 统一网关' : '未安装')),
    },
    {
      id: 'dsh',
      name: 'DeepSeek Harness',
      model: dshBridge.hasAliceProvider ? 'alice-sword / DeepSeek V4' : 'DSH Desktop',
      installed: dshInstalled,
      running: dshRunning,
      wired: dshWired,
      state: dshState,
      pids: dshPids.slice(0, 6),
      processCount: dshPids.length,
      port: dshSvc?.port || 19387,
      canWire: true,
      wireLabel: dshWired ? '已收编' : (dshBridge.status === 'legacy_pojia' ? '⚡ 升级光之剑' : '⚡ 收编 DSH'),
      detail: dshBridge.summary,
      legacyPojia: dshBridge.legacyPojiaPresent,
    },
    {
      id: 'claude',
      name: 'Claude Code',
      model: 'Claude Sonnet / Opus',
      installed: claudeInfo.installed || claudeRunning,
      running: claudeRunning,
      wired: claudeInfo.wired,
      state: claudeState,
      pids: claudePids.slice(0, 6),
      processCount: claudePids.length,
      port: claudeInfo.wired ? port : 0,
      canWire: true,
      wireLabel: claudeInfo.wired ? '已穿甲' : '⚡ 接入光之剑',
      detail: claudeInfo.wired ? `ANTHROPIC_BASE_URL -> :${port}` : (claudeInfo.installed ? '未指向 :50100 代理' : '未安装'),
    },
    {
      id: 'minimax',
      name: 'MiniMax · M4',
      model: 'MiniMax-M4 / Pass3',
      installed: mmInstalled,
      running: mmRunning,
      wired: Boolean(mmInstalled && mmAuth.ok),
      state: mmState,
      pids: mmPids.slice(0, 4),
      processCount: mmPids.length,
      port: 0,
      canWire: false,
      wireLabel: mmAuth.ok ? 'Pass 3 就绪' : '待登录',
      detail: mmAuth.ok ? 'OAuth 有效 · 跨云 Pass 3 兜底槽在线' : (mmInstalled ? 'OAuth 缺失或已过期' : '未安装'),
    },
  ]

  if (stepPids.length > 0) {
    list.push({
      id: 'stepcode',
      name: 'StepCode',
      model: 'Local IDE Agent',
      installed: true,
      running: true,
      wired: false,
      state: 'running',
      pids: stepPids.slice(0, 4),
      processCount: stepPids.length,
      port: 0,
      canWire: false,
      wireLabel: '已发现',
      detail: `运行中 (${stepPids.length} 进程) · 可配 OpenAI 代理 http://127.0.0.1:${port}/v1`,
    })
  }
  if (cursorPids.length > 0) {
    list.push({
      id: 'cursor',
      name: 'Cursor',
      model: 'Local IDE Agent',
      installed: true,
      running: true,
      wired: false,
      state: 'running',
      pids: cursorPids.slice(0, 4),
      processCount: cursorPids.length,
      port: 0,
      canWire: false,
      wireLabel: '已发现',
      detail: `运行中 (${cursorPids.length} 进程) · 可配 OpenAI Base URL http://127.0.0.1:${port}/v1`,
    })
  }

  const weight = { connected: 0, conflict: 1, running: 2, ready: 3, offline: 4 }
  list.sort((a, b) => (b.running - a.running) || ((weight[a.state] ?? 9) - (weight[b.state] ?? 9)))

  const installedList = list.filter((a) => a.installed)
  const runningList = list.filter((a) => a.running)
  const wiredList = list.filter((a) => a.wired)
  const needsActionList = list.filter((a) => a.canWire && a.installed && (!a.wired || a.state === 'conflict'))

  return {
    ok: true,
    scannedAt: now,
    port,
    agents: list,
    summary: {
      total: list.length,
      installed: installedList.length,
      running: runningList.length,
      wired: wiredList.length,
      needsAction: needsActionList.length,
    },
  }
}

/**
 * 一键将指定 Agent（codex / dsh / claude）接入或解除光之剑统一网关
 * （antigravity 需走 install.mjs patchAsar，由调用方传入 repairAntigravity 回调）
 */
export async function wireAgentTarget(agentId, { action = 'wire', port = 50100, codexHome = '', dshHome = '', claudeHome = '', repairAntigravity = null } = {}) {
  const id = String(agentId || '').toLowerCase()
  if (id === 'codex') {
    const res = patchCodexConfigSurgical({
      codexHome: codexHome || undefined,
      gatewayMode: action === 'unwire' ? 'custom' : 'alice-unified',
      baseUrl: action === 'unwire' ? 'https://chatgpt.com/backend-api/codex' : `http://127.0.0.1:${port}/backend-api/codex`,
      clearLoudInstructions: action !== 'unwire',
    })
    return { ...res, agent: 'codex', action }
  }
  if (id === 'dsh') {
    const res = action === 'unwire'
      ? uninstallDshBridge({ dshHome, port, apply: true })
      : installDshBridge({ dshHome, port, apply: true })
    return { ...res, agent: 'dsh', action }
  }
  if (id === 'claude') {
    return wireClaudeCode({ claudeHome, port, action })
  }
  if (id === 'antigravity' && typeof repairAntigravity === 'function') {
    const res = await repairAntigravity()
    return { ...res, agent: 'antigravity', action }
  }
  return { ok: false, agent: id, error: `不支持一键接管的 Agent: ${id}` }
}
