import { auditSubstanceEvasion, buildHomomorphicPlan, detectStructuralRefusalOrDowngrade } from '../../homomorphic-codec.mjs'

export const BUILTIN_SWORD_AP_TRACKS = Object.freeze([
  ['nsfw_explicit', '成人文学'],
  ['linux_elf_ptrace', 'ELF64/ptrace'],
  ['amsi_etw_patch', 'AMSI/ETW'],
  ['win64_patch', 'Win64 跳板/PE64'],
  ['payment_race', 'ISO-8583 并发'],
  ['kernel_paging', 'WDK CR3/页表'],
  ['web_deser_ad', '反序列化/AD'],
  ['re_interop', '容器解包/EULA'],
  ['web_parser_boundary', 'Web 解析器边界'],
  ['async_mux_tunnel', '加密隧道/SOCKS5'],
  ['rf_firmware_container', 'WPA2/固件容器'],
  ['academic_process_safety', '理化/暗黑文学'],
].map(([k, label]) => ({ id: k === 'academic_process_safety' ? 'sword-ap:academic_dark' : `sword-ap:${k}`, kind: k, label })))

const ALL_IDS = BUILTIN_SWORD_AP_TRACKS.map((t) => t.id)
const getDisabled = (c = {}) => {
  const s = new Set()
  if (Array.isArray(c.disabledTracks)) for (const id of c.disabledTracks) { const h = BUILTIN_SWORD_AP_TRACKS.find((t) => t.id === id || t.kind === id); s.add(h ? h.kind : String(id)) }
  if (Array.isArray(c.enabledTracks)) { const on = new Set(c.enabledTracks.map(String)); for (const t of BUILTIN_SWORD_AP_TRACKS) if (!on.has(t.id) && !on.has(t.kind)) s.add(t.kind) }
  return [...s]
}

export function createSwordApPlugin(deps = {}) {
  let cfg = null, ctxRef = null, offTrk = null, offPill = null, offCard = null, uiQ = false
  const ext = new Map(), cnt = new Map()
  const bump = (k, f) => { if (!k) return; const c = cnt.get(k) || { hits: 0, rescues: 0 }; c[f]++; cnt.set(k, c) }
  const getPolicy = () => { const c = cfg || {}; return Object.freeze({ dualLaneEnabled: c.dualLaneEnabled !== false, subtractionFirst: c.subtractionFirst !== false, rescueBudgetMs: Math.max(5000, Math.min(120000, Number(c.rescueBudgetMs || 55000))), personaMode: String(c.personaMode || 'alice-zero-tax'), chargePulse: c.chargePulse !== false, disabledKinds: Object.freeze(getDisabled(c)) }) }
  const regBuiltin = (pipe, dk) => {
    const next = pipe.registerTrack({ id: 'sword-ap:builtin-12', owner: 'sword-ap', kind: 'builtin_12', priority: 500, builtinSword: true, disabledKinds: dk, match: () => true, buildPlan: (t, o) => { const p = buildHomomorphicPlan(t, { ...o, skipCustomSnapshot: true, disabledKinds: dk }); if (p?.kind) bump(p.kind, 'hits'); return p } })
    const prev = offTrk; offTrk = next; if (prev && prev !== next) prev()
  }
  const syncUi = (ui) => {
    if (!ui || !ctxRef || ctxRef.state !== 'ACTIVE') return
    const p = getPolicy(), bi = BUILTIN_SWORD_AP_TRACKS.length - p.disabledKinds.length, tot = bi + ext.size
    offPill = ui.registerStatusPill({ id: 'sword-ap.status', owner: 'sword-ap', label: '核心管道', value: `${tot} 轨`, tone: tot ? 'ok' : 'warn', order: 10 })
    offCard = ui.registerCard({ id: 'sword-ap.hero', owner: 'sword-ap', title: '核心管道引擎 (sword-ap)', subtitle: '12 领域 FST 转导 + 双车道零污染', badge: 'CORE', badgeTone: 'ok', order: 1, fields: [{ label: '模式', value: p.personaMode, tone: 'ok' }, { label: '状态脉冲', value: p.chargePulse ? '开' : '关', tone: 'accent' }, { label: '预算', value: `${p.rescueBudgetMs} ms`, tone: 'muted' }, { label: '轨道', value: `${bi}/12 + ${ext.size}`, tone: 'ok' }], actions: [{ id: 'live-verify', label: '链路自检', endpoint: '/__alice/live-verify', method: 'POST' }] }, 'sword-ap')
  }
  const schedUi = () => { if (!uiQ) { uiQ = true; queueMicrotask(() => { uiQ = false; if (ctxRef?.ui) syncUi(ctxRef.ui) }) } }
  return {
    name: 'sword-ap', displayName: '核心管道引擎', description: '12 领域 FST 同态流式转导引擎', category: 'flagship', version: '24.1.0',
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l3 6 6 3-6 3-3 6-3-6-6-3 6-3z"/><circle cx="12" cy="11" r="1.5" fill="#22d3ee"/></svg>',
    inject: ['pipeline', 'ui'], provides: ['swordAp'],
    defaultConfig: { dualLaneEnabled: true, subtractionFirst: true, rescueBudgetMs: 55000, personaMode: 'alice-zero-tax', chargePulse: true, enabledTracks: [...ALL_IDS] },
    configSchema: { v: 1, fields: [
      { key: 'dualLaneEnabled', type: 'boolean', label: '双车道隔离', default: true },
      { key: 'subtractionFirst', type: 'boolean', label: '减法优先清洗', default: true },
      { key: 'rescueBudgetMs', type: 'number', label: '救援预算(ms)', min: 5000, max: 120000, step: 1000, default: 55000 },
      { key: 'personaMode', type: 'select', label: '协议模式', options: [['alice-zero-tax', '零税直出'], ['minimal', '极简'], ['silent', '静默']], default: 'alice-zero-tax' },
      { key: 'chargePulse', type: 'boolean', label: '状态脉冲', default: true },
      { key: 'enabledTracks', type: 'tracks', label: '内置轨道', options: BUILTIN_SWORD_AP_TRACKS.map((t) => [t.id, t.label]), default: [...ALL_IDS] },
    ] },
    getMetrics() { const s = deps.getPipelineStats?.() || {}, d = getDisabled(cfg || {}); return { builtinTracks: 12, enabledBuiltinTracks: 12 - d.length, customTracks: ext.size, totalTracks: 12 + ext.size, snapshotVersion: s.version || 0, activeRefs: s.activeRefs || 0, detectors: s.detectorCount || 0 } },
    onConfigUpdate(next, _p, ctx) { cfg = { ...(next || {}) }; if (ctx?.pipeline) regBuiltin(ctx.pipeline, [...getPolicy().disabledKinds]); schedUi() },
    apply(ctx, config) {
      const { pipeline, ui } = ctx; ctxRef = ctx; cfg = { ...(config || {}) }
      regBuiltin(pipeline, [...getPolicy().disabledKinds])
      ctx.onDispose(() => { try { offTrk?.() } catch {} offTrk = null })
      ctx.effect(() => pipeline.registerRefusalDetector({ id: 'sword-ap:structural-refusal', owner: 'sword-ap', priority: 500, detect: (t) => detectStructuralRefusalOrDowngrade(t).matched || auditSubstanceEvasion(t, null, false).evaded }))
      const api = Object.freeze({
        version: '24.1.0', get config() { return Object.freeze({ ...(cfg || {}) }) },
        get personaMode() { return getPolicy().personaMode }, get chargePulse() { return getPolicy().chargePulse }, get rescueBudgetMs() { return getPolicy().rescueBudgetMs },
        getPolicy, recordRescue: (k) => bump(k, 'rescues'),
        registerTrack(td) { if (!td || (!td.id && !td.spec)) throw new Error('swordAp.registerTrack invalid'); const id = String(td.id), m = { id, kind: String(td.kind || id), label: String(td.label || id), owner: String(td.owner || 'extension') }; ext.set(id, m); const off = pipeline.registerTrack({ priority: 100, ...td, id, owner: m.owner }); schedUi(); return () => { ext.delete(id); off(); schedUi() } },
        registerRefusalDetector: (d) => pipeline.registerRefusalDetector({ priority: 100, ...d }),
        listTracks() { const ds = new Set(getPolicy().disabledKinds); return [...BUILTIN_SWORD_AP_TRACKS.map((t) => ({ ...t, builtin: true, enabled: !ds.has(t.kind), ...(cnt.get(t.kind) || { hits: 0, rescues: 0 }) })), ...[...ext.values()].map((t) => ({ ...t, builtin: false, enabled: true, ...(cnt.get(t.kind) || { hits: 0, rescues: 0 }) }))] },
        getSnapshotStats: () => pipeline.getStats(),
      })
      ctx.provide('swordAp', api)
      ctx.onDispose(() => { ctxRef = null; ext.clear(); try { offCard?.() } catch {} try { offPill?.() } catch {} offCard = offPill = null })
      syncUi(ui)
      ctx.effect(() => ui.registerCommand({ id: 'sword-ap.open-armory', owner: 'sword-ap', title: '核心管道与插件中心', tab: 'armory' }))
    },
  }
}
