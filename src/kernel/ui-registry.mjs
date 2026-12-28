/**
 * THZH：上吧爱丽丝！v19.0 — 纯数据 GUI-as-Plugin 注册表 (UIRegistry)
 *
 * 严格遵循与活体 gpt-6.3-astra 联合敲定的“GUI 即服务消费者”契约：
 *  - 内核 UIRegistry 不依赖任何 DOM 或浏览器 API，可纯 Headless 启动；
 *  - 官方 GUI 插件（console / pet）与业务插件（sword-ap / radar / tokscale / netlink / ops）均通过
 *    registerTab / registerWidget / registerStatusPill / registerCommand / registerCard 声明式注册 UI 槽位；
 *  - 双信任模型：外部第三方插件仅允许注册经严格清洗的声明式 JSON Schema Card（禁止任意 HTML/脚本/CSS 注入），
 *    杜绝 XSS、CSP 冲突与 `!important` 样式污染！
 */
import { createHash } from 'node:crypto'

const RESERVED_TABS = new Set(['tasks', 'ops', 'network', 'tokens', 'armory', 'settings', 'constructor', 'prototype', '__proto__'])

function sanitizeText(val, maxLen = 200) {
  return String(val ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/[<>]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim()
    .slice(0, maxLen)
}

function sanitizeActionEndpoint(raw, strict = false) {
  if (typeof raw !== 'string') return ''
  const ep = raw.trim()
  if (!ep || ep.length > 120 || ep.includes('..') || /javascript:/i.test(ep) || ep.includes('\\') || ep.startsWith('//')) return ''
  if (strict && (ep.includes('?') || ep.includes('#') || /%(?:2e|2f|5c)/i.test(ep))) return ''
  try {
    const u = new URL(ep, 'http://localhost')
    if (u.origin !== 'http://localhost' || !u.pathname.startsWith('/__alice/')) return ''
    if (strict && u.pathname !== ep) return ''
    return ep
  } catch {
    return ''
  }
}

function sanitizeFields(rawFields) {
  return Array.isArray(rawFields)
    ? rawFields.slice(0, 16).map((f) => ({
        label: sanitizeText(f?.label, 48),
        value: sanitizeText(f?.value, 160),
        tone: ['ok', 'warn', 'danger', 'accent', 'muted'].includes(f?.tone) ? f.tone : 'muted',
      }))
    : []
}

function sanitizeWidgetData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  if (Array.isArray(raw.fields)) out.fields = sanitizeFields(raw.fields)
  if (typeof raw.text === 'string') out.text = sanitizeText(raw.text, 240)
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'fields' || k === 'text' || k === '__proto__' || k === 'prototype' || k === 'constructor') continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[sanitizeText(k, 32)] = typeof v === 'string' ? sanitizeText(v, 160) : v
    }
  }
  return out
}

function sanitizeCardDef(card, owner) {
  const fields = sanitizeFields(card.fields)
  const actions = Array.isArray(card.actions)
    ? card.actions.slice(0, 4).map((a) => ({
        id: sanitizeText(a?.id, 40),
        label: sanitizeText(a?.label, 32),
        endpoint: sanitizeActionEndpoint(a?.endpoint),
        method: a?.method === 'POST' ? 'POST' : 'GET',
      })).filter((a) => a.id && a.label && a.endpoint)
    : []
  return {
    id: sanitizeText(card.id || `${owner}:card`, 64),
    owner: sanitizeText(owner, 48),
    tab: sanitizeText(card.tab || '', 40),
    title: sanitizeText(card.title || owner, 64),
    subtitle: sanitizeText(card.subtitle || '', 140),
    badge: sanitizeText(card.badge || '', 32),
    badgeTone: ['ok', 'warn', 'danger', 'accent', 'muted'].includes(card.badgeTone) ? card.badgeTone : 'accent',
    order: Number.isFinite(card.order) ? Number(card.order) : 100,
    fields,
    actions,
  }
}

export function createUiRegistry(opts = {}) {
  const onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {}

  const tabs = new Map()
  const widgets = new Map()
  const statusPills = new Map()
  const commands = new Map()
  const cards = new Map()
  const surfaceProviders = new Map() // 'console' | 'pet' -> { owner, provider }

  let uiRevision = 0
  let manifestCache = null
  const touch = (reason) => {
    uiRevision++
    manifestCache = null
    onChange({ uiRevision, reason })
  }

  const registerInMap = (map, key, val, reason) => {
    const existing = map.get(key)
    if (existing && existing.owner !== val.owner) {
      throw new Error(`ui-registry ownership conflict: "${key}" is owned by "${existing.owner}", cannot overwrite from "${val.owner}"`)
    }
    map.set(key, val)
    touch(reason)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (map.get(key) === val) {
        map.delete(key)
        touch('dispose:' + reason)
      }
    }
  }

  const registerTab = (def) => {
    if (!def || !def.id) throw new Error('registerTab requires { id, label }')
    const id = sanitizeText(def.id, 40)
    return registerInMap(tabs, id, {
      id,
      owner: sanitizeText(def.owner || 'kernel', 48),
      no: sanitizeText(def.no || '', 8),
      label: sanitizeText(def.label || id, 32),
      shortLabel: sanitizeText(def.shortLabel || def.label || id, 16),
      title: sanitizeText(def.title || def.label || id, 64),
      subtitle: sanitizeText(def.subtitle || '', 160),
      order: Number.isFinite(def.order) ? Number(def.order) : 100,
      builtin: Boolean(def.builtin),
    }, `tab:${id}`)
  }

  const registerWidget = (def) => {
    if (!def || !def.id) throw new Error('registerWidget requires { id }')
    const id = sanitizeText(def.id, 64)
    return registerInMap(widgets, id, {
      id,
      owner: sanitizeText(def.owner || 'kernel', 48),
      slot: sanitizeText(def.slot || 'armory', 32),
      title: sanitizeText(def.title || id, 64),
      order: Number.isFinite(def.order) ? Number(def.order) : 100,
      data: sanitizeWidgetData(def.data),
    }, `widget:${id}`)
  }

  const registerStatusPill = (def) => {
    if (!def || !def.id) throw new Error('registerStatusPill requires { id }')
    const id = sanitizeText(def.id, 48)
    return registerInMap(statusPills, id, {
      id,
      owner: sanitizeText(def.owner || 'kernel', 48),
      label: sanitizeText(def.label || id, 32),
      value: sanitizeText(def.value || '', 48),
      tone: ['ok', 'warn', 'danger', 'accent', 'muted'].includes(def.tone) ? def.tone : 'ok',
      order: Number.isFinite(def.order) ? Number(def.order) : 100,
    }, `pill:${id}`)
  }

  const registerCommand = (def) => {
    if (!def || !def.id) throw new Error('registerCommand requires { id, title }')
    const id = sanitizeText(def.id, 64)
    const endpoint = def.endpoint ? sanitizeActionEndpoint(def.endpoint, true) : ''
    return registerInMap(commands, id, {
      id,
      owner: sanitizeText(def.owner || 'kernel', 48),
      title: sanitizeText(def.title || id, 64),
      subtitle: sanitizeText(def.subtitle || '', 120),
      tab: sanitizeText(def.tab || '', 32),
      method: endpoint ? (def.method === 'POST' ? 'POST' : 'GET') : '',
      endpoint,
      action: sanitizeText(def.action || '', 120),
    }, `cmd:${id}`)
  }

  /** 安全声明式卡片注册（官方插件与外部第三方插件通用，0 任意脚本/HTML/CSS 注入！） */
  const registerCard = (def, owner = 'external') => {
    if (!def || typeof def !== 'object') throw new Error('registerCard requires object')
    const clean = sanitizeCardDef(def, def.owner || owner)
    return registerInMap(cards, clean.id, clean, `card:${clean.id}`)
  }

  /** 注册 GUI 宿主面提供者（'console' 独立控制台 / 'pet' IDE 桌面灵宠） */
  const registerSurface = (surfaceId, owner, provider) => {
    const key = String(surfaceId || '')
    if (!key) throw new Error('surfaceId required')
    return registerInMap(surfaceProviders, key, { owner, provider }, `surface:${key}`)
  }

  const getSurface = (surfaceId) => surfaceProviders.get(surfaceId)?.provider || null
  const hasSurface = (surfaceId) => surfaceProviders.has(surfaceId)

  const getManifest = (kernelRevision = 0) => {
    const kRev = Number(kernelRevision || 0)
    if (manifestCache && manifestCache.uiRevision === uiRevision && manifestCache.kernelRevision === kRev) {
      return { ...manifestCache.result }
    }
    const sortByOrder = (a, b) => (a.order - b.order) || String(a.id).localeCompare(String(b.id))
    const payload = {
      version: 1,
      revision: Math.max(kRev, uiRevision),
      uiRevision,
      surfaces: {
        console: hasSurface('console'),
        pet: hasSurface('pet'),
      },
      headless: !hasSurface('console') && !hasSurface('pet'),
      tabs: [...tabs.values()].sort(sortByOrder),
      widgets: [...widgets.values()].sort(sortByOrder),
      statusPills: [...statusPills.values()].sort(sortByOrder),
      commands: [...commands.values()],
      cards: [...cards.values()].sort(sortByOrder),
    }
    const etag = `W/"ui-${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12)}"`
    const result = { ...payload, etag }
    manifestCache = { uiRevision, kernelRevision: kRev, result }
    return { ...result }
  }

  const scopeForPlugin = (pluginId, { isExternal = true } = {}) => {
    const owner = sanitizeText(pluginId, 48)
    const extPrefix = `/__alice/ext/${owner}/`
    const checkExtEndpoint = (ep) => {
      if (!ep) return ''
      const clean = sanitizeActionEndpoint(ep, true)
      return clean && (!isExternal || clean.startsWith(extPrefix)) ? clean : ''
    }
    return Object.freeze({
      registerTab: (def) => {
        if (!def || !def.id) throw new Error('registerTab requires { id, label }')
        const id = sanitizeText(def.id, 40)
        if (isExternal && RESERVED_TABS.has(id)) throw new Error(`reserved tab id: ${id}`)
        return registerTab({ ...def, id, owner, builtin: isExternal ? false : Boolean(def.builtin) })
      },
      registerWidget: (def) => registerWidget({ ...(def || {}), owner }),
      registerStatusPill: (def) => registerStatusPill({ ...(def || {}), owner }),
      registerCommand: (def) => {
        if (!def || !def.id) throw new Error('registerCommand requires { id, title }')
        const ep = def.endpoint ? checkExtEndpoint(def.endpoint) : ''
        const act = def.action && String(def.action).startsWith('/__alice/') ? checkExtEndpoint(def.action) : def.action
        return registerCommand({ ...def, owner, endpoint: ep, action: act })
      },
      registerCard: (def) => {
        if (!def || typeof def !== 'object') throw new Error('registerCard requires object')
        const actions = Array.isArray(def.actions)
          ? def.actions.filter((a) => !isExternal || checkExtEndpoint(a?.endpoint))
          : []
        return registerCard({ ...def, owner, actions }, owner)
      },
      registerSurface: (surfaceId, _o, provider) => {
        if (isExternal) throw new Error(`external plugin "${owner}" cannot register surface "${surfaceId}"`)
        return registerSurface(surfaceId, owner, provider)
      },
      hasSurface,
      getSurface,
    })
  }

  return {
    registerTab,
    registerWidget,
    registerStatusPill,
    registerCommand,
    registerCard,
    registerSurface,
    getSurface,
    hasSurface,
    getManifest,
    scopeForPlugin,
  }
}
