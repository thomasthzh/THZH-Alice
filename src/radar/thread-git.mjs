/**
 * THZH：上吧爱丽丝！v22.0 — 零 PowerShell Git 工作区变更审查与 @文件引用服务
 * 吸收 T3 Code Diff Panel 与 AliceIsWatching host/project.go 安全路径契约：
 *  - 全部 git 子进程严格 windowsHide: true + --no-optional-locks + 6s 超时；
 *  - 严禁读取 .env / .pem / .key / credential / secret / node_modules 与越界符号链接。
 */
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, sep } from 'node:path'

/** 向上回溯查找最近 Git 仓库根目录（支持子目录工作区与 Git Worktree） */
function findGitRoot(startPath = '') {
  let cur = String(startPath || '').trim()
  if (!cur || !existsSync(cur)) return ''
  try {
    if (!lstatSync(cur).isDirectory()) cur = dirname(cur)
  } catch {
    return ''
  }
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(cur, '.git'))) return cur
    const parent = dirname(cur)
    if (!parent || parent === cur) break
    cur = parent
  }
  return ''
}

const MAX_DIFF_BYTES = 96 * 1024
const MAX_GIT_STDOUT = 4 * 1024 * 1024
const DENY_PATTERNS = [
  'credential', 'password', 'secret', 'id_rsa', 'id_ed25519',
  'token.', 'private_key', 'keystore', '.jks', '.pem', '.key', '.p12', '.pfx', '.crt', '.env',
]

export function isSafeRepoRelPath(rel = '') {
  const s = String(rel || '').replace(/\\/g, '/').trim()
  if (!s || s.startsWith('/') || s.includes(':') || s.includes('\r') || s.includes('\n')) return false
  const segs = s.split('/')
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg === 'node_modules') return false
  }
  const low = s.toLowerCase()
  for (const d of DENY_PATTERNS) {
    if (low.includes(d)) return false
  }
  return true
}

const MAX_CONCURRENT_GIT = 2
let gitRunning = 0
const gitWaiters = []

function acquireGitSlot() {
  if (gitRunning < MAX_CONCURRENT_GIT) {
    gitRunning++
    return Promise.resolve()
  }
  return new Promise((resolve) => gitWaiters.push(resolve))
}

function releaseGitSlot() {
  const next = gitWaiters.shift()
  if (next) next()
  else gitRunning = Math.max(0, gitRunning - 1)
}

async function runGit(rootPath, args, timeoutMs = 5500) {
  if (!rootPath || !existsSync(rootPath)) {
    return { ok: false, stdout: '', error: '工作区目录不存在' }
  }
  await acquireGitSlot()
  try {
    return await new Promise((resolve) => {
      const baseArgs = [
        '--no-optional-locks',
        '--literal-pathspecs',
        '-c', 'core.fsmonitor=false',
        '-c', 'color.ui=false',
        '-c', 'core.quotePath=false',
        '-c', 'diff.renames=false',
        ...args,
      ]
      execFile('git', baseArgs, {
        cwd: rootPath,
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: MAX_GIT_STDOUT,
      }, (err, stdout) => {
        if (err) {
          resolve({ ok: false, stdout: String(stdout || ''), error: err.code === 'ENOENT' ? '未检测到 Git' : '非 Git 仓库或无权限' })
          return
        }
        resolve({ ok: true, stdout: String(stdout || ''), error: '' })
      })
    })
  } finally {
    releaseGitSlot()
  }
}

function parseNumstat(raw) {
  const files = []
  let plus = 0
  let minus = 0
  for (const row of String(raw || '').split('\0')) {
    if (!row) continue
    const parts = row.split('\t')
    if (parts.length < 3) continue
    const name = parts[2]
    if (!isSafeRepoRelPath(name)) continue
    const binary = parts[0] === '-'
    const a = binary ? 0 : (parseInt(parts[0], 10) || 0)
    const d = binary ? 0 : (parseInt(parts[1], 10) || 0)
    plus += a
    minus += d
    if (files.length < 180) files.push({ name, plus: a, minus: d, binary })
  }
  return { plus, minus, count: files.length, files }
}

/** 聚合当前工作区分支、已暂存/未暂存 +N -N 统计与文件明细 */
export async function getWorkspaceChanges(rootPath = '') {
  const gitRoot = findGitRoot(rootPath)
  if (!gitRoot) {
    return {
      ok: false,
      error: '当前会话工作区未绑定 Git 仓库',
      branch: '',
      unstaged: { plus: 0, minus: 0, count: 0, files: [] },
      staged: { plus: 0, minus: 0, count: 0, files: [] },
    }
  }
  const [brRes, unstagedRes, stagedRes, statusRes] = await Promise.all([
    runGit(gitRoot, ['branch', '--show-current']),
    runGit(gitRoot, ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames']),
    runGit(gitRoot, ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', '--cached']),
    runGit(gitRoot, ['status', '-z', '--porcelain=v1', '--untracked-files=normal', '--no-renames']),
  ])
  if (!brRes.ok && !unstagedRes.ok) {
    return {
      ok: false,
      error: brRes.error || '无法读取 Git 状态',
      branch: '',
      unstaged: { plus: 0, minus: 0, count: 0, files: [] },
      staged: { plus: 0, minus: 0, count: 0, files: [] },
    }
  }

  const unstaged = parseNumstat(unstagedRes.stdout)
  const staged = parseNumstat(stagedRes.stdout)
  // 补充未跟踪的新建文件（??）到 unstaged 列表中，让 T3 Code 审查抽屉一目了然
  const existingUnstaged = new Set(unstaged.files.map((f) => f.name))
  for (const row of String(statusRes.stdout || '').split('\0')) {
    if (row.length > 3 && row.startsWith('?? ')) {
      const name = row.slice(3)
      if (isSafeRepoRelPath(name) && !existingUnstaged.has(name) && unstaged.files.length < 180) {
        unstaged.files.push({ name, plus: 0, minus: 0, binary: false, untracked: true })
        unstaged.count = unstaged.files.length
      }
    }
  }

  return {
    ok: true,
    branch: brRes.stdout.trim() || 'HEAD',
    unstaged,
    staged,
  }
}

/** 读取单文件或全工作区的安全统一 Diff（上限 96 KiB） */
export async function getWorkspaceFileDiff(rootPath = '', relPath = '') {
  const gitRoot = findGitRoot(rootPath)
  if (!gitRoot) {
    return { ok: false, error: '当前会话工作区未绑定 Git 仓库', diff: '' }
  }
  const cleanRel = String(relPath || '').replace(/\\/g, '/').trim()
  if (cleanRel && !isSafeRepoRelPath(cleanRel)) {
    return { ok: false, error: '该路径受安全策略保护，不可预览', diff: '' }
  }
  const targetArgs = cleanRel ? ['--', cleanRel] : []
  const [stagedRes, curRes] = await Promise.all([
    runGit(gitRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--cached', ...targetArgs]),
    runGit(gitRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ...targetArgs]),
  ])
  let combined = ''
  if (stagedRes.ok && stagedRes.stdout.trim()) {
    combined += `# === 已暂存 (Staged) ===\n${stagedRes.stdout.trim()}\n\n`
  }
  if (curRes.ok && curRes.stdout.trim()) {
    combined += `# === 工作区未暂存 (Unstaged) ===\n${curRes.stdout.trim()}\n`
  }
  // 若是未跟踪的新建文件，直接安全预览其内容为新增块
  if (!combined && cleanRel) {
    const full = normalize(join(gitRoot, cleanRel.split('/').join(sep)))
    if (full.startsWith(normalize(gitRoot)) && existsSync(full)) {
      try {
        const lst = lstatSync(full)
        if (lst.isFile() && !lst.isSymbolicLink() && lst.size <= MAX_DIFF_BYTES) {
          const buf = readFileSync(full)
          if (!buf.includes(0)) {
            const lines = buf.toString('utf8').split(/\r?\n/).slice(0, 400).map((l) => `+${l}`).join('\n')
            combined = `# === 新建未跟踪文件 (Untracked) ===\n+++ b/${cleanRel}\n${lines}\n`
          }
        }
      } catch {}
    }
  }
  if (!combined) combined = '当前没有未提交改动。'
  const truncated = combined.length > MAX_DIFF_BYTES
  return {
    ok: true,
    file: cleanRel || '(全部变更)',
    diff: truncated ? combined.slice(0, MAX_DIFF_BYTES) + '\n...〔Diff 超过 96 KiB 已截断〕' : combined,
    truncated,
  }
}

/** 列出可供 Composer `@` 引用的工作区文件（变更文件优先，最多 40 条） */
export async function listWorkspaceFiles(rootPath = '', query = '') {
  const gitRoot = findGitRoot(rootPath)
  if (!gitRoot) {
    return { ok: true, files: [] }
  }
  const [lsRes, stRes] = await Promise.all([
    runGit(gitRoot, ['ls-files', '-z', '--cached']),
    runGit(gitRoot, ['status', '-z', '--porcelain=v1', '--untracked-files=no', '--no-renames']),
  ])
  if (!lsRes.ok) return { ok: true, files: [] }

  const changes = new Map()
  for (const z of String(stRes.stdout || '').split('\0')) {
    if (z.length > 3) changes.set(z.slice(3), z.slice(0, 2).trim())
  }
  const q = String(query || '').trim().toLowerCase()
  const out = []
  for (const name of String(lsRes.stdout || '').split('\0')) {
    if (!name || !isSafeRepoRelPath(name)) continue
    if (q && !name.toLowerCase().includes(q)) continue
    out.push({ name, code: changes.get(name) || '' })
  }
  out.sort((a, b) => Number(Boolean(b.code)) - Number(Boolean(a.code)) || a.name.localeCompare(b.name))
  return { ok: true, files: out.slice(0, 40) }
}
