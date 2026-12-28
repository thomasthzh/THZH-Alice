import { el, getDeepActiveElement, humanizeError, setText, svgEl } from './dom-patch.mjs'

const _puiRank = { danger: 0, warn: 1, accent: 2, ok: 3, muted: 4 }
const _puiCls = { ok: 'is-ok', warn: 'is-warn', danger: 'is-danger', accent: 'is-accent', muted: 'is-muted' }
const _puiBusy = new Set()
const _puiCore = new Set(['tasks', 'ops', 'network', 'tokens', 'armory', 'settings'])
const _puiIdRe = /^[a-z0-9][a-z0-9._-]{0,39}$/
const _puiBad = new Set(['constructor', 'prototype', '__proto__'])
const _puiIco = '<svg xmlns="http://www.w3.org/2000/svg" class="al-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><path d="M16.5 13v7M13 16.5h7"/></svg>'
const _puiKv = (k, v, cls = '') => el('div', { class: 'al-armory-drawer-kv' }, el('span', { class: 'al-muted' }, String(k || '')), el('span', { class: `al-mono al-armory-drawer-kv-val ${cls}` }, String(v ?? '--')))
const _puiFields = (list) => list.length ? el('div', { class: 'al-armory-drawer-kvs' }, list.map((f) => _puiKv(f?.label, f?.value, _puiCls[f?.tone] || ''))) : null

export function isSafePluginEndpoint(raw, owner = '', isExt = false) {
  if (typeof raw !== 'string') return false
  const ep = raw.trim()
  if (!ep || ep.length > 120 || !ep.startsWith('/__alice/') || ep.startsWith('//') || /[\\?#]|\.\.|%(?:2e|2f|5c)/i.test(ep)) return false
  try {
    const u = new URL(ep, 'http://localhost')
    return u.origin === 'http://localhost' && u.pathname === ep && (!isExt || !owner || ep.startsWith(`/__alice/ext/${owner}/`))
  } catch { return false }
}

export async function dispatchPluginAction({ owner = '', action = {}, store, transport }) {
  const id = String(action?.id || 'act'), lbl = String(action?.label || action?.title || id), ep = String(action?.endpoint || action?.action || '').trim()
  if (!ep) return { ok: false, error: 'empty-endpoint' }
  const rec = (store.state.pluginsSnap?.plugins || []).find((x) => x.id === owner)
  const isExt = rec ? rec.source === 'external' : Boolean(owner && !_puiCore.has(owner) && ep.startsWith('/__alice/ext/'))
  if (!isSafePluginEndpoint(ep, owner, isExt)) { store.showToast(`已拦截不安全操作：${lbl}`); return { ok: false, error: 'unsafe-endpoint' } }
  const k = `${owner}:${id}`
  if (_puiBusy.has(k)) return { busy: true }
  _puiBusy.add(k)
  try {
    const r = action?.method === 'GET'
      ? await transport.fetchJson(ep, { cancelKey: `plugin:${k}`, noRedirect: true })
      : await transport.fetchJson(ep, { method: 'POST', noRedirect: true, body: { expectedRevision: store.getDomainRevision?.('plugins') || 0 } })
    if (r?.aborted) return r
    if (r?.ok) store.showToast(`${lbl}完成`)
    else { const h = humanizeError(r?.error); store.showToast(`${h.title}：${h.actionLabel}`) }
    return r
  } finally { _puiBusy.delete(k) }
}

export function pickOwnerStatusPill(manifest, owner) {
  const mine = (manifest?.statusPills || []).filter((p) => p?.owner === owner)
  mine.sort((a, b) => (_puiRank[a.tone] ?? 9) - (_puiRank[b.tone] ?? 9) || (a.order || 100) - (b.order || 100))
  return mine[0] || null
}

function _puiCard(c, store, transport) {
  const acts = c.actions || []
  return el('section', { class: 'al-plugin-block' },
    el('div', { class: 'al-armory-item-top' }, el('strong', {}, c.title || c.id || '模块'), c.badge ? el('span', { class: `al-armory-badge ${_puiCls[c.badgeTone] || 'is-muted'}` }, c.badge) : null),
    c.subtitle ? el('p', { class: 'al-armory-desc' }, c.subtitle) : null,
    _puiFields(c.fields || []),
    acts.length ? el('div', { class: 'al-armory-item-acts' }, acts.map((a) => el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => dispatchPluginAction({ owner: c.owner, action: a, store, transport }) }, a?.label || a?.id || '执行'))) : null,
  )
}

export function renderPluginContributions(box, { owner = '', tab = '', manifest = null, store, transport }) {
  const ownTabs = (manifest?.tabs || []).filter((t) => t && !t.builtin && t.owner === owner)
  const first = Boolean(tab && ownTabs[0]?.id === tab)
  const nodes = (manifest?.cards || []).filter((c) => c && (tab ? (c.tab === tab || (!c.tab && c.owner === owner && first)) : owner && c.owner === owner)).map((c) => _puiCard(c, store, transport))
  for (const w of (manifest?.widgets || []).filter((w) => w && (tab ? w.slot === `tab:${tab}` : owner && w.owner === owner))) {
    nodes.push(el('section', { class: 'al-plugin-block' }, el('strong', {}, w.title || w.id), w.data?.text ? el('p', { class: 'al-armory-desc' }, w.data.text) : null, _puiFields(w.data?.fields || [])))
  }
  box.replaceChildren(...nodes)
  return nodes.length
}

export function createPluginTabPanel(tabDef, { store, transport }) {
  const pillsEl = el('div', { class: 'al-armory-drawer-kvs' }), bodyEl = el('div', { class: 'al-plugin-panel' }), emptyEl = el('div', { class: 'al-armory-empty', style: { display: 'none' } }, '暂无内容')
  const rootEl = el('section', { class: 'al-view al-plugin-view' }, pillsEl, bodyEl, emptyEl)
  let sig = ''
  return {
    el: rootEl,
    render(s) {
      const m = s.pluginsSnap?.manifest, nSig = `${s.manifestUiRevision || 0}:${tabDef.id}`
      if (nSig === sig) return
      sig = nSig
      const pills = (m?.statusPills || []).filter((p) => p?.owner === tabDef.owner)
      pillsEl.replaceChildren(...pills.map((p) => _puiKv(p.label, p.value, _puiCls[p.tone] || '')))
      emptyEl.style.display = renderPluginContributions(bodyEl, { owner: tabDef.owner, tab: tabDef.id, manifest: m, store, transport }) > 0 || pills.length ? 'none' : ''
    },
    dispose() { bodyEl.replaceChildren(); pillsEl.replaceChildren() },
  }
}

export function createPluginConfigForm({ plugin, store, transport, onSaved }) {
  const fields = plugin?.configSchema?.v === 1 ? plugin.configSchema.fields : null
  if (!fields?.length) return null
  const cfg = plugin.config || {}, rev = store.getDomainRevision?.('plugins') || 0, dirty = new Set(), read = new Map()
  const errEl = el('p', { class: 'al-cfg-err', style: { display: 'none' } }, ''), btn = el('button', { type: 'submit', class: 'al-btn al-btn-primary al-btn-sm' }, '保存配置')
  const rows = fields.map((f) => {
    const val = Object.prototype.hasOwnProperty.call(cfg, f.key) ? cfg[f.key] : f.default, mark = () => dirty.add(f.key)
    let c
    if (f.type === 'boolean') { c = el('input', { type: 'checkbox', checked: Boolean(val) }); c.addEventListener('change', mark); read.set(f.key, () => Boolean(c.checked)) }
    else if (f.type === 'select') {
      c = el('select', { class: 'al-input al-cfg-in' }, (f.options || []).map((o) => { const [oid, ol] = Array.isArray(o) ? o : [o, o]; const op = el('option', { value: String(oid) }, String(ol)); if (String(val ?? '') === String(oid)) op.selected = true; return op }))
      c.addEventListener('change', mark); read.set(f.key, () => String(c.value))
    } else if (f.type === 'tracks') {
      const sel = new Set((Array.isArray(val) ? val : []).map(String))
      const cks = (f.options || []).map((o) => { const [oid, ol] = Array.isArray(o) ? o : [o, o]; const cb = el('input', { type: 'checkbox', value: String(oid), checked: sel.has(String(oid)) }); cb.addEventListener('change', mark); return [String(oid), cb, el('label', { class: 'al-cfg-track' }, cb, el('span', {}, String(ol)))] })
      c = el('div', { class: 'al-cfg-tracks' }, cks.map((x) => x[2])); read.set(f.key, () => cks.filter((x) => x[1].checked).map((x) => x[0]))
    } else {
      const isNum = f.type === 'number', isSec = f.type === 'secret'
      c = el('input', { type: isNum ? 'number' : isSec ? 'password' : 'text', class: 'al-input al-cfg-in', value: isSec ? '' : (val ?? ''), ...(isSec ? { autocomplete: 'new-password', placeholder: val ? '已设置，留空不变' : '未设置' } : {}), ...(isNum && f.min !== undefined ? { min: String(f.min) } : {}), ...(isNum && f.max !== undefined ? { max: String(f.max) } : {}), ...(isNum && f.step ? { step: String(f.step) } : {}), ...(f.maxLength ? { maxlength: String(f.maxLength) } : {}) })
      c.addEventListener('input', mark); read.set(f.key, () => isNum ? Number(c.value) : String(c.value))
    }
    return el('div', { class: 'al-cfg-row' }, el('span', { class: 'al-muted' }, String(f.label || f.key)), c)
  })
  const form = el('form', { class: 'al-plugin-block al-cfg-form' }, el('strong', {}, '插件配置'), ...rows, errEl, el('div', { class: 'al-armory-item-acts' }, btn))
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); errEl.style.display = 'none'
    const patch = Object.create(null)
    for (const f of fields) {
      if (!dirty.has(f.key)) continue
      const v = read.get(f.key)()
      if (f.type === 'secret' && (!v || v === '[REDACTED]')) continue
      if (f.type === 'number' && !Number.isFinite(v)) { setText(errEl, `${f.label}无效`); errEl.style.display = ''; return }
      patch[f.key] = v
    }
    if (!Object.keys(patch).length) return store.showToast('无变更')
    btn.disabled = true
    const r = await transport.postAction(`/__alice/plugins/${encodeURIComponent(plugin.id)}/reload`, { expectedRevision: rev, config: patch })
    btn.disabled = false
    if (r?.ok) { dirty.clear(); store.showToast(r.applied === 'live' ? '配置已生效' : '配置已保存'); await transport.refreshPlugins(true); onSaved?.(r) }
    else if (r?.conflict) { setText(errEl, '版本冲突，请重试'); errEl.style.display = ''; transport.refreshPlugins(true) }
    else { const h = humanizeError(r?.error); setText(errEl, `${h.title}：${h.cause}`); errEl.style.display = '' }
  })
  return { el: form, isDirty: () => dirty.size > 0, pluginId: plugin.id }
}

export function getDynamicTabs(manifest) {
  const seen = new Set()
  return (manifest?.tabs || []).filter((t) => t && !t.builtin && _puiIdRe.test(t.id) && !_puiCore.has(t.id) && !_puiBad.has(t.id) && !seen.has(t.id) && seen.add(t.id)).sort((a, b) => (a.order || 100) - (b.order || 100) || a.id.localeCompare(b.id))
}

export function reconcileDynamicNav({ navDynEl, tabDynEl, dynamicTabs, layout, root, sideMorph, tabMorph }) {
  const ae = getDeepActiveElement(root), had = ae && (navDynEl.contains(ae) || tabDynEl.contains(ae))
  navDynEl.replaceChildren(...dynamicTabs.map((t) => el('button', { type: 'button', class: 'al-nav-btn', title: t.title || t.label, 'aria-controls': `al-panel-${t.id}`, dataset: { nav: t.id } }, svgEl(_puiIco), el('span', { class: 'al-nav-label' }, t.label || t.id))))
  tabDynEl.replaceChildren(...dynamicTabs.map((t) => el('button', { type: 'button', class: 'al-tab-btn', role: 'tab', id: `al-tab-${t.id}`, 'aria-controls': `al-panel-${t.id}`, title: t.title || t.label, dataset: { nav: t.id } }, layout === 'compact' ? (t.shortLabel || t.label || t.id) : (t.label || t.id))))
  if (had && (!ae || !ae.isConnected)) { try { root.querySelector('[data-nav="armory"]')?.focus?.() } catch {} }
  sideMorph?.sync(); tabMorph?.sync()
}
