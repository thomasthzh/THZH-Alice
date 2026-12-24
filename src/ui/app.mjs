/* THZH：上吧爱丽丝！v21.0 — cc-switch × DSH Product Shell + Emil Kowalski / Linear 弹簧物理动效引擎 + 光之剑全机甲板 */
import { copyTextSafe, createRafBatcher, escHtml, fmtK, humanizeError, setText } from './dom-patch.mjs'
import { getAgentIconHtml } from './agent-icons.mjs'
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

const TAB_META = {
  tasks: ['会话工作台', '实时管理本地 Agent 对话、代码 Diff 与任务进度'],
  ops: ['Vibe 端口与服务栈', '本机监听端口、进程分组与快速预览'],
  network: ['网络与分流', 'Clash / Mihomo 单 Agent 节点分流与链路诊断'],
  tokens: ['用量与遥测', '上下文构成、缓存节省与跨引擎费用统计'],
  armory: ['武装舱与插件', '热插拔扩展插件与核心内核运行状态'],
  settings: ['引擎与设置', '本地 Agent 接入、模型配置与远程配对'],
}

const NAV_ITEMS = [
  { id: 'tasks', no: '01', label: '会话工作台', shortLabel: '会话', icon: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>' },
  { id: 'ops', no: '02', label: '端口与服务', shortLabel: '端口', icon: '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/>' },
  { id: 'network', no: '03', label: '网络与分流', shortLabel: '网络', icon: '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>' },
  { id: 'tokens', no: '04', label: '用量统计', shortLabel: '用量', icon: '<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>' },
  { id: 'armory', no: '05', label: '插件中心', shortLabel: '插件', icon: '<path d="M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z"/><path d="M9 12l2 2 4-4"/>' },
  { id: 'settings', no: '06', label: '引擎设置', shortLabel: '设置', icon: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>' },
]

const VIEW_FACTORIES = {
  tasks: createRadarView,
  ops: createOpsView,
  network: createNetworkView,
  tokens: createTelemetryView,
  armory: createArmoryView,
  settings: createMatrixView,
}

export function mountAliceApp({ mountTarget, layout = 'compact', apiBase = '', token = '', version = '23.1.0', port = 50100 }) {
  const hashTab = layout === 'console' ? (String(location.hash || '').replace('#', '') || 'tokens') : 'tasks'
  const initialTab = TAB_META[hashTab] ? hashTab : (layout === 'console' ? 'tokens' : 'tasks')

  const store = createAliceStore({ layout, initialTab })
  const transport = createAliceTransport({ apiBase, token, store })

  const root = document.createElement('div')
  root.setAttribute('data-alice-root', '1')
  root.setAttribute('data-layout', layout)
  root.setAttribute('data-theme', store.state.ui.resolvedTheme)
  root.classList.toggle('thzh-light', store.state.ui.resolvedTheme === 'light')

  const safeApiBase = escHtml(apiBase)
  const safeVer = escHtml(version)
  const safePort = escHtml(port)

  // 1. IDE 悬浮球 HUD（仅在 compact 模式挂载，使用 9.7KB 清晰矢量 icon.svg 替代 536KB GIF！）
  let hud = null
  if (layout === 'compact') {
    hud = document.createElement('button')
    hud.type = 'button'
    hud.className = 'al-hud'
    hud.setAttribute('aria-label', '打开或收起爱丽丝指挥舱 (Alt+J)')
    hud.innerHTML = `
      <img class="al-hud-avatar" src="${safeApiBase}/__alice/assets/icon.svg" alt="爱丽丝" />
      <span class="al-hud-meta">
        <span class="al-hud-top">
          <span class="al-hud-dot" data-hud-dot></span>
          <span data-hud-state>爱丽丝 v${safeVer}</span>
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

  // 2A. Google Material 3 独立控制台导航抽屉
  const sidebar = document.createElement('aside')
  sidebar.className = 'al-sidebar'
  sidebar.innerHTML = `
    <div class="al-brand">
      <img src="${safeApiBase}/__alice/assets/icon.svg" alt="THZH Alice" />
      <div class="al-brand-text">
        <strong>THZH · 爱丽丝</strong>
        <small>v${safeVer} · :${safePort}</small>
      </div>
    </div>
    <button type="button" class="al-cmd-trigger" data-act="open-palette">
      <span class="al-cmd-inner">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>
        <span>搜索或命令...</span>
      </span>
      <kbd class="al-kbd">Ctrl+K</kbd>
    </button>
    <nav class="al-nav" aria-label="控制台导航">
      ${NAV_ITEMS.map((n) => `
        <button type="button" class="al-nav-btn" data-nav="${escHtml(n.id)}" title="${escHtml(n.label)}" aria-controls="al-panel-${escHtml(n.id)}">
          <svg class="al-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${n.icon}</svg>
          <span class="al-nav-label">${escHtml(n.label)}</span>
          ${n.id !== 'settings' ? `<span class="al-nav-pill" data-pill="${escHtml(n.id)}">--</span>` : ''}
        </button>
      `).join('')}
    </nav>
    <div class="al-side-ft">
      <div class="al-theme-seg" role="group" aria-label="界面主题">
        <button type="button" data-theme-btn="light">浅色</button>
        <button type="button" data-theme-btn="dark">深色</button>
        <button type="button" data-theme-btn="auto">自动</button>
      </div>
      <div class="al-sys-box">
        <div class="al-sys-line">
          <span style="display:inline-flex;align-items:center;gap:6px"><span class="al-hud-dot" data-side-dot></span><b data-side-state>在线</b></span>
          <span class="al-mono" data-side-pid>PID --</span>
        </div>
        <div class="al-sys-line" style="color:var(--ink-3)">
          <span data-side-proxy>direct</span>
          <span class="al-mono" data-side-reqs>0 req</span>
        </div>
        <div class="al-sys-acts">
          <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="copy-codex">复制 Codex</button>
          <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="reload">重载</button>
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
      ${NAV_ITEMS.map((n) => `<button type="button" class="al-tab-btn" role="tab" id="al-tab-${escHtml(n.id)}" aria-controls="al-panel-${escHtml(n.id)}" data-nav="${escHtml(n.id)}" title="${escHtml(n.label)}">${escHtml(layout === 'compact' ? n.shortLabel : n.label)}</button>`).join('')}
    </div>
    <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="open-palette" title="全局命令面板 (Ctrl+K)">⌘K</button>
    <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="toggle-theme" title="切换纸/墨主题">主题</button>
    ${layout === 'compact' ? '<button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="toggle-pin" aria-pressed="false" title="钉住抽屉（点外不自动收起）">钉住</button><button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="close-panel" title="收起 (Esc)">×</button>' : ''}
  `

  const body = document.createElement('div')
  body.className = 'al-body'

  // v22.1 Google Material 3 极简折叠状态栏（默认单行 40px 释放主视野，按需展开本机 Agent 快速接入）
  const readyStrip = document.createElement('div')
  readyStrip.className = 'al-ready-strip al-agent-deck'
  let deckExpanded = false
  readyStrip.innerHTML = `
    <div class="al-deck-top">
      <div class="al-ready-lamps" role="group" aria-label="环境状态">
        <span class="al-sword-pill" data-sword-pill><i class="al-sword-dot"></i><b data-sword-txt>就绪</b></span>
        <button type="button" class="al-lamp" data-lamp="agents" title="前往引擎设置"><i class="al-lamp-dot"></i><span>引擎</span><b data-lamp-v="agents">--</b></button>
        <button type="button" class="al-lamp" data-lamp="net" title="前往网络与分流"><i class="al-lamp-dot"></i><span>网络</span><b data-lamp-v="net">--</b></button>
        <button type="button" class="al-lamp" data-lamp="ops" title="前往端口与服务"><i class="al-lamp-dot"></i><span>端口</span><b data-lamp-v="ops">--</b></button>
      </div>
      <div class="al-ready-acts">
        <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="toggle-deck" aria-expanded="false">Agent 状态 ▾</button>
        <button type="button" class="al-btn al-btn-primary al-btn-sm" data-act="wire-all-agents" title="一键打通 Antigravity / Codex / DSH / Claude">全员接管</button>
        <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-act="one-click-verify">自检</button>
      </div>
    </div>
    <div class="al-deck-agents" data-deck-agents style="display:none" aria-label="本机运行中 Agent 快速接管栏"></div>
    <div class="al-charge-rail" data-charge-rail aria-hidden="true"><span class="al-charge-beam"></span></div>
  `
  const deckAgentsEl = readyStrip.querySelector('[data-deck-agents]')
  const deckToggleBtn = readyStrip.querySelector('[data-act="toggle-deck"]')
  let lastDeckSig = ''

  readyStrip.addEventListener('click', async (e) => {
    if (e.target.closest('[data-act="toggle-deck"]')) {
      deckExpanded = !deckExpanded
      deckAgentsEl.style.display = deckExpanded ? '' : 'none'
      deckToggleBtn.setAttribute('aria-expanded', deckExpanded ? 'true' : 'false')
      deckToggleBtn.textContent = deckExpanded ? '收起 Agent ▴' : 'Agent 状态 ▾'
      return
    }
    const wireBtn = e.target.closest('[data-deck-wire]')
    if (wireBtn) {
      const id = wireBtn.dataset.deckWire
      if (!id) return
      wireBtn.disabled = true
      const prevTxt = wireBtn.textContent
      wireBtn.textContent = '接入中...'
      const r = await transport.postAction('/__alice/agents/wire', { agent: id, action: 'wire' })
      wireBtn.disabled = false
      if (r?.live?.ok) {
        store.state.liveAgentsSnap = r.live
        store.notify('liveAgents')
      } else {
        transport.refreshLiveAgents(true)
      }
      transport.refreshAgents()
      transport.refreshPlugins(true)
      if (r?.ok) {
        store.showToast(`${id.toUpperCase()} 已纳入光之剑射程（爱丽丝人设与 12 轨 FST 就绪）`)
      } else {
        wireBtn.textContent = prevTxt
        store.showToast(r?.status === 'busy' ? 'Antigravity 运行中文件被占，请先关闭 IDE 窗口后重试' : ('接管失败：' + (r?.error || 'unknown')))
      }
      return
    }
    const wireAllBtn = e.target.closest('[data-act="wire-all-agents"]')
    if (wireAllBtn) {
      wireAllBtn.disabled = true
      wireAllBtn.textContent = '全员接管中...'
      const r = await transport.postAction('/__alice/agents/wire-all', {})
      wireAllBtn.disabled = false
      wireAllBtn.textContent = '⚡ 全员接管'
      if (r?.live?.ok) {
        store.state.liveAgentsSnap = r.live
        store.notify('liveAgents')
      } else {
        transport.refreshLiveAgents(true)
      }
      transport.refreshAgents()
      transport.refreshPlugins(true)
      const sm = r?.live?.summary
      store.showToast(r?.ok ? `光之剑已接管 ${sm?.wired || 0}/${sm?.installed || 0} 个已装 Agent（Codex / DSH / Anti / Claude）` : ('全员接管失败：' + (r?.error || '内核未响应')))
      return
    }
    const lamp = e.target.closest('[data-lamp]')
    if (lamp) {
      const m = { core: 'armory', agents: 'settings', net: 'network', ops: 'ops' }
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
      transport.refreshLiveAgents(true)
      transport.refreshNetwork(false)
      transport.refreshOps(false)
      verifyBtn.disabled = false
      verifyBtn.textContent = r?.ok ? '✓ 就绪' : '自检'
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
    <span data-offline-msg>本地统一内核 :${safePort} 未连接，数据暂不可用</span>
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
    <span class="al-mono" data-ft-left>THZH · 爱丽丝 v${safeVer}</span>
    <span class="al-mono" data-ft-right>SSE 连接中...</span>
  `

  workspace.append(streamBar, header, compactBar, body, footer)
  shell.append(sidebar, workspace)

  const palette = createCommandPalette({ store, transport })
  const sonner = typeof createSonnerToaster === 'function'
    ? createSonnerToaster()
    : (() => {
      const fb = document.createElement('div')
      fb.className = 'al-toast'
      fb.setAttribute('role', 'status')
      return {
        el: fb,
        push(msg) { fb.textContent = String(msg || ''); fb.classList.toggle('is-show', Boolean(msg)) },
        dispose() { try { fb.remove() } catch {} },
      }
    })()
  let lastToastSeq = 0

  if (hud) root.append(hud, shell, palette.el, sonner.el)
  else root.append(shell, palette.el, sonner.el)
  mountTarget.appendChild(root)

  // v23.0 原生临界阻尼动效层（已移除死代码 attachPointerSpotlight，零开销）
  const noopMorph = { sync() {}, dispose() {} }
  const sideMorph = typeof attachMorphPill === 'function' ? attachMorphPill(sidebar.querySelector('.al-nav'), { itemSelector: '.al-nav-btn' }) : noopMorph
  const tabMorph = typeof attachMorphPill === 'function' ? attachMorphPill(compactBar.querySelector('.al-tabs'), { itemSelector: '.al-tab-btn' }) : noopMorph

  // 统一导航点击绑定（懒创建视图 + 弹簧入场 + 按需拉取数据）
  const activateTab = (tab) => {
    const prevTab = store.state.ui.tab
    const v = ensureView(tab)
    store.setTab(tab)
    if (v && tab !== prevTab && typeof animateViewEnter === 'function') animateViewEnter(v.el)
    transport.refreshActiveTab(false)
  }
  root.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.nav))
  })
  // WAI-ARIA Tab 方向键 + Home/End 键盘导航（含 IME 守卫）
  const tabListEl = compactBar.querySelector('[role="tablist"]')
  tabListEl?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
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
  let isPinned = false
  const pinBtn = compactBar.querySelector('[data-act="toggle-pin"]')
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

  // 全局物理键码快捷键（IME 守卫 + Alt+J 跨平台 + Ctrl/Cmd+K 命令面板 + Alt+1..6 切页 + 5 层统一 Esc 取消栈）
  const handleEscapeStack = () => {
    const u = store.state.ui
    // 第 1 层：全局命令面板
    if (u.paletteOpen) {
      store.setUi({ paletteOpen: false, paletteQuery: '', paletteActiveIdx: 0 }, 'palette')
      return true
    }
    // 第 2 层：模态表单 / 终止进程二次确认
    if (u.t3NewThreadOpen) {
      store.setUi({ t3NewThreadOpen: false }, 'tasks')
      return true
    }
    if (u.confirmKillPid) {
      store.setUi({ confirmKillPid: 0 }, 'ops')
      return true
    }
    // 第 3 层：侧栏抽屉 / 内联弹层
    const activeView = views[u.tab]
    if (typeof activeView?.handleEscape === 'function' && activeView.handleEscape()) {
      return true
    }
    if (u.t3DrawerOpen) {
      store.setUi({ t3DrawerOpen: false }, 'tasks')
      return true
    }
    // 第 4 层：展开的 Agent 快速接管栏
    if (deckExpanded) {
      deckExpanded = false
      deckAgentsEl.style.display = 'none'
      deckToggleBtn.setAttribute('aria-expanded', 'false')
      deckToggleBtn.textContent = 'Agent 状态 ▾'
      return true
    }
    // 第 5 层：IDE 紧凑浮层面板
    if (layout === 'compact' && u.open) {
      store.setOpen(false)
      return true
    }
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
      store.setUi({ paletteOpen: !store.state.ui.paletteOpen, paletteQuery: '', paletteActiveIdx: 0 }, 'palette')
      return
    }
    if (!store.state.ui.open) return
    if (e.key === 'Escape') {
      if (handleEscapeStack()) e.preventDefault()
      return
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6'].includes(e.code)) {
      e.preventDefault()
      const idx = Number(e.code.slice(-1)) - 1
      if (NAV_ITEMS[idx]) activateTab(NAV_ITEMS[idx].id)
    }
  }
  window.addEventListener('keydown', onKeyDown, true)

  const onVisibilityChange = () => {
    root.classList.toggle('is-hidden', Boolean(typeof document !== 'undefined' && document.hidden))
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
    onVisibilityChange()
  }

  const onDocMouseDown = (e) => {
    if (layout !== 'compact' || isPinned || !store.state.ui.open || store.state.ui.paletteOpen) return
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
        document.documentElement.style.backgroundColor = u.resolvedTheme === 'light' ? '#ffffff' : '#131314'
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
    sideMorph.sync()
    tabMorph.sync()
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
    const sc = s.swordCharge || al.swordCharge || { phase: 'idle' }
    const isCharging = sc.phase === 'charging'
    const isFired = sc.phase === 'fired'
    // v22.1 极简状态条仅在首页工作台与端口页显示，其他分析/设置页彻底释放顶部空间
    if (layout === 'console') {
      readyStrip.style.display = (u.tab === 'tasks' || u.tab === 'ops') ? '' : 'none'
      const setLamp = (id, stateCls, text) => {
        const el = readyStrip.querySelector(`[data-lamp="${id}"]`)
        if (!el) return
        el.className = 'al-lamp ' + (stateCls || '')
        setText(el.querySelector(`[data-lamp-v="${id}"]`), text)
      }
      setLamp('core', s.connected ? 'is-ok' : 'is-err', s.connected ? (isStreaming ? '生成中' : '就绪') : '离线')
      const liveList = s.liveAgentsSnap?.agents || []
      const liveSum = s.liveAgentsSnap?.summary || {}
      const agList = s.agentsSnap?.agents || []
      const agReady = liveList.length ? Number(liveSum.wired || 0) : agList.filter((a) => a.status === 'active' || a.status === 'ready').length
      const agTotal = liveList.length ? Number(liveSum.installed || 0) : agList.length
      setLamp('agents', agTotal ? (agReady >= agTotal ? 'is-ok' : 'is-warn') : '', agTotal ? `${agReady}/${agTotal}` : '常开')
      const n400 = Number(al.netCounters?.location400 || 0)
      const cc = s.networkSnap?.proxyExit?.country || s.networkSnap?.directExit?.country || ''
      setLamp('net', n400 > 0 ? 'is-warn' : 'is-ok', n400 > 0 ? `${n400} 告警` : (cc || (al.proxyMode === 'direct' ? '直连' : '代理')))
      const pCnt = (s.opsSnap?.processGroups || []).length || Number(s.opsSummary?.processCount || 0)
      const lCnt = (s.opsSnap?.processGroups || []).filter((g) => g.lanExposed).length || Number(s.opsSummary?.lanExposedCount || 0)
      setLamp('ops', lCnt > 0 ? 'is-warn' : 'is-ok', lCnt > 0 ? `${lCnt} LAN` : (pCnt > 0 ? `${pCnt} 组` : ':' + port))

      // 光之剑充能胶囊与 2px 充能光带状态同步
      const swordPill = readyStrip.querySelector('[data-sword-pill]')
      const swordTxt = readyStrip.querySelector('[data-sword-txt]')
      const chargeRail = readyStrip.querySelector('[data-charge-rail]')
      if (swordPill && swordTxt) {
        swordPill.classList.toggle('is-charging', isCharging)
        swordPill.classList.toggle('is-fired', isFired)
        setText(swordTxt, isCharging
          ? `充能中${sc.kind ? ' · ' + sc.kind : ''}`
          : isFired
            ? '已就绪'
            : (s.connected ? '内核在线' : '未连接'))
      }
      if (chargeRail) {
        chargeRail.classList.toggle('is-charging', isCharging || isStreaming)
        chargeRail.classList.toggle('is-fired', isFired)
      }

      // cc-switch 风格本机 Agent 实时芯片栏（按 sig 差分更新，绝不抖动焦点！）
      const visibleAgents = liveList.filter((a) => a.installed || a.running).slice(0, 6)
      const deckSig = visibleAgents.map((a) => `${a.id}:${a.state}:${a.running ? 1 : 0}:${a.wired ? 1 : 0}:${a.wireLabel}`).join('|')
      if (deckAgentsEl && deckSig !== lastDeckSig) {
        lastDeckSig = deckSig
        if (!visibleAgents.length) {
          deckAgentsEl.innerHTML = '<span class="al-deck-empty">正在自动扫描本机运行中的 Agent（Antigravity / Codex / DSH / Claude）...</span>'
        } else {
          deckAgentsEl.innerHTML = visibleAgents.map((a) => {
            const cls = a.state === 'connected' ? 'is-ok' : a.state === 'conflict' ? 'is-warn' : a.running ? 'is-run' : ''
            const sub = a.running ? `运行中${a.processCount > 1 ? ' ×' + a.processCount : ''}` : (a.wired ? '已武装待命' : '未接入')
            const actHtml = a.canWire && (!a.wired || a.state === 'conflict')
              ? `<button type="button" class="al-deck-act" data-deck-wire="${escHtml(a.id)}">${escHtml(a.wireLabel)}</button>`
              : `<span class="al-deck-tag ${cls}">${escHtml(a.wireLabel)}</span>`
            return `<div class="al-deck-chip ${cls}" title="${escHtml(a.detail || a.name)}">
              ${getAgentIconHtml(a.id, 18)}
              <span class="al-deck-meta"><strong>${escHtml(a.name)}</strong><small>${escHtml(sub)}</small></span>
              ${actHtml}
            </div>`
          }).join('')
        }
      }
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
      if (hudDot) hudDot.className = 'al-hud-dot ' + (!s.connected ? 'off' : (isCharging ? 'charging' : sm.asking > 0 ? 'warn' : isStreaming ? 'busy' : ''))
      hud.classList.toggle('is-charging', isCharging)
      setText(hud.querySelector('[data-hud-state]'), !s.connected ? '离线' : isCharging ? '⚡ 光之剑正在充能...' : isStreaming ? '生成中' : '爱丽丝')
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

    if (u.toast && u.toastSeq && u.toastSeq !== lastToastSeq) {
      lastToastSeq = u.toastSeq
      sonner.push(u.toast, u.toastDuration || 3400)
    }

    if (u.open && views[u.tab]) {
      views[u.tab].render(s)
    }
    palette.render(s)
  }

  const batcher = createRafBatcher(renderNow)
  const unsubscribe = store.subscribe(() => batcher.schedule())
  renderNow()
  requestAnimationFrame(() => { sideMorph.sync(true); tabMorph.sync(true) })
  transport.bootstrap()

  return {
    store,
    transport,
    root,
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
      for (const v of Object.values(views)) {
        try { v.dispose?.() } catch {}
      }
      try { root.remove() } catch {}
    },
  }
}
