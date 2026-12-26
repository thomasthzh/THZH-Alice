/**
 * THZH：上吧爱丽丝！v14 — DeepSeek Harness (DSH) 会话适配器
 * 支持 ~/.dsh/sessions/<encoded-ws>/session-<uuid>/session.v4.jsonl.zstd（Node 22+ 原生 zstd 解压 + 按 mtime 缓存）
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import * as zlib from 'node:zlib'
import {
  cleanPreview,
  hashWorkspaceColor,
  normalizeWorkspacePath,
  TOOL_LABELS,
} from '../cursor.mjs'

export const DEFAULT_DSH_SESSIONS_DIR = join(homedir(), '.dsh', 'sessions')
const RECENT_DONE_WINDOW_MS = 4 * 3600 * 1000

const dshCache = new Map()
let cachedDshItems = []
let lastDshWalkAt = 0
let lastDshWalkDir = ''

export function clearDshCache() {
  dshCache.clear()
  cachedDshItems = []
  lastDshWalkAt = 0
  lastDshWalkDir = ''
}

function decodeDshDirName(dirName) {
  const s = String(dirName || '').replace(/^--+|--+$/g, '')
  const decoded = s.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => {
    try { return String.fromCharCode(parseInt(hex, 16)) } catch { return '' }
  })
  const segs = decoded.split('-').filter(Boolean)
  return segs.slice(-2).join('-') || 'DSH 工作区'
}

export function scanDshSessions({ dshSessionsDir, nowMs, pins, aliases }) {
  const out = []
  if (!dshSessionsDir || !existsSync(dshSessionsDir)) return out
  let items = []
  const cutoffMs = nowMs - 7 * 24 * 3600 * 1000

  if (lastDshWalkDir === dshSessionsDir && cachedDshItems.length > 0 && (nowMs - lastDshWalkAt < 10000)) {
    for (const prev of cachedDshItems) {
      try {
        const st = statSync(prev.file)
        items.push({ ...prev, mtime: st.mtimeMs, size: st.size })
      } catch {}
    }
  } else {
    let wsDirs = []
    try { wsDirs = readdirSync(dshSessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return out }

    for (const wsDir of wsDirs) {
      const wsFull = join(dshSessionsDir, wsDir.name)
      let sessDirs = []
      try { sessDirs = readdirSync(wsFull, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith('session-')) } catch { continue }
      for (const sd of sessDirs) {
        const sFull = join(wsFull, sd.name)
        const zFile = join(sFull, 'session.v4.jsonl.zstd')
        const rawFile = join(sFull, 'session.jsonl')
        const evFile = join(sFull, 'events.jsonl')
        const target = existsSync(zFile) ? zFile : (existsSync(rawFile) ? rawFile : (existsSync(evFile) ? evFile : ''))
        if (!target) continue
        try {
          const st = statSync(target)
          if (st.mtimeMs >= cutoffMs) {
            items.push({
              id: 'dsh:' + sd.name.replace(/^session-/, ''),
              file: target,
              isZstd: target.endsWith('.zstd'),
              wsDirName: wsDir.name,
              mtime: st.mtimeMs,
              size: st.size,
            })
          }
        } catch {}
      }
    }
    items.sort((a, b) => b.mtime - a.mtime)
    cachedDshItems = items.slice(0, 20)
    lastDshWalkAt = nowMs
    lastDshWalkDir = dshSessionsDir
  }

  items.sort((a, b) => b.mtime - a.mtime)

  for (const item of items.slice(0, 16)) {
    let cached = dshCache.get(item.id)
    if (!cached || cached.mtime !== item.mtime || cached.size !== item.size) {
      let cwd = ''
      let title = ''
      let turns = 1
      let lastTool = ''
      const recentTools = []
      let stateHint = 'done'
      let attentionQuestion = ''

      try {
        let txt = ''
        if (item.isZstd && typeof zlib.zstdDecompressSync === 'function' && item.size < 2 * 1024 * 1024) {
          txt = zlib.zstdDecompressSync(readFileSync(item.file)).toString('utf8')
        } else if (!item.isZstd && item.size < 2 * 1024 * 1024) {
          txt = readFileSync(item.file, 'utf8')
        }
        if (txt) {
          const lines = txt.split(/\r?\n/).filter(Boolean)
          turns = Math.max(1, Math.round(lines.length / 4))
          for (const ln of lines.slice(0, 16)) {
            try {
              const j = JSON.parse(ln)
              if ((j.type === 'session' || j.type === 'meta' || j.type === 'init') && (j.cwd || j.data?.cwd) && !cwd) {
                cwd = String(j.cwd || j.data?.cwd)
              }
              if (!title && (j.type === 'user/message' || j.type === 'turn/start' || j.role === 'user')) {
                const raw = j.data?.content || j.data?.text || j.data?.prompt || j.content || ''
                const txtClean = cleanPreview(typeof raw === 'string' ? raw : JSON.stringify(raw))
                if (txtClean) title = txtClean
              }
            } catch {}
          }
          // 逆序扫末尾 12 条判断运行态与工具轨迹
          let decided = false
          for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
            try {
              const j = JSON.parse(lines[i])
              const t = String(j.type || '')
              if (!decided) {
                if (t === 'turn/end' || t === 'session/end') { stateHint = 'done'; decided = true }
                else if (t === 'permission/ask' || t === 'approval/request') {
                  stateHint = 'asking'
                  attentionQuestion = cleanPreview(j.data?.message || j.data?.prompt || 'DSH 等待授权确认', 140)
                  decided = true
                } else if (t === 'turn/start' || t === 'tool/call' || t === 'assistant/delta') {
                  stateHint = 'running'
                  decided = true
                }
              }
              if (t.includes('tool') && (j.data?.name || j.data?.toolName)) {
                const rawName = String(j.data.name || j.data.toolName)
                const lbl = TOOL_LABELS[rawName] || rawName.slice(0, 14)
                if (!lastTool) lastTool = lbl
                if (!recentTools.includes(lbl) && recentTools.length < 4) recentTools.push(lbl)
              }
            } catch {}
          }
        }
      } catch {}

      const wsNorm = cwd ? normalizeWorkspacePath(cwd) : { name: decodeDshDirName(item.wsDirName), path: '' }
      cached = {
        mtime: item.mtime,
        size: item.size,
        title: title || ('DSH 会话 ' + item.id.slice(4, 12)),
        workspace: wsNorm.name || decodeDshDirName(item.wsDirName),
        workspacePath: wsNorm.path || '',
        turns,
        lastTool,
        recentTools,
        stateHint,
        attentionQuestion,
      }
      dshCache.set(item.id, cached)
    }

    const ageMs = nowMs - item.mtime
    const state = cached.stateHint === 'running' && ageMs < 90000
      ? 'running'
      : (cached.stateHint === 'asking' && ageMs < 45 * 60000 ? 'asking' : 'done')
    const recentCutoff = nowMs - RECENT_DONE_WINDOW_MS

    out.push({
      id: item.id,
      engine: 'dsh',
      engineLabel: 'DeepSeek Harness',
      agent: 'dsh',
      agentLabel: 'DeepSeek Harness',
      model: 'deepseek-harness',
      title: aliases[item.id] || cached.title,
      workspace: cached.workspace,
      workspacePath: cached.workspacePath,
      workspaceKey: (cached.workspacePath || cached.workspace).toLowerCase(),
      branch: '',
      color: hashWorkspaceColor(cached.workspace),
      mtime: Math.round(item.mtime),
      turns: cached.turns,
      state,
      stateNote: state === 'asking' ? '等待授权确认' : (state === 'running' ? (cached.lastTool || 'DSH 执行中') : ''),
      attentionQuestion: state === 'asking' ? cached.attentionQuestion : '',
      decisionId: state === 'asking' ? `dec_dsh_${item.id.slice(4, 12)}_${Math.round(item.mtime)}` : '',
      lastTool: cached.lastTool,
      recentTools: cached.recentTools || [],
      isSubagent: false,
      isRecentDone: state === 'done' && item.mtime >= recentCutoff,
      pinned: Boolean(pins[item.id]),
      _source: {
        logPath: item.file,
        brainDir: '',
        rawId: item.id.replace(/^dsh:/, ''),
      },
    })
  }
  return out
}
