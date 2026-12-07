/**
 * THZH：上吧爱丽丝！v14 — 增量字节偏移游标与跨平台路径规范化
 * 保证 25MB+ JSONL 会话文件热路径始终 <2ms，绝不整文件读入内存。
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, normalize } from 'node:path'

export const WORKSPACE_PALETTE = [
  '#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185',
  '#22d3ee', '#f472b6', '#818cf8', '#4ade80', '#fb923c',
]

export const TOOL_LABELS = {
  run_command: '终端执行',
  exec: '终端执行',
  exec_command: '终端执行',
  shell: '终端执行',
  bash: '终端执行',
  edit_file: '编辑代码',
  apply_patch: '编辑代码',
  replace_file_content: '编辑代码',
  multi_replace_file_content: '编辑代码',
  write_file: '写入文件',
  write_to_file: '写入文件',
  read_file: '读取代码',
  view_file: '读取代码',
  search_web: '网络检索',
  grep_search: '检索代码',
  invoke_subagent: '调度子代理',
  ask_question: '等待决策',
  notify_user: '等待审阅',
  browser_subagent: '浏览器操作',
}

export function hashWorkspaceColor(str) {
  let h = 0
  const s = String(str || '')
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0
  return WORKSPACE_PALETTE[Math.abs(h) % WORKSPACE_PALETTE.length]
}

export function cleanPreview(s, maxLen = 72) {
  let t = String(s || '')
  const req = t.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)
  if (req) t = req[1]
  t = t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return t.slice(0, maxLen)
}

/** 跨平台路径规范化：保留 Windows 盘符、UNC 路径与 macOS/Linux POSIX 绝对路径，过滤临时/缓存目录 */
export function normalizeWorkspacePath(rawPath) {
  let p = String(rawPath || '').trim()
  if (!p) return { name: '', path: '' }
  if (/^file:\/\//i.test(p)) {
    p = p.replace(/^file:\/\//i, '')
    try { p = decodeURIComponent(p) } catch {}
    if (/^\/+[A-Za-z]:/.test(p)) p = p.replace(/^\/+/, '')
  }
  const isUnc = p.startsWith('\\\\')
  const isWinDrive = /^[A-Za-z]:[\\\/]/.test(p)
  if (isUnc || isWinDrive) {
    p = p.replace(/\//g, '\\').replace(/[\\]+$/, '')
  } else {
    p = p.replace(/\\/g, '/').replace(/\/+$/, '')
    if (!p.startsWith('/')) p = '/' + p
  }
  if (/(?:\.gemini|\.codex|\.minimax|\.dsh|node_modules|[\\\/]Temp[\\\/]|[\\\/]AppData[\\\/]|\/var\/folders\/|\/Library\/Caches\/|\/private\/tmp\/)/i.test(p)) {
    return { name: '', path: '' }
  }
  const sysPath = (isWinDrive || isUnc) ? p : normalize(p)
  try {
    if (existsSync(sysPath) && statSync(sysPath).isFile()) {
      p = (isWinDrive || isUnc) ? p.replace(/[\\][^\\]+$/, '') : dirname(p)
    }
  } catch {}
  let name = (isWinDrive || isUnc) ? (p.split('\\').pop() || '') : (p.split('/').pop() || '')
  if (!name || /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|txt|py|html|css|log|png|jpg|gif|exe|dll|db|app)$/i.test(name)) {
    p = (isWinDrive || isUnc) ? p.replace(/[\\][^\\]+$/, '') : p.replace(/\/[^/]+$/, '')
    name = (isWinDrive || isUnc) ? (p.split('\\').pop() || '') : (p.split('/').pop() || '')
  }
  if (!name || /^[A-Za-z]:\\?$/.test(p) || p === '/' || /^(?:Users|home|Desktop|Documents|Projects|Workspaces?|Code|dev|src|dist)$/i.test(name)) {
    return { name: '', path: '' }
  }
  const finalCheckPath = (isWinDrive || isUnc) ? p : normalize(p)
  return { name, path: existsSync(finalCheckPath) ? finalCheckPath : '' }
}

export function extractWorkspaceFallback(text) {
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

export function readHeadSnippet(filePath, size, maxBytes = 12288) {
  const fd = openSync(filePath, 'r')
  try {
    const len = Math.min(size, maxBytes)
    if (len <= 0) return ''
    const buf = Buffer.allocUnsafe(len)
    readSync(fd, buf, 0, len, 0)
    return buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * 渐进增量尾读：
 *  - 若传入 prevCursor ({ offset, tailObjs }) 且文件正常增长（size > offset 且增量 <= 64KB），
 *    仅读取 [offset, size) 的新增字节并增量合并 JSON 行，热路径 O(delta)！
 *  - 若文件被截断、轮转或增量 > 64KB，自动退回渐进尾窗（16KB -> 64KB）。
 */
export function readIncrementalTail(filePath, size, prevCursor = null, maxObjs = 10) {
  if (size <= 0) return { tailStr: '', tailObjs: [], offset: 0 }
  const fd = openSync(filePath, 'r')
  try {
    if (prevCursor && prevCursor.offset > 0 && size >= prevCursor.offset && (size - prevCursor.offset) <= 65536) {
      const deltaLen = size - prevCursor.offset
      if (deltaLen === 0) {
        return { tailStr: '', tailObjs: prevCursor.tailObjs || [], offset: size }
      }
      const buf = Buffer.allocUnsafe(deltaLen)
      readSync(fd, buf, 0, deltaLen, prevCursor.offset)
      const deltaStr = buf.toString('utf8')
      const lines = deltaStr.split('\n').filter(Boolean)
      const fresh = []
      for (let i = lines.length - 1; i >= 0 && fresh.length < maxObjs; i--) {
        try { fresh.push(JSON.parse(lines[i])) } catch {}
      }
      if (fresh.length > 0) {
        const merged = [...fresh, ...(prevCursor.tailObjs || [])].slice(0, maxObjs)
        return { tailStr: deltaStr, tailObjs: merged, offset: size }
      }
      // 新增部分未凑成完整 JSON 行时退回常规尾读
    }

    let tailStr = ''
    let tailObjs = []
    for (const win of [16384, 65536]) {
      const len = Math.min(size, win)
      const buf = Buffer.allocUnsafe(len)
      readSync(fd, buf, 0, len, size - len)
      tailStr = buf.toString('utf8')
      const lines = tailStr.split('\n').filter(Boolean)
      const parsed = []
      for (let i = lines.length - 1; i >= 0 && parsed.length < maxObjs; i--) {
        try { parsed.push(JSON.parse(lines[i])) } catch {}
      }
      if (parsed.length > 0 || len >= size) {
        tailObjs = parsed
        break
      }
    }
    return { tailStr, tailObjs, offset: size }
  } finally {
    closeSync(fd)
  }
}
