import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname, normalize } from 'node:path'
import { homedir } from 'node:os'
import { atomicWriteJson, safeLoadJson } from './state-store.mjs'

// Node 22+ 原生内置 node:sqlite；Node 18/20 自动优雅降级为 transcript 解析
let DatabaseSync = null
try {
  const mod = await import('node:sqlite')
  DatabaseSync = mod.DatabaseSync || null
} catch {}

const HOME = homedir()
const DEFAULT_BRAIN_DIR = join(HOME, '.gemini', 'antigravity', 'brain')
const DEFAULT_CONV_DIR = join(HOME, '.gemini', 'antigravity', 'conversations')
const DEFAULT_CODEX_SESSIONS_DIR = join(process.env.CODEX_HOME || join(HOME, '.codex'), 'sessions')
const RECENT_DONE_WINDOW_MS = 4 * 3600 * 1000
const ACTIVE_SUBAGENT_WINDOW_MS = 3600 * 1000
const DEFAULT_FOCUS_WINDOW_MS = 24 * 3600 * 1000

const WORKSPACE_PALETTE = [
  '#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185',
  '#22d3ee', '#f472b6', '#818cf8', '#4ade80', '#fb923c',
]

// id -> { mtime, cachedAt, isSubagent, title, workspace, workspacePath, branch, turns, state, stateNote, lastTool, recentTools, tailObjs }
const metaCache = new Map()
const codexCache = new Map()
const gitStatusCache = new Map() // wsPath -> { at, branch, dirty }

export function clearTaskCache() {
  metaCache.clear()
  codexCache.clear()
  gitStatusCache.clear()
}

function hashColor(str) {
  let h = 0
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0
  return WORKSPACE_PALETTE[Math.abs(h) % WORKSPACE_PALETTE.length]
}

export function loadPins(stateDir) {
  return safeLoadJson(join(stateDir, 'alice-pins.json'), () => ({ pins: {}, aliases: {} }))
}

export function savePins(stateDir, data) {
  atomicWriteJson(join(stateDir, 'alice-pins.json'), data)
}

/** 轻量 10s 缓存读取真实工作区 Git 分支与未提交改动文件数（对标 T3 Code） */
function readGitDirtyCached(wsPath, nowMs) {
  if (!wsPath || !existsSync(join(wsPath, '.git'))) return { branch: '', dirty: 0 }
  const hit = gitStatusCache.get(wsPath)
  if (hit && nowMs - hit.at < 10000) return hit
  let branch = ''
  let dirty = 0
  try {
    const out = execFileSync('git', ['-C', wsPath, 'status', '--porcelain=v1', '-b'], {
      encoding: 'utf8',
      timeout: 800,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const lines = out.split(/\r?\n/).filter(Boolean)
    if (lines[0]?.startsWith('## ')) {
      const m = lines[0].match(/^##\s+([^\s.]+)/)
      if (m && m[1] !== 'HEAD') branch = m[1]
    }
    dirty = Math.max(0, lines.length - 1)
  } catch {}
  const res = { at: nowMs, branch, dirty }
  gitStatusCache.set(wsPath, res)
  return res
}

/** 跨平台路径规范化：保留 Windows 盘符与 macOS/Linux POSIX 绝对路径，过滤临时/缓存目录 */
export function normalizeWorkspacePath(rawPath) {
  let p = String(rawPath || '').trim()
  if (!p) return { name: '', path: '' }
  if (/^file:\/\//i.test(p)) {
    p = p.replace(/^file:\/\//i, '')
    try { p = decodeURIComponent(p) } catch {}
    if (/^\/+[A-Za-z]:/.test(p)) p = p.replace(/^\/+/, '')
  }
  const isWinDrive = /^[A-Za-z]:[\\\/]/.test(p)
  if (isWinDrive) {
    p = p.replace(/\//g, '\\').replace(/[\\]+$/, '')
  } else {
    p = p.replace(/\\/g, '/').replace(/\/+$/, '')
    if (!p.startsWith('/')) p = '/' + p
  }
  if (/(?:\.gemini|\.codex|node_modules|[\\\/]Temp[\\\/]|[\\\/]AppData[\\\/]|\/var\/folders\/|\/Library\/Caches\/|\/private\/tmp\/)/i.test(p)) {
    return { name: '', path: '' }
  }
  const sysPath = isWinDrive ? p : normalize(p)
  try {
    if (existsSync(sysPath) && statSync(sysPath).isFile()) {
      p = isWinDrive ? p.replace(/[\\][^\\]+$/, '') : dirname(p)
    }
  } catch {}
  let name = isWinDrive ? (p.split('\\').pop() || '') : (p.split('/').pop() || '')
  if (!name || /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|txt|py|html|css|log|png|jpg|gif|exe|dll|db|app)$/i.test(name)) {
    p = isWinDrive ? p.replace(/[\\][^\\]+$/, '') : p.replace(/\/[^/]+$/, '')
    name = isWinDrive ? (p.split('\\').pop() || '') : (p.split('/').pop() || '')
  }
  if (!name || /^[A-Za-z]:\\?$/.test(p) || p === '/' || /^(?:Users|home|Desktop|Documents|Projects|Workspaces?|Code|dev|src|dist)$/i.test(name)) {
    return { name: '', path: '' }
  }
  const finalCheckPath = isWinDrive ? p : normalize(p)
  return { name, path: existsSync(finalCheckPath) ? finalCheckPath : '' }
}

function readDbMeta(dbPath) {
  if (!DatabaseSync || !existsSync(dbPath)) return null
  let db = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const stepRow = db.prepare('SELECT count(*) as c FROM steps').get()
    const stepsCount = Number(stepRow?.c || 0)
    const blobRow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get()
    let workspacePath = ''
    let workspaceName = ''
    let branch = ''
    if (blobRow?.data) {
      const raw = Buffer.from(blobRow.data).toString('utf8')
      const uriMatch = raw.match(/file:\/\/\/((?:[A-Za-z](?::|%3A))?[^\x00-\x1f\s"'<>|)\]]+)/i)
      if (uriMatch) {
        let p = uriMatch[1]
        try { p = decodeURIComponent(p) } catch {}
        if (!/^[A-Za-z]:/.test(p) && !p.startsWith('/')) p = '/' + p
        const norm = normalizeWorkspacePath(p)
        workspacePath = norm.path
        workspaceName = norm.name
      }
      const gitMatch = raw.match(/\.git"[^A-Za-z0-9_\/-]*([A-Za-z0-9_.\-\/]{2,40})/)
      if (gitMatch) branch = gitMatch[1]
    }
    return { stepsCount, workspacePath, workspaceName, branch }
  } catch {
    return null
  } finally {
    try { db?.close() } catch {}
  }
}

function extractWorkspaceFallback(text) {
  let decoded = String(text || '')
  try {
    if (decoded.includes('%3A') || decoded.includes('%2F')) decoded = decodeURIComponent(decoded)
  } catch {}
  const uriMatch = decoded.match(/file:\/\/\/((?:[A-Za-z]:)?[^\s"'<>|)\]]+)/i)
  if (uriMatch) {
    let p = uriMatch[1]
    if (!/^[A-Za-z]:/.test(p) && !p.startsWith('/')) p = '/' + p
    const norm = normalizeWorkspacePath(p)
    if (norm.name) return norm
  }
  const winPaths = decoded.match(/[A-Za-z]:[\\\/][^"'<>\r\n\t|?*]+/g) || []
  for (const raw of winPaths) {
    const cleaned = raw.replace(/[),.;:]+$/, '')
    const norm = normalizeWorkspacePath(cleaned)
    if (norm.name) return norm
  }
  const posixPaths = decoded.match(/\/(?:Users|home|workspace|Volumes|opt|srv)\/[^"'<>\r\n\t|?*\s]+/g) || []
  for (const raw of posixPaths) {
    const cleaned = raw.replace(/[),.;:]+$/, '')
    const norm = normalizeWorkspacePath(cleaned)
    if (norm.name) return norm
  }
  return { name: '通用会话', path: '' }
}

function cleanPreview(s) {
  let t = String(s || '')
  const req = t.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)
  if (req) t = req[1]
  t = t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return t.slice(0, 72)
}

function readHeadSnippet(filePath, size) {
  const fd = openSync(filePath, 'r')
  try {
    const len = Math.min(size, 12288)
    const buf = Buffer.allocUnsafe(len)
    readSync(fd, buf, 0, len, 0)
    return buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function readProgressiveTail(filePath, size) {
  const fd = openSync(filePath, 'r')
  try {
    let tailStr = ''
    let tailObjs = []
    for (const win of [16384, 65536]) {
      const len = Math.min(size, win)
      const buf = Buffer.allocUnsafe(len)
      readSync(fd, buf, 0, len, size - len)
      tailStr = buf.toString('utf8')
      const lines = tailStr.split('\n').filter(Boolean)
      const parsed = []
      for (let i = lines.length - 1; i >= 0 && parsed.length < 8; i--) {
        try { parsed.push(JSON.parse(lines[i])) } catch {}
      }
      if (parsed.length > 0 || len >= size) {
        tailObjs = parsed
        break
      }
    }
    return { tailStr, tailObjs }
  } finally {
    closeSync(fd)
  }
}

const TOOL_LABELS = {
  run_command: '终端执行',
  exec: '终端执行',
  shell: '终端执行',
  edit_file: '编辑代码',
  apply_patch: '编辑代码',
  write_file: '写入文件',
  read_file: '读取代码',
  search_web: '网络检索',
  invoke_subagent: '调度子代理',
  ask_question: '等待决策',
  notify_user: '等待审阅',
  browser_subagent: '浏览器操作',
}

function extractRecentTools(tailObjs) {
  const out = []
  for (const obj of (tailObjs || [])) {
    const calls = Array.isArray(obj?.tool_calls) ? obj.tool_calls : []
    for (const tc of calls) {
      const raw = String(tc?.name || '').trim()
      if (!raw || raw === 'update_steps' || raw === 'update_focus') continue
      const label = TOOL_LABELS[raw] || raw.slice(0, 16)
      if (!out.includes(label)) out.push(label)
      if (out.length >= 3) return out
    }
  }
  return out
}

export function detectSessionState(tailObjs, mtime, nowMs = Date.now()) {
  const ageMs = nowMs - mtime
  const recentTools = extractRecentTools(tailObjs)
  const lastTool = recentTools[0] || ''
  if (!tailObjs || !tailObjs.length) return { state: ageMs < 25000 ? 'running' : 'done', stateNote: '', lastTool, recentTools }

  const lastObj = tailObjs[0]
  const toolCalls = Array.isArray(lastObj.tool_calls) ? lastObj.tool_calls : []

  // 修复僵尸 asking：ask_question / notify_user 超过 45 分钟自动过期回落 done
  if (toolCalls.some((tc) => tc.name === 'ask_question')) {
    if (ageMs < 45 * 60000) return { state: 'asking', stateNote: '等待你的选择', lastTool: TOOL_LABELS.ask_question, recentTools }
    return { state: 'done', stateNote: '', lastTool, recentTools }
  }
  if (toolCalls.some((tc) => tc.name === 'notify_user' && (tc.arguments?.BlockedOnUser === true || tc.args?.BlockedOnUser === true))) {
    if (ageMs < 45 * 60000) return { state: 'asking', stateNote: '等待你审阅放行', lastTool: TOOL_LABELS.notify_user, recentTools }
    return { state: 'done', stateNote: '', lastTool, recentTools }
  }
  if (lastObj.status === 'RUNNING' || lastObj.type === 'USER_INPUT' || toolCalls.length > 0) {
    if (ageMs < 90000) return { state: 'running', stateNote: lastTool || '正在执行步骤', lastTool, recentTools }
  }
  // 修复 11 小时旧报错永久卡 asking：仅 20 分钟内的报错需要立即关注
  if (lastObj.status === 'ERROR' || lastObj.type === 'ERROR_MESSAGE') {
    if (ageMs < 20 * 60000) return { state: 'asking', stateNote: '遇到异常需关注', lastTool, recentTools }
  }
  if (lastObj.type === 'PLANNER_RESPONSE' && lastObj.status === 'DONE') {
    const tailText = String(lastObj.content || '').trim().slice(-140)
    if (ageMs < 600000 && /(请确认|请先确认|需要你确认|选哪个|是否继续|要不要现在)/.test(tailText)) {
      return { state: 'asking', stateNote: '等待你确认决策', lastTool, recentTools }
    }
  }
  return { state: 'done', stateNote: '', lastTool, recentTools }
}

/** 新增 Codex / Astra 6.2 会话适配器（扫描近 7 天 ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl） */
function scanCodexSessions(codexSessionsDir, nowMs, pins, aliases) {
  const out = []
  if (!codexSessionsDir || !existsSync(codexSessionsDir)) return out
  const files = []
  const cutoffMs = nowMs - 7 * 24 * 3600 * 1000

  const walk = (dir, depth = 0) => {
    if (depth > 3) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        walk(full, depth + 1)
      } else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try {
          const st = statSync(full)
          if (st.mtimeMs >= cutoffMs) files.push({ full, name: e.name, mtime: st.mtimeMs, size: st.size })
        } catch {}
      }
    }
  }
  walk(codexSessionsDir, 0)
  files.sort((a, b) => b.mtime - a.mtime)

  for (const f of files.slice(0, 24)) {
    const idMatch = f.name.match(/([0-9a-f-]{36})\.jsonl$/i)
    const id = 'codex:' + (idMatch ? idMatch[1] : f.name.replace(/\.jsonl$/, ''))
    let cached = codexCache.get(id)
    if (!cached || cached.mtime !== f.mtime) {
      let cwd = ''
      let title = ''
      let model = 'gpt-6.2-astra'
      let lastTool = ''
      let runningHint = false
      let turns = 1
      try {
        const head = readHeadSnippet(f.full, f.size)
        for (const ln of head.split('\n').slice(0, 25)) {
          if (!ln.trim()) continue
          try {
            const j = JSON.parse(ln)
            if (j.type === 'session_meta' && j.payload) {
              if (j.payload.cwd && !cwd) cwd = String(j.payload.cwd)
              if (j.payload.model) model = String(j.payload.model)
            }
            if (!title && j.type === 'event_msg' && j.payload?.type === 'user_message' && j.payload?.message) {
              title = cleanPreview(j.payload.message)
            }
            if (!title && j.type === 'response_item' && j.payload?.role === 'user') {
              const txt = Array.isArray(j.payload.content)
                ? j.payload.content.map((p) => p?.text || '').join(' ')
                : String(j.payload.content || '')
              const cleaned = cleanPreview(txt)
              if (cleaned && !cleaned.startsWith('#') && !cleaned.includes('AGENTS.md')) title = cleaned
            }
          } catch {}
        }
        const tail = readProgressiveTail(f.full, f.size)
        turns = Math.max(1, Math.round(f.size / 6500))
        for (const obj of tail.tailObjs) {
          if (obj.type === 'event_msg' && obj.payload?.type === 'task_started') runningHint = true
          if (obj.type === 'event_msg' && obj.payload?.type === 'task_complete') { runningHint = false; break }
          if (obj.type === 'response_item' && obj.payload?.type === 'function_call' && obj.payload?.name) {
            lastTool = TOOL_LABELS[obj.payload.name] || obj.payload.name.slice(0, 14)
          }
        }
      } catch {}

      const wsNorm = cwd ? normalizeWorkspacePath(cwd) : { name: 'Codex 工作区', path: '' }
      cached = {
        mtime: f.mtime,
        title: title || ('Codex 会话 ' + id.slice(6, 14)),
        workspace: wsNorm.name || 'Codex 工作区',
        workspacePath: wsNorm.path || '',
        model,
        turns,
        lastTool,
        runningHint,
      }
      codexCache.set(id, cached)
    }

    const ageMs = nowMs - f.mtime
    const state = (cached.runningHint && ageMs < 90000) ? 'running' : 'done'
    const recentCutoff = nowMs - RECENT_DONE_WINDOW_MS
    out.push({
      id,
      engine: 'codex',
      engineLabel: 'Codex · Astra',
      agent: 'codex',
      agentLabel: 'Codex · Astra',
      title: aliases[id] || cached.title,
      workspace: cached.workspace,
      workspacePath: cached.workspacePath,
      workspaceKey: (cached.workspacePath || cached.workspace).toLowerCase(),
      branch: '',
      color: hashColor(cached.workspace),
      mtime: Math.round(f.mtime),
      turns: cached.turns,
      state,
      stateNote: state === 'running' ? (cached.lastTool || '推理/执行中') : '',
      lastTool: cached.lastTool,
      recentTools: cached.lastTool ? [cached.lastTool] : [],
      isSubagent: false,
      isRecentDone: state === 'done' && f.mtime >= recentCutoff,
      pinned: Boolean(pins[id]),
    })
  }
  return out
}

export function scanTasks(stateDir, limit = 40, opts = {}) {
  const brainDir = opts.brainDir || DEFAULT_BRAIN_DIR
  const convDir = opts.convDir || DEFAULT_CONV_DIR
  // 测试传入自定义 brainDir 时默认不混入宿主机真实 codexSessionsDir，保持测试隔离！
  const codexDir = opts.codexSessionsDir !== undefined
    ? opts.codexSessionsDir
    : (opts.brainDir ? '' : DEFAULT_CODEX_SESSIONS_DIR)
  const includeSubagents = Boolean(opts.includeSubagents)
  const includeArchived = Boolean(opts.includeArchived)
  const nowMs = opts.nowMs ?? Date.now()
  const { pins, aliases } = loadPins(stateDir)

  const rows = []
  let activeSubagentCount = 0
  let subagentRunning = 0

  if (existsSync(brainDir)) {
    const dirs = readdirSync(brainDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^[0-9a-f-]{36}$/i.test(d.name))

    for (const d of dirs) {
      const id = d.name
      const transcript = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
      const dbFile = join(convDir, id + '.db')
      const walFile = join(convDir, id + '.db-wal')
      let mtime = 0
      try { mtime = statSync(join(brainDir, id)).mtimeMs } catch {}
      for (const f of [transcript, dbFile, walFile]) {
        try {
          if (existsSync(f)) {
            const t = statSync(f).mtimeMs
            if (t > mtime) mtime = t
          }
        } catch {}
      }

      let cached = metaCache.get(id)
      const ttlExpired = cached && (cached.state === 'running' || cached.state === 'asking') && (nowMs - cached.cachedAt > 5000)
      if (!cached || cached.mtime !== mtime) {
        let hasTranscript = existsSync(transcript)
        let headStr = ''
        let headLines = []
        let title = ''
        let hasUserInput = false
        let trSize = 0

        if (hasTranscript) {
          try {
            trSize = statSync(transcript).size
            headStr = readHeadSnippet(transcript, trSize)
            headLines = headStr.split('\n').filter(Boolean)
            for (const line of headLines.slice(0, 12)) {
              try {
                const obj = JSON.parse(line)
                if (obj.type === 'USER_INPUT') {
                  hasUserInput = true
                  if (obj.content && !title) title = cleanPreview(obj.content)
                }
              } catch {}
            }
          } catch {
            hasTranscript = false
          }
        }

        const isSubagent = hasTranscript ? !hasUserInput : !existsSync(dbFile)
        let subTitle = title
        if (isSubagent && !subTitle && headLines.length) {
          try {
            const first = JSON.parse(headLines[0])
            if (first?.content) subTitle = cleanPreview(first.content)
          } catch {}
        }

        const dbMeta = isSubagent ? null : readDbMeta(dbFile)
        let workspace = isSubagent ? '子代理 (Subagent)' : (dbMeta?.workspaceName || '通用会话')
        let workspacePath = dbMeta?.workspacePath || ''
        const branch = dbMeta?.branch || ''
        let turns = dbMeta?.stepsCount || 0
        let state = 'done'
        let stateNote = ''
        let lastTool = ''
        let recentTools = []
        let tailObjs = []

        if (hasTranscript && trSize > 0) {
          try {
            const tailRes = readProgressiveTail(transcript, trSize)
            tailObjs = tailRes.tailObjs
            if (!turns) turns = trSize <= 16384 ? headLines.length : Math.max(headLines.length, Math.round(trSize / 950))
            if (!isSubagent && workspace === '通用会话') {
              const fb = extractWorkspaceFallback(headStr + '\n' + tailRes.tailStr)
              if (fb.name !== '通用会话') { workspace = fb.name; workspacePath = fb.path }
            }
            const stInfo = detectSessionState(tailObjs, mtime, nowMs)
            state = stInfo.state
            stateNote = stInfo.stateNote
            lastTool = stInfo.lastTool || ''
            recentTools = stInfo.recentTools || []
          } catch {}
        }

        cached = {
          mtime,
          cachedAt: nowMs,
          isSubagent,
          title: (isSubagent ? subTitle : title) || ((isSubagent ? '子任务 ' : '会话 ') + id.slice(0, 8)),
          workspace,
          workspacePath,
          branch,
          turns,
          state,
          stateNote,
          lastTool,
          recentTools,
          tailObjs,
        }
        metaCache.set(id, cached)
      } else if (ttlExpired) {
        const stInfo = detectSessionState(cached.tailObjs || [], cached.mtime, nowMs)
        cached.state = stInfo.state
        cached.stateNote = stInfo.stateNote
        cached.lastTool = stInfo.lastTool || ''
        cached.recentTools = stInfo.recentTools || []
        cached.cachedAt = nowMs
      }

      // 仅统计近 1 小时内活跃的子代理，彻底消灭 408 条历史死子代理视觉噪音！
      const isFreshSub = cached.isSubagent && (cached.state === 'running' || (nowMs - mtime < ACTIVE_SUBAGENT_WINDOW_MS))
      if (isFreshSub) activeSubagentCount++
      if (cached.isSubagent && cached.state === 'running') subagentRunning++
      if (cached.isSubagent && (!includeSubagents || !isFreshSub)) continue

      const recentCutoff = nowMs - RECENT_DONE_WINDOW_MS
      rows.push({
        id,
        engine: 'antigravity',
        engineLabel: 'Antigravity',
        agent: 'antigravity',
        agentLabel: 'Antigravity',
        title: aliases[id] || cached.title,
        workspace: cached.workspace,
        workspacePath: cached.workspacePath || '',
        workspaceKey: (cached.workspacePath || cached.workspace).toLowerCase(),
        branch: cached.branch || '',
        color: cached.isSubagent ? '#f472b6' : hashColor(cached.workspace),
        mtime: Math.round(mtime),
        turns: cached.turns,
        state: cached.state,
        stateNote: cached.stateNote,
        lastTool: cached.lastTool || '',
        recentTools: cached.recentTools || [],
        isSubagent: Boolean(cached.isSubagent),
        isRecentDone: cached.state === 'done' && mtime >= recentCutoff,
        pinned: Boolean(pins[id]),
      })
    }
  }

  // 合并 Codex / Astra 6.2 会话线程
  if (codexDir) {
    rows.push(...scanCodexSessions(codexDir, nowMs, pins, aliases))
  }

  // 默认按聚焦窗口区分“24h 活跃线程”与“更早归档”
  const focusCutoff = nowMs - DEFAULT_FOCUS_WINDOW_MS
  let archivedCount = 0
  const focusedRows = []
  for (const r of rows) {
    const isFresh = r.pinned || r.state === 'running' || r.state === 'asking' || r.mtime >= focusCutoff
    r.archived = !isFresh
    if (isFresh) focusedRows.push(r)
    else archivedCount++
  }
  const finalPool = includeArchived ? rows : focusedRows

  const summary = {
    running: 0,
    asking: 0,
    done: 0,
    total: finalPool.length,
    focused: focusedRows.length,
    archived: archivedCount,
    subagents: activeSubagentCount,
    subagentsRunning: subagentRunning,
    engines: { antigravity: 0, codex: 0 },
  }
  for (const t of finalPool) {
    if (t.state === 'running') summary.running++
    else if (t.state === 'asking') summary.asking++
    else if (t.isRecentDone) summary.done++
    if (t.agent === 'codex') summary.engines.codex++
    else summary.engines.antigravity++
  }

  const rank = (t) => (t.pinned ? 0 : t.state === 'running' ? 1 : t.state === 'asking' ? 2 : 3)
  finalPool.sort((a, b) => {
    const r = rank(a) - rank(b)
    if (r !== 0) return r
    return b.mtime - a.mtime
  })

  const tasks = finalPool.slice(0, limit)

  // 对可见任务的真实 Git 工作区附加轻量 Git 变更文件数（T3 Code 风格）
  const wsMap = new Map()
  for (const t of tasks) {
    if (!wsMap.has(t.workspaceKey)) {
      const gitInfo = t.workspacePath ? readGitDirtyCached(t.workspacePath, nowMs) : { branch: '', dirty: 0 }
      wsMap.set(t.workspaceKey, {
        key: t.workspaceKey,
        name: t.workspace,
        path: t.workspacePath,
        color: t.color,
        branch: gitInfo.branch || t.branch || '',
        gitDirty: gitInfo.dirty || 0,
        count: 0,
      })
    }
    const g = wsMap.get(t.workspaceKey)
    if (!g.path && t.workspacePath) g.path = t.workspacePath
    if (!t.branch && g.branch) t.branch = g.branch
    t.gitDirty = g.gitDirty
    g.count++
  }

  return { tasks, workspaces: [...wsMap.values()], summary }
}
