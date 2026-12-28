async function runHookList(hooks, arg, { timeoutMs = 150, errTag = 'requestHook', onFault = () => {}, say = () => {} } = {}) {
  for (const h of hooks) {
    if (typeof h?.run !== 'function') continue
    let timer = null
    try {
      const ret = h.run(arg)
      if (ret?.then) await Promise.race([ret, new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error(`${errTag}-timeout-${timeoutMs}ms`), { isHookTimeout: true })), timeoutMs); timer.unref?.() })])
    } catch (err) {
      const ph = err?.isHookTimeout ? `${errTag}-timeout` : errTag
      onFault(h.owner || 'plugin', err, ph)
      say(`${errTag.toUpperCase()}-ERR owner=${h.owner || 'plugin'} id=${h.id} err=${err?.message || err}`)
    } finally { if (timer) clearTimeout(timer) }
  }
}

export async function runHeaderPhaseHooks({ phase = 'pre-route', hooks = [], req = null, headers = {}, url = '', method = 'GET', meta = {}, isProtectedHeader = () => false, onFault = () => {}, say = () => {}, timeoutMs = 150 } = {}) {
  if (!hooks?.length) return
  const snap = new Map()
  for (const [k, v] of Object.entries(headers)) if (isProtectedHeader(k)) snap.set(k.toLowerCase(), v)
  await runHookList(hooks, { phase, req, headers, url, method, meta }, { timeoutMs, errTag: 'requestHook', onFault, say })
  for (const k of Object.keys(headers)) if (isProtectedHeader(k) && !snap.has(k.toLowerCase())) delete headers[k]
  for (const [lk, v] of snap) { for (const k of Object.keys(headers)) if (k.toLowerCase() === lk && k !== lk) delete headers[k]; headers[lk] = v }
}

export function sanitizePostResponseEvent(r = {}) {
  const s = (v, n) => String(v || '').slice(0, n), num = (v) => Math.max(0, Number(v || 0))
  const e = { phase: 'post-response', requestId: s(r.requestId, 64), dialect: s(r.dialect, 24), model: s(r.model, 64), status: Number(r.status || 0), durationMs: Math.round(num(r.durationMs)), ttftMs: Math.round(num(r.ttftMs)), inputTokens: num(r.inputTokens), cachedTokens: num(r.cachedTokens), outputTokens: num(r.outputTokens), thoughtsTokens: num(r.thoughtsTokens), rescued: Boolean(r.rescued), reasonCode: s(r.reasonCode, 48), aborted: Boolean(r.aborted) }
  if (Buffer.byteLength(JSON.stringify(e)) > 512) { e.model = e.model.slice(0, 32); e.reasonCode = e.reasonCode.slice(0, 24) }
  return Object.freeze(e)
}

export function createPostResponseDispatcher({ onFault = () => {}, say = () => {}, maxQueue = 256, timeoutMs = 150 } = {}) {
  let pending = 0, dropped = 0
  return {
    dispatch(hooks, raw) {
      if (!hooks?.length) return false
      if (pending >= maxQueue) { dropped++; return false }
      const evt = sanitizePostResponseEvent(raw)
      pending++
      setImmediate(async () => { try { await runHookList(hooks, evt, { timeoutMs, errTag: 'postHook', onFault, say }) } finally { pending = Math.max(0, pending - 1) } })
      return true
    },
    getStats: () => ({ pending, dropped, maxQueue }),
  }
}
