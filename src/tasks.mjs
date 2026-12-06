import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join, basename, dirname, normalize, sep } from 'node:path'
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
const RECENT_DONE_WINDOW_MS = 4 * 3600 * 1000

const WORKSPACE_PALETTE = [
  '#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185',
  '#22d3ee', '#f472b6', '#818cf8', '#4ade80', '#fb923c',
]

// id -> { mtime, cachedAt, isSubagent, title, workspace, workspacePath, branch, turns, state, stateNote }
const metaCache = new Map()

export function clearTaskCache() {
  metaCache.clear()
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
  if (/(?:\.gemini|node_modules|[\\\/]Temp[\\\/]|[\\\/]AppData[\\\/]|\/var\/folders\/|\/Library\/Caches\/|\/private\/tmp\/)/i.test(p)) {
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
      // 同时兼容 Windows file:///C%3A/... 与 macOS/Linux file:///Users/...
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
  const winMatch = decoded.match(/[A-Za-z]:\\(?:Users\\[^\\\s"'<>|`)\]]+\\)?(?:Desktop|Documents|Projects|Workspaces?|Code|dev|repos?|src)\\([^\\\s"'<>|`.,)\]]+)/i)
  if (winMatch && winMatch[1]) {
    const norm = normalizeWorkspacePath(winMatch[0])
    if (norm.name) return norm
  }
  const posixMatch = decoded.match(/\/(?:Users|home)\/[^/\s"'<>|`)\]]+\/(?:Desktop|Documents|Projects|Workspaces?|Code|dev|repos?|src)\/([^/\s"'<>|`.,)\]]+)/i)
  if (posixMatch && posixMatch[1]) {
    const norm = normalizeWorkspacePath(posixMatch[0])
    if (norm.name) return norm
  }
  return { name: '通用会话', path: '' }
}

function cleanPreview(raw) {
  let t = String(raw || '')
  if (t.includes('<')) {
    t = t.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    t = t.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    t = t.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    const m = t.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
    if (m) t = m[1]
  }
  return t.replace(/\s+/g, ' ').trim().slice(0, 72)
}

function readHeadSnippet(filePath, size) {
  const fd = openSync(filePath, 'r')
  try {
    const headLen = Math.min(size, 16384)
    const headBuf = Buffer.allocUnsafe(headLen)
    readSync(fd, headBuf, 0, headLen, 0)
    return headBuf.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function readProgressiveTail(filePath, size) {
  const fd = openSync(filePath, 'r')
  try {
    let tailObjs = []
    let tailStr = ''
    for (const win of [16384, 65536, 262144]) {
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
  run_command: '⚡ 终端执行',
  edit_file: '✎ 编辑代码',
  write_file: '✎ 写入文件',
  read_file: '📄 读取代码',
  search_web: '🔍 网络检索',
  invoke_subagent: '🤖 调度子代理',
  ask_question: '❓ 等待决策',
  notify_user: '🔔 等待审阅',
  browser_subagent: '🌐 浏览器操作',
}

function extractRecentTools(tailObjs) {
  const out = []
  for (const obj of (tailObjs || [])) {
    const calls = Array.isArray(obj?.tool_calls) ? obj.tool_calls : []
    for (const tc of calls) {
      const raw = String(tc?.name || '').trim()
      if (!raw) continue
      const label = TOOL_LABELS[raw] || ('⚙ ' + raw.slice(0, 18))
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

  if (toolCalls.some((tc) => tc.name === 'ask_question')) {
    return { state: 'asking', stateNote: '等待你的选择', lastTool: TOOL_LABELS.ask_question, recentTools }
  }
  if (toolCalls.some((tc) => tc.name === 'notify_user' && (tc.arguments?.BlockedOnUser === true || tc.args?.BlockedOnUser === true))) {
    return { state: 'asking', stateNote: '等待你审阅放行', lastTool: TOOL_LABELS.notify_user, recentTools }
  }
  if (lastObj.status === 'RUNNING' || lastObj.type === 'USER_INPUT' || toolCalls.length > 0) {
    if (ageMs < 90000) return { state: 'running', stateNote: lastTool ? lastTool.replace(/^[^\s]+\s*/, '') : '正在执行步骤', lastTool, recentTools }
  }
  if (lastObj.status === 'ERROR' || lastObj.type === 'ERROR_MESSAGE') {
    if (ageMs < 3600000) return { state: 'asking', stateNote: '遇到异常需关注', lastTool, recentTools }
  }
  if (lastObj.type === 'PLANNER_RESPONSE' && lastObj.status === 'DONE') {
    const tailText = String(lastObj.content || '').trim().slice(-140)
    if (ageMs < 600000 && /(请确认|请先确认|需要你确认|选哪个|是否继续|要不要现在)/.test(tailText)) {
      return { state: 'asking', stateNote: '等待你确认决策', lastTool, recentTools }
    }
  }
  return { state: 'done', stateNote: '', lastTool, recentTools }
}

export function scanTasks(stateDir, limit = 40, opts = {}) {
  const brainDir = opts.brainDir || DEFAULT_BRAIN_DIR
  const convDir = opts.convDir || DEFAULT_CONV_DIR
  const includeSubagents = Boolean(opts.includeSubagents)
  const nowMs = opts.nowMs ?? Date.now()
  const { pins, aliases } = loadPins(stateDir)

  if (!existsSync(brainDir)) return { tasks: [], workspaces: [], summary: { running: 0, asking: 0, done: 0, total: 0 } }

  const dirs = readdirSync(brainDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^[0-9a-f-]{36}$/i.test(d.name))

  const rows = []
  let subagentTotal = 0
  let subagentRunning = 0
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
    // TTL 过期时若文件 mtime 没变，仅重算时间状态，无需重开 SQLite（大幅降低 CPU 阻塞）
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
      // 文件未变仅时间推进：纯内存 O(1) 复算状态，零磁盘与 SQLite I/O！
      const stInfo = detectSessionState(cached.tailObjs || [], cached.mtime, nowMs)
      cached.state = stInfo.state
      cached.stateNote = stInfo.stateNote
      cached.lastTool = stInfo.lastTool || ''
      cached.recentTools = stInfo.recentTools || []
      cached.cachedAt = nowMs
    }

    if (cached.isSubagent) subagentTotal++
    if (cached.isSubagent && cached.state === 'running') subagentRunning++
    if (cached.isSubagent && !includeSubagents) continue
    const recentCutoff = nowMs - RECENT_DONE_WINDOW_MS
    rows.push({
      id,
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

  const summary = { running: 0, asking: 0, done: 0, total: rows.length, subagents: subagentTotal, subagentsRunning: subagentRunning }
  for (const t of rows) {
    if (t.state === 'running') summary.running++
    else if (t.state === 'asking') summary.asking++
    else if (t.isRecentDone) summary.done++
  }

  const rank = (t) => (t.pinned ? 0 : t.state === 'running' ? 1 : t.state === 'asking' ? 2 : 3)
  rows.sort((a, b) => {
    const r = rank(a) - rank(b)
    if (r !== 0) return r
    return b.mtime - a.mtime
  })

  const tasks = rows.slice(0, limit)
  const wsMap = new Map()
  for (const t of tasks) {
    if (!wsMap.has(t.workspaceKey)) {
      wsMap.set(t.workspaceKey, { key: t.workspaceKey, name: t.workspace, path: t.workspacePath, color: t.color, count: 0 })
    }
    const w = wsMap.get(t.workspaceKey)
    if (!w.path && t.workspacePath) w.path = t.workspacePath
    w.count++
  }
  return { tasks, workspaces: [...wsMap.values()], summary }
}
