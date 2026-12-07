/**
 * THZH：上吧爱丽丝！v14 — 异步有界 Git 状态队列
 *
 * 彻底消灭 HTTP 热路径中的 execFileSync('git') 阻塞：
 *  - getGitInfoNonBlocking(wsPath) 永远 <0.05ms 返回当前缓存值（若过期仅排队异步刷新）。
 *  - 后台最多并发 2 个异步 git status 子进程，避免多工作区风暴，且提供变更文件清单（最多 8 个）供 Inspector 展示。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const GIT_TTL_MS = 15000
const MAX_CONCURRENT = 2

const cache = new Map() // wsPath -> { at, branch, dirty, changedFiles, pending }
const queue = []
const queuedSet = new Set()
let running = 0
let onUpdateCb = null

export function setGitQueueListener(fn) {
  onUpdateCb = typeof fn === 'function' ? fn : null
}

export function clearGitQueueCache() {
  cache.clear()
  queue.length = 0
  queuedSet.clear()
}

function pumpQueue() {
  while (running < MAX_CONCURRENT && queue.length > 0) {
    const wsPath = queue.shift()
    queuedSet.delete(wsPath)
    if (!wsPath || !existsSync(join(wsPath, '.git'))) continue
    running++
    execFile('git', ['-C', wsPath, 'status', '--porcelain=v1', '-b'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    }, (err, stdout) => {
      running = Math.max(0, running - 1)
      let branch = ''
      let dirty = 0
      const changedFiles = []
      if (!err && typeof stdout === 'string') {
        const lines = stdout.split(/\r?\n/).filter(Boolean)
        if (lines[0]?.startsWith('## ')) {
          const m = lines[0].match(/^##\s+([^\s.]+)/)
          if (m && m[1] !== 'HEAD') branch = m[1]
        }
        for (let i = 1; i < lines.length; i++) {
          dirty++
          if (changedFiles.length < 8) {
            const raw = lines[i].trim()
            const file = raw.slice(2).trim().replace(/^"|"$/g, '')
            if (file) changedFiles.push({ status: lines[i].slice(0, 2).trim() || 'M', path: file })
          }
        }
      }
      const prev = cache.get(wsPath)
      const next = { at: Date.now(), branch, dirty, changedFiles }
      cache.set(wsPath, next)
      if (onUpdateCb && (!prev || prev.branch !== branch || prev.dirty !== dirty)) {
        try { onUpdateCb(wsPath, next) } catch {}
      }
      pumpQueue()
    })
  }
}

/**
 * 零阻塞读取工作区 Git 分支与未提交变更（热路径绝不 spawn sync 子进程！）
 */
export function getGitInfoNonBlocking(wsPath, nowMs = Date.now(), allowSchedule = true) {
  if (!wsPath || !existsSync(join(wsPath, '.git'))) {
    return { branch: '', dirty: 0, changedFiles: [] }
  }
  const hit = cache.get(wsPath)
  if (hit && nowMs - hit.at < GIT_TTL_MS) {
    return hit
  }
  if (allowSchedule && !queuedSet.has(wsPath) && queue.length < 32) {
    queuedSet.add(wsPath)
    queue.push(wsPath)
    queueMicrotask(pumpQueue)
  }
  return hit || { branch: '', dirty: 0, changedFiles: [] }
}
