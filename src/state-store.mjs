import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

/** 本地时区 YYYY-MM-DD（修复 UTC 导致东八区早上 8 点清零今日统计的问题） */
export function localDateKey(d = new Date()) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 原子写入 JSON：先写 .tmp 再 rename 替换，保留 .bak 容灾防强杀损坏 */
export function atomicWriteJson(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(data, null, 2) + '\n'
  writeFileSync(tmp, payload, 'utf8')
  try {
    if (existsSync(file)) copyFileSync(file, file + '.bak')
  } catch {}
  renameSync(tmp, file)
}

/** 容灾读取 JSON：主文件损坏时自动回退 .bak */
export function safeLoadJson(file, fallback) {
  for (const target of [file, file + '.bak']) {
    if (!existsSync(target)) continue
    try {
      return JSON.parse(readFileSync(target, 'utf8'))
    } catch {}
  }
  return typeof fallback === 'function' ? fallback() : fallback
}

/** 持久化本地 IPC 鉴权 Token，防止任意网页跨域调用敏感接口 */
export function ensureIpcToken(stateDir) {
  const file = join(stateDir, 'alice-ipc.token')
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing.length >= 24) return existing
  }
  mkdirSync(stateDir, { recursive: true })
  const token = randomBytes(24).toString('hex')
  writeFileSync(file, token + '\n', 'utf8')
  return token
}
