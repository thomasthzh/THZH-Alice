/* THZH：上吧爱丽丝！v15.2 — 双宿主统一渲染入口（按需懒挂载视图 + 矢量 HUD + 全键盘无障碍 Tab + 统一连接条） */
import { copyTextSafe, createRafBatcher, fmtK, humanizeError, setText } from './dom-patch.mjs'
import { createAliceStore } from './store.mjs'
import { createAliceTransport } from './transport.mjs'
import { createRadarView } from './views/radar.mjs'
import { createOpsView } from './views/ops.mjs'
import { createNetworkView } from './views/network.mjs'
import { createTelemetryView } from './views/telemetry.mjs'
import { createArmoryView } from './views/armory.mjs'
import { createMatrixView } from './views/matrix.mjs'
import { createCommandPalette } from './views/palette.mjs'

const TAB_META = {
  tasks: ['会话与工作看板', '四引擎增量雷达 · Vibe 项目看板（会话 + Git + 同项目端口联动）与跨引擎交接'],
  ops: ['Vibe 端口与服务栈', 'Vibe 开发端口可视化地图 · PID 聚合多端口树 · 0.0.0.0 LAN 预警与安全两步终止'],
  network: ['网络一体化与绕过', '免 TUN 拓扑与叠车/环回诊断 · 出口地域资格 · 账号地区锁剥离 (GEO-STRIP) 与 Clash 节点联动'],
  tokens: ['Token 遥测', '10 类上下文构成拆解 · Rust Tokscale 全机跨 Agent 账单全景与四维交付品质账本'],
  armory: ['AL-1S 武装舱与插件生态', 'Cordis 零依赖微内核 · 光之剑·穿甲弹 · GUI 皆插件热插拔 · 外部扩展与熔断隔离'],
  settings: ['引擎矩阵与生态控制', 'Canonical 4-Agent + L5 二进制自检 · Heretic 离线权重槽 · 逆向 MCP 生态与五层常开全穿甲'],
}

const NAV_ITEMS = [
  { id: 'tasks', no: '01', label: '会话与看板', shortLabel: '看板', icon: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 3v3m0 12v3M3 12h3m12 0h3"/>' },
  { id: 'ops', no: '02', label: '端口与服务', shortLabel: '端口', icon: '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/>' },
  { id: 'network', no: '03', label: '网络与绕过', shortLabel: '网络', icon: '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>' },
  { id: 'tokens', no: '04', label: 'Token 遥测', shortLabel: '遥测', icon: '<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>' },
  { id: 'armory', no: '05', label: '武装舱·插件', shortLabel: '武装', icon: '<path d="M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z"/><path d="M9 12l2 2 4-4"/>' },
  { id: 'settings', no: '06', label: '引擎与控制', shortLabel: '引擎', icon: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>' },
]

const VIEW_FACTORIES = {
  tasks: createRadarView,
  ops: createOpsView,
  network: createNetworkView,
  tokens: createTelemetryView,
  armory: createArmoryView,
  settings: createMatrixView,
}

export function mountAliceApp({ mountTarget, layout = 'compact', apiBase = '', token = '', version = '19.0.0', port = 50100 }) {
  const hashTab = layout === 'console' ? (String(location.hash || '').replace('#', '') || 'tokens') : 'tasks'
  const initialTab = TAB_META[hashTab] ? hashTab : (layout === 'console' ? 'tokens' : 'tasks')

  const store = createAliceStore({ layout, initialTab })
  const transport = createAliceTransport({ apiBase, token, store })

  const root = document.createElement('div')
  root.setAttribute('data-alice-root', '1')
  root.setAttribute('data-layout', layout)
  root.setAttribute('data-theme', store.state.ui.resolvedTheme)
  root.classList.toggle('thzh-light', store.state.ui.resolvedTheme === 'light')

  // 1. IDE 悬浮球 HUD（仅在 compact 模式挂载，使用 9.7KB 清晰矢量 icon.svg 替代 536KB GIF！）
  let hud = null
  if (layout === 'compact') {
    hud = document.createElement('button')
    hud.type = 'button'
    hud.className = 'al-hud'
    hud.setAttribute('aria-label', '打开或收起爱丽丝指挥舱 (Alt+J)')
    hud.innerHTML = `
      <img class="al-hud-avatar" src="${apiBase}/__alice/assets/icon.svg" alt="爱丽丝" />
      <span class="al-hud-meta">
        <span class="al-hud-top">
          <span class="al-hud-dot" data-hud-dot></span>
          <span data-hud-state>爱丽丝 v${version}</span>
        </span>
        <span class="al-hud-sub">
          <span data-hud-ctx>窗 --</span>
          <span class="al-hud-extra" data-hud-hit>· 缓 --</span>
        </span>
      </span>
      <span class="al-hud-badge" data-hud-ask style="display:none">0</span>
    `
    hud.addEventListener('click', () => {
      const next = !store.state.ui.open
      store.setOpen(next)
      if (next) transport.refreshActiveTab(false)
    })
  }

  // 2. 双宿主统一壳体
  const shell = document.createElement('div')
  shell.className = 'al-shell' + (store.state.ui.open ? ' is-open' : '')

  // 2A. 独立控制台侧边栏
  const sidebar = document.createElement('aside')
  sidebar.className = 'al-sidebar'
  sidebar.innerHTML = `
    <div class="al-brand">
      <img src="${apiBase}/__alice/assets/icon.svg" alt="THZH Alice" />
      <div class="al-brand-text">
        <strong>THZH · 爱丽丝</strong>
        <small>CORE v${version} · :${port}</small>
      </div>
    </div>
    <button type="button" class="al-cmd-trigger" data-act="open-palette">
      <span>检索 / 命令</span>
      <kbd class="al-kbd">Ctrl+K</kbd>
    </button>
    <nav class="al-nav" aria-label="控制台导航">
      <div class="al-nav-sec">Workspace</div>
      ${NAV_ITEMS.map((n) => `
        <button type="button" class="al-nav-btn" data-nav="${n.id}" title="${n.label}" aria-controls="al-panel-${n.id}">
          <span class="al-nav-no">${n.no}</span>
          <svg class="al-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${n.icon}</svg>
          <span class="al-nav-label">${n.label}</span>
          ${n.id !== 'settings' ? `<span class="al-nav-pill" data-pill="${n.id}">--</span>` : ''}
        </button>
      `).join('')}
    </nav>
    <div class="al-side-ft">
      <div class="al-theme-seg" role="group" aria-label="界面主题">
        <button type="button" data-theme-btn="light">纸</button>
        <button type="button" data-theme-btn="dark">墨</button>
        <button type="button" data-theme-btn="auto">自动</button>
      </div>
      <div class="al-sys-box">
        <div class="al-sys-line">
          <span style="display:inline-flex;align-items:center;gap:6px"><span class="al-hud-dot" data-side-dot></span><b data-side-state>代理在线</b></span>
          <span class="al-mono" data-side-pid>PID --</span>
        </div>
        <div class="al-sys-line" style="color:var(--ink-3)">
          <span data-side-proxy>direct</span>
          <span class="al-mono" data-side-reqs>0 req</span>
        </div>
        <div class="al-sys-acts">
          <button type="button" class="al-btn al-btn-sm" data-act="copy-codex">复制 Codex</button>
          <button type="button" class="al-btn al-btn-sm" data-act="reload">热重载</button>
        </div>
      </div>
    </div>
  `

  // 2B. 右侧工作区
  const workspace = document.createElement('main')
  workspace.className = 'al-workspace'

  const streamBar = document.createElement('div')
  streamBar.className = 'al-stream-bar'

  const header = document.createElement('header')
  header.className = 'al-header'
  header.innerHTML = `
    <div class="al-h-left">
      <h1 class="al-h-title" data-h-title></h1>
      <span class="al-h-sub" data-h-sub></span>
    </div>
    <div class="al-h-kpis">
      <span>今日净 <b class="al-mono" data-kpi-net>0</b></span>
      <span class="is-ok">缓存省 <b class="al-mono" data-kpi-save>$0.00</b></span>
      <span>速率 <b class="al-mono" data-kpi-tps>--</b></span>
    </div>
  `

  // Compact 顶栏（完整 WAI-ARIA Tabs 键盘导航：aria-controls + roving tabindex + 方向键/Home/End）
  const compactBar = document.createElement('div')
  compactBar.className = 'al-compact-bar'
  compactBar.innerHTML = `
    <div class="al-tabs" role="tablist" aria-label="功能视图切换">
      ${NAV_ITEMS.map((n) => `<button type="button" class="al-tab-btn" role="tab" id="al-tab-${n.id}" aria-controls="al-panel-${n.id}" data-nav="${n.id}" title="${n.label}">${layout === 'compact' ? n.shortLabel : n.label}</button>`).join('')}
    </div>
    <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="open-palette" title="全局命令面板 (Ctrl+K)">⌘K</button>
    <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="toggle-theme" title="切换纸/墨主题">主题</button>
    ${layout === 'compact' ? '<button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="close-panel" title="收起 (Esc)">×</button>' : ''}
  `

  const body = document.createElement('div')
  body.className = 'al-body'

  // v16.2 首屏一键工作台红绿灯总检条（开工只点一次，故障两步定位，异常点击直达修复）
  const readyStrip = document.createElement('div')
  readyStrip.className = 'al-ready-strip'
  readyStrip.innerHTML = `
    <div class="al-ready-lamps" role="group" aria-label="工作环境红绿灯状态">
      <button type="button" class="al-lamp" data-lamp="core" title="查看核心与引擎状态"><i class="al-lamp-dot"></i><span>核心</span><b data-lamp-v="core">在线</b></button>
      <button type="button" class="al-lamp" data-lamp="agents" title="前往引擎矩阵"><i class="al-lamp-dot"></i><span>引擎</span><b data-lamp-v="agents">--</b></button>
      <button type="button" class="al-lamp" data-lamp="net" title="前往网络与地域绕过"><i class="al-lamp-dot"></i><span>网络</span><b data-lamp-v="net">--</b></button>
      <button type="button" class="al-lamp" data-lamp="ops" title="前往端口与服务操作台"><i class="al-lamp-dot"></i><span>端口</span><b data-lamp-v="ops">--</b></button>
    </div>
    <div class="al-ready-acts">
      <button type="button" class="al-btn al-btn-primary al-btn-sm" data-act="one-click-verify">⚡ 一键自检</button>
      <button type="button" class="al-btn al-btn-sm" data-act="open-report">穿甲战报 ↗</button>
    </div>
  `
  readyStrip.addEventListener('click', async (e) => {
    const lamp = e.target.closest('[data-lamp]')
    if (lamp) {
      const m = { core: 'settings', agents: 'settings', net: 'network', ops: 'ops' }
      activateTab(m[lamp.dataset.lamp] || 'settings')
      return
    }
    const verifyBtn = e.target.closest('[data-act="one-click-verify"]')
    if (verifyBtn) {
      verifyBtn.disabled = true
      verifyBtn.textContent = '自检中...'
      const r = await transport.postAction('/__alice/live-verify', {})
      transport.refreshAlive()
      transport.refreshAgents()
      transport.refreshNetwork(false)
      transport.refreshOps(false)
      verifyBtn.disabled = false
      verifyBtn.textContent = r?.ok ? '✓ 环境就绪' : '⚡ 一键自检'
      store.showToast(r?.ok ? `工作环境自检完成：${r.summary}` : '自检失败：本地内核暂未响应')
      return
    }
    if (e.target.closest('[data-act="open-report"]')) {
      const url = `http://127.0.0.1:${port}/__alice/report`
      await transport.postAction('/__alice/open', { kind: 'url', value: url })
      store.showToast('已在浏览器打开 Astra 6.3 穿甲战报')
    }
  })
  if (layout === 'console') body.appendChild(readyStrip)

  // 双端共用离线/断连恢复条（首连失败也生效 + 人话化错误原因）
  const offlineBanner = document.createElement('div')
  offlineBanner.className = 'al-alert-banner'
  offlineBanner.style.display = 'none'
  offlineBanner.innerHTML = `
    <span data-offline-msg>本地统一内核 :${port} 未连接，数据暂不可用</span>
    <div style="display:flex;gap:6px;flex-shrink:0">
      <button type="button" class="al-btn al-btn-sm" data-act="goto-net-diag">网络诊断</button>
      <button type="button" class="al-btn al-btn-primary al-btn-sm" data-act="retry-conn">重新连接</button>
    </div>
  `
  offlineBanner.querySelector('[data-act="retry-conn"]').addEventListener('click', () => {
    transport.refreshAlive()
    transport.refreshActiveTab(true)
  })
  offlineBanner.querySelector('[data-act="goto-net-diag"]').addEventListener('click', () => {
    activateTab('network')
  })
  body.appendChild(offlineBanner)

  // v15.2 视图按需懒挂载容器（仅首次切入时创建 DOM，显著降低首屏内存与 TTI）
  const views = {}
  const ensureView = (id) => {
    if (views[id]) return views[id]
    const factory = VIEW_FACTORIES[id]
    if (!factory) return null
    const v = factory({ store, transport })
    v.el.id = `al-panel-${id}`
    v.el.setAttribute('role', 'tabpanel')
    v.el.setAttribute('aria-labelledby', `al-tab-${id}`)
    v.el.style.display = id === store.state.ui.tab ? '' : 'none'
    body.appendChild(v.el)
    views[id] = v
    return v
  }
  ensureView(store.state.ui.tab)

  const footer = document.createElement('footer')
  footer.className = 'al-footer'
  footer.innerHTML = `
    <span class="al-mono" data-ft-left>THZH · 爱丽丝 v${version}</span>
    <span class="al-mono" data-ft-right>SSE 连接中...</span>
  `

  workspace.append(streamBar, header, compactBar, body, footer)
  shell.append(sidebar, workspace)

  const palette = createCommandPalette({ store, transport })
  const toast = document.createElement('div')
  toast.className = 'al-toast'
  toast.setAttribute('role', 'status')

  if (hud) root.append(hud, shell, palette.el, toast)
  else root.append(shell, palette.el, toast)
  mountTarget.appendChild(root)

  // 统一导航点击绑定（懒创建视图 + 按需拉取数据）
  const activateTab = (tab) => {
    ensureView(tab)
    store.setTab(tab)
    transport.refreshActiveTab(false)
  }
  root.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.nav))
  })
  // WAI-ARIA Tab 方向键 + Home/End 键盘导航
  const tabListEl = compactBar.querySelector('[role="tablist"]')
  tabListEl?.addEventListener('keydown', (e) => {
    const tabs = [...tabListEl.querySelectorAll('[role="tab"]')]
    const idx = tabs.indexOf(document.activeElement)
    if (idx < 0) return
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = tabs.length - 1
    if (nextIdx >= 0) {
      e.preventDefault()
      tabs[nextIdx].focus()
      activateTab(tabs[nextIdx].dataset.nav)
    }
  })

  root.querySelectorAll('[data-theme-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.setThemeMode(btn.dataset.themeBtn)
      transport.broadcastTheme(btn.dataset.themeBtn)
    })
  })
  root.querySelectorAll('[data-act="open-palette"]').forEach((btn) => {
    btn.addEventListener('click', () => store.setUi({ paletteOpen: true, paletteQuery: '', paletteActiveIdx: 0 }, 'palette'))
  })
  root.querySelector('[data-act="toggle-theme"]')?.addEventListener('click', () => {
    const next = store.state.ui.resolvedTheme === 'light' ? 'dark' : 'light'
    store.setThemeMode(next)
    transport.broadcastTheme(next)
  })
  root.querySelector('[data-act="close-panel"]')?.addEventListener('click', () => store.setOpen(false))
  sidebar.querySelector('[data-act="copy-codex"]')?.addEventListener('click', async () => {
    const snippet = `[model_providers.astra-local]\nname = "THZH-Alice Unified"\nbase_url = "http://127.0.0.1:${port}/backend-api/codex"\nwire_api = "responses"`
    const ok = await copyTextSafe(snippet)
    store.showToast(ok ? '已复制 Codex / Astra 配置' : '剪贴板复制失败，请手动复制')
  })
  sidebar.querySelector('[data-act="reload"]')?.addEventListener('click', async () => {
    const r = await transport.postAction('/__alice/reload', {})
    store.showToast(r?.ok ? '内核配置与低熵帧已热重载' : '热重载失败')
    transport.refreshAlive()
  })

  // 全局物理键码快捷键（Alt+J 跨平台、Ctrl/Cmd/Alt+K 独立命令面板、Alt+1..5 切页、Esc 关闭）
  const onKeyDown = (e) => {
    if (e.altKey && e.code === 'KeyJ') {
      e.preventDefault()
      if (layout === 'compact') {
        const next = !store.state.ui.open
        store.setOpen(next)
        if (next) transport.refreshActiveTab(false)
      }
      return
    }
    if ((e.ctrlKey || e.metaKey || e.altKey) && e.code === 'KeyK') {
      e.preventDefault()
      store.setUi({ paletteOpen: !store.state.ui.paletteOpen, paletteQuery: '', paletteActiveIdx: 0 }, 'palette')
      return
    }
    if (!store.state.ui.open) return
    if (e.key === 'Escape') {
      if (store.state.ui.paletteOpen) {
        e.preventDefault()
        store.setUi({ paletteOpen: false }, 'palette')
      } else if (layout === 'compact') {
        e.preventDefault()
        store.setOpen(false)
      }
      return
    }
    if (e.altKey && ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6'].includes(e.code)) {
      e.preventDefault()
      const idx = Number(e.code.slice(-1)) - 1
      if (NAV_ITEMS[idx]) activateTab(NAV_ITEMS[idx].id)
    }
  }
  window.addEventListener('keydown', onKeyDown, true)

  const onDocMouseDown = (e) => {
    if (layout !== 'compact' || !store.state.ui.open || store.state.ui.paletteOpen) return
    const path = typeof e.composedPath === 'function' ? e.composedPath() : []
    if (!path.includes(root)) {
      store.setOpen(false)
    }
  }
  if (layout === 'compact') {
    document.addEventListener('mousedown', onDocMouseDown)
  }

  // rAF 合批渲染函数
  const renderNow = () => {
    const s = store.state
    const u = s.ui
    const al = s.alive || {}
    const td = al.today || {}

    if (root.getAttribute('data-theme') !== u.resolvedTheme) {
      root.setAttribute('data-theme', u.resolvedTheme)
      root.classList.toggle('thzh-light', u.resolvedTheme === 'light')
      if (layout === 'console') {
        document.documentElement.setAttribute('data-theme', u.resolvedTheme)
        document.documentElement.style.backgroundColor = u.resolvedTheme === 'light' ? '#f4f2ec' : '#0c0d11'
      }
    }
    root.querySelectorAll('[data-theme-btn]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.themeBtn === u.themeMode)
    })

    shell.classList.toggle('is-open', u.open)
    root.querySelectorAll('[data-nav]').forEach((b) => {
      const active = b.dataset.nav === u.tab
      b.classList.toggle('is-active', active)
      if (b.getAttribute('role') === 'tab') {
        b.setAttribute('aria-selected', active ? 'true' : 'false')
        b.tabIndex = active ? 0 : -1
      }
    })
    ensureView(u.tab)
    for (const [id, v] of Object.entries(views)) {
      v.el.style.display = id === u.tab ? '' : 'none'
    }

    const meta = TAB_META[u.tab] || TAB_META.tasks
    setText(header.querySelector('[data-h-title]'), meta[0])
    setText(header.querySelector('[data-h-sub]'), meta[1])
    const net = Math.max(0, (td.input || 0) - (td.cached || 0)) + (td.output || 0) + (td.thoughts || 0)
    const hitPct = td.input > 0 ? Math.round((td.cached / td.input) * 100) : 0
    setText(header.querySelector('[data-kpi-net]'), fmtK(net))
    setText(header.querySelector('[data-kpi-save]'), '$' + Number(al.savedUsd || 0).toFixed(2))
    setText(header.querySelector('[data-kpi-tps]'), al.last ? `${al.last.streamTps || al.last.tps || 0} t/s` : '--')

    const sm = al.taskMeta?.summary || s.tasksSnap?.summary || {}
    const pillTasks = sidebar.querySelector('[data-pill="tasks"]')
    if (pillTasks) {
      setText(pillTasks, sm.asking > 0 ? `${sm.asking} 待决` : String(sm.total || 0))
      pillTasks.classList.toggle('is-warn', (sm.asking || 0) > 0)
    }
    const pillOps = sidebar.querySelector('[data-pill="ops"]')
    if (pillOps) {
      const procCnt = (s.opsSnap?.processGroups || []).length || Number(s.opsSummary?.processCount || 0)
      const lanCnt = (s.opsSnap?.processGroups || []).filter((g) => g.lanExposed).length || Number(s.opsSummary?.lanExposedCount || 0)
      setText(pillOps, lanCnt > 0 ? `${lanCnt} LAN` : (procCnt > 0 ? String(procCnt) : ':' + port))
      pillOps.classList.toggle('is-warn', lanCnt > 0)
    }
    const pillNet = sidebar.querySelector('[data-pill="network"]')
    if (pillNet) {
      const n400 = Number(al.netCounters?.location400 || 0)
      const nGeo = Number(al.netCounters?.geoStripped || 0)
      const cc = s.networkSnap?.proxyExit?.country || s.networkSnap?.directExit?.country || ''
      setText(pillNet, n400 > 0 ? `${n400} 警` : cc || (nGeo > 0 ? `解${nGeo}` : (al.proxyMode === 'direct' ? '直连' : '代理')))
      pillNet.classList.toggle('is-warn', n400 > 0)
    }
    setText(sidebar.querySelector('[data-pill="tokens"]'), hitPct + '%')
    const pillArmory = sidebar.querySelector('[data-pill="armory"]')
    if (pillArmory) {
      const pMeta = al.plugins || {}
      const qCnt = Number(pMeta.quarantined || 0)
      setText(pillArmory, qCnt > 0 ? `${qCnt} 隔` : (pMeta.total ? `${pMeta.active}/${pMeta.total}` : '7'))
      pillArmory.classList.toggle('is-warn', qCnt > 0)
    }

    const isStreaming = Number(al.active || 0) > 0
    // v16.2 顶部工作台红绿灯总检条更新（正常降噪、异常高亮、点击直达）
    if (layout === 'console') {
      const setLamp = (id, stateCls, text) => {
        const el = readyStrip.querySelector(`[data-lamp="${id}"]`)
        if (!el) return
        el.className = 'al-lamp ' + (stateCls || '')
        setText(el.querySelector(`[data-lamp-v="${id}"]`), text)
      }
      setLamp('core', s.connected ? 'is-ok' : 'is-err', s.connected ? (isStreaming ? '生成中' : '就绪') : '离线')
      const agList = s.agentsSnap?.agents || []
      const agReady = agList.filter((a) => a.status === 'active' || a.status === 'ready').length
      setLamp('agents', agList.length ? (agReady > 0 ? 'is-ok' : 'is-warn') : '', agList.length ? `${agReady}/${agList.length}` : '常开')
      const n400 = Number(al.netCounters?.location400 || 0)
      const cc = s.networkSnap?.proxyExit?.country || s.networkSnap?.directExit?.country || ''
      setLamp('net', n400 > 0 ? 'is-warn' : 'is-ok', n400 > 0 ? `${n400} 告警` : (cc || (al.proxyMode === 'direct' ? '直连' : '代理')))
      const pCnt = (s.opsSnap?.processGroups || []).length || Number(s.opsSummary?.processCount || 0)
      const lCnt = (s.opsSnap?.processGroups || []).filter((g) => g.lanExposed).length || Number(s.opsSummary?.lanExposedCount || 0)
      setLamp('ops', lCnt > 0 ? 'is-warn' : 'is-ok', lCnt > 0 ? `${lCnt} LAN` : (pCnt > 0 ? `${pCnt} 组` : ':' + port))
    }

    // 双端统一离线/首连失败恢复条（接入人话错误翻译器）
    const showOffline = s.aliveLoaded && !s.connected
    offlineBanner.style.display = showOffline ? '' : 'none'
    if (showOffline) {
      const hErr = humanizeError(s.aliveError)
      setText(offlineBanner.querySelector('[data-offline-msg]'), `${hErr.title}：${hErr.cause}`)
    }

    streamBar.classList.toggle('is-active', isStreaming)
    setText(sidebar.querySelector('[data-side-state]'), !s.connected ? '未连接' : isStreaming ? '流式生成中' : '代理在线')
    setText(sidebar.querySelector('[data-side-pid]'), 'PID ' + (al.pid || '--'))
    setText(sidebar.querySelector('[data-side-proxy]'), al.proxyHost || 'direct')
    setText(sidebar.querySelector('[data-side-reqs]'), (al.total || 0) + ' req')
    const sideDot = sidebar.querySelector('[data-side-dot]')
    if (sideDot) sideDot.className = 'al-hud-dot ' + (!s.connected ? 'off' : isStreaming ? 'busy' : '')

    if (hud) {
      const hudDot = hud.querySelector('[data-hud-dot]')
      if (hudDot) hudDot.className = 'al-hud-dot ' + (!s.connected ? 'off' : (sm.asking > 0 ? 'warn' : isStreaming ? 'busy' : ''))
      setText(hud.querySelector('[data-hud-state]'), !s.connected ? '离线' : isStreaming ? '生成中' : '爱丽丝')
      const ctxPct = al.contextGauge ? `${al.contextGauge.pct}%` : '--'
      setText(hud.querySelector('[data-hud-ctx]'), `窗 ${ctxPct}`)
      setText(hud.querySelector('[data-hud-hit]'), `· 缓 ${hitPct}%`)
      const askBadge = hud.querySelector('[data-hud-ask]')
      if (askBadge) {
        askBadge.style.display = (sm.asking || 0) > 0 ? '' : 'none'
        setText(askBadge, String(sm.asking || 0))
      }
    }

    setText(footer.querySelector('[data-ft-left]'), `THZH · 爱丽丝 v${al.version || version} · :${port}${al.astraCompatPort ? ' / :' + al.astraCompatPort : ''}`)
    setText(footer.querySelector('[data-ft-right]'), s.sseHealthy ? `SSE 实时推送 (${s.sseEpoch || 'ok'}:${s.sseSeq})` : 'SSE 重连中...')

    toast.classList.toggle('is-show', Boolean(u.toast))
    setText(toast, u.toast)

    if (u.open && views[u.tab]) {
      views[u.tab].render(s)
    }
    palette.render(s)
  }

  const batcher = createRafBatcher(renderNow)
  const unsubscribe = store.subscribe(() => batcher.schedule())
  renderNow()
  transport.bootstrap()

  return {
    store,
    transport,
    root,
    dispose() {
      unsubscribe()
      batcher.dispose()
      transport.dispose()
      store.dispose?.()
      window.removeEventListener('keydown', onKeyDown, true)
      if (layout === 'compact') document.removeEventListener('mousedown', onDocMouseDown)
      try { root.remove() } catch {}
    },
  }
}
