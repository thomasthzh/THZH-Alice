/* THZH：上吧爱丽丝！v24.0 — 声明式 Action 注册表 (<= 95L) */

function parseShortcut(raw = '') {
  const parts = String(raw || '').toLowerCase().split('+').map((p) => p.trim()).filter(Boolean)
  if (!parts.length) return null
  return {
    alt: parts.includes('alt'),
    ctrl: parts.includes('ctrl') || parts.includes('control'),
    meta: parts.includes('meta') || parts.includes('cmd'),
    shift: parts.includes('shift'),
    key: parts.filter((p) => !['alt', 'ctrl', 'control', 'meta', 'cmd', 'shift'].includes(p))[0] || '',
  }
}

export function createActionRegistry() {
  const actions = new Map() // id -> { id, owner, label, shortcut, parsed, run }

  const register = ({ id, owner = 'core', label = '', shortcut = '', run } = {}) => {
    const key = String(id || '').trim()
    if (!key || typeof run !== 'function') throw new Error('action requires id and run()')
    const rec = {
      id: key,
      owner: String(owner || 'core'),
      label: String(label || key),
      shortcut: String(shortcut || ''),
      parsed: parseShortcut(shortcut),
      run,
    }
    actions.set(key, rec)
    return () => {
      if (actions.get(key) === rec) actions.delete(key)
    }
  }

  const unregisterByOwner = (owner) => {
    const target = String(owner || '')
    let removed = 0
    for (const [id, rec] of [...actions]) {
      if (rec.owner === target) {
        actions.delete(id)
        removed++
      }
    }
    return removed
  }

  const dispatch = async (id, payload) => {
    const rec = actions.get(String(id || ''))
    if (!rec) return { ok: false, error: `unknown-action:${id}` }
    return rec.run(payload)
  }

  const matchShortcut = (event) => {
    if (!event || event.isComposing || event.keyCode === 229) return null
    const evKey = String(event.key || '').toLowerCase()
    const evCode = String(event.code || '').toLowerCase()
    for (const rec of actions.values()) {
      const p = rec.parsed
      if (!p || !p.key) continue
      if (Boolean(event.altKey) !== p.alt) continue
      if (Boolean(event.ctrlKey) !== p.ctrl) continue
      if (Boolean(event.metaKey) !== p.meta) continue
      if (Boolean(event.shiftKey) !== p.shift) continue
      if (evKey === p.key || evCode === p.key || evCode === `key${p.key}` || evCode === `digit${p.key}`) {
        return rec
      }
    }
    return null
  }

  const list = () => [...actions.values()].map(({ id, owner, label, shortcut }) => ({ id, owner, label, shortcut }))

  return { register, unregisterByOwner, dispatch, matchShortcut, list }
}
