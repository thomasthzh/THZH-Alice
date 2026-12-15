/**
 * THZH：上吧爱丽丝！v14 — Codex / Astra 6.2 会话适配器
 * 修复 v13 尾扫优先序 Bug：最新事件（task_started vs task_complete）最先定锤，绝不被旧事件倒覆盖！
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  cleanPreview,
  hashWorkspaceColor,
  normalizeWorkspacePath,
  readHeadSnippet,
  readIncrementalTail,
  TOOL_LABELS,
} from '../cursor.mjs'

export const DEFAULT_CODEX_SESSIONS_DIR = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
const RECENT_DONE_WINDOW_MS = 4 * 3600 * 1000

const codexCache = new Map()
let cachedCodexFiles = []
let lastCodexWalkAt = 0
let lastCodexWalkDir = ''

export function clearCodexCache() {
  codexCache.clear()
  cachedCodexFiles = []
  lastCodexWalkAt = 0
  lastCodexWalkDir = ''
}

export function scanCodexSessions({ codexSessionsDir, nowMs, pins, aliases }) {
  const out = []
  if (!codexSessionsDir || !existsSync(codexSessionsDir)) return out
  const cutoffMs = nowMs - 7 * 24 * 3600 * 1000
  let files = []

  if (lastCodexWalkDir === codexSessionsDir && cachedCodexFiles.length > 0 && (nowMs - lastCodexWalkAt < 8000)) {
    // 热路径只刷新近 24 个候选文件的 stat，跳过全目录树 walk
    for (const prev of cachedCodexFiles.slice(0, 24)) {
      try {
        const st = statSync(prev.full)
        files.push({ ...prev, mtime: st.mtimeMs, size: st.size })
      } catch {}
    }
  } else {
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
    cachedCodexFiles = files.slice(0, 32)
    lastCodexWalkAt = nowMs
    lastCodexWalkDir = codexSessionsDir
  }
  files.sort((a, b) => b.mtime - a.mtime)

  for (const f of files.slice(0, 24)) {
    const idMatch = f.name.match(/([0-9a-f-]{36})\.jsonl$/i)
    const id = 'codex:' + (idMatch ? idMatch[1] : f.name.replace(/\.jsonl$/, ''))
    let cached = codexCache.get(id)
    if (!cached || cached.mtime !== f.mtime) {
      let cwd = cached?.cwd || ''
      let title = cached?.rawTitle || ''
      let model = cached?.model || 'gpt-6.2-astra'
      let lastTool = ''
      const recentTools = []
      let runningHint = null // null = 未确定，首个最新事件（task_started 或 task_complete）立锤定音！
      let askingHint = false
      let attentionQuestion = ''
      let turns = 1
      let cursorOffset = cached?.cursorOffset || 0
      let tailObjs = cached?.tailObjs || []

      try {
        if (!cached || !cached.headParsed) {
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
        }

        const tail = readIncrementalTail(f.full, f.size, cached ? { offset: cached.cursorOffset, tailObjs: cached.tailObjs } : null, 12)
        tailObjs = tail.tailObjs
        cursorOffset = tail.offset
        turns = Math.max(1, Math.round(f.size / 6500))

        // tailObjs[0] 为最新事件：严格按“最新优先”判定状态，绝不让旧 task_complete 覆盖新 task_started！
        for (const obj of tailObjs) {
          if (obj.type === 'event_msg') {
            const pt = obj.payload?.type || ''
            if (runningHint === null) {
              if (pt === 'task_started' || pt === 'agent_reasoning' || pt === 'exec_command_begin') {
                runningHint = true
              } else if (pt === 'task_complete' || pt === 'turn_aborted') {
                runningHint = false
              } else if (pt === 'approval_requested' || pt === 'request_user_input') {
                runningHint = false
                askingHint = true
                attentionQuestion = cleanPreview(obj.payload?.prompt || obj.payload?.message || '等待 Codex 审批放行', 140)
              }
            }
          }
          if (obj.type === 'response_item' && obj.payload?.type === 'function_call' && obj.payload?.name) {
            const lbl = TOOL_LABELS[obj.payload.name] || String(obj.payload.name).slice(0, 14)
            if (!lastTool) lastTool = lbl
            if (!recentTools.includes(lbl) && recentTools.length < 4) recentTools.push(lbl)
          }
        }
      } catch {}

      const wsNorm = cwd ? normalizeWorkspacePath(cwd) : { name: 'Codex 工作区', path: '' }
      cached = {
        mtime: f.mtime,
        headParsed: true,
        cwd,
        rawTitle: title,
        title: title || ('Codex 会话 ' + id.slice(6, 14)),
        workspace: wsNorm.name || 'Codex 工作区',
        workspacePath: wsNorm.path || '',
        model,
        turns,
        lastTool,
        recentTools,
        runningHint: runningHint === true,
        askingHint,
        attentionQuestion,
        cursorOffset,
        tailObjs,
      }
      codexCache.set(id, cached)
    }

    const ageMs = nowMs - f.mtime
    const state = (cached.askingHint && ageMs < 45 * 60000)
      ? 'asking'
      : ((cached.runningHint && ageMs < 90000) ? 'running' : 'done')
    const recentCutoff = nowMs - RECENT_DONE_WINDOW_MS
    out.push({
      id,
      engine: 'codex',
      engineLabel: 'Codex · Astra',
      agent: 'codex',
      agentLabel: 'Codex · Astra',
      model: cached.model || 'gpt-6.2-astra',
      title: aliases[id] || cached.title,
      workspace: cached.workspace,
      workspacePath: cached.workspacePath,
      workspaceKey: (cached.workspacePath || cached.workspace).toLowerCase(),
      branch: '',
      color: hashWorkspaceColor(cached.workspace),
      mtime: Math.round(f.mtime),
      turns: cached.turns,
      state,
      stateNote: state === 'asking' ? '等待审批放行' : (state === 'running' ? (cached.lastTool || '推理/执行中') : ''),
      attentionQuestion: state === 'asking' ? cached.attentionQuestion : '',
      decisionId: state === 'asking' ? `dec_cx_${id.slice(6, 14)}_${Math.round(f.mtime)}` : '',
      lastTool: cached.lastTool,
      recentTools: cached.recentTools || (cached.lastTool ? [cached.lastTool] : []),
      isSubagent: false,
      isRecentDone: state === 'done' && f.mtime >= recentCutoff,
      pinned: Boolean(pins[id]),
      _source: {
        logPath: f.full,
        brainDir: '',
        rawId: idMatch ? idMatch[1] : id.replace(/^codex:/, ''),
      },
    })
  }
  return out
}
