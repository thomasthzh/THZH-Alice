/**
 * THZH：上吧爱丽丝！v14 — MiniMax Code (M4 Max) 会话适配器
 * 读取真实 ~/.minimax/v2/sessions/YYYY/MM/DD/<ts>-session_<id>/manifest.json + messages.jsonl
 * 全部采用增量字节偏移读，25MB+ 会话亦保持 <1ms！
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  cleanPreview,
  extractWorkspaceFallback,
  hashWorkspaceColor,
  readHeadSnippet,
  readIncrementalTail,
  TOOL_LABELS,
} from '../cursor.mjs'

export const DEFAULT_MINIMAX_SESSIONS_DIR = join(homedir(), '.minimax', 'v2', 'sessions')
const RECENT_DONE_WINDOW_MS = 4 * 3600 * 1000

const mmCache = new Map()
let cachedMmDirs = []
let lastMmWalkAt = 0
let lastMmWalkDir = ''

export function clearMiniMaxCache() {
  mmCache.clear()
  cachedMmDirs = []
  lastMmWalkAt = 0
  lastMmWalkDir = ''
}

function extractMessageText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (b?.type === 'text' ? b.text : (typeof b === 'string' ? b : '')))
      .filter(Boolean)
      .join(' ')
  }
  return ''
}

export function scanMiniMaxSessions({ minimaxSessionsDir, nowMs, pins, aliases }) {
  const out = []
  if (!minimaxSessionsDir || !existsSync(minimaxSessionsDir)) return out
  let dirs = []
  const cutoffMs = nowMs - 7 * 24 * 3600 * 1000

  if (lastMmWalkDir === minimaxSessionsDir && cachedMmDirs.length > 0 && (nowMs - lastMmWalkAt < 10000)) {
    for (const prev of cachedMmDirs.slice(0, 20)) {
      try {
        const st = statSync(prev.msgFile)
        dirs.push({ ...prev, mtime: st.mtimeMs, msgSize: st.size })
      } catch {
        dirs.push(prev)
      }
    }
  } else {
    const walk = (dir, depth = 0) => {
      if (depth > 4) return
      let entries = []
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (!e.isDirectory()) continue
        const full = join(dir, e.name)
        if (e.name.includes('-session_') || e.name.startsWith('session_')) {
          const msgCandidates = ['messages.jsonl', 'session.jsonl', 'transcript.jsonl'].map((f) => join(full, f))
          const msgFile = msgCandidates.find((f) => existsSync(f)) || msgCandidates[0]
          const manifestFile = join(full, 'manifest.json')
          let mtime = 0
          let msgSize = 0
          try {
            if (existsSync(msgFile)) {
              const st = statSync(msgFile)
              mtime = st.mtimeMs
              msgSize = st.size
            } else if (existsSync(manifestFile)) {
              mtime = statSync(manifestFile).mtimeMs
            }
          } catch {}
          if (mtime >= cutoffMs) {
            dirs.push({ full, name: e.name, msgFile, manifestFile, mtime, msgSize })
          }
        } else {
          walk(full, depth + 1)
        }
      }
    }
    walk(minimaxSessionsDir, 0)
    dirs.sort((a, b) => b.mtime - a.mtime)
    cachedMmDirs = dirs.slice(0, 24)
    lastMmWalkAt = nowMs
    lastMmWalkDir = minimaxSessionsDir
  }
  dirs.sort((a, b) => b.mtime - a.mtime)

  for (const d of dirs.slice(0, 20)) {
    let rawSessionId = d.name.slice(-16)
    let manifest = null
    if (existsSync(d.manifestFile)) {
      try {
        manifest = JSON.parse(readFileSync(d.manifestFile, 'utf8'))
        if (manifest?.sessionId) rawSessionId = String(manifest.sessionId)
      } catch {}
    }
    const manifestCwd = manifest?.cwd || manifest?.workspacePath || manifest?.projectDir || manifest?.workspace || ''
    const id = 'minimax:' + rawSessionId
    let cached = mmCache.get(id)

    if (!cached || cached.mtime !== d.mtime || cached.msgSize !== d.msgSize) {
      let title = cached?.rawTitle || ''
      let workspace = cached?.workspace || (manifestCwd ? (String(manifestCwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'MiniMax 工作区') : 'MiniMax 工作区')
      let workspacePath = cached?.workspacePath || String(manifestCwd || '')
      let lastTool = ''
      const recentTools = []
      let stateHint = 'done'
      let attentionQuestion = ''
      let turns = Math.max(1, Math.round(d.msgSize / 9000))
      let cursorOffset = cached?.cursorOffset || 0
      let tailObjs = cached?.tailObjs || []

      if (d.msgSize > 0 && existsSync(d.msgFile)) {
        try {
          let headStr = ''
          if (!cached || !cached.headParsed) {
            headStr = readHeadSnippet(d.msgFile, d.msgSize, 12288)
            for (const ln of headStr.split('\n').slice(0, 12)) {
              if (!ln.trim()) continue
              try {
                const j = JSON.parse(ln)
                const msg = j.message || j
                if (!title && msg?.role === 'user') {
                  const txt = cleanPreview(extractMessageText(msg.content))
                  if (txt) title = txt
                }
              } catch {}
            }
            if (workspace === 'MiniMax 工作区') {
              const fb = extractWorkspaceFallback(headStr)
              if (fb.name !== '通用会话') { workspace = fb.name; workspacePath = fb.path }
            }
          }

          const tail = readIncrementalTail(d.msgFile, d.msgSize, cached ? { offset: cached.cursorOffset, tailObjs: cached.tailObjs } : null, 8)
          tailObjs = tail.tailObjs
          cursorOffset = tail.offset
          if (workspace === 'MiniMax 工作区' && tail.tailStr) {
            const fb = extractWorkspaceFallback(tail.tailStr)
            if (fb.name !== '通用会话') { workspace = fb.name; workspacePath = fb.path }
          }

          for (const obj of tailObjs) {
            const msg = obj.message || obj
            const blocks = Array.isArray(msg?.content) ? msg.content : []
            for (const b of blocks) {
              if (b?.type === 'tool_use' && b?.name) {
                const lbl = TOOL_LABELS[b.name] || String(b.name).slice(0, 14)
                if (!lastTool) lastTool = lbl
                if (!recentTools.includes(lbl) && recentTools.length < 4) recentTools.push(lbl)
              }
            }
          }

          const latest = tailObjs[0]?.message || tailObjs[0]
          const ageMs = nowMs - d.mtime
          if (latest) {
            const blocks = Array.isArray(latest.content) ? latest.content : []
            const hasPendingToolUse = latest.role === 'assistant' && blocks.some((b) => b?.type === 'tool_use')
            if ((latest.role === 'user' || hasPendingToolUse) && ageMs < 90000) {
              stateHint = 'running'
            } else if (latest.role === 'assistant' && ageMs < 600000) {
              const txt = extractMessageText(latest.content).trim().slice(-140)
              if (/(请确认|请先确认|需要你确认|选哪个|是否继续)/.test(txt)) {
                stateHint = 'asking'
                attentionQuestion = cleanPreview(txt, 140)
              }
            }
          }
        } catch {}
      }

      cached = {
        mtime: d.mtime,
        msgSize: d.msgSize,
        headParsed: true,
        rawTitle: title,
        title: title || ('MiniMax 会话 ' + rawSessionId.slice(-8)),
        workspace,
        workspacePath,
        turns,
        lastTool,
        recentTools,
        stateHint,
        attentionQuestion,
        cursorOffset,
        tailObjs,
      }
      mmCache.set(id, cached)
    }

    const ageMs = nowMs - d.mtime
    const state = cached.stateHint === 'running' && ageMs < 90000
      ? 'running'
      : (cached.stateHint === 'asking' && ageMs < 600000 ? 'asking' : 'done')
    const recentCutoff = nowMs - RECENT_DONE_WINDOW_MS

    out.push({
      id,
      engine: 'minimax',
      engineLabel: 'MiniMax · M4',
      agent: 'minimax',
      agentLabel: 'MiniMax · M4',
      model: 'MiniMax-M4',
      title: aliases[id] || cached.title,
      workspace: cached.workspace,
      workspacePath: cached.workspacePath,
      workspaceKey: (cached.workspacePath || cached.workspace).toLowerCase(),
      branch: '',
      color: hashWorkspaceColor(cached.workspace),
      mtime: Math.round(d.mtime),
      turns: cached.turns,
      state,
      stateNote: state === 'asking' ? '等待你确认决策' : (state === 'running' ? (cached.lastTool || 'M4 深度思考中') : ''),
      attentionQuestion: state === 'asking' ? cached.attentionQuestion : '',
      decisionId: state === 'asking' ? `dec_mm_${rawSessionId.slice(-8)}_${Math.round(d.mtime)}` : '',
      lastTool: cached.lastTool,
      recentTools: cached.recentTools || [],
      isSubagent: false,
      isRecentDone: state === 'done' && d.mtime >= recentCutoff,
      pinned: Boolean(pins[id]),
      _source: {
        logPath: d.msgFile,
        brainDir: d.full,
        rawId: rawSessionId,
      },
    })
  }
  return out
}
