/* THZH：上吧爱丽丝！v24.0 — 精简双宿主 Product Shell（零 innerHTML / Shadow DOM 焦点安全 / ActionRegistry） */
import {
  copyTextSafe, createRafBatcher, el, fmtK, getDeepActiveElement, humanizeError, setText, svgEl,
} from './dom-patch.mjs'
import { createActionRegistry } from './action-registry.mjs'
import { animateViewEnter, attachMorphPill, createSonnerToaster } from './motion.mjs'
import { createAliceStore } from './store.mjs'
import { createAliceTransport } from './transport.mjs'
import { createRadarView } from './views/radar.mjs'
import { createOpsView } from './views/ops.mjs'
import { createNetworkView } from './views/network.mjs'
import { createTelemetryView } from './views/telemetry.mjs'
import { createArmoryView } from './views/armory.mjs'
import { createMatrixView } from './views/matrix.mjs'
import { createCommandPalette } from './views/palette.mjs'
import { createPluginTabPanel, getDynamicTabs, reconcileDynamicNav } from './plugin-ui.mjs'

const TAB_META = {
  tasks: ['会话工作台', '本地 Agent 对话、待决策确认与变更检查'],
  ops: ['端口与服务', '监听端口、进程分组与安全停止'],
  network: ['网络与分流', 'Mihomo 单引擎节点路由与链路诊断'],
  tokens: ['用量与统计', '上下文构成、缓存命中与费用统计'],
  armory: ['插件中心', '管理已安装扩展与插件市场'],
  settings: ['引擎设置', '本地 Agent 接入、模型配置与远程配对'],
}

const NAV_ITEMS = [
  { id: 'tasks', label: '会话工作台', shortLabel: '会话', icon: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>' },
  { id: 'ops', label: '端口与服务', shortLabel: '端口', icon: '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/>' },
  { id: 'network', label: '网络与分流', shortLabel: '网络', icon: '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>' },
  { id: 'tokens', label: '用量统计', shortLabel: '用量', icon: '<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>' },
  { id: 'armory', label: '插件中心', shortLabel: '插件', icon: '<path d="M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z"/><path d="M9 12l2 2 4-4"/>' },
  { id: 'settings', label: '引擎设置', shortLabel: '设置', icon: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>' },
]

const VIEW_FACTORIES = {
  tasks: createRadarView,
  ops: createOpsView,
  network: createNetworkView,
  tokens: createTelemetryView,
  armory: createArmoryView,
  settings: createMatrixView,
}

export function mountAliceApp({ mountTarget, layout = 'compact', apiBase = '', token = '', version = '24.0.0', port = 0 }) {
  const effectivePort = Number(port || (typeof location !== 'undefined' ? location.port : 0) || 0)
  const portLabel = effectivePort > 0 ? `:${effectivePort}` : 'local'
  const hashTab = layout === 'console' ? (String(location.hash || '').replace('#', '') || 'tasks') : 'tasks'
  const initialTab = TAB_META[hashTab] ? hashTab : 'tasks'

  const store = createAliceStore({ layout, initialTab })
  if (layout === 'console' && hashTab && !TAB_META[hashTab]) store.state.pendingHashTab = hashTab
  const transport = createAliceTransport({ apiBase, token, store })
  const actions = createActionRegistry()

  const root = el('div', {
    dataset: { aliceRoot: '1', layout, theme: store.state.ui.resolvedTheme },
    class: store.state.ui.resolvedTheme === 'light' ? 'thzh-light' : '',
  })

  // 1. IDE 悬浮球 HUD（仅 compact 模式）
  let hud = null
  const hudRefs = {}
  if (layout === 'compact') {
    hudRefs.dot = el('span', { class: 'al-hud-dot', dataset: { hudDot: '1' } })
    hudRefs.state = el('span', { dataset: { hudState: '1' } }, `爱丽丝 v${version}`)
    hudRefs.ctx = el('span', { dataset: { hudCtx: '1' } }, '窗 --')
    hudRefs.hit = el('span', { class: 'al-hud-extra', dataset: { hudHit: '1' } }, '· 缓 --')
    hudRefs.ask = el('span', { class: 'al-hud-badge', dataset: { hudAsk: '1' }, style: { display: 'none' } }, '0')
    hud = el('button', {
      type: 'button',
      class: 'al-hud',
      'aria-label': '打开或收起爱丽丝面板 (Alt+J)',
      onClick: () => {
        const next = !store.state.ui.open
        store.setOpen(next)
        if (next) transport.refreshActiveTab(false)
      },
    },
      el('img', { class: 'al-hud-avatar', src: `${apiBase}/__alice/assets/icon.svg`, alt: '爱丽丝' }),
      el('span', { class: 'al-hud-meta' },
        el('span', { class: 'al-hud-top' }, hudRefs.dot, hudRefs.state),
        el('span', { class: 'al-hud-sub' }, hudRefs.ctx, hudRefs.hit),
      ),
      hudRefs.ask,
    )
  }

  // 2. 双宿主壳体
  const shell = el('div', { class: 'al-shell' + (store.state.ui.open ? ' is-open' : '') })

  // 2A. 侧边导航
  const sideSubEl = el('small', {}, `v${version} · ${portLabel}`)
  const navPillEls = new Map()
  const navBtnEls = NAV_ITEMS.map((n) => {
    const ico = svgEl(`<svg xmlns="http://www.w3.org/2000/svg" class="al-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${n.icon}</svg>`)
    const pill = n.id !== 'settings' ? el('span', { class: 'al-nav-pill', dataset: { pill: n.id } }, '--') : null
    if (pill) navPillEls.set(n.id, pill)
    return el('button', {
      type: 'button',
      class: 'al-nav-btn',
      title: n.label,
      'aria-controls': `al-panel-${n.id}`,
      dataset: { nav: n.id },
    }, ico, el('span', { class: 'al-nav-label' }, n.label), pill)
  })
  const navDynEl = el('div', { class: 'al-nav-dyn' })
  const navEl = el('nav', { class: 'al-nav', 'aria-label': '控制台导航' }, navBtnEls, navDynEl)
  const searchIco = svgEl('<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>')

  const sideDot = el('span', { class: 'al-hud-dot', dataset: { sideDot: '1' } })
  const sideState = el('b', { dataset: { sideState: '1' } }, '在线')
  const sidePid = el('span', { class: 'al-mono', dataset: { sidePid: '1' } }, 'PID --')
  const sideProxy = el('span', { dataset: { sideProxy: '1' } }, 'direct')
  const sideReqs = el('span', { class: 'al-mono', dataset: { sideReqs: '1' } }, '0 req')

  const copyCodexBtn = el('button', {
    type: 'button',
    class: 'al-btn al-btn-ghost al-btn-sm',
    dataset: { act: 'copy-codex' },
    onClick: async () => {
      const p = Number(store.state.alive?.port || effectivePort || 0)
      const hostPort = p > 0 ? `127.0.0.1:${p}` : location.host
      const snippet = `[model_providers.astra-local]\nname = "THZH-Alice Unified"\nbase_url = "http://${hostPort}/backend-api/codex"\nwire_api = "responses"`
      const ok = await copyTextSafe(snippet)
      store.showToast(ok ? '已复制 Codex 配置' : '复制失败，请手动复制')
    },
  }, '复制 Codex')

  const reloadBtn = el('button', {
    type: 'button',
    class: 'al-btn al-btn-ghost al-btn-sm',
    dataset: { act: 'reload' },
    onClick: async () => {
      const r = await transport.postAction('/__alice/reload', {})
      store.showToast(r?.ok ? '配置已热重载' : '热重载失败')
      transport.refreshAlive()
    },
  }, '重载')

  const sidebar = el('aside', { class: 'al-sidebar' },
    el('div', { class: 'al-brand' },
      el('img', { src: `${apiBase}/__alice/assets/icon.svg`, alt: 'THZH Alice' }),
      el('div', { class: 'al-brand-text' }, el('strong', {}, 'THZH · 爱丽丝'), sideSubEl),
    ),
    el('button', {
      type: 'button',
      class: 'al-cmd-trigger',
      dataset: { act: 'open-palette' },
      onClick: () => store.setUi({ paletteOpen: true, paletteQuery: '', paletteActiveIdx: 0 }, 'palette'),
    }, el('span', { class: 'al-cmd-inner' }, searchIco, el('span', {}, '搜索或命令...')), el('kbd', { class: 'al-kbd' }, 'Ctrl+K')),
    navEl,
    el('div', { class: 'al-side-ft' },
      el('div', { class: 'al-theme-seg', role: 'group', 'aria-label': '界面主题' },
        [['light', '浅色'], ['dark', '深色'], ['auto', '自动']].map(([mode, lbl]) =>
          el('button', {
            type: 'button',
            dataset: { themeBtn: mode },
            onClick: () => { store.setThemeMode(mode); transport.broadcastTheme(mode) },
          }, lbl),
        ),
      ),
      el('div', { class: 'al-sys-box' },
        el('div', { class: 'al-sys-line' },
          el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, sideDot, sideState),
          sidePid,
        ),
        el('div', { class: 'al-sys-line', style: { color: 'var(--ink-3)' } }, sideProxy, sideReqs),
        el('div', { class: 'al-sys-acts' }, copyCodexBtn, reloadBtn),
      ),
    ),
  )

  // 2B. 主工作区（顶栏 <= 2 层，<= 96px）
  const streamBar = el('div', { class: 'al-stream-bar' })
  const hTitleEl = el('h1', { class: 'al-h-title', dataset: { hTitle: '1' } }, '')
  const hSubEl = el('span', { class: 'al-h-sub', dataset: { hSub: '1' } }, '')
  const kpiNetEl = el('b', { class: 'al-mono', dataset: { kpiNet: '1' } }, '0')
  const kpiSaveEl = el('b', { class: 'al-mono', dataset: { kpiSave: '1' } }, '$0.00')
  const kpiTpsEl = el('b', { class: 'al-mono', dataset: { kpiTps: '1' } }, '--')

  const header = el('header', { class: 'al-header' },
    el('div', { class: 'al-h-left' }, hTitleEl, hSubEl),
    el('div', { class: 'al-h-kpis' },
      el('span', {}, '今日净 ', kpiNetEl),
      el('span', { class: 'is-ok' }, '缓存省 ', kpiSaveEl),
      el('span', {}, '速率 ', kpiTpsEl),
    ),
  )

  const tabBtns = NAV_ITEMS.map((n) => el('button', {
    type: 'button',
    class: 'al-tab-btn',
    role: 'tab',
    id: `al-tab-${n.id}`,
    'aria-controls': `al-panel-${n.id}`,
    title: n.label,
    dataset: { nav: n.id },
  }, layout === 'compact' ? n.shortLabel : n.label))
  const tabDynEl = el('div', { class: 'al-tabs-dyn' })
  const tabListEl = el('div', { class: 'al-tabs', role: 'tablist', 'aria-label': '功能视图切换' }, tabBtns, tabDynEl)

  let isPinned = false
  const pinBtn = layout === 'compact'
    ? el('button', {
        type: 'button',
        class: 'al-btn al-btn-ghost al-btn-sm',
        dataset: { act: 'toggle-pin' },
        'aria-pressed': 'false',
        title: '钉住抽屉（点外不自动收起）',
      }, '钉住')
    : null
  const setPinned = (next) => {
    isPinned = Boolean(next)
    root.classList.toggle('is-pinned', isPinned)
    if (pinBtn) {
      pinBtn.setAttribute('aria-pressed', isPinned ? 'true' : 'false')
      pinBtn.classList.toggle('is-active', isPinned)
      setText(pinBtn, isPinned ? '已钉住' : '钉住')
    }
  }
  pinBtn?.addEventListener('click', () => setPinned(!isPinned))

  const compactBar = el('div', { class: 'al-compact-bar' },
    tabListEl,
    el('button', {
      type: 'button',
      class: 'al-btn al-btn-ghost al-btn-sm',
      dataset: { act: 'open-palette' },
      title: '全局命令面板 (Ctrl+K)',
      onClick: () => store.setUi({ paletteOpen: true, paletteQuery: '', paletteActiveIdx: 0 }, 'palette'),
    }, '⌘K'),
    el('button', {
      type: 'button',
      class: 'al-btn al-btn-ghost al-btn-sm',
      dataset: { act: 'toggle-theme' },
      title: '切换浅/深主题',
      onClick: () => {
        const next = store.state.ui.resolvedTheme === 'light' ? 'dark' : 'light'
        store.setThemeMode(next)
        transport.broadcastTheme(next)
      },
    }, '主题'),
    pinBtn,
    layout === 'compact'
      ? el('button', {
          type: 'button',
          class: 'al-btn al-btn-ghost al-btn-sm',
          dataset: { act: 'close-panel' },
          title: '收起 (Esc)',
          onClick: () => store.setOpen(false),
        }, '×')
      : null,
  )

  const body = el('div', { class: 'al-body' })
  const offlineMsgEl = el('span', { dataset: { offlineMsg: '1' } }, `本地内核 ${portLabel} 未连接，数据暂不可用`)
  const offlineBanner = el('div', { class: 'al-alert-banner', style: { display: 'none' } },
    offlineMsgEl,
    el('div', { style: { display: 'flex', gap: '6px', flexShrink: '0' } },
      el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => activateTab('network') }, '网络诊断'),
      el('button', {
        type: 'button',
        class: 'al-btn al-btn-primary al-btn-sm',
        onClick: () => { transport.refreshAlive(); transport.refreshActiveTab(true) },
      }, '重新连接'),
    ),
  )
  body.appendChild(offlineBanner)

  const views = {}
  const dynTabMap = new Map()
  let lastDynSig = ''
  const ensureView = (id) => {
    if (views[id]) return views[id]
    const factory = VIEW_FACTORIES[id]
    const dynDef = !factory ? dynTabMap.get(id) : null
    if (!factory && !dynDef) return null
    const v = factory ? factory({ store, transport, actions }) : createPluginTabPanel(dynDef, { store, transport })
    v.el.id = `al-panel-${id}`
    v.el.setAttribute('role', 'tabpanel')
    v.el.setAttribute('aria-labelledby', `al-tab-${id}`)
    v.el.style.display = id === store.state.ui.tab ? '' : 'none'
    body.appendChild(v.el)
    views[id] = v
    return v
  }
  ensureView(store.state.ui.tab)

  const ftLeftEl = el('span', { class: 'al-mono', dataset: { ftLeft: '1' } }, `THZH · 爱丽丝 v${version}`)
  const ftRightEl = el('span', { class: 'al-mono', dataset: { ftRight: '1' } }, 'SSE 连接中...')
  const footer = el('footer', { class: 'al-footer' }, ftLeftEl, ftRightEl)

  const workspace = el('main', { class: 'al-workspace' }, streamBar, header, compactBar, body, footer)
  shell.append(sidebar, workspace)

  const palette = createCommandPalette({ store, transport, actions })
  const sonner = typeof createSonnerToaster === 'function'
    ? createSonnerToaster()
    : { el: el('div', { class: 'al-toast', role: 'status' }), push(m) { this.el.textContent = String(m || ''); this.el.classList.toggle('is-show', Boolean(m)) }, dispose() { try { this.el.remove() } catch {} } }
  let lastToastSeq = 0

  if (hud) root.append(hud, shell, palette.el, sonner.el)
  else root.append(shell, palette.el, sonner.el)
  mountTarget.appendChild(root)

  const noopMorph = { sync() {}, dispose() {} }
  const sideMorph = typeof attachMorphPill === 'function' ? attachMorphPill(navEl, { itemSelector: '.al-nav-btn' }) : noopMorph
  const tabMorph = typeof attachMorphPill === 'function' ? attachMorphPill(tabListEl, { itemSelector: '.al-tab-btn' }) : noopMorph

  const activateTab = (tab) => {
    const prevTab = store.state.ui.tab
    const v = ensureView(tab)
    store.setTab(tab)
    if (v && tab !== prevTab && typeof animateViewEnter === 'function') animateViewEnter(v.el)
    transport.refreshActiveTab(false)
  }

  // 注册全局动作
  actions.register({
    id: 'core.palette', label: '打开命令面板', shortcut: 'Ctrl+K',
    run: () => store.setUi({ paletteOpen: !store.state.ui.paletteOpen, paletteQuery: '', paletteActiveIdx: 0 }, 'palette'),
  })
  NAV_ITEMS.forEach((n, idx) => {
    actions.register({
      id: `nav.${n.id}`, label: `切换到${n.label}`, shortcut: `Alt+${idx + 1}`,
      run: () => activateTab(n.id),
    })
  })
  actions.register({
    id: 'core.refresh', label: '刷新当前视图',
    run: () => transport.refreshActiveTab(true),
  })

  const onNavClick = (e) => { const b = e.target?.closest?.('[data-nav]'); if (b) activateTab(b.dataset.nav) }
  navEl.addEventListener('click', onNavClick)
  tabListEl.addEventListener('click', onNavClick)
  tabListEl.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    const curBtns = Array.from(tabListEl.querySelectorAll('.al-tab-btn'))
    const idx = curBtns.indexOf(getDeepActiveElement(root))
    if (idx < 0) return
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % curBtns.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + curBtns.length) % curBtns.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = curBtns.length - 1
    if (nextIdx >= 0) { e.preventDefault(); curBtns[nextIdx].focus(); activateTab(curBtns[nextIdx].dataset.nav) }
  })

    const handleEscapeStack = () => {
    const u = store.state.ui
    if (u.paletteOpen) { store.setUi({ paletteOpen: false, paletteQuery: '', paletteActiveIdx: 0 }, 'palette'); return true }
    if (u.t3NewThreadOpen) { store.setUi({ t3NewThreadOpen: false }, 'tasks'); return true }
    if (u.confirmKillPid) { store.setUi({ confirmKillPid: 0 }, 'ops'); return true }
    if (typeof views[u.tab]?.handleEscape === 'function' && views[u.tab].handleEscape()) return true
    if (u.t3DrawerOpen) { store.setUi({ t3DrawerOpen: false }, 'tasks'); return true }
    if (layout === 'compact' && u.open) { store.setOpen(false); return true }
    return false
  }

  const onKeyDown = (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyJ') {
      e.preventDefault()
      if (layout === 'compact') {
        const next = !store.state.ui.open
        store.setOpen(next)
        if (next) transport.refreshActiveTab(false)
      }
      return
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyK') {
      e.preventDefault()
      actions.dispatch('core.palette')
      return
    }
    if (!store.state.ui.open) return
    if (e.key === 'Escape') {
      if (handleEscapeStack()) e.preventDefault()
      return
    }
    const matched = actions.matchShortcut(e)
    if (matched && matched.id.startsWith('nav.')) {
      e.preventDefault()
      matched.run()
    }
  }
  window.addEventListener('keydown', onKeyDown, true)

  const onVisibilityChange = () => root.classList.toggle('is-hidden', Boolean(typeof document !== 'undefined' && document.hidden))
  if (typeof document !== 'undefined') { document.addEventListener('visibilitychange', onVisibilityChange); onVisibilityChange() }
  const onDocMouseDown = (e) => { if (layout === 'compact' && !isPinned && store.state.ui.open && !store.state.ui.paletteOpen && !(typeof e.composedPath === 'function' ? e.composedPath() : []).includes(root)) store.setOpen(false) }
  if (layout === 'compact') document.addEventListener('mousedown', onDocMouseDown)

  const renderNow = () => {
    const s = store.state
    const u = s.ui
    const al = s.alive || {}
    const td = al.today || {}
    const curPort = Number(effectivePort || al.port || 0)
    const curPortLabel = curPort > 0 ? `:${curPort}` : 'local'

    if (root.getAttribute('data-theme') !== u.resolvedTheme) {
      root.setAttribute('data-theme', u.resolvedTheme)
      root.classList.toggle('thzh-light', u.resolvedTheme === 'light')
      if (layout === 'console') {
        document.documentElement.setAttribute('data-theme', u.resolvedTheme)
        document.documentElement.style.colorScheme = u.resolvedTheme === 'light' ? 'light' : 'dark'
        document.documentElement.style.backgroundColor = u.resolvedTheme === 'light' ? '#f4f7fc' : '#07090f'
      }
    }
    root.querySelectorAll('[data-theme-btn]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.themeBtn === u.themeMode)
    })

    const dynTabs = getDynamicTabs(s.pluginsSnap?.manifest)
    const dynSig = dynTabs.map((t) => `${t.id}:${t.label}:${t.owner}`).join('|')
    if (dynSig !== lastDynSig) {
      lastDynSig = dynSig
      const nextIds = new Set(dynTabs.map((t) => t.id))
      for (const oldId of [...dynTabMap.keys()]) if (!nextIds.has(oldId)) { try { views[oldId]?.dispose?.(); views[oldId]?.el?.remove?.() } catch {} delete views[oldId]; dynTabMap.delete(oldId) }
      for (const t of dynTabs) dynTabMap.set(t.id, t)
      reconcileDynamicNav({ navDynEl, tabDynEl, dynamicTabs: dynTabs, layout, root, sideMorph, tabMorph })
    }
    shell.classList.toggle('is-open', u.open)
    root.querySelectorAll('[data-nav]').forEach((b) => {
      const active = b.dataset.nav === u.tab
      b.classList.toggle('is-active', active)
      if (b.getAttribute('role') === 'tab') {
        b.setAttribute('aria-selected', active ? 'true' : 'false')
        b.tabIndex = active ? 0 : -1
      }
    })
    sideMorph.sync()
    tabMorph.sync()
    ensureView(u.tab)
    for (const [id, v] of Object.entries(views)) v.el.style.display = id === u.tab ? '' : 'none'

    const dynMeta = dynTabMap.get(u.tab)
    const meta = TAB_META[u.tab] || (dynMeta ? [dynMeta.title || dynMeta.label, dynMeta.subtitle || ''] : TAB_META.tasks)
    setText(hTitleEl, meta[0])
    setText(hSubEl, meta[1])
    setText(sideSubEl, `v${al.version || version} · ${curPortLabel}`)

    const net = Math.max(0, (td.input || 0) - (td.cached || 0)) + (td.output || 0) + (td.thoughts || 0)
    const hitPct = td.input > 0 ? Math.round((td.cached / td.input) * 100) : 0
    setText(kpiNetEl, fmtK(net))
    setText(kpiSaveEl, '$' + Number(al.savedUsd || 0).toFixed(2))
    setText(kpiTpsEl, al.last ? `${al.last.streamTps || al.last.tps || 0} t/s` : '--')

    const sm = al.taskMeta?.summary || s.tasksSnap?.summary || {}
    const pillTasks = navPillEls.get('tasks')
    if (pillTasks) {
      setText(pillTasks, sm.asking > 0 ? `${sm.asking} 待决` : String(sm.total || 0))
      pillTasks.classList.toggle('is-warn', (sm.asking || 0) > 0)
    }
    const pillOps = navPillEls.get('ops')
    if (pillOps) {
      const procCnt = (s.opsSnap?.processGroups || []).length || Number(s.opsSummary?.processCount || 0)
      const lanCnt = (s.opsSnap?.processGroups || []).filter((g) => g.lanExposed).length || Number(s.opsSummary?.lanExposedCount || 0)
      setText(pillOps, lanCnt > 0 ? `${lanCnt} LAN` : (procCnt > 0 ? String(procCnt) : curPortLabel))
      pillOps.classList.toggle('is-warn', lanCnt > 0)
    }
    const pillNet = navPillEls.get('network')
    if (pillNet) {
      const n400 = Number(al.netCounters?.location400 || 0)
      const cc = s.networkSnap?.proxyExit?.country || s.networkSnap?.directExit?.country || ''
      setText(pillNet, n400 > 0 ? `${n400} 警` : cc || (al.proxyMode === 'direct' ? '直连' : '代理'))
      pillNet.classList.toggle('is-warn', n400 > 0)
    }
    setText(navPillEls.get('tokens'), hitPct + '%')
    const pillArmory = navPillEls.get('armory')
    if (pillArmory) {
      const pMeta = al.plugins || {}
      const qCnt = Number(pMeta.quarantined || 0)
      setText(pillArmory, qCnt > 0 ? `${qCnt} 隔` : (pMeta.total ? `${pMeta.active}/${pMeta.total}` : '--'))
      pillArmory.classList.toggle('is-warn', qCnt > 0)
    }

    const isStreaming = Number(al.active || 0) > 0
    const showOffline = s.aliveLoaded && !s.connected
    offlineBanner.style.display = showOffline ? '' : 'none'
    if (showOffline) {
      const hErr = humanizeError(s.aliveError)
      setText(offlineMsgEl, `${hErr.title}：${hErr.cause}`)
    }

    streamBar.classList.toggle('is-active', isStreaming)
    setText(sideState, !s.connected ? '未连接' : isStreaming ? '流式生成中' : '代理在线')
    setText(sidePid, 'PID ' + (al.pid || '--'))
    setText(sideProxy, al.proxyHost || 'direct')
    setText(sideReqs, (al.total || 0) + ' req')
    sideDot.className = 'al-hud-dot ' + (!s.connected ? 'off' : isStreaming ? 'busy' : '')

    if (hud) {
      const sc = s.swordCharge || al.swordCharge || { phase: 'idle' }
      const isCharging = sc.phase === 'charging'
      hudRefs.dot.className = 'al-hud-dot ' + (!s.connected ? 'off' : (isCharging ? 'charging' : sm.asking > 0 ? 'warn' : isStreaming ? 'busy' : ''))
      hud.classList.toggle('is-charging', isCharging)
      setText(hudRefs.state, !s.connected ? '离线' : isCharging ? '处理中...' : isStreaming ? '生成中' : '爱丽丝')
      setText(hudRefs.ctx, `窗 ${al.contextGauge ? al.contextGauge.pct + '%' : '--'}`)
      setText(hudRefs.hit, `· 缓 ${hitPct}%`)
      hudRefs.ask.style.display = (sm.asking || 0) > 0 ? '' : 'none'
      setText(hudRefs.ask, String(sm.asking || 0))
    }

    setText(ftLeftEl, `THZH · 爱丽丝 v${al.version || version} · ${curPortLabel}${al.astraCompatPort ? ' / :' + al.astraCompatPort : ''}`)
    setText(ftRightEl, s.sseHealthy ? `SSE 在线 (${s.sseEpoch || 'ok'}:${s.sseSeq})` : 'SSE 重连中...')

    if (u.toast && u.toastSeq && u.toastSeq !== lastToastSeq) {
      lastToastSeq = u.toastSeq
      sonner.push(u.toast, u.toastDuration || 3400)
    }

    if (u.open && views[u.tab]) views[u.tab].render(s)
    palette.render(s)
  }

  const batcher = createRafBatcher(renderNow)
  const unsubscribe = store.subscribe(() => batcher.schedule())
  renderNow()
  requestAnimationFrame(() => { sideMorph.sync(true); tabMorph.sync(true) })
  transport.bootstrap()

  return {
    store, transport, actions, root,
    get isPinned() { return isPinned },
    setPinned,
    dispose() {
      unsubscribe()
      batcher.dispose()
      transport.dispose()
      store.dispose?.()
      sideMorph.dispose()
      tabMorph.dispose()
      sonner.dispose()
      window.removeEventListener('keydown', onKeyDown, true)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
      if (layout === 'compact') document.removeEventListener('mousedown', onDocMouseDown)
      for (const v of Object.values(views)) { try { v.dispose?.() } catch {} }
      try { root.remove() } catch {}
    },
  }
}
