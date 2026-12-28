import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, open, rename, copyFile } from 'node:fs/promises'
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

const REVISION_DOMAINS = Object.freeze(['tasks', 'ops', 'plugins', 'market', 'config'])
const IDEMPOTENCY_LRU_MAX = 256

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export async function atomicWriteJsonAsync(file, data) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`
  const payload = Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8')
  const fh = await open(tmp, 'w')
  try {
    await fh.writeFile(payload)
    await fh.sync()
  } finally {
    await fh.close()
  }
  try {
    if (existsSync(file)) await copyFile(file, file + '.bak')
  } catch {}
  const delays = [15, 45, 120]
  let lastErr = null
  for (let i = 0; i <= delays.length; i++) {
    try {
      await rename(tmp, file)
      return
    } catch (err) {
      lastErr = err
      if ((err?.code === 'EBUSY' || err?.code === 'EPERM') && i < delays.length) {
        await sleep(delays[i])
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export function extractExpectedRevision(req, bodyObj = null) {
  if (bodyObj && Object.prototype.hasOwnProperty.call(bodyObj, 'expectedRevision')) {
    return bodyObj.expectedRevision
  }
  const hdr = req?.headers?.['x-alice-expected-revision']
  if (hdr !== undefined && hdr !== '') return hdr
  const ifMatch = req?.headers?.['if-match']
  if (ifMatch !== undefined && ifMatch !== '') {
    return String(ifMatch).trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
  }
  return undefined
}

export function extractIdempotencyKey(req, bodyObj = null) {
  const fromHdr = req?.headers?.['idempotency-key'] || req?.headers?.['x-idempotency-key']
  const fromBody = bodyObj?.idempotencyKey
  const raw = String(fromHdr || fromBody || '').trim()
  return raw.length > 128 ? raw.slice(0, 128) : raw
}

/** 持久化资源级 CAS 修订号账本（单写者 FIFO 队列 + fsync + Win32 EBUSY/EPERM 重试 + 幂等键 LRU） */
export function createRevisionStore(stateDir) {
  const file = join(stateDir, 'revisions.json')
  const loaded = safeLoadJson(file, () => ({})) || {}
  const revisions = {}
  for (const d of REVISION_DOMAINS) {
    const v = Number(loaded[d])
    revisions[d] = Number.isInteger(v) && v >= 0 ? v : 0
  }
  let ackedSeq = Number.isInteger(Number(loaded._ackedSeq)) ? Number(loaded._ackedSeq) : 0
  const queues = new Map()
  const idemCache = new Map() // key -> result

  const getRevision = (domain) => (Object.prototype.hasOwnProperty.call(revisions, domain) ? revisions[domain] : 0)
  const getAllRevisions = () => ({ ...revisions })

  const commit = (domain, expectedRevision, mutateFn, opts = {}) => {
    if (!REVISION_DOMAINS.includes(domain)) {
      return Promise.resolve({ ok: false, status: 400, error: `invalid-domain:${domain}`, currentRevision: 0 })
    }
    const prev = queues.get(domain) || Promise.resolve()
    const run = prev.catch(() => {}).then(async () => {
      const currentRevision = revisions[domain]
      const idemKey = String(opts?.idempotencyKey || '').trim()
      if (idemKey) {
        const cacheKey = `${domain}:${idemKey}`
        if (idemCache.has(cacheKey)) {
          const hit = idemCache.get(cacheKey)
          idemCache.delete(cacheKey)
          idemCache.set(cacheKey, hit)
          return { ...hit, replayed: true }
        }
      }
      if (expectedRevision === undefined || expectedRevision === null || String(expectedRevision).trim() === '') {
        return { ok: false, status: 428, error: 'missing-expected-revision', domain, currentRevision }
      }
      const parsed = Number(expectedRevision)
      if (!Number.isInteger(parsed) || parsed < 0 || String(expectedRevision).trim() !== String(parsed)) {
        return { ok: false, status: 400, error: 'invalid-expected-revision', domain, currentRevision }
      }
      if (parsed !== currentRevision) {
        return { ok: false, status: 409, error: 'revision-conflict', domain, currentRevision, expectedRevision: parsed }
      }
      const data = typeof mutateFn === 'function' ? await mutateFn(currentRevision) : undefined
      if (data && typeof data === 'object' && data.ok === false) {
        return { ok: true, status: 200, domain, revision: currentRevision, ackedSeq, data, mutated: false }
      }
      const nextRev = currentRevision + 1
      revisions[domain] = nextRev
      ackedSeq++
      await atomicWriteJsonAsync(file, { ...revisions, _ackedSeq: ackedSeq, _updatedAt: new Date().toISOString() })
      const out = { ok: true, status: 200, domain, revision: nextRev, ackedSeq, data }
      if (idemKey) {
        const cacheKey = `${domain}:${idemKey}`
        idemCache.set(cacheKey, out)
        while (idemCache.size > IDEMPOTENCY_LRU_MAX) {
          const oldest = idemCache.keys().next().value
          if (oldest === undefined) break
          idemCache.delete(oldest)
        }
      }
      return out
    })
    queues.set(domain, run)
    return run
  }

  return { getRevision, getAllRevisions, getAckedSeq: () => ackedSeq, commit }
}
