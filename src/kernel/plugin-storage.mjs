import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { atomicWriteJsonAsync } from '../state-store.mjs'

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const RSV_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const BAD = new Set(['__proto__', 'prototype', 'constructor'])
const serr = (c) => Object.assign(new Error(c), { code: c })
const inReal = (b, t) => { const r = relative(b, t); return Boolean(r) && !r.startsWith('..') && !r.includes(':') && resolve(b, r) === t }
const chkKey = (k) => { if (typeof k !== 'string' || !k || BAD.has(k) || Buffer.byteLength(k) > 64) throw serr('STORAGE_INVALID_KEY') }
function chkDepth(v, d = 0, seen = new WeakSet()) {
  if (!v || typeof v !== 'object') return
  if (d >= 8) throw serr('STORAGE_DEPTH_LIMIT')
  if (seen.has(v)) throw serr('STORAGE_CIRCULAR')
  seen.add(v)
  for (const k of (Array.isArray(v) ? v.keys() : Object.keys(v))) { if (BAD.has(k)) throw serr('STORAGE_INVALID_KEY'); chkDepth(v[k], d + 1, seen) }
}

export function createPluginStorageHost({ stateDir } = {}) {
  const rootDir = resolve(join(String(stateDir || '.'), 'plugin-data')), queues = new Map()
  const resolveFile = (id) => {
    if (typeof id !== 'string' || !ID_RE.test(id) || id.includes('..') || RSV_RE.test(id)) throw serr('STORAGE_INVALID_PLUGIN_ID')
    if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true })
    const rs = lstatSync(rootDir)
    if (rs.isSymbolicLink() || !rs.isDirectory()) throw serr('STORAGE_CONTAINMENT')
    const base = realpathSync(rootDir), fp = join(base, `${id}.json`)
    if (!existsSync(fp)) return fp
    const fs = lstatSync(fp)
    if (fs.isSymbolicLink() || !fs.isFile() || fs.nlink > 1) throw serr('STORAGE_CONTAINMENT')
    const real = realpathSync(fp)
    if (!inReal(base, real)) throw serr('STORAGE_CONTAINMENT')
    return real
  }
  const readObj = (fp) => {
    if (!existsSync(fp)) return Object.create(null)
    let p; try { p = JSON.parse(readFileSync(fp, 'utf8')) } catch { throw serr('STORAGE_CORRUPT') }
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw serr('STORAGE_CORRUPT')
    const o = Object.create(null)
    for (const [k, v] of Object.entries(p)) if (!BAD.has(k)) o[k] = v
    return o
  }
  const runQ = (id, fn) => {
    let q = queues.get(id)
    if (!q) { q = { tail: Promise.resolve(), n: 0 }; queues.set(id, q) }
    if (q.n >= 32) return Promise.reject(serr('STORAGE_QUEUE_FULL'))
    q.n++
    const p = q.tail.catch(() => {}).then(async () => { try { return await fn() } finally { if (--q.n === 0 && queues.get(id) === q) queues.delete(id) } })
    q.tail = p
    return p
  }
  const forPlugin = (ctx, scopeCtx = ctx) => {
    const id = String(ctx?.pluginId || ''), ok = () => { if (!ctx || ctx.state !== 'ACTIVE' || !scopeCtx || scopeCtx.state !== 'ACTIVE') throw serr('STORAGE_DISPOSED') }
    return Object.freeze({
      get: (k) => runQ(id, async () => { ok(); chkKey(k); const d = readObj(resolveFile(id)); return Object.prototype.hasOwnProperty.call(d, k) ? d[k] : undefined }),
      set: (k, v) => runQ(id, async () => {
        ok(); chkKey(k); const fp = resolveFile(id), d = readObj(fp)
        if (v === undefined) { if (Object.prototype.hasOwnProperty.call(d, k)) { delete d[k]; await atomicWriteJsonAsync(fp, d) } return true }
        chkDepth(v); const js = JSON.stringify(v)
        if (js === undefined) throw serr('STORAGE_INVALID_VALUE')
        if (Buffer.byteLength(js) > 8192) throw serr('STORAGE_VALUE_TOO_LARGE')
        if (!Object.prototype.hasOwnProperty.call(d, k) && Object.keys(d).length >= 128) throw serr('STORAGE_QUOTA_KEYS')
        d[k] = JSON.parse(js)
        if (Buffer.byteLength(JSON.stringify(d)) > 65536) throw serr('STORAGE_QUOTA_BYTES')
        await atomicWriteJsonAsync(fp, d); return true
      }),
      delete: (k) => runQ(id, async () => { ok(); chkKey(k); const fp = resolveFile(id); if (!existsSync(fp)) return false; const d = readObj(fp); if (!Object.prototype.hasOwnProperty.call(d, k)) return false; delete d[k]; await atomicWriteJsonAsync(fp, d); return true }),
      keys: () => runQ(id, async () => { ok(); return Object.keys(readObj(resolveFile(id))) }),
      clear: () => runQ(id, async () => { ok(); const fp = resolveFile(id); if (!existsSync(fp)) return true; readObj(fp); await atomicWriteJsonAsync(fp, {}); return true }),
    })
  }
  return Object.freeze({ forPlugin })
}
