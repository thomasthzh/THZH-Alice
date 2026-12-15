/**
 * THZH：上吧爱丽丝！v22.0 — 多引擎会话正文反向游标读取器（吸收 AliceIsWatching host/logs.go + harness.go + board.go）
 *
 * 核心能力：
 *  1. 按字节游标反向分页读取（默认每页 36 条，最多回扫 4 MiB），末尾追加绝不导致历史页错位；
 *  2. 原生支持四引擎真实格式：
 *     - Codex (`event_msg` + `response_item` + `turn_context` + 活动工具组)
 *     - Antigravity (`transcript.jsonl` + `<USER_REQUEST>` 清洗 + 成果文档 `task.md`/`implementation_plan.md`/`walkthrough.md`)
 *     - DeepSeek Harness (`.jsonl` 与 Node 原生 Zstd `.jsonl.zstd` + DSH 任务清单/交付物/轮次账本)
 *     - MiniMax (`messages.jsonl`)
 *  3. 自动将连续工具步骤折叠为可展开活动组（`已执行 N 项操作`），并支持跨会话正文检索。
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import * as zlib from 'node:zlib'

const MAX_SCAN_BYTES = 4 * 1024 * 1024
const CHUNK_BYTES = 64 * 1024
const MAX_LINE_BYTES = 1024 * 1024
const PREVIEW_CHAR_LIMIT = 14000
const ARTIFACT_MAX_BYTES = 256 * 1024

const AG_ACTIVITY_LABELS = {
  RUN_COMMAND: '运行命令',
  TOOL_CALL: '工具调用',
  VIEW_FILE: '阅读文件',
  CODE_ACTION: '处理代码',
  SEARCH_WEB: '检索网页',
  CREATE_FILE: '创建文件',
  EDIT_FILE: '编辑文件',
  LIST_DIRECTORY: '查看目录',
}

const CODEX_ACTIVITY_LABELS = {
  exec_command_end: '运行命令',
  patch_apply_end: '应用改动',
  mcp_tool_call_end: 'MCP 工具调用',
  web_search_end: '检索网页',
}

const ALLOWED_ARTIFACTS = [
  { name: 'task.md', title: '任务清单', icon: 'check' },
  { name: 'implementation_plan.md', title: '实施计划', icon: 'plan' },
  { name: 'walkthrough.md', title: '验收记录', icon: 'doc' },
]

// DSH zstd 滑动窗口解码缓存（避免大文件重复全量解压）
let dshZstdCache = { path: '', rev: '', buf: null }

function brief(s, limit = 80) {
  const clean = String(s || '').replace(/\s+/g, ' ').trim()
  if (clean.length <= limit) return clean
  return clean.slice(0, limit) + '…'
}

function fileRevision(st) {
  return `${st.size.toString(16)}.${Math.round(st.mtimeMs).toString(16)}`
}

function makeMark(lineStr) {
  return createHash('sha1').update(lineStr).digest('hex').slice(0, 12)
}

function isBoilerplateUserPrompt(text) {
  const s = String(text || '').trim()
  return (
    s.startsWith('<environment_context>') ||
    s.startsWith('# AGENTS.md instructions') ||
    s.startsWith('<permissions instructions>') ||
    s.startsWith('<turn_aborted>')
  )
}

function clipText(text, full = false) {
  const s = String(text || '').trim()
  const maxLen = full ? ARTIFACT_MAX_BYTES : PREVIEW_CHAR_LIMIT
  if (s.length <= maxLen) return { text: s, long: false }
  return { text: s.slice(0, maxLen) + '\n〔内容较长，点击展开或回原应用查看全文〕', long: true }
}

function detectFormat(filePath, engine = '') {
  const lower = basename(String(filePath || '')).toLowerCase()
  if (lower.endsWith('.jsonl.zstd')) return 'dsh-zstd'
  if (lower === 'transcript.jsonl' || engine === 'antigravity') return 'ag'
  if (engine === 'dsh' || lower === 'session.jsonl' || lower.startsWith('session.v')) return 'dsh'
  if (engine === 'minimax' || lower === 'messages.jsonl') return 'minimax'
  return 'codex'
}

function parseDshRow(obj, offset) {
  if (!obj || typeof obj !== 'object') return null
  const t = String(obj.type || '')
  const ts = typeof obj.time === 'number' && obj.time > 0 ? new Date(obj.time).toISOString() : String(obj.timestamp || '')
  const data = obj.data || {}
  if (t === 'user/message') {
    const msg = data.role ? data : (data.message || data)
    if (msg.role && msg.role !== 'user') return null
    if (msg.source?.kind && msg.source.kind !== 'user') return null
    const text = extractContentText(msg.content ?? msg.text ?? data.text ?? data.prompt)
    if (!text) return null
    return { id: offset, role: 'me', text, time: ts, model: '' }
  }
  if (t === 'assistant/message') {
    const msg = data.message || data
    if (msg.role && msg.role !== 'assistant') return null
    const parts = []
    const tools = []
    if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b?.type === 'text' && b.text) parts.push(String(b.text))
        else if (b?.type === 'tool-call' && b.name && tools.length < 12) tools.push(brief(b.name, 48))
      }
    } else if (typeof msg.content === 'string') {
      parts.push(msg.content)
    }
    const text = parts.join('\n').trim()
    const model = brief(msg.source?.model || '', 64)
    if (text) return { id: offset, role: 'agent', text, time: ts, model }
    if (tools.length) return { id: offset, role: 'activity', text: tools.join(' · '), time: ts, model }
    return null
  }
  if (t === 'tool/result') {
    const msg = data.message || data
    if (msg?.isError || data?.isError) {
      return { id: offset, role: 'activity', text: '工具执行失败', time: ts, model: '' }
    }
    return null
  }
  return null
}

function extractContentText(content) {
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b
        if (b && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') && b.text) return String(b.text)
        return ''
      })
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  return ''
}

function parseSingleRow(rawLine, format, offset, full = false) {
  if (!rawLine || rawLine.length > MAX_LINE_BYTES) return null
  let obj
  try { obj = JSON.parse(rawLine) } catch { return null }
  if (!obj || typeof obj !== 'object') return null

  let msg = null
  if (format === 'dsh' || format === 'dsh-zstd') {
    msg = parseDshRow(obj, offset)
  } else if (format === 'ag') {
    const type = String(obj.type || '')
    const source = String(obj.source || '')
    const status = String(obj.status || '')
    const time = String(obj.created_at || obj.timestamp || '')
    if (status === 'DONE' && source === 'MODEL' && AG_ACTIVITY_LABELS[type]) {
      const detail = obj.tool_calls?.[0]?.name ? ` · ${brief(obj.tool_calls[0].name, 40)}` : ''
      msg = { id: offset, role: 'activity', text: AG_ACTIVITY_LABELS[type] + detail, time, model: '' }
    } else if ((!status || status === 'DONE') && typeof obj.content === 'string') {
      if (type === 'USER_INPUT' && (source === 'USER_EXPLICIT' || !source)) {
        let text = obj.content
        const reqIdx = text.indexOf('<USER_REQUEST>')
        if (reqIdx >= 0) {
          text = text.slice(reqIdx + '<USER_REQUEST>'.length)
          const endIdx = text.indexOf('</USER_REQUEST>')
          if (endIdx >= 0) text = text.slice(0, endIdx)
        }
        const metaIdx = text.indexOf('<ADDITIONAL_METADATA>')
        if (metaIdx >= 0) text = text.slice(0, metaIdx)
        msg = { id: offset, role: 'me', text: text.trim(), time, model: '' }
      } else if (type === 'PLANNER_RESPONSE' && (source === 'MODEL' || !source)) {
        msg = { id: offset, role: 'agent', text: obj.content.trim(), time, model: '' }
      }
    }
  } else if (format === 'minimax') {
    const role = String(obj.role || obj.message?.role || '')
    const time = String(obj.timestamp || obj.created_at || '')
    const content = obj.content ?? obj.message?.content ?? obj.text
    if (role === 'user') {
      const text = extractContentText(content)
      if (text) msg = { id: offset, role: 'me', text, time, model: '' }
    } else if (role === 'assistant') {
      const text = extractContentText(content)
      if (text) msg = { id: offset, role: 'agent', text, time, model: String(obj.model || '') }
      else if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) {
        const names = obj.tool_calls.map((c) => c?.function?.name || c?.name).filter(Boolean).slice(0, 6)
        if (names.length) msg = { id: offset, role: 'activity', text: names.join(' · '), time, model: '' }
      }
    }
  } else {
    // Codex: 支持 event_msg 与 response_item（双轨解析，优先识别活动与消息）
    const type = String(obj.type || '')
    const p = obj.payload || {}
    const time = String(obj.timestamp || '')
    if (type === 'event_msg') {
      const pt = String(p.type || '')
      if (CODEX_ACTIVITY_LABELS[pt]) {
        let label = CODEX_ACTIVITY_LABELS[pt]
        if (typeof p.exit_code === 'number') label += ` · 退出码 ${p.exit_code}`
        if (p.success === false) label += ' · 未成功'
        msg = { id: offset, role: 'activity', text: label, time, model: '' }
      } else if (pt === 'user_message' && p.message) {
        msg = { id: offset, role: 'me', text: String(p.message), time, model: '', _src: 'event' }
      } else if (pt === 'agent_message' && p.message) {
        msg = { id: offset, role: 'agent', text: String(p.message), time, model: '', _src: 'event' }
      }
    } else if (type === 'response_item' && p.type === 'message') {
      if (p.role === 'user') {
        const text = extractContentText(p.content)
        if (text) msg = { id: offset, role: 'me', text, time, model: '', _src: 'resp' }
      } else if (p.role === 'assistant') {
        const text = extractContentText(p.content)
        if (text) msg = { id: offset, role: 'agent', text, time, model: '', _src: 'resp' }
      }
    }
  }

  if (!msg || !msg.text) return null
  if (msg.role === 'me' && isBoilerplateUserPrompt(msg.text)) return null
  const clipped = clipText(msg.text, full)
  return {
    ...msg,
    text: clipped.text,
    long: clipped.long,
    mark: makeMark(rawLine),
  }
}

/** 读取支持 zstd 与普通文件的字节源 */
function getDecodedBufferForZstd(filePath, st) {
  const rev = fileRevision(st)
  if (dshZstdCache.path === filePath && dshZstdCache.rev === rev && dshZstdCache.buf) {
    return dshZstdCache.buf
  }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('当前 Node.js 版本不支持内置 zstd 解压')
  }
  const raw = readFileSync(filePath)
  const out = zlib.zstdDecompressSync(raw, { maxOutputLength: 32 * 1024 * 1024 })
  dshZstdCache = { path: filePath, rev, buf: out }
  return out
}

function readWindowBackward(filePath, format, beforeOffset, limit = 36) {
  const st = statSync(filePath)
  const rev = fileRevision(st)
  let totalSize = st.size
  let memBuf = null
  let fd = -1

  if (format === 'dsh-zstd') {
    memBuf = getDecodedBufferForZstd(filePath, st)
    totalSize = memBuf.length
  } else {
    fd = openSync(filePath, 'r')
  }

  try {
    const startBefore = (typeof beforeOffset === 'number' && beforeOffset >= 0 && beforeOffset <= totalSize)
      ? beforeOffset
      : totalSize
    const floor = Math.max(0, startBefore - MAX_SCAN_BYTES)
    let pos = startBefore
    let boundary = startBefore
    let suffix = Buffer.alloc(0)
    const scratch = Buffer.allocUnsafe(CHUNK_BYTES)
    const collected = []
    let more = false
    let detectedModel = ''
    let detectedEffort = ''
    let turnStatus = 'unknown'
    // Codex 双格式去重：多收一点余量并在页末统一剔除与 event_msg 重复的 response_item，避免逆序扫描误留尾部重复
    const rawLimit = format === 'codex' ? limit * 2 + 8 : limit

    while (pos > floor) {
      const n = Math.min(CHUNK_BYTES, pos - floor)
      pos -= n
      let part
      if (memBuf) {
        part = memBuf.subarray(pos, pos + n)
      } else {
        const readN = readSync(fd, scratch, 0, n, pos)
        part = scratch.subarray(0, readN)
      }

      let end = part.length
      while (true) {
        const idx = part.lastIndexOf(0x0a, end - 1)
        if (idx < 0 && pos > 0) {
          if (suffix.length <= MAX_LINE_BYTES) {
            suffix = Buffer.concat([part.subarray(0, end), suffix])
          }
          break
        }
        const start = idx + 1
        if (idx >= 0) boundary = pos + start
        const off = pos + start
        const rawBuf = suffix.length > 0 ? Buffer.concat([part.subarray(start, end), suffix]) : part.subarray(start, end)
        suffix = Buffer.alloc(0)

        const lineStr = rawBuf.toString('utf8').replace(/\r$/, '')
        if (lineStr) {
          if (format === 'codex') {
            if (!detectedModel && lineStr.includes('"turn_context"')) {
              try {
                const tc = JSON.parse(lineStr)
                if (tc.type === 'turn_context' && tc.payload?.model) {
                  detectedModel = brief(tc.payload.model, 64)
                  detectedEffort = brief(tc.payload.effort || '', 24)
                }
              } catch {}
            }
            if (turnStatus === 'unknown' && lineStr.includes('"event_msg"')) {
              try {
                const ev = JSON.parse(lineStr)
                if (ev.type === 'event_msg') {
                  const pt = ev.payload?.type
                  if (pt === 'task_complete' || pt === 'turn_aborted' || pt === 'turn_complete') turnStatus = 'closed'
                  else if (pt === 'task_started' || pt === 'turn_started') turnStatus = 'open'
                }
              } catch {}
            }
          }

          const parsed = parseSingleRow(lineStr, format, off, false)
          if (parsed) {
            if (!detectedModel && parsed.model) detectedModel = parsed.model
            if (collected.length >= rawLimit) {
              more = true
              pos = floor // 终止外循环
              break
            }
            collected.push(parsed)
          }
        }
        if (idx < 0) break
        end = idx
      }
    }

    if (floor > 0) more = true
    let finalCollected = collected
    if (format === 'codex') {
      const hasEvent = collected.some((m) => m._src === 'event')
      if (hasEvent) {
        finalCollected = collected.filter((m) => m._src !== 'resp')
      }
      if (finalCollected.length > limit) {
        more = true
        finalCollected = finalCollected.slice(0, limit)
      }
      for (const m of finalCollected) delete m._src
    }
    const nextBefore = finalCollected.length > 0
      ? finalCollected[finalCollected.length - 1].id
      : (floor > 0 ? (boundary < startBefore && boundary - floor <= MAX_LINE_BYTES ? boundary : floor) : 0)

    finalCollected.reverse()
    return {
      rev,
      totalSize,
      before: nextBefore,
      more,
      model: detectedModel,
      effort: detectedEffort,
      turnStatus,
      rawMessages: finalCollected,
    }
  } finally {
    if (fd >= 0) { try { closeSync(fd) } catch {} }
  }
}

/** 将连续 activity 工具步骤折叠为 T3 Code / AliceIsWatching 风格的紧凑活动组 */
export function groupActivityMessages(list = []) {
  const out = []
  let group = null
  const flush = () => {
    if (!group) return
    out.push({
      id: group.id,
      role: 'activity_group',
      count: group.items.length,
      summary: group.items.length === 1 ? group.items[0].text : `已执行 ${group.items.length} 项操作`,
      time: group.items[group.items.length - 1].time,
      items: group.items,
    })
    group = null
  }
  for (const m of list) {
    if (m.role === 'activity') {
      if (!group) group = { id: `act_${m.id}`, items: [] }
      group.items.push({ id: m.id, text: m.text, time: m.time })
    } else {
      flush()
      out.push(m)
    }
  }
  flush()
  return out
}

/** 解析 Antigravity task.md 任务进度条目（只读，绝不回写文件） */
export function parseTaskChecklist(markdown = '') {
  const items = []
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]\s+\[([ xX/])\]\s+(.+)$/)
    if (!m) continue
    const ch = m[1].toLowerCase()
    const status = ch === 'x' ? 'completed' : (ch === '/' ? 'in_progress' : 'pending')
    items.push({ status, content: m[2].trim().slice(0, 240) })
    if (items.length >= 80) break
  }
  const done = items.filter((i) => i.status === 'completed').length
  const running = items.filter((i) => i.status === 'in_progress').length
  return { items, done, running, total: items.length }
}

/** 扫描 Antigravity 会话脑目录中的公开成果文档 */
export function listAntigravityArtifacts(brainDir = '') {
  if (!brainDir || !existsSync(brainDir)) return []
  const out = []
  for (const spec of ALLOWED_ARTIFACTS) {
    const fp = join(brainDir, spec.name)
    if (!existsSync(fp)) continue
    try {
      const st = statSync(fp)
      if (!st.isFile()) continue
      const entry = { name: spec.name, title: spec.title, icon: spec.icon, size: st.size, mtime: Math.round(st.mtimeMs) }
      if (spec.name === 'task.md' && st.size <= ARTIFACT_MAX_BYTES) {
        entry.checklist = parseTaskChecklist(readFileSync(fp, 'utf8'))
      }
      out.push(entry)
    } catch {}
  }
  return out
}

export function readAntigravityArtifact(brainDir = '', name = '') {
  const spec = ALLOWED_ARTIFACTS.find((a) => a.name === name)
  if (!spec || !brainDir) return { ok: false, error: '不允许读取该文档' }
  const fp = join(brainDir, spec.name)
  if (!existsSync(fp)) return { ok: false, error: `会话暂无 ${spec.name}` }
  try {
    const buf = readFileSync(fp)
    const truncated = buf.length > ARTIFACT_MAX_BYTES
    const content = buf.subarray(0, ARTIFACT_MAX_BYTES).toString('utf8')
    return {
      ok: true,
      name: spec.name,
      title: spec.title,
      content,
      truncated,
      checklist: spec.name === 'task.md' ? parseTaskChecklist(content) : null,
    }
  } catch (e) {
    return { ok: false, error: e?.message || '读取失败' }
  }
}

/** 解析 DeepSeek Harness (DSH) 窗口化任务清单、交付物与轮次账本（对齐 AliceIsWatching host/board.go） */
export function readDshHarnessBoard(filePath, format) {
  if (!filePath || !existsSync(filePath)) return null
  try {
    const st = statSync(filePath)
    let buf
    if (format === 'dsh-zstd') {
      const full = getDecodedBufferForZstd(filePath, st)
      buf = full.length > MAX_SCAN_BYTES ? full.subarray(full.length - MAX_SCAN_BYTES) : full
    } else {
      const start = Math.max(0, st.size - MAX_SCAN_BYTES)
      const fd = openSync(filePath, 'r')
      try {
        buf = Buffer.allocUnsafe(st.size - start)
        readSync(fd, buf, 0, buf.length, start)
      } finally {
        try { closeSync(fd) } catch {}
      }
    }

    let todos = []
    const files = []
    const turns = []
    let current = null

    for (const rawLine of buf.toString('utf8').split(/\r?\n/)) {
      if (!rawLine || rawLine.length > MAX_LINE_BYTES) continue
      let ev
      try { ev = JSON.parse(rawLine) } catch { continue }
      const d = ev?.data || {}
      if (ev.type === 'user/message' && current && !current.title) {
        const msg = d.role ? d : (d.message || d)
        const txt = extractContentText(msg?.content ?? d.text ?? d.prompt)
        if (txt) current.title = brief(txt, 64)
        continue
      }
      if (ev.type === 'todo/write' && Array.isArray(d.todos)) {
        todos = d.todos
          .filter((it) => it && ['pending', 'in_progress', 'completed'].includes(it.status))
          .slice(0, 80)
          .map((it) => ({ status: it.status, content: brief(it.content, 240) }))
      } else if (ev.type === 'deliverables/presented' && Array.isArray(d.files)) {
        for (const item of d.files) {
          const base = basename(String(item?.path || '').replace(/\\/g, '/'))
          if (!base || base.length > 200) continue
          files.push({ name: base, description: brief(item?.description || '', 160), turn: d.turn ?? null })
          if (files.length > 64) files.shift()
        }
      } else if (ev.type === 'turn/start' && typeof d.turn === 'number') {
        current = { turn: d.turn, status: 'running', steps: 0, calls: 0, errors: 0, input: 0, output: 0, title: '' }
        turns.push(current)
        if (turns.length > 48) turns.shift()
      } else if (current && typeof d.turn === 'number' && d.turn === current.turn) {
        if (ev.type === 'step/start') current.steps++
        else if (ev.type === 'tool/call') current.calls++
        else if (ev.type === 'tool/result' && (d.message?.isError || d.isError)) current.errors++
        else if (ev.type === 'assistant/message' && d.usage) {
          current.input += Number(d.usage.inputTokens || 0)
          current.output += Number(d.usage.outputTokens || 0)
        } else if (ev.type === 'turn/end') {
          current.status = String(d.reason?.kind || 'completed')
          current = null
        }
      }
    }

    const doneTodos = todos.filter((t) => t.status === 'completed').length
    return {
      todos,
      doneTodos,
      totalTodos: todos.length,
      deliverables: files,
      turns: turns.reverse(),
    }
  } catch {
    return null
  }
}

/** 主入口：读取指定会话分页正文 + 引擎专属面板元数据 */
export function readThreadMessages(source, { before = -1, limit = 36 } = {}) {
  if (!source || !source.logPath || !existsSync(source.logPath)) {
    return {
      ok: true,
      id: source?.id || '',
      engine: source?.engine || 'unknown',
      missing: true,
      rev: 'missing',
      before: 0,
      more: false,
      messages: [],
      artifacts: source?.brainDir ? listAntigravityArtifacts(source.brainDir) : [],
      harness: null,
      hint: '当前会话尚无本地 JSONL 记录文件，可等待下一轮写入或点击在原 IDE 中打开。',
    }
  }

  const format = detectFormat(source.logPath, source.engine)
  const capLimit = Math.min(80, Math.max(8, Number(limit) || 36))
  try {
    const page = readWindowBackward(source.logPath, format, before, capLimit)
    const messages = groupActivityMessages(page.rawMessages)
    const artifacts = source.engine === 'antigravity' ? listAntigravityArtifacts(source.brainDir) : []
    const harness = source.engine === 'dsh' ? readDshHarnessBoard(source.logPath, format) : null

    return {
      ok: true,
      id: source.id,
      engine: source.engine,
      format,
      rev: page.rev,
      before: page.before,
      more: page.more,
      model: page.model || source.model || '',
      effort: page.effort || '',
      turnStatus: page.turnStatus,
      messages,
      artifacts,
      harness,
    }
  } catch (e) {
    return {
      ok: false,
      id: source.id,
      engine: source.engine,
      error: e?.message || '读取会话记录失败',
      messages: [],
      artifacts: [],
      harness: null,
    }
  }
}

/** 跨会话正文检索（对齐 AliceIsWatching「搜索 → 查正文」，有界扫描、不落盘索引） */
export function searchThreadTranscripts(sources = [], query = '', { engine = 'all', limit = 20 } = {}) {
  const q = String(query || '').trim().toLowerCase()
  if (!q || q.length < 2) return { ok: true, query: q, hits: [] }

  const hits = []
  const maxHits = Math.min(48, Math.max(4, Number(limit) || 20))
  for (const src of sources.slice(0, 32)) {
    if (hits.length >= maxHits) break
    if (engine && engine !== 'all' && src.engine !== engine) continue
    if (!src.logPath || !existsSync(src.logPath)) continue
    try {
      const page = readThreadMessages(src, { before: -1, limit: 48 })
      for (let i = page.messages.length - 1; i >= 0; i--) {
        const m = page.messages[i]
        if (m.role !== 'me' && m.role !== 'agent') continue
        const idx = m.text.toLowerCase().indexOf(q)
        if (idx >= 0) {
          const s0 = Math.max(0, idx - 48)
          const excerpt = (s0 > 0 ? '…' : '') + m.text.slice(s0, idx + 140).replace(/\s+/g, ' ') + (idx + 140 < m.text.length ? '…' : '')
          hits.push({
            taskId: src.id,
            engine: src.engine,
            title: src.title || src.id,
            workspace: src.workspace || '',
            role: m.role,
            messageId: m.id,
            time: m.time,
            excerpt,
          })
          break // 每个会话展示最新命中段落，保持结果清爽
        }
      }
    } catch {}
  }
  return { ok: true, query: q, hits }
}
