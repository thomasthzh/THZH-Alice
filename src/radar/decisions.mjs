/**
 * THZH：上吧爱丽丝！v24.0 — 真实待决审批凭据生成器与代际防串投追踪器 (Decisions)
 *
 * 契约：
 *  1. 仅对未过期（!staleAsking）、状态为 asking 且带真实提问/审批文本的任务签发 pending 凭据；
 *  2. 同一 taskId 严格去重，>24h 历史问句一律排除在待决队列之外；
 *  3. resolve() 强制校验 { decisionId, generation }，已处理或代际不匹配一律原子返回 409，禁静默顺延。
 */
const DEFAULT_DECISION_TTL_MS = 24 * 3600 * 1000

export function hasRealDecisionPrompt(task) {
  if (!task || typeof task !== 'object') return false
  const q = String(task.attentionQuestion || '').trim()
  if (q.length >= 4) return true
  const note = String(task.stateNote || '').trim()
  if (note.length >= 4 && !/^(?:等待中|idle|done|running)$/i.test(note)) return true
  return false
}

export function buildDecisionTokens(tasks = [], { nowMs = Date.now(), revision = 0, ttlMs = DEFAULT_DECISION_TTL_MS } = {}) {
  const out = []
  const seenTasks = new Set()
  for (const t of (Array.isArray(tasks) ? tasks : [])) {
    if (!t || t.state !== 'asking' || t.staleAsking) continue
    if (!hasRealDecisionPrompt(t)) continue
    const tid = String(t.id || '')
    if (!tid || seenTasks.has(tid)) continue
    seenTasks.add(tid)
    const generation = Math.max(1, Number(t.leaseGeneration || t.generation || 1))
    const mtime = Number(t.mtime || nowMs)
    const decisionId = String(t.decisionId || `dec_${tid.slice(0, 10)}_${mtime}`)
    const question = String(t.attentionQuestion || t.stateNote || t.title || '').trim()
    out.push({
      decisionId,
      taskId: tid,
      generation,
      status: 'pending',
      expiresAt: mtime + ttlMs,
      expectedRevision: Number(revision || 0),
      agent: t.agent || '',
      agentLabel: t.agentLabel || '',
      title: t.title || tid,
      workspace: t.workspace || '',
      stateNote: t.stateNote || '等待决策',
      question,
      mtime,
    })
  }
  return out
}

export function createDecisionTracker() {
  const records = new Map() // decisionId -> { decisionId, generation, status, resolvedAt, resolvedBy, action }

  const registerSnapshot = (decisions = []) => {
    for (const d of (Array.isArray(decisions) ? decisions : [])) {
      if (!d?.decisionId) continue
      const existing = records.get(d.decisionId)
      if (existing && existing.status === 'resolved') {
        d.status = 'resolved'
        d.resolvedAt = existing.resolvedAt
        d.resolvedBy = existing.resolvedBy
        continue
      }
      if (!existing || existing.generation < Number(d.generation || 1)) {
        records.set(d.decisionId, {
          decisionId: d.decisionId,
          taskId: d.taskId || '',
          generation: Math.max(1, Number(d.generation || 1)),
          status: 'pending',
          expiresAt: Number(d.expiresAt || 0),
          resolvedAt: 0,
          resolvedBy: '',
          action: '',
        })
      }
    }
    while (records.size > 1000) {
      const oldest = records.keys().next().value
      if (oldest === undefined) break
      records.delete(oldest)
    }
  }

  const get = (decisionId) => records.get(String(decisionId || '')) || null

  const resolve = ({ decisionId, generation, action = 'approve', resolvedBy = 'console' } = {}) => {
    const id = String(decisionId || '').trim()
    const gen = Number(generation)
    if (!id || !Number.isInteger(gen) || gen < 1) {
      return { ok: false, status: 400, error: 'invalid-decision-token' }
    }
    const existing = records.get(id)
    if (existing && existing.status === 'resolved') {
      return { ok: false, status: 409, error: 'decision-already-resolved', current: { ...existing } }
    }
    if (existing && existing.generation !== gen) {
      return { ok: false, status: 409, error: 'decision-generation-mismatch', current: { ...existing } }
    }
    const next = {
      decisionId: id,
      taskId: existing?.taskId || '',
      generation: gen,
      status: 'resolved',
      expiresAt: existing?.expiresAt || 0,
      resolvedAt: Date.now(),
      resolvedBy: String(resolvedBy || 'console').slice(0, 32),
      action: String(action || 'approve').slice(0, 64),
    }
    records.set(id, next)
    return { ok: true, status: 200, decision: { ...next } }
  }

  return { registerSnapshot, get, resolve }
}
