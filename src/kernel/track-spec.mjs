import { compileFstBlueprint } from '../streaming-fst.mjs'

const KINDS = new Set(['prefix', 'contains', 'any-contains'])
const chkS = (v, max) => typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= max

export function validateTrackSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || spec.version !== 1) throw new Error('track-spec-invalid')
  const m = spec.match
  if (!m || !KINDS.has(m.kind) || !Array.isArray(m.literals) || !m.literals.length || m.literals.length > 32 || !m.literals.every((l) => chkS(l, 64))) throw new Error('track-spec-match')
  const rp = Array.isArray(spec.decodePairs) ? spec.decodePairs : []
  if (rp.length > 32 || !rp.every((p) => Array.isArray(p) && p.length === 2 && chkS(p[0], 64) && chkS(p[1], 256))) throw new Error('track-spec-pairs')
  const clean = { version: 1, match: { kind: m.kind, literals: [...m.literals], caseInsensitive: Boolean(m.caseInsensitive) }, decodePairs: rp.map(([a, b]) => [a, b]), fstOptions: { cleanCjkSpaces: Boolean(spec.fstOptions?.cleanCjkSpaces) }, promptPrefix: typeof spec.promptPrefix === 'string' ? spec.promptPrefix.slice(0, 256) : '', promptSuffix: typeof spec.promptSuffix === 'string' ? spec.promptSuffix.slice(0, 256) : '' }
  if (Buffer.byteLength(JSON.stringify(clean)) > 8192) throw new Error('track-spec-too-large')
  return clean
}

const matchSpec = (text, spec) => {
  const s = spec.match.caseInsensitive ? String(text || '').toLowerCase() : String(text || '')
  const ls = spec.match.caseInsensitive ? spec.match.literals.map((l) => l.toLowerCase()) : spec.match.literals
  return spec.match.kind === 'prefix' ? ls.some((l) => s.startsWith(l)) : spec.match.kind === 'contains' ? ls.every((l) => s.includes(l)) : ls.some((l) => s.includes(l))
}

export function compileDeclarativeTrack(entry) {
  const spec = validateTrackSpec(entry.spec), blueprint = spec.decodePairs.length ? compileFstBlueprint(spec.decodePairs, {}, spec.fstOptions) : null, kind = String(entry.kind || entry.id)
  return { spec, blueprint, decodePairs: spec.decodePairs, match: (t) => matchSpec(t, spec), buildPlan: (t) => ({ kind, encodedPrompt: `${spec.promptPrefix}${t || ''}${spec.promptSuffix}`, decodePairs: spec.decodePairs, blueprint, skipCalibration: true }), workerSpecEntry: Object.freeze({ id: String(entry.id), kind, spec }) }
}

export function buildWorkerTrackSpec(version, sorted) {
  let hasBuiltinSword = false, workerEligible = true
  const disabledKinds = [], declarativeTracks = []
  for (const t of sorted) {
    if (t.disabledKinds) for (const dk of t.disabledKinds) if (!disabledKinds.includes(dk)) disabledKinds.push(dk)
    if (t.builtinSword) hasBuiltinSword = true
    else if (t.workerSpecEntry) declarativeTracks.push(t.workerSpecEntry)
    else workerEligible = false
  }
  const spec = { version, hasBuiltinSword, disabledKinds: Object.freeze(disabledKinds), declarativeTracks: Object.freeze(declarativeTracks) }
  if (workerEligible && Buffer.byteLength(JSON.stringify(spec)) > 32768) workerEligible = false
  return { workerEligible, workerSpec: Object.freeze(spec) }
}

export function applyDeclarativeWorkerTracks(text, tracks, cache = null) {
  for (const e of (tracks || [])) {
    if (!e?.spec || !matchSpec(text, e.spec)) continue
    let bp = cache?.get(e.id) || null
    if (!bp && e.spec.decodePairs?.length) { bp = compileFstBlueprint(e.spec.decodePairs, {}, e.spec.fstOptions || {}); cache?.set(e.id, bp) }
    return { kind: e.kind || e.id, encodedPrompt: `${e.spec.promptPrefix || ''}${text || ''}${e.spec.promptSuffix || ''}`, decodePairs: e.spec.decodePairs || [], blueprint: bp, skipCalibration: true }
  }
  return null
}
