/* THZH：上吧爱丽丝！v24.0 — 插件中心（已安装 | 插件市场 双标签，零嵌套 .al-card，零 innerHTML，3 步真实安装） */
import { copyTextSafe, el, humanizeError, setText } from '../dom-patch.mjs'

const STATE_LABEL = {
  active: ['运行中', 'is-ok'],
  blocked: ['依赖挂起', 'is-warn'],
  stopped: ['已停用', 'is-muted'],
  quarantined: ['熔断隔离', 'is-danger'],
  error: ['异常', 'is-danger'],
}

function fmtErr(prefix, raw) {
  const h = humanizeError(raw)
  return `${prefix}：${h.title}（${h.cause}）`
}

export function createArmoryView({ store, transport }) {
  const root = el('section', { class: 'al-view al-armory-view' })

  let activeSubTab = 'installed' // 'installed' | 'market'
  let marketInstallCandidate = null
  let selectedDrawerId = ''
  let lastDrawerErr = ''
  let lastPluginsSig = ''
  let lastMarketSig = ''
  const busyIds = new Set()
  let lastPlugins = []
  let marketPlugins = []

  // 顶部双标签切换栏（零大 Hero / 零 5 KPI 卡 / 零嵌套卡片）
  const tabInstalledBtn = el('button', { type: 'button', class: 'al-chip is-active', dataset: { armoryTab: 'installed' } }, '已安装')
  const tabMarketBtn = el('button', { type: 'button', class: 'al-chip', dataset: { armoryTab: 'market' } }, '插件市场')
  const rescanBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, '重扫外部插件')
  const refreshBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, '刷新')
  const topBar = el('div', { class: 'al-toolbar al-armory-topbar' },
    el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, tabInstalledBtn, tabMarketBtn),
    el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, rescanBtn, refreshBtn),
  )

  // 已安装列表（扁平单列行，每行 <= 2 枚胶囊）
  const installedEmpty = el('div', { class: 'al-armory-empty', style: { display: 'none' } }, '当前没有已加载插件。')
  const installedList = el('div', { class: 'al-armory-list' })
  const installedPane = el('div', { class: 'al-armory-pane' }, installedEmpty, installedList)

  // 插件市场页（实时校验状态条，绝无硬编码假绿）
  const trustStripEl = el('div', { class: 'al-mp-trust-strip', dataset: { mpTrustStrip: '1' } }, '正在核验市场签名策略...')
  const marketEmpty = el('div', { class: 'al-armory-empty', style: { display: 'none' } }, '暂无可用市场插件，请刷新目录或检查本地目录缓存。')
  const marketGrid = el('div', { class: 'al-armory-market-grid' })
  const marketPane = el('div', { class: 'al-armory-pane', style: { display: 'none' } }, trustStripEl, marketEmpty, marketGrid)

  // 共享单列右侧详情抽屉（已安装插件）
  const drawerMask = el('div', { class: 'al-armory-drawer-mask is-hidden', 'aria-hidden': 'true' })
  const drTitle = el('strong', { class: 'al-armory-drawer-title' }, '插件详情')
  const drState = el('span', { class: 'al-armory-badge' }, '')
  const drDesc = el('p', { class: 'al-armory-desc' }, '')
  const drMetaBox = el('div', { class: 'al-armory-drawer-kvs' })
  const drErrPre = el('pre', { class: 'al-armory-rootcause al-mono', style: { display: 'none' } }, '')
  const drToggleBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, '启用')
  const drReloadBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, '重载')
  const drCopyErrBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm', style: { display: 'none' } }, '复制错误')
  const drUninstallBtn = el('button', { type: 'button', class: 'al-btn al-btn-danger al-btn-sm', style: { display: 'none' } }, '卸载')
  const drawerEl = el('aside', {
    class: 'al-armory-drawer is-hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': '插件详情', tabindex: '-1',
  },
    el('div', { class: 'al-armory-drawer-hd' },
      el('div', { class: 'al-armory-drawer-hd-left' }, drTitle, drState),
      el('button', { type: 'button', class: 'al-btn al-btn-ghost al-btn-sm', 'aria-label': '关闭详情', onClick: () => closeDrawer() }, '×'),
    ),
    el('div', { class: 'al-armory-drawer-body' },
      drDesc, drMetaBox, drErrPre,
      el('div', { class: 'al-armory-item-acts' }, drToggleBtn, drReloadBtn, drCopyErrBtn, drUninstallBtn),
    ),
  )

  // 共享单一安装确认弹窗（3 步安装：切市场 -> 选插件 -> 确认安装）
  const modalMask = el('div', { class: 'al-armory-drawer-mask is-hidden', 'aria-hidden': 'true' })
  const modalTitle = el('strong', { class: 'al-armory-drawer-title' }, '确认安装插件')
  const modalMeta = el('div', { class: 'al-armory-drawer-kvs' })
  const modalConfirmBtn = el('button', { type: 'button', class: 'al-btn al-btn-primary al-btn-sm' }, '确认安装（默认禁用）')
  const modalEl = el('div', {
    class: 'al-armory-confirm-modal is-hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': '确认安装插件',
  },
    el('div', { class: 'al-armory-drawer-hd' }, modalTitle,
      el('button', { type: 'button', class: 'al-btn al-btn-ghost al-btn-sm', 'aria-label': '取消安装', onClick: () => closeInstallModal() }, '×'),
    ),
    modalMeta,
    el('p', { class: 'al-armory-desc' }, '安装后默认处于禁用状态，不会自动执行代码。请在核对来源与 SHA-256 摘要后手动启用。'),
    el('div', { class: 'al-armory-item-acts' },
      el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => closeInstallModal() }, '取消'),
      modalConfirmBtn,
    ),
  )

  const makeKv = (k, v) => el('div', { class: 'al-armory-drawer-kv' },
    el('span', { class: 'al-muted' }, k),
    el('span', { class: 'al-mono al-armory-drawer-kv-val' }, String(v ?? '--')),
  )

  const switchSubTab = (tab) => {
    activeSubTab = tab === 'market' ? 'market' : 'installed'
    tabInstalledBtn.classList.toggle('is-active', activeSubTab === 'installed')
    tabMarketBtn.classList.toggle('is-active', activeSubTab === 'market')
    installedPane.style.display = activeSubTab === 'installed' ? '' : 'none'
    marketPane.style.display = activeSubTab === 'market' ? '' : 'none'
    rescanBtn.style.display = activeSubTab === 'installed' ? '' : 'none'
    if (activeSubTab === 'market' && !store.state.marketSnap) {
      transport.refreshMarketCatalog?.()
    }
  }

  const closeDrawer = () => {
    selectedDrawerId = ''
    drawerMask.classList.add('is-hidden')
    drawerEl.classList.add('is-hidden')
    drawerMask.setAttribute('aria-hidden', 'true')
  }

  const openDrawer = (p) => {
    selectedDrawerId = p.id
    const [stLbl, stCls] = STATE_LABEL[p.runtimeState] || [p.runtimeState || '未知', 'is-muted']
    setText(drTitle, p.displayName || p.id)
    drState.className = `al-armory-badge ${stCls}`
    setText(drState, stLbl)
    setText(drDesc, p.description || '暂无描述')
    drMetaBox.replaceChildren(
      makeKv('插件 ID', p.id),
      makeKv('版本', p.version || '0.0.0'),
      makeKv('来源', p.source === 'builtin' ? '内置' : '外部扩展'),
      makeKv('依赖 (deps)', Array.isArray(p.deps) && p.deps.length ? p.deps.join(', ') : '无'),
      makeKv('提供 (provides)', Array.isArray(p.provides) && p.provides.length ? p.provides.join(', ') : '无'),
      makeKv('SHA-256', p.sha256 ? `${p.sha256.slice(0, 16)}...` : '--'),
      makeKv('热载修订', String(p.esmRev || 0)),
    )
    lastDrawerErr = String(p.lastError || p.fault?.lastError || '')
    drErrPre.style.display = lastDrawerErr ? '' : 'none'
    drCopyErrBtn.style.display = lastDrawerErr ? '' : 'none'
    setText(drErrPre, lastDrawerErr)
    const active = p.runtimeState === 'active' || p.runtimeState === 'blocked'
    setText(drToggleBtn, active ? '停用' : '启用')
    drUninstallBtn.style.display = p.source === 'external' ? '' : 'none'
    drawerMask.classList.remove('is-hidden')
    drawerEl.classList.remove('is-hidden')
    drawerMask.setAttribute('aria-hidden', 'false')
  }

  const closeInstallModal = () => {
    marketInstallCandidate = null
    modalMask.classList.add('is-hidden')
    modalEl.classList.add('is-hidden')
    modalMask.setAttribute('aria-hidden', 'true')
  }

  const openInstallModal = (p) => {
    marketInstallCandidate = p
    setText(modalTitle, `安装 ${p.displayName || p.id}`)
    const caps = Array.isArray(p.capabilities) && p.capabilities.length ? p.capabilities.join(', ') : '无额外能力'
    const digest = p.integrity?.digest ? `${p.integrity.digest.slice(0, 24)}...` : '--'
    modalMeta.replaceChildren(
      makeKv('插件 ID', p.id),
      makeKv('版本', p.version || '0.0.0'),
      makeKv('信任级别', p.trustLevel || 'community'),
      makeKv('来源', p.source?.repo || '官方市场'),
      makeKv('能力声明', caps),
      makeKv('SHA-256', digest),
    )
    modalMask.classList.remove('is-hidden')
    modalEl.classList.remove('is-hidden')
    modalMask.setAttribute('aria-hidden', 'false')
  }

  const runPluginAction = async (id, action) => {
    if (!id || busyIds.has(id)) return
    busyIds.add(id)
    try {
      const r = await transport.postAction(`/__alice/plugins/${encodeURIComponent(id)}/${action}`, {})
      if (r?.ok) {
        store.showToast(`${id} 已${action === 'start' ? '启用' : action === 'stop' ? '停用' : '重载'}`)
        await transport.refreshPlugins(true)
      } else {
        store.showToast(fmtErr('操作失败', r?.error || '未知错误'))
      }
    } finally {
      busyIds.delete(id)
    }
  }

  tabInstalledBtn.addEventListener('click', () => switchSubTab('installed'))
  tabMarketBtn.addEventListener('click', () => switchSubTab('market'))
  drawerMask.addEventListener('click', closeDrawer)
  modalMask.addEventListener('click', closeInstallModal)

  rescanBtn.addEventListener('click', async () => {
    rescanBtn.disabled = true
    const r = await transport.postAction('/__alice/plugins/rescan', {})
    rescanBtn.disabled = false
    store.showToast(r?.ok ? `扫描完成（新增 ${r.added?.length || 0} / 更新 ${r.updated?.length || 0}）` : fmtErr('扫描失败', r?.error))
    transport.refreshPlugins(true)
  })
  refreshBtn.addEventListener('click', () => {
    if (activeSubTab === 'market') transport.refreshMarketCatalog?.()
    else transport.refreshPlugins(true)
  })

  drToggleBtn.addEventListener('click', () => {
    const p = lastPlugins.find((x) => x.id === selectedDrawerId)
    if (!p) return
    const active = p.runtimeState === 'active' || p.runtimeState === 'blocked'
    runPluginAction(p.id, active ? 'stop' : 'start')
  })
  drReloadBtn.addEventListener('click', () => { if (selectedDrawerId) runPluginAction(selectedDrawerId, 'reload') })
  drCopyErrBtn.addEventListener('click', async () => {
    if (!lastDrawerErr) return
    const ok = await copyTextSafe(lastDrawerErr)
    store.showToast(ok ? '已复制错误详情' : '复制失败')
  })
  drUninstallBtn.addEventListener('click', async () => {
    if (!selectedDrawerId) return
    const id = selectedDrawerId
    const r = await transport.uninstallMarketPlugin?.(id)
    if (r?.ok) {
      closeDrawer()
      store.showToast(`已卸载 ${id}`)
      transport.refreshPlugins(true)
      transport.refreshMarketCatalog?.()
    } else {
      store.showToast(fmtErr('卸载失败', r?.error || '操作被拒绝'))
    }
  })

  modalConfirmBtn.addEventListener('click', async () => {
    if (!marketInstallCandidate) return
    const target = marketInstallCandidate
    modalConfirmBtn.disabled = true
    const r = await transport.installMarketPlugin?.({ id: target.id, pluginEntry: target, version: target.version || '' })
    modalConfirmBtn.disabled = false
    if (r?.ok) {
      closeInstallModal()
      store.showToast(`已安装 ${target.id}（默认禁用），请手动启用`)
      await Promise.all([transport.refreshMarketCatalog?.(), transport.refreshPlugins(true)])
    } else {
      store.showToast(fmtErr('安装失败', r?.error || '校验未通过或安装器未就绪'))
    }
  })

  const renderInstalled = (state) => {
    const snap = state.pluginsSnap
    const plugins = Array.isArray(snap?.plugins) ? snap.plugins : []
    lastPlugins = plugins
    const sig = plugins.map((p) => `${p.id}:${p.runtimeState}:${p.version}:${p.lastError ? 1 : 0}`).join('|')
    if (sig === lastPluginsSig) return
    lastPluginsSig = sig

    if (!plugins.length) {
      installedEmpty.style.display = ''
      installedList.replaceChildren()
      return
    }
    installedEmpty.style.display = 'none'
    const nodes = plugins.map((p) => {
      const [stLbl, stCls] = STATE_LABEL[p.runtimeState] || [p.runtimeState || '未知', 'is-muted']
      const isRunning = p.runtimeState === 'active' || p.runtimeState === 'blocked'
      const actBtn = el('button', {
        type: 'button',
        class: isRunning ? 'al-btn al-btn-sm' : 'al-btn al-btn-primary al-btn-sm',
        onClick: (e) => { e.stopPropagation(); runPluginAction(p.id, isRunning ? 'stop' : 'start') },
      }, isRunning ? '停用' : '启用')
      const detailBtn = el('button', {
        type: 'button',
        class: 'al-btn al-btn-ghost al-btn-sm',
        onClick: (e) => { e.stopPropagation(); openDrawer(p) },
      }, '详情')

      // 严格 <= 2 枚胶囊/行：状态胶囊 + 来源标签
      return el('div', { class: 'al-armory-item al-armory-row', onClick: () => openDrawer(p) },
        el('div', { class: 'al-armory-row-main' },
          el('div', { class: 'al-armory-item-title' },
            el('strong', {}, p.displayName || p.id),
            el('span', { class: 'al-muted al-mono' }, `v${p.version || '0.0.0'}`),
          ),
          el('p', { class: 'al-armory-desc' }, p.description || p.id),
        ),
        el('div', { class: 'al-armory-row-meta' },
          el('span', { class: `al-armory-badge ${stCls}` }, stLbl),
          el('div', { class: 'al-armory-item-acts' }, detailBtn, actBtn),
        ),
      )
    })
    installedList.replaceChildren(...nodes)

    if (selectedDrawerId) {
      const found = plugins.find((x) => x.id === selectedDrawerId)
      if (found) openDrawer(found)
      else closeDrawer()
    }
  }

  const renderMarket = (state) => {
    const m = state.marketSnap
    const loading = Boolean(state.marketLoading)
    const sig = JSON.stringify([loading, m?.revision, m?.pinnedKeyIds, (m?.plugins || []).map((p) => `${p.id}:${p.installed}:${p.enabled}:${p.version}`)])
    if (sig === lastMarketSig) return
    lastMarketSig = sig

    if (!m && loading) {
      setText(trustStripEl, '正在读取市场目录与签名策略...')
      return
    }
    if (!m) {
      setText(trustStripEl, '市场目录待同步 · 切到「插件市场」或点「刷新」获取')
      return
    }
    const keys = Array.isArray(m.pinnedKeyIds) && m.pinnedKeyIds.length ? m.pinnedKeyIds.join(', ') : '未配置'
    const pol = m.securityPolicy || {}
    setText(trustStripEl, `信任根: ${keys} · ${String(pol.algorithm || 'ed25519').toUpperCase()} / ${String(pol.integrity || 'sha256').toUpperCase()} · ${pol.dnsPinned ? 'DNS 钉扎' : '标准'}`)

    marketPlugins = Array.isArray(m.plugins) ? m.plugins : []
    if (!marketPlugins.length) {
      marketEmpty.style.display = ''
      marketGrid.replaceChildren()
      return
    }
    marketEmpty.style.display = 'none'
    const cards = marketPlugins.map((p) => {
      const actionBtn = p.installed
        ? el('button', {
            type: 'button',
            class: 'al-btn al-btn-sm',
            onClick: async () => {
              const r = p.enabled ? await transport.disableMarketPlugin?.(p.id) : await transport.enableMarketPlugin?.(p.id)
              store.showToast(r?.ok ? `${p.id} 已${p.enabled ? '禁用' : '启用'}` : fmtErr('操作失败', r?.error))
              transport.refreshMarketCatalog?.()
              transport.refreshPlugins(true)
            },
          }, p.enabled ? '禁用' : '启用')
        : el('button', {
            type: 'button',
            class: 'al-btn al-btn-primary al-btn-sm',
            onClick: () => openInstallModal(p),
          }, '安装')

      return el('div', { class: 'al-armory-item al-armory-market-item' },
        el('div', { class: 'al-armory-item-top' },
          el('div', { class: 'al-armory-item-title' },
            el('strong', {}, p.displayName || p.id),
            el('span', { class: 'al-muted al-mono' }, `v${p.version || '0.0.0'}`),
          ),
          el('span', { class: 'al-armory-badge is-ok' }, p.trustLevel || 'community'),
        ),
        el('p', { class: 'al-armory-desc' }, p.description || p.id),
        el('div', { class: 'al-armory-item-acts' }, actionBtn),
      )
    })
    marketGrid.replaceChildren(...cards)
  }

  root.append(topBar, installedPane, marketPane, drawerMask, drawerEl, modalMask, modalEl)

  return {
    el: root,
    render(state) {
      renderInstalled(state)
      renderMarket(state)
    },
    handleEscape() {
      if (marketInstallCandidate) { closeInstallModal(); return true }
      if (selectedDrawerId) { closeDrawer(); return true }
      return false
    },
    dispose() {
      busyIds.clear()
      selectedDrawerId = ''
      marketInstallCandidate = null
    },
  }
}
