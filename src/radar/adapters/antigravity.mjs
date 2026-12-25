/**
 * THZH：上吧爱丽丝！v14 — Antigravity 引擎会话适配器
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  cleanPreview,
  extractWorkspaceFallback,
  hashWorkspaceColor,
  normalizeWorkspacePath,
  readHeadSnippet,
  readIncrementalTail,
  TOOL_LABELS,
} from '../cursor.mjs'

let DatabaseSync = null
try {
  const mod = await import('node:sqlite')
  DatabaseSync = mod.DatabaseSync || null
} catch {}

const HOME = homedir()
export const DEFAULT_BRAIN_DIR = join(HOME, '.gemini', 'antigravity', 'brain')
export const DEFAULT_CONV_DIR = join(HOME, '.gemini', 'antigravity', 'conversations')
const RECENT_DONE_WINDOW_MS = 4 * 3600 * 1000
const ACTIVE_SUBAGENT_WINDOW_MS = 3600 * 1000

const metaCache = new Map()
const COLD_RECHECK_MS = 30000
let lastBrainDirMtime = 0
let cachedDirNames = []
let lastDirScanAt = 0

export function clearAntigravityCache() {
  metaCache.clear()
  lastBrainDirMtime = 0
  cachedDirNames = []
  lastDirScanAt = 0
}

function readDbMeta(dbPath) {
  if (!DatabaseSync || !existsSync(dbPath)) return null
  let db = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    try { db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;') } catch {}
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

function extractRecentTools(tailObjs) {
  const out = []
  for (const obj of (tailObjs || [])) {
    const calls = Array.isArray(obj?.tool_calls) ? obj.tool_calls : []
    for (const tc of calls) {
      const raw = String(tc?.name || '').trim()
      if (!raw || raw === 'update_steps' || raw === 'update_focus') continue
      const label = TOOL_LABELS[raw] || raw.slice(0, 16)
      if (!out.includes(label)) out.push(label)
      if (out.length >= 4) return out
    }
  }
  return out
}

export function detectSessionState(tailObjs, mtime, nowMs = Date.now()) {
  const ageMs = nowMs - mtime
  const recentTools = extractRecentTools(tailObjs)
  const lastTool = recentTools[0] || ''
  if (!tailObjs || !tailObjs.length) {
    return { state: ageMs < 25000 ? 'running' : 'done', stateNote: '', attentionQuestion: '', lastTool, recentTools }
  }

  const lastObj = tailObjs[0]
  const toolCalls = Array.isArray(lastObj.tool_calls) ? lastObj.tool_calls : []

  const askTc = toolCalls.find((tc) => tc.name === 'ask_question')
  if (askTc) {
    if (ageMs < 45 * 60000) {
      const q = askTc.arguments?.questions?.[0]?.question || askTc.args?.questions?.[0]?.question || ''
      return { state: 'asking', stateNote: '等待你的选择', attentionQuestion: cleanPreview(q, 140), lastTool: TOOL_LABELS.ask_question, recentTools }
    }
    return { state: 'done', stateNote: '', attentionQuestion: '', lastTool, recentTools }
  }
  const notifyTc = toolCalls.find((tc) => tc.name === 'notify_user' && (tc.arguments?.BlockedOnUser === true || tc.args?.BlockedOnUser === true))
  if (notifyTc) {
    if (ageMs < 45 * 60000) {
      const msg = notifyTc.arguments?.Message || notifyTc.args?.Message || ''
      return { state: 'asking', stateNote: '等待你审阅放行', attentionQuestion: cleanPreview(msg, 140), lastTool: TOOL_LABELS.notify_user, recentTools }
    }
    return { state: 'done', stateNote: '', attentionQuestion: '', lastTool, recentTools }
  }
  if (lastObj.status === 'RUNNING' || lastObj.type === 'USER_INPUT' || toolCalls.length > 0) {
    if (ageMs < 90000) return { state: 'running', stateNote: lastTool || '正在执行步骤', attentionQuestion: '', lastTool, recentTools }
  }
  if (lastObj.status === 'ERROR' || lastObj.type === 'ERROR_MESSAGE') {
    if (ageMs < 20 * 60000) {
      return { state: 'asking', stateNote: '遇到异常需关注', attentionQuestion: cleanPreview(lastObj.content || lastObj.error || '会话执行返回错误', 140), lastTool, recentTools }
    }
  }
  if (lastObj.type === 'PLANNER_RESPONSE' && lastObj.status === 'DONE') {
    const tailText = String(lastObj.content || '').trim().slice(-140)
    if (ageMs < 600000 && /(请确认|请先确认|需要你确认|选哪个|是否继续|要不要现在)/.test(tailText)) {
      return { state: 'asking', stateNote: '等待你确认决策', attentionQuestion: cleanPreview(tailText, 140), lastTool, recentTools }
    }
  }
  return { state: 'done', stateNote: '', attentionQuestion: '', lastTool, recentTools }
}

export function scanAntigravitySessions({ brainDir, convDir, nowMs, pins, aliases, includeSubagents }) {
  const rows = []
  let activeSubagentCount = 0
  let subagentRunning = 0
  if (!brainDir || !existsSync(brainDir)) return { rows, activeSubagentCount, subagentRunning }

  let brainMtime = 0
  try { brainMtime = statSync(brainDir).mtimeMs } catch {}
  if (cachedDirNames.length === 0 || brainMtime !== lastBrainDirMtime || (nowMs - lastDirScanAt > COLD_RECHECK_MS)) {
    cachedDirNames = readdirSync(brainDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^[0-9a-f-]{36}$/i.test(d.name))
      .map((d) => d.name)
    lastBrainDirMtime = brainMtime
    lastDirScanAt = nowMs
  }

  for (const id of cachedDirNames) {
    let cached = metaCache.get(id)
    // 冷数据快路径：超过 6 小时未动的已完成/历史子代理条目，30 秒内跳过 4 次 NTFS statSync！
    const isColdEntry = cached &&
      cached.state === 'done' &&
      !pins[id] &&
      (nowMs - cached.mtime > 6 * 3600 * 1000) &&
      (nowMs - (cached.lastStatAt || 0) < COLD_RECHECK_MS)

    const transcript = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
    const dbFile = join(convDir, id + '.db')
    const walFile = join(convDir, id + '.db-wal')
    let mtime = cached ? cached.mtime : 0
    if (!isColdEntry) {
      mtime = 0
      try { mtime = statSync(join(brainDir, id)).mtimeMs } catch {}
      for (const f of [transcript, dbFile, walFile]) {
        try {
          const t = statSync(f).mtimeMs
          if (t > mtime) mtime = t
        } catch {}
      }
      if (cached) cached.lastStatAt = nowMs
    }

    const ttlExpired = cached && (cached.state === 'running' || cached.state === 'asking') && (nowMs - cached.cachedAt > 5000)
    if (!cached || cached.mtime !== mtime) {
      let hasTranscript = existsSync(transcript)
      let headStr = ''
      let headLines = []
      let title = cached?.title || ''
      let hasUserInput = cached?.hasUserInput || false
      let trSize = 0

      if (hasTranscript) {
        try {
          trSize = statSync(transcript).size
          if (!cached || !cached.headParsed) {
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
          }
        } catch {
          hasTranscript = false
        }
      }

      const isSubagent = cached?.headParsed ? cached.isSubagent : (hasTranscript ? !hasUserInput : !existsSync(dbFile))
      let subTitle = title
      if (isSubagent && !subTitle && headLines.length) {
        try {
          const first = JSON.parse(headLines[0])
          if (first?.content) subTitle = cleanPreview(first.content)
        } catch {}
      }

      const dbMeta = isSubagent ? null : (cached?.workspacePath ? null : readDbMeta(dbFile))
      let workspace = isSubagent ? '子代理 (Subagent)' : (dbMeta?.workspaceName || cached?.workspace || '通用会话')
      let workspacePath = dbMeta?.workspacePath || cached?.workspacePath || ''
      const branch = dbMeta?.branch || cached?.branch || ''
      let turns = dbMeta?.stepsCount || cached?.turns || 0
      let state = 'done'
      let stateNote = ''
      let attentionQuestion = ''
      let lastTool = ''
      let recentTools = []
      let tailObjs = []
      let cursorOffset = cached?.cursorOffset || 0

      if (hasTranscript && trSize > 0) {
        try {
          const tailRes = readIncrementalTail(transcript, trSize, cached ? { offset: cached.cursorOffset, tailObjs: cached.tailObjs } : null, 10)
          tailObjs = tailRes.tailObjs
          cursorOffset = tailRes.offset
          if (!turns) turns = trSize <= 16384 ? Math.max(1, headLines.length) : Math.max(headLines.length, Math.round(trSize / 950))
          if (!isSubagent && workspace === '通用会话') {
            const fb = extractWorkspaceFallback(headStr + '\n' + tailRes.tailStr)
            if (fb.name !== '通用会话') { workspace = fb.name; workspacePath = fb.path }
          }
          const stInfo = detectSessionState(tailObjs, mtime, nowMs)
          state = stInfo.state
          stateNote = stInfo.stateNote
          attentionQuestion = stInfo.attentionQuestion || ''
          lastTool = stInfo.lastTool || ''
          recentTools = stInfo.recentTools || []
        } catch {}
      }

      cached = {
        mtime,
        cachedAt: nowMs,
        lastStatAt: nowMs,
        headParsed: true,
        hasUserInput,
        isSubagent,
        title: (isSubagent ? subTitle : title) || ((isSubagent ? '子任务 ' : '会话 ') + id.slice(0, 8)),
        workspace,
        workspacePath,
        branch,
        turns,
        state,
        stateNote,
        attentionQuestion,
        lastTool,
        recentTools,
        tailObjs,
        cursorOffset,
      }
      metaCache.set(id, cached)
    } else if (ttlExpired) {
      const stInfo = detectSessionState(cached.tailObjs || [], cached.mtime, nowMs)
      cached.state = stInfo.state
      cached.stateNote = stInfo.stateNote
      cached.attentionQuestion = stInfo.attentionQuestion || ''
      cached.lastTool = stInfo.lastTool || ''
      cached.recentTools = stInfo.recentTools || []
      cached.cachedAt = nowMs
    }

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
      model: 'gemini-4-neon',
      title: aliases[id] || cached.title,
      workspace: cached.workspace,
      workspacePath: cached.workspacePath || '',
      workspaceKey: (cached.workspacePath || cached.workspace).toLowerCase(),
      branch: cached.branch || '',
      color: cached.isSubagent ? '#f472b6' : hashWorkspaceColor(cached.workspace),
      mtime: Math.round(mtime),
      turns: cached.turns,
      state: cached.state,
      stateNote: cached.stateNote,
      attentionQuestion: cached.attentionQuestion || '',
      decisionId: cached.state === 'asking' ? `dec_ag_${id.slice(0, 8)}_${Math.round(mtime)}` : '',
      lastTool: cached.lastTool || '',
      recentTools: cached.recentTools || [],
      isSubagent: Boolean(cached.isSubagent),
      isRecentDone: cached.state === 'done' && mtime >= recentCutoff,
      pinned: Boolean(pins[id]),
      _source: {
        logPath: transcript,
        brainDir: join(brainDir, id),
        rawId: id,
      },
    })
  }
  return { rows, activeSubagentCount, subagentRunning }
}
