/* THZH：上吧爱丽丝！v23.0 — AL-1S 武装舱与 Cordis 插件生态视图（Keyed 稳定节点复用 + 事件委托，零 innerHTML，严格 WCAG AA） */
import { copyTextSafe, el, humanizeError, setText } from '../dom-patch.mjs'

const CATEGORY_META = [
  { key: 'flagship', title: '旗舰武装 · Flagship', sub: '光之剑·穿甲弹核心穿透引擎（支持子插件动态追加第 13+ 条 FST 轨道）' },
  { key: 'core', title: '生态桥接 · Agent Bridges', sub: '零宿主文件破坏收编外部 Agent（DSH 光之剑重写插件与 :50100 代理数据面联动）' },
  { key: 'gui', title: 'GUI 界面插件 · Surfaces', sub: 'GUI 皆插件：独立控制台与 IDE 桌面灵宠均可热插拔，停用后微内核保持 Headless 运行' },
  { key: 'feature', title: '核心功能插件 · Modules', sub: '雷达看板、端口观测、网络智联与 Token 遥测按需装配' },
  { key: 'external', title: '外部扩展插件 · Extensions', sub: '从本地扩展目录热发现的自定义 ESM 插件（声明式卡片安全渲染）' },
]

const STATE_LABEL = {
  active: ['运行中', 'is-ok'],
  blocked: ['依赖挂起', 'is-warn'],
  stopped: ['已停用', 'is-muted'],
  quarantined: ['熔断隔离', 'is-danger'],
  error: ['异常', 'is-danger'],
}

const KPI_DEFS = [
  { key: 'active', label: '已激活插件', tone: 'is-ok' },
  { key: 'pipe', label: 'RCU 快照版本', tone: 'is-accent' },
  { key: 'tracks', label: '穿甲弹轨道数', tone: 'is-ok' },
  { key: 'surfaces', label: 'GUI 宿主面', tone: '' },
  { key: 'quar', label: '熔断隔离', tone: '' },
]

const CONSOLE_RECOVERY_CMD = 'POST /__alice/plugins/console/start'

function fmtErrorToast(prefix, raw) {
  const h = humanizeError(raw)
  return `${prefix}：${h.title}（${h.cause}）`
}

function getDownstreamDependents(plugin, allPlugins) {
  const provs = new Set(Array.isArray(plugin.provides) ? plugin.provides : [])
  if (!provs.size) return []
  const out = []
  for (const other of allPlugins) {
    if (other.id === plugin.id) continue
    if (other.runtimeState !== 'active' && other.runtimeState !== 'blocked') continue
    const deps = Array.isArray(other.deps) ? other.deps : []
    if (deps.some((d) => provs.has(d))) {
      out.push(other.displayName || other.id)
    }
  }
  return out
}

function reconcileOrder(container, orderedNodes) {
  let cursor = container.firstElementChild
  for (let i = 0; i < orderedNodes.length; i++) {
    const target = orderedNodes[i]
    if (target === cursor) {
      cursor = cursor.nextElementSibling
    } else {
      container.insertBefore(target, cursor)
    }
  }
}

export function createArmoryView({ store, transport }) {
  const root = document.createElement('section')
  root.className = 'al-view al-armory-view'

  const hero = document.createElement('div')
  hero.className = 'al-card al-armory-hero'
  const heroLeft = document.createElement('div')
  heroLeft.className = 'al-armory-hero-meta'
  const heroTitle = el('h3', { class: 'al-card-title' }, 'AL-1S Cordis 微内核 · 武装舱')
  const heroSub = el('p', { class: 'al-muted' }, '加载中...')
  heroLeft.append(heroTitle, heroSub)

  const heroActs = document.createElement('div')
  heroActs.className = 'al-armory-hero-acts'
  const rescanBtn = el('button', { type: 'button', class: 'al-btn al-btn-primary al-btn-sm' }, '重扫外部插件')
  const refreshBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, '刷新状态')
  heroActs.append(rescanBtn, refreshBtn)
  hero.append(heroLeft, heroActs)

  // esmRev >= 32 热载内存提醒条
  const esmWarnBar = document.createElement('div')
  esmWarnBar.className = 'al-armory-warn-bar'
  esmWarnBar.style.display = 'none'
  const esmWarnTxt = el('span', {}, '')
  esmWarnBar.append(esmWarnTxt)

  // 持久 KPI 槽（零重建）
  const kpiRow = document.createElement('div')
  kpiRow.className = 'al-armory-kpis'
  const kpiRefs = new Map()
  for (const def of KPI_DEFS) {
    const valEl = el('b', { class: `al-mono al-armory-kpi-val ${def.tone}` }, '--')
    const box = el('div', { class: 'al-armory-kpi', dataset: { kpiKey: def.key } },
      el('span', { class: 'al-armory-kpi-lbl' }, def.label),
      valEl,
    )
    kpiRow.append(box)
    kpiRefs.set(def.key, valEl)
  }

  // 持久分组容器（零重建）
  const sectionsBox = document.createElement('div')
  sectionsBox.className = 'al-armory-sections'
  const sectionRefs = new Map()
  for (const cat of CATEGORY_META) {
    const emptyEl = el('div', { class: 'al-armory-empty' }, '该槽位当前无已注册插件')
    const gridEl = el('div', { class: 'al-armory-grid' })
    const secEl = el('div', { class: 'al-card al-armory-group', dataset: { catKey: cat.key } },
      el('div', { class: 'al-armory-group-hd' },
        el('strong', {}, cat.title),
        el('span', { class: 'al-muted' }, cat.sub),
      ),
      emptyEl,
      gridEl,
    )
    sectionsBox.append(secEl)
    sectionRefs.set(cat.key, { secEl, emptyEl, gridEl })
  }

  // 实时编译轨道矩阵（Keyed 复用）
  const tracksCard = document.createElement('div')
  tracksCard.className = 'al-card'
  const tracksTitle = el('h4', { class: 'al-card-title' }, '光之剑·穿甲弹 · 实时编译轨道矩阵')
  const tracksGrid = document.createElement('div')
  tracksGrid.className = 'al-armory-tracks'
  const tracksEmpty = el('span', { class: 'al-muted' }, '「光之剑·穿甲弹」当前未激活，代理运行在纯透明直通模式。')
  tracksGrid.append(tracksEmpty)
  tracksCard.append(tracksTitle, tracksGrid)

  // 声明式卡片区（Keyed 复用）
  const cardsBox = document.createElement('div')
  cardsBox.className = 'al-armory-ext-cards'

  // Armory v2 单列右侧滑出详情抽屉（零 innerHTML / 零 SVG DAG 膨胀 / 焦点精确归还）
  const drawerMask = el('div', {
    class: 'al-armory-drawer-mask is-hidden',
    dataset: { drawerAct: 'close' },
    'aria-hidden': 'true',
  })
  const drawerEl = el('aside', {
    class: 'al-armory-drawer is-hidden',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '插件详情',
    'aria-hidden': 'true',
    tabindex: '-1',
  })
  const drTitleEl = el('strong', { class: 'al-armory-drawer-title' }, '插件详情')
  const drBadgeEl = el('span', { class: 'al-armory-badge' }, '')
  const drCloseBtn = el('button', {
    type: 'button',
    class: 'al-btn al-btn-ghost al-btn-sm',
    title: '关闭详情抽屉 (Esc)',
    'aria-label': '关闭详情抽屉',
    dataset: { drawerAct: 'close' },
  }, '×')
  const drHead = el('div', { class: 'al-armory-drawer-hd' },
    el('div', { class: 'al-armory-drawer-hd-left' }, drTitleEl, drBadgeEl),
    drCloseBtn,
  )

  const drDescEl = el('p', { class: 'al-armory-desc' }, '')
  const makeKvRow = (label) => {
    const val = el('span', { class: 'al-mono al-armory-drawer-kv-val' }, '--')
    const row = el('div', { class: 'al-armory-drawer-kv' },
      el('span', { class: 'al-muted' }, label),
      val,
    )
    return { row, val }
  }
  const drIdMeta = {
    id: makeKvRow('插件 ID'),
    version: makeKvRow('版本'),
    source: makeKvRow('来源'),
    category: makeKvRow('分类'),
    esmRev: makeKvRow('热载修订 (esmRev)'),
    filePath: makeKvRow('外部路径'),
  }
  const drIdentitySec = el('div', { class: 'al-armory-drawer-sec' },
    el('h4', { class: 'al-armory-drawer-sec-hd' }, '身份信息'),
    el('div', { class: 'al-armory-drawer-kvs' },
      drIdMeta.id.row,
      drIdMeta.version.row,
      drIdMeta.source.row,
      drIdMeta.category.row,
      drIdMeta.esmRev.row,
      drIdMeta.filePath.row,
    ),
  )

  // 依赖关系纯文本图谱
  const drDepMeta = {
    provides: makeKvRow('provides'),
    deps: makeKvRow('deps'),
    optionalDeps: makeKvRow('optionalDeps'),
    missingDeps: makeKvRow('missingDeps'),
    downstream: makeKvRow('下游受影响插件'),
  }
  const drDepGraphEl = el('pre', { class: 'al-armory-dep-pre al-mono' }, '')
  const drDepsSec = el('div', { class: 'al-armory-drawer-sec' },
    el('h4', { class: 'al-armory-drawer-sec-hd' }, '依赖关系图谱（纯文本）'),
    el('div', { class: 'al-armory-drawer-kvs' },
      drDepMeta.provides.row,
      drDepMeta.deps.row,
      drDepMeta.optionalDeps.row,
      drDepMeta.missingDeps.row,
      drDepMeta.downstream.row,
    ),
    drDepGraphEl,
  )

  // 完整通用 KV metrics 表格
  const drMetricsEmpty = el('div', { class: 'al-armory-drawer-empty' }, '暂无运行时指标')
  const drMetricsBody = el('tbody', {})
  const drMetricsTable = el('table', { class: 'al-armory-metrics-table' },
    el('thead', {},
      el('tr', {}, el('th', {}, '指标键'), el('th', {}, '当前值')),
    ),
    drMetricsBody,
  )
  const drMetricsSec = el('div', { class: 'al-armory-drawer-sec' },
    el('h4', { class: 'al-armory-drawer-sec-hd' }, '运行时指标 (Metrics)'),
    drMetricsEmpty,
    drMetricsTable,
  )

  // 熔断 / lastError 诊断区
  const drDiagEmpty = el('div', { class: 'al-armory-drawer-empty' }, '当前运行健康，无熔断或错误记录。')
  const drDiagPre = el('pre', { class: 'al-armory-rootcause al-mono' }, '')
  const drCopyErrBtn = el('button', {
    type: 'button',
    class: 'al-btn al-btn-sm',
    dataset: { drawerAct: 'copy-err' },
  }, '复制错误信息')
  const drToggleBtn = el('button', {
    type: 'button',
    class: 'al-btn al-btn-sm',
    dataset: { drawerAct: 'toggle' },
  }, '启用')
  const drReloadBtn = el('button', {
    type: 'button',
    class: 'al-btn al-btn-sm',
    dataset: { drawerAct: 'reload' },
  }, '安全重载')
  const drDiagActs = el('div', { class: 'al-armory-item-acts' }, drCopyErrBtn, drReloadBtn, drToggleBtn)
  const drDiagSec = el('div', { class: 'al-armory-drawer-sec' },
    el('h4', { class: 'al-armory-drawer-sec-hd' }, '熔断 / 错误诊断'),
    drDiagEmpty,
    drDiagPre,
    drDiagActs,
  )

  const drBody = el('div', { class: 'al-armory-drawer-body' },
    drDescEl, drIdentitySec, drDepsSec, drMetricsSec, drDiagSec,
  )
  drawerEl.append(drHead, drBody)

  // Phase 5C-1 插件市场供应链安全信任条（纯 DOM el() + setText()，零 innerHTML）
  const mpTrustKeyEl = el('code', { class: 'al-mono' }, 'thzh-alice-2026-ed25519-1')
  const mpTrustStatusEl = el('span', { class: 'al-pill is-ok' }, 'Ed25519 · SHA-256 · DNS-Pinned · Fail-Closed')
  const mpTrustVerifyBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, '核验信任根')
  const mpTrustStrip = el('div', { class: 'al-card al-mp-trust-strip', dataset: { mpTrustStrip: '1' } },
    el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap' },
      el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        el('strong', { style: 'font-size:13px' }, '插件市场供应链信任根'),
        mpTrustKeyEl,
        mpTrustStatusEl,
      ),
      mpTrustVerifyBtn,
    ),
  )
  const onMpVerify = async () => {
    mpTrustVerifyBtn.disabled = true
    const r = await transport.fetchJson('/__alice/marketplace/catalog')
    mpTrustVerifyBtn.disabled = false
    if (r?.ok) {
      const kList = Array.isArray(r.pinnedKeyIds) && r.pinnedKeyIds.length ? r.pinnedKeyIds.join(', ') : 'thzh-alice-2026-ed25519-1'
      setText(mpTrustKeyEl, kList)
      setText(mpTrustStatusEl, 'Ed25519 · SHA-256 · DNS-Pinned · Fail-Closed')
      store.showToast(`供应链信任根已核验（${r.officialKeysCount || 1} 枚钉扎公钥）`)
    } else {
      store.showToast(fmtErrorToast('信任根核验失败', r?.error || '控制面不可用'))
    }
  }
  mpTrustVerifyBtn.addEventListener('click', onMpVerify)

  root.append(hero, mpTrustStrip, esmWarnBar, kpiRow, sectionsBox, tracksCard, cardsBox, drawerMask, drawerEl)

  // 稳定节点缓存 & UI 临时状态
  const pluginNodeMap = new Map() // pluginId -> refs
  const trackNodeMap = new Map()  // trackId -> refs
  const cardNodeMap = new Map()   // cardId -> refs
  const drMetricRowMap = new Map() // key -> { tr, kTd, vTd }
  const confirmStopIds = new Set()
  const busyIds = new Set()
  let lastPluginsById = new Map()
  let lastAllPlugins = []
  let lastCardsById = new Map()
  let lastRenderedRev = -1
  let lastSnapRef = null
  let selectedDrawerId = ''
  let lastDrawerTriggerBtn = null
  let lastDrawerErrText = ''

  const createPluginRefs = (pluginId) => {
    const titleEl = el('strong', {}, '')
    const idEl = el('code', { class: 'al-mono al-armory-id' }, '')
    const badgeEl = el('span', { class: 'al-armory-badge' }, '')
    const top = el('div', { class: 'al-armory-item-top' },
      el('div', { class: 'al-armory-item-title' }, titleEl, idEl),
      badgeEl,
    )
    const descEl = el('p', { class: 'al-armory-desc' }, '')
    const tagsEl = el('div', { class: 'al-armory-tags' })
    const metricsEl = el('div', { class: 'al-armory-metrics' })
    const errEl = el('div', { class: 'al-armory-err' })
    const rootCauseEl = el('div', { class: 'al-armory-rootcause al-mono' })

    const confirmBox = el('div', { class: 'al-armory-confirm' })
    const confirmText = el('div', {}, '')
    const confirmCmd = el('code', { class: 'al-mono al-armory-confirm-cmd' }, CONSOLE_RECOVERY_CMD)
    const copyCmdBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-sm',
      dataset: { act: 'copy-cmd', pluginId },
    }, '复制恢复命令')
    const confirmOkBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-danger al-btn-sm',
      dataset: { act: 'confirm-stop', pluginId },
    }, '确认停用')
    const confirmCancelBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-ghost al-btn-sm',
      dataset: { act: 'cancel-stop', pluginId },
    }, '取消')
    const confirmActs = el('div', { class: 'al-armory-confirm-acts' }, confirmOkBtn, copyCmdBtn, confirmCancelBtn)
    confirmBox.append(confirmText, confirmCmd, confirmActs)
    confirmBox.style.display = 'none'

    const toggleBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-sm',
      dataset: { act: 'toggle', pluginId },
    }, '启用')
    const reloadBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-sm',
      dataset: { act: 'reload', pluginId },
    }, '热重载')
    const detailBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-ghost al-btn-sm',
      dataset: { act: 'detail', pluginId },
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
    }, '详情')
    const acts = el('div', { class: 'al-armory-item-acts' }, toggleBtn, reloadBtn, detailBtn)

    const card = el('div', { class: 'al-armory-item', dataset: { alKey: pluginId, pluginId } },
      top, descEl, tagsEl, metricsEl, errEl, rootCauseEl, confirmBox, acts,
    )
    return {
      card, titleEl, idEl, badgeEl, descEl, tagsEl, metricsEl,
      errEl, rootCauseEl, confirmBox, confirmText, confirmCmd, copyCmdBtn,
      confirmOkBtn, toggleBtn, reloadBtn, detailBtn,
      tagMap: new Map(),
      metricMap: new Map(),
      lastTagsSig: '',
      lastMetricsSig: '',
    }
  }

  const updatePluginRefs = (refs, p, allPlugins) => {
    const isBusy = busyIds.has(p.id)
    const isRunning = p.runtimeState === 'active' || p.runtimeState === 'blocked'
    const wantConfirm = confirmStopIds.has(p.id) && isRunning

    const nextCardCls = `al-armory-item is-${p.runtimeState}`
    if (refs.card.className !== nextCardCls) refs.card.className = nextCardCls

    setText(refs.titleEl, p.displayName || p.id)
    setText(refs.idEl, `${p.id} v${p.version || '?'}${Number(p.esmRev || 0) > 0 ? ` · rev#${p.esmRev}` : ''}`)
    const [stLabel, stCls] = STATE_LABEL[p.runtimeState] || [p.runtimeState || 'unknown', '']
    const nextBadgeCls = `al-armory-badge ${stCls}`
    if (refs.badgeEl.className !== nextBadgeCls) refs.badgeEl.className = nextBadgeCls
    setText(refs.badgeEl, stLabel)
    setText(refs.descEl, p.description || '')

    // 标签 Keyed 更新
    const provs = Array.isArray(p.provides) ? p.provides : []
    const deps = Array.isArray(p.deps) ? p.deps : []
    const missSet = new Set(Array.isArray(p.missingDeps) ? p.missingDeps : [])
    const tagsSig = `${provs.join(',')}|${deps.map((d) => (missSet.has(d) ? '!' : '') + d).join(',')}`
    if (tagsSig !== refs.lastTagsSig) {
      refs.lastTagsSig = tagsSig
      const tagItems = []
      for (const prov of provs) tagItems.push({ k: `p:${prov}`, cls: 'al-armory-tag is-prov', txt: `提供 ${prov}` })
      for (const dep of deps) {
        const miss = missSet.has(dep)
        tagItems.push({ k: `d:${dep}`, cls: `al-armory-tag ${miss ? 'is-miss' : ''}`, txt: `${miss ? '缺少 ' : '依赖 '}${dep}` })
      }
      const nextKeys = new Set()
      const nodes = []
      for (const it of tagItems) {
        nextKeys.add(it.k)
        let n = refs.tagMap.get(it.k)
        if (!n) {
          n = el('span', { class: it.cls }, it.txt)
          refs.tagMap.set(it.k, n)
        } else {
          if (n.className !== it.cls) n.className = it.cls
          setText(n, it.txt)
        }
        nodes.push(n)
      }
      for (const [k, n] of refs.tagMap) {
        if (!nextKeys.has(k)) { n.remove(); refs.tagMap.delete(k) }
      }
      reconcileOrder(refs.tagsEl, nodes)
      refs.tagsEl.style.display = nodes.length ? '' : 'none'
    }

    // 通用 metrics KV 渲染（不硬编码仅读 totalTracks）
    const mEntries = p.metrics && typeof p.metrics === 'object'
      ? Object.entries(p.metrics).filter(([, v]) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      : []
    const mSig = mEntries.map(([k, v]) => `${k}=${v}`).join('|')
    if (mSig !== refs.lastMetricsSig) {
      refs.lastMetricsSig = mSig
      const nextKeys = new Set()
      const nodes = []
      for (const [k, v] of mEntries) {
        nextKeys.add(k)
        let entry = refs.metricMap.get(k)
        if (!entry) {
          const valB = el('b', { class: 'al-mono' }, String(v))
          const node = el('span', { class: 'al-armory-metric-kv' }, el('span', {}, k), valB)
          entry = { node, valB }
          refs.metricMap.set(k, entry)
        } else {
          setText(entry.valB, String(v))
        }
        nodes.push(entry.node)
      }
      for (const [k, entry] of refs.metricMap) {
        if (!nextKeys.has(k)) { entry.node.remove(); refs.metricMap.delete(k) }
      }
      reconcileOrder(refs.metricsEl, nodes)
      refs.metricsEl.style.display = nodes.length ? '' : 'none'
    }

    // 故障 / 熔断隔离完整根因块
    const isQuar = p.runtimeState === 'quarantined'
    const errText = p.lastError ? String(p.lastError) : ''
    const rootReason = [
      p.quarantineReason ? `熔断原因：${p.quarantineReason}` : '',
      errText ? `错误详情：${errText}` : '',
      p.errorStack ? `堆栈：\n${p.errorStack}` : '',
    ].filter(Boolean).join('\n')

    if (isQuar && rootReason) {
      refs.errEl.style.display = 'none'
      refs.rootCauseEl.style.display = ''
      setText(refs.rootCauseEl, rootReason)
    } else if (errText) {
      refs.rootCauseEl.style.display = 'none'
      refs.errEl.style.display = ''
      setText(refs.errEl, `故障/阻塞：${errText}`)
    } else {
      refs.errEl.style.display = 'none'
      refs.rootCauseEl.style.display = 'none'
    }

    // 内联双步确认框（console 停用恢复命令 + 下游依赖提示）
    if (wantConfirm) {
      const dependents = getDownstreamDependents(p, allPlugins)
      const msgs = []
      if (p.id === 'console') {
        msgs.push('停用 console 将切换至 Headless 模式，也可通过 /__alice/safe-boot 紧急恢复。')
      }
      if (dependents.length) {
        msgs.push(`将影响依赖方：${dependents.join('、')}`)
      }
      setText(refs.confirmText, msgs.join(' ') || `确认停用 ${p.displayName || p.id}？`)
      refs.confirmCmd.style.display = p.id === 'console' ? '' : 'none'
      refs.copyCmdBtn.style.display = p.id === 'console' ? '' : 'none'
      refs.confirmOkBtn.disabled = isBusy
      refs.confirmBox.style.display = ''
    } else {
      refs.confirmBox.style.display = 'none'
    }

    const nextToggleCls = `al-btn al-btn-sm ${isRunning ? '' : 'al-btn-primary'}`
    if (refs.toggleBtn.className !== nextToggleCls) refs.toggleBtn.className = nextToggleCls
    setText(refs.toggleBtn, isRunning ? '停用' : (isQuar ? '解除隔离并启动' : '启用'))
    refs.toggleBtn.disabled = isBusy
    refs.reloadBtn.disabled = isBusy
    refs.detailBtn.setAttribute('aria-expanded', selectedDrawerId === p.id ? 'true' : 'false')
  }

  const fmtList = (arr) => (Array.isArray(arr) && arr.length ? arr.join(', ') : '无')

  const getAllDownstreamDependents = (plugin, allPlugins) => {
    const provs = new Set(Array.isArray(plugin.provides) ? plugin.provides : [])
    if (!provs.size) return []
    const out = []
    for (const other of allPlugins) {
      if (other.id === plugin.id) continue
      const reqs = Array.isArray(other.deps) ? other.deps : []
      const opts = Array.isArray(other.optionalDeps) ? other.optionalDeps : []
      if (reqs.some((d) => provs.has(d))) {
        out.push(`${other.displayName || other.id} (${other.runtimeState || 'unknown'})`)
      } else if (opts.some((d) => provs.has(d))) {
        out.push(`${other.displayName || other.id} [可选 · ${other.runtimeState || 'unknown'}]`)
      }
    }
    return out
  }

  const syncDrawer = () => {
    const p = selectedDrawerId ? lastPluginsById.get(selectedDrawerId) : null
    if (!p) {
      drawerMask.classList.add('is-hidden')
      drawerMask.setAttribute('aria-hidden', 'true')
      drawerEl.classList.add('is-hidden')
      drawerEl.setAttribute('aria-hidden', 'true')
      return
    }
    drawerMask.classList.remove('is-hidden')
    drawerMask.setAttribute('aria-hidden', 'false')
    drawerEl.classList.remove('is-hidden')
    drawerEl.setAttribute('aria-hidden', 'false')

    const isBusy = busyIds.has(p.id)
    const isRunning = p.runtimeState === 'active' || p.runtimeState === 'blocked'
    const isQuar = p.runtimeState === 'quarantined'
    const [stLabel, stCls] = STATE_LABEL[p.runtimeState] || [p.runtimeState || 'unknown', '']

    setText(drTitleEl, p.displayName || p.id)
    drBadgeEl.className = `al-armory-badge ${stCls}`
    setText(drBadgeEl, stLabel)
    setText(drDescEl, p.description || '该插件暂无描述。')

    setText(drIdMeta.id.val, p.id)
    setText(drIdMeta.version.val, p.version ? `v${p.version}` : '未知')
    setText(drIdMeta.source.val, p.source || (p.category === 'external' ? 'external' : 'builtin'))
    setText(drIdMeta.category.val, p.category || '--')
    setText(drIdMeta.esmRev.val, Number(p.esmRev || 0) > 0 ? `#${p.esmRev}` : '0（未热载）')
    const hasFile = Boolean(p.filePath)
    drIdMeta.filePath.row.style.display = hasFile ? '' : 'none'
    if (hasFile) setText(drIdMeta.filePath.val, p.filePath)

    const provs = Array.isArray(p.provides) ? p.provides : []
    const deps = Array.isArray(p.deps) ? p.deps : []
    const optDeps = Array.isArray(p.optionalDeps) ? p.optionalDeps : []
    const missDeps = Array.isArray(p.missingDeps) ? p.missingDeps : []
    const downstream = getAllDownstreamDependents(p, lastAllPlugins)

    setText(drDepMeta.provides.val, fmtList(provs))
    setText(drDepMeta.deps.val, fmtList(deps))
    setText(drDepMeta.optionalDeps.val, fmtList(optDeps))
    setText(drDepMeta.missingDeps.val, fmtList(missDeps))
    drDepMeta.missingDeps.val.className = `al-mono al-armory-drawer-kv-val ${missDeps.length ? 'is-warn' : ''}`
    setText(drDepMeta.downstream.val, fmtList(downstream))

    const graphLines = [
      `上游必需: ${deps.length ? deps.map((d) => (missDeps.includes(d) ? `[缺] ${d}` : d)).join(' , ') : '(无)'}`,
      `上游可选: ${optDeps.length ? optDeps.join(' , ') : '(无)'}`,
      `   ↓`,
      `当前节点: [${p.id}]  (状态: ${p.runtimeState || 'unknown'})`,
      `   ↓ 导出: ${provs.length ? provs.join(' , ') : '(无)'}`,
      `下游影响: ${downstream.length ? downstream.join(' , ') : '(无)'}`,
    ]
    setText(drDepGraphEl, graphLines.join('\n'))

    // 完整通用 KV metrics 表格（Keyed 行复用）
    const mEntries = p.metrics && typeof p.metrics === 'object'
      ? Object.entries(p.metrics).map(([k, v]) => [
          k,
          v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '--'),
        ])
      : []
    if (mEntries.length === 0) {
      drMetricsEmpty.style.display = ''
      drMetricsTable.style.display = 'none'
    } else {
      drMetricsEmpty.style.display = 'none'
      drMetricsTable.style.display = ''
      const nextKeys = new Set()
      const rows = []
      for (const [k, v] of mEntries) {
        nextKeys.add(k)
        let entry = drMetricRowMap.get(k)
        if (!entry) {
          const kTd = el('td', { class: 'al-mono' }, k)
          const vTd = el('td', { class: 'al-mono' }, v)
          const tr = el('tr', {}, kTd, vTd)
          entry = { tr, kTd, vTd }
          drMetricRowMap.set(k, entry)
        } else {
          setText(entry.vTd, v)
        }
        rows.push(entry.tr)
      }
      for (const [k, entry] of drMetricRowMap) {
        if (!nextKeys.has(k)) { entry.tr.remove(); drMetricRowMap.delete(k) }
      }
      reconcileOrder(drMetricsBody, rows)
    }

    // 诊断与安全动作
    lastDrawerErrText = [
      p.quarantineReason ? `熔断原因：${p.quarantineReason}` : '',
      p.lastError ? `错误详情：${p.lastError}` : '',
      p.errorStack ? `堆栈：\n${p.errorStack}` : '',
    ].filter(Boolean).join('\n')

    if (lastDrawerErrText) {
      drDiagEmpty.style.display = 'none'
      drDiagPre.style.display = ''
      setText(drDiagPre, lastDrawerErrText)
      drCopyErrBtn.style.display = ''
    } else {
      drDiagEmpty.style.display = ''
      drDiagPre.style.display = 'none'
      drCopyErrBtn.style.display = 'none'
    }

    drToggleBtn.className = `al-btn al-btn-sm ${isRunning ? '' : 'al-btn-primary'}`
    setText(drToggleBtn, isRunning ? '停用' : (isQuar ? '解除隔离并启动' : '启用'))
    drToggleBtn.disabled = isBusy
    drReloadBtn.disabled = isBusy
  }

  const openDrawer = (pluginId, triggerBtn = null) => {
    selectedDrawerId = pluginId
    lastDrawerTriggerBtn = triggerBtn || pluginNodeMap.get(pluginId)?.detailBtn || null
    for (const [id, refs] of pluginNodeMap) {
      refs.detailBtn.setAttribute('aria-expanded', id === pluginId ? 'true' : 'false')
    }
    syncDrawer()
    drCloseBtn.focus()
  }

  const handleEscape = () => {
    if (!selectedDrawerId) return false
    const restoreBtn = lastDrawerTriggerBtn || pluginNodeMap.get(selectedDrawerId)?.detailBtn || null
    selectedDrawerId = ''
    lastDrawerTriggerBtn = null
    for (const refs of pluginNodeMap.values()) {
      refs.detailBtn.setAttribute('aria-expanded', 'false')
    }
    syncDrawer()
    if (restoreBtn && typeof restoreBtn.focus === 'function') {
      restoreBtn.focus()
    }
    return true
  }

  const doStopStart = async (p, isRunning) => {
    busyIds.add(p.id)
    confirmStopIds.delete(p.id)
    render(true)
    const r = await transport.postAction(`/__alice/plugins/${encodeURIComponent(p.id)}/${isRunning ? 'stop' : 'start'}`, {})
    await transport.refreshPlugins(true)
    busyIds.delete(p.id)
    render(true)
    if (r?.ok) {
      store.showToast(`${p.displayName || p.id} 已${isRunning ? '停用' : '启用'}`)
    } else {
      store.showToast(fmtErrorToast('操作失败', r?.error || '未知错误'))
    }
  }

  const onRescan = async () => {
    rescanBtn.disabled = true
    rescanBtn.textContent = '扫描中...'
    const r = await transport.postAction('/__alice/plugins/rescan', {})
    await transport.refreshPlugins(true)
    rescanBtn.disabled = false
    rescanBtn.textContent = '重扫外部插件'
    if (r?.ok) {
      store.showToast(`外部扫描完成：+${(r.added || []).length} / ~${(r.updated || []).length} / -${(r.removed || []).length}`)
    } else {
      store.showToast(fmtErrorToast('扫描异常', r?.errors?.[0]?.error || r?.error || '未知错误'))
    }
  }

  const onRefresh = () => {
    transport.refreshPlugins(true)
  }

  // 事件委托：零重建绑定，绝不丢失按钮焦点
  const onSectionsClick = async (e) => {
    const btn = e.target.closest('button[data-act]')
    if (!btn) return
    const pluginId = btn.dataset.pluginId
    const act = btn.dataset.act
    const p = lastPluginsById.get(pluginId)
    if (!p) return

    if (act === 'detail') {
      openDrawer(pluginId, btn)
      return
    }
    if (act === 'copy-cmd') {
      const ok = await copyTextSafe(CONSOLE_RECOVERY_CMD)
      store.showToast(ok ? '已复制恢复命令：POST /__alice/plugins/console/start' : fmtErrorToast('复制失败', '剪贴板不可用'))
      return
    }
    if (act === 'cancel-stop') {
      confirmStopIds.delete(pluginId)
      render(true)
      pluginNodeMap.get(pluginId)?.toggleBtn?.focus()
      return
    }
    if (act === 'confirm-stop') {
      await doStopStart(p, true)
      pluginNodeMap.get(pluginId)?.toggleBtn?.focus()
      return
    }
    if (act === 'toggle') {
      const isRunning = p.runtimeState === 'active' || p.runtimeState === 'blocked'
      if (isRunning) {
        const dependents = getDownstreamDependents(p, lastAllPlugins)
        if (p.id === 'console' || dependents.length > 0) {
          confirmStopIds.add(pluginId)
          render(true)
          pluginNodeMap.get(pluginId)?.confirmOkBtn?.focus()
          return
        }
      }
      await doStopStart(p, isRunning)
      return
    }
    if (act === 'reload') {
      busyIds.add(pluginId)
      render(true)
      const r = await transport.postAction(`/__alice/plugins/${encodeURIComponent(pluginId)}/reload`, {})
      await transport.refreshPlugins(true)
      busyIds.delete(pluginId)
      render(true)
      if (r?.ok) {
        store.showToast(`${p.displayName || pluginId} 热重载完成（在途流 0 断连）`)
      } else {
        store.showToast(fmtErrorToast('重载失败', r?.error || '未知错误'))
      }
    }
  }

  const onCardsClick = async (e) => {
    const btn = e.target.closest('button[data-card-id]')
    if (!btn) return
    const card = lastCardsById.get(btn.dataset.cardId)
    const idx = Number(btn.dataset.actIdx)
    const act = card?.actions?.[idx]
    if (!act) return
    btn.disabled = true
    const r = act.method === 'POST'
      ? await transport.postAction(act.endpoint, {})
      : await transport.fetchJson(act.endpoint)
    btn.disabled = false
    if (r?.ok) {
      store.showToast(`${act.label}完成${r.summary ? '：' + r.summary : ''}`)
    } else {
      store.showToast(fmtErrorToast(`${act.label}失败`, r?.error || '请求未成功'))
    }
  }

  const onDrawerClick = async (e) => {
    const actEl = e.target.closest('[data-drawer-act]')
    if (!actEl) return
    const act = actEl.dataset.drawerAct
    if (act === 'close') {
      handleEscape()
      return
    }
    const p = selectedDrawerId ? lastPluginsById.get(selectedDrawerId) : null
    if (!p) return
    if (act === 'copy-err') {
      const ok = await copyTextSafe(lastDrawerErrText || '')
      store.showToast(ok ? '已复制插件诊断错误信息' : fmtErrorToast('复制失败', '剪贴板不可用'))
      return
    }
    if (act === 'reload') {
      busyIds.add(p.id)
      render(true)
      const r = await transport.postAction(`/__alice/plugins/${encodeURIComponent(p.id)}/reload`, {})
      await transport.refreshPlugins(true)
      busyIds.delete(p.id)
      render(true)
      store.showToast(r?.ok ? `${p.displayName || p.id} 安全重载完成` : fmtErrorToast('重载失败', r?.error || '未知错误'))
      return
    }
    if (act === 'toggle') {
      const isRunning = p.runtimeState === 'active' || p.runtimeState === 'blocked'
      if (isRunning) {
        const dependents = getDownstreamDependents(p, lastAllPlugins)
        if (p.id === 'console' || dependents.length > 0) {
          confirmStopIds.add(p.id)
          handleEscape()
          render(true)
          pluginNodeMap.get(p.id)?.confirmOkBtn?.focus()
          return
        }
      }
      await doStopStart(p, isRunning)
    }
  }

  const onDrawerKeyDown = (e) => {
    if (e.key === 'Escape' && selectedDrawerId) {
      e.preventDefault()
      e.stopPropagation()
      handleEscape()
    }
  }

  rescanBtn.addEventListener('click', onRescan)
  refreshBtn.addEventListener('click', onRefresh)
  sectionsBox.addEventListener('click', onSectionsClick)
  cardsBox.addEventListener('click', onCardsClick)
  drawerMask.addEventListener('click', onDrawerClick)
  drawerEl.addEventListener('click', onDrawerClick)
  drawerEl.addEventListener('keydown', onDrawerKeyDown)

  const render = (force = false) => {
    const snap = store.state.pluginsSnap
    if (!snap || !snap.ok) {
      setText(heroSub, '正在连接 AL-1S 微内核插件控制面...')
      return
    }
    const rev = Number(snap.revision || 0)
    if (!force && rev === lastRenderedRev && snap === lastSnapRef) return
    lastRenderedRev = rev
    lastSnapRef = snap

    const plugins = Array.isArray(snap.plugins) ? snap.plugins : []
    lastAllPlugins = plugins
    lastPluginsById = new Map(plugins.map((p) => [p.id, p]))

    let activeCnt = 0
    let quarCnt = 0
    let maxEsmRev = Number(snap.esmRev || 0)
    const byCat = new Map()
    for (const cat of CATEGORY_META) byCat.set(cat.key, [])

    for (const p of plugins) {
      if (p.runtimeState === 'active') activeCnt++
      if (p.runtimeState === 'quarantined') quarCnt++
      const er = Number(p.esmRev || 0)
      if (er > maxEsmRev) maxEsmRev = er
      const bucket = byCat.get(p.category)
      if (bucket) bucket.push(p)
    }

    const pipe = snap.pipeline || {}
    const verText = snap.version ? `v${snap.version}` : '版本未知'
    setText(
      heroSub,
      `Kernel ${verText} · 修订 rev #${rev} · RCU 快照 v${pipe.version || 0} (在途锁定 ${pipe.activeRefs || 0}) · 外部目录: ${snap.extDir || '未启用'}`,
    )

    if (maxEsmRev >= 32) {
      esmWarnBar.style.display = ''
      setText(
        esmWarnBar.firstElementChild,
        `热重载修订已达 esmRev #${maxEsmRev}（>= 32）。V8 ESM 模块缓存会随动态 ?rev 重载累计滞留内存，建议在空闲时重启内核彻底回收。`,
      )
    } else {
      esmWarnBar.style.display = 'none'
    }

    // 持久 KPI 节点原地更新
    setText(kpiRefs.get('active'), `${activeCnt} / ${plugins.length}`)
    setText(kpiRefs.get('pipe'), `v${pipe.version || 0}`)
    setText(kpiRefs.get('tracks'), `${(snap.swordTracks || []).length} 轨`)
    setText(kpiRefs.get('surfaces'), `${snap.surfaces?.console ? 'Console' : 'Headless'} · ${snap.surfaces?.pet ? 'Pet' : 'No-Pet'}`)
    const quarEl = kpiRefs.get('quar')
    setText(quarEl, String(quarCnt))
    quarEl.className = `al-mono al-armory-kpi-val ${quarCnt > 0 ? 'is-danger' : ''}`

    // 1. 分组插件卡片 Keyed Reconciliation（零 destroy / 零焦点丢失）
    const activePluginIds = new Set()
    for (const cat of CATEGORY_META) {
      const sRef = sectionRefs.get(cat.key)
      const list = byCat.get(cat.key) || []
      if (list.length === 0) {
        const emptyHint = cat.key === 'external'
          ? `暂无外部插件。将 *.mjs 或 <name>/index.mjs 放入 ${snap.extDir || '~/.thzh-alice/plugins'} 后点击「重扫外部插件」即可免重启热加载。`
          : '该槽位当前无已注册插件'
        setText(sRef.emptyEl, emptyHint)
        sRef.emptyEl.style.display = ''
        sRef.gridEl.style.display = 'none'
        continue
      }
      sRef.emptyEl.style.display = 'none'
      sRef.gridEl.style.display = ''
      const ordered = []
      for (const p of list) {
        activePluginIds.add(p.id)
        let refs = pluginNodeMap.get(p.id)
        if (!refs) {
          refs = createPluginRefs(p.id)
          pluginNodeMap.set(p.id, refs)
        }
        updatePluginRefs(refs, p, plugins)
        ordered.push(refs.card)
      }
      reconcileOrder(sRef.gridEl, ordered)
    }
    for (const [id, refs] of pluginNodeMap) {
      if (!activePluginIds.has(id)) {
        refs.card.remove()
        pluginNodeMap.delete(id)
        confirmStopIds.delete(id)
        busyIds.delete(id)
      }
    }

    // 2. 光之剑·穿甲弹实时轨道矩阵 Keyed 复用
    const tracks = Array.isArray(snap.swordTracks) ? snap.swordTracks : []
    const activeTrackIds = new Set()
    if (tracks.length === 0) {
      tracksEmpty.style.display = ''
      for (const [id, refs] of trackNodeMap) {
        refs.pill.remove()
        trackNodeMap.delete(id)
      }
    } else {
      tracksEmpty.style.display = 'none'
      const ordered = []
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i]
        const key = String(t.id || t.kind || i)
        activeTrackIds.add(key)
        let refs = trackNodeMap.get(key)
        if (!refs) {
          const codeEl = el('code', { class: 'al-mono' }, '')
          const lblEl = el('span', {}, '')
          const pill = el('div', { class: 'al-armory-track-pill', dataset: { alKey: key } }, codeEl, lblEl)
          refs = { pill, codeEl, lblEl }
          trackNodeMap.set(key, refs)
        }
        const cls = `al-armory-track-pill ${t.builtin ? '' : 'is-ext'}`
        if (refs.pill.className !== cls) refs.pill.className = cls
        setText(refs.codeEl, t.kind || t.id || key)
        setText(refs.lblEl, t.label || t.id || key)
        ordered.push(refs.pill)
      }
      for (const [id, refs] of trackNodeMap) {
        if (!activeTrackIds.has(id)) {
          refs.pill.remove()
          trackNodeMap.delete(id)
        }
      }
      reconcileOrder(tracksGrid, ordered)
    }

    // 3. 声明式插件卡片区 Keyed 复用
    const extCards = Array.isArray(snap.manifest?.cards) ? snap.manifest.cards : []
    lastCardsById = new Map()
    const activeCardIds = new Set()
    const orderedCards = []
    for (let i = 0; i < extCards.length; i++) {
      const c = extCards[i]
      const key = String(c.id || c.title || i)
      lastCardsById.set(key, c)
      activeCardIds.add(key)
      let refs = cardNodeMap.get(key)
      if (!refs) {
        const titleEl = el('strong', {}, '')
        const badgeEl = el('span', { class: 'al-armory-badge' }, '')
        const subEl = el('p', { class: 'al-armory-desc' }, '')
        const fieldsEl = el('div', { class: 'al-armory-fields' })
        const actsEl = el('div', { class: 'al-armory-item-acts' })
        const box = el('div', { class: 'al-card al-armory-decl-card', dataset: { alKey: key } },
          el('div', { class: 'al-armory-item-top' }, titleEl, badgeEl),
          subEl, fieldsEl, actsEl,
        )
        refs = { box, titleEl, badgeEl, subEl, fieldsEl, actsEl, fieldMap: new Map(), actMap: new Map() }
        cardNodeMap.set(key, refs)
      }
      setText(refs.titleEl, c.title || c.id || key)
      const bCls = `al-armory-badge is-${c.badgeTone || 'accent'}`
      if (refs.badgeEl.className !== bCls) refs.badgeEl.className = bCls
      setText(refs.badgeEl, c.badge || c.owner || '')
      setText(refs.subEl, c.subtitle || '')
      refs.subEl.style.display = c.subtitle ? '' : 'none'

      const fields = Array.isArray(c.fields) ? c.fields : []
      const fKeys = new Set()
      const fNodes = []
      for (let fi = 0; fi < fields.length; fi++) {
        const f = fields[fi]
        const fk = String(f.label || fi)
        fKeys.add(fk)
        let fRef = refs.fieldMap.get(fk)
        if (!fRef) {
          const lbl = el('span', { class: 'al-muted' }, '')
          const val = el('b', { class: 'al-mono' }, '')
          const row = el('div', { class: 'al-armory-field' }, lbl, val)
          fRef = { row, lbl, val }
          refs.fieldMap.set(fk, fRef)
        }
        setText(fRef.lbl, f.label || '')
        const vCls = `al-mono is-${f.tone || 'muted'}`
        if (fRef.val.className !== vCls) fRef.val.className = vCls
        setText(fRef.val, f.value ?? '')
        fNodes.push(fRef.row)
      }
      for (const [fk, fRef] of refs.fieldMap) {
        if (!fKeys.has(fk)) { fRef.row.remove(); refs.fieldMap.delete(fk) }
      }
      reconcileOrder(refs.fieldsEl, fNodes)
      refs.fieldsEl.style.display = fNodes.length ? '' : 'none'

      const actions = Array.isArray(c.actions) ? c.actions : []
      const aKeys = new Set()
      const aNodes = []
      for (let ai = 0; ai < actions.length; ai++) {
        const a = actions[ai]
        const ak = String(a.endpoint || a.label || ai)
        aKeys.add(ak)
        let aBtn = refs.actMap.get(ak)
        if (!aBtn) {
          aBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, '')
          refs.actMap.set(ak, aBtn)
        }
        aBtn.dataset.cardId = key
        aBtn.dataset.actIdx = String(ai)
        setText(aBtn, a.label || '执行')
        aNodes.push(aBtn)
      }
      for (const [ak, aBtn] of refs.actMap) {
        if (!aKeys.has(ak)) { aBtn.remove(); refs.actMap.delete(ak) }
      }
      reconcileOrder(refs.actsEl, aNodes)
      refs.actsEl.style.display = aNodes.length ? '' : 'none'

      orderedCards.push(refs.box)
    }
    for (const [id, refs] of cardNodeMap) {
      if (!activeCardIds.has(id)) {
        refs.box.remove()
        cardNodeMap.delete(id)
      }
    }
    reconcileOrder(cardsBox, orderedCards)
    syncDrawer()
  }

  const dispose = () => {
    rescanBtn.removeEventListener('click', onRescan)
    refreshBtn.removeEventListener('click', onRefresh)
    mpTrustVerifyBtn.removeEventListener('click', onMpVerify)
    sectionsBox.removeEventListener('click', onSectionsClick)
    cardsBox.removeEventListener('click', onCardsClick)
    drawerMask.removeEventListener('click', onDrawerClick)
    drawerEl.removeEventListener('click', onDrawerClick)
    drawerEl.removeEventListener('keydown', onDrawerKeyDown)
    pluginNodeMap.clear()
    trackNodeMap.clear()
    cardNodeMap.clear()
    drMetricRowMap.clear()
    confirmStopIds.clear()
    busyIds.clear()
    selectedDrawerId = ''
    lastDrawerTriggerBtn = null
  }

  return { el: root, render, handleEscape, dispose }
}
