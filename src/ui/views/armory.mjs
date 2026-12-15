/* THZH：上吧爱丽丝！v19.0 — AL-1S 武装舱与 Cordis 插件生态视图（零 innerHTML 注入外部数据，严格 WCAG AA） */
import { el, setText } from '../dom-patch.mjs'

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

  const kpiRow = document.createElement('div')
  kpiRow.className = 'al-armory-kpis'

  const sectionsBox = document.createElement('div')
  sectionsBox.className = 'al-armory-sections'

  const tracksCard = document.createElement('div')
  tracksCard.className = 'al-card'
  const tracksTitle = el('h4', { class: 'al-card-title' }, '光之剑·穿甲弹 · 实时编译轨道矩阵')
  const tracksGrid = document.createElement('div')
  tracksGrid.className = 'al-armory-tracks'
  tracksCard.append(tracksTitle, tracksGrid)

  const cardsBox = document.createElement('div')
  cardsBox.className = 'al-armory-ext-cards'

  root.append(hero, kpiRow, sectionsBox, tracksCard, cardsBox)

  rescanBtn.addEventListener('click', async () => {
    rescanBtn.disabled = true
    rescanBtn.textContent = '扫描中...'
    const r = await transport.postAction('/__alice/plugins/rescan', {})
    await transport.refreshPlugins(true)
    rescanBtn.disabled = false
    rescanBtn.textContent = '重扫外部插件'
    if (r?.ok) {
      store.showToast(`外部扫描完成：+${(r.added || []).length} / ~${(r.updated || []).length} / -${(r.removed || []).length}`)
    } else {
      store.showToast(`扫描异常：${r?.errors?.[0]?.error || r?.error || '未知错误'}`)
    }
  })

  refreshBtn.addEventListener('click', () => {
    transport.refreshPlugins(true)
  })

  let lastRenderedRev = -1

  const makeKpi = (label, value, tone = '') => {
    const box = el('div', { class: 'al-armory-kpi' })
    box.append(
      el('span', { class: 'al-armory-kpi-lbl' }, label),
      el('b', { class: `al-mono al-armory-kpi-val ${tone}` }, String(value)),
    )
    return box
  }

  const render = () => {
    const snap = store.state.pluginsSnap
    if (!snap || !snap.ok) {
      setText(heroSub, '正在连接 AL-1S 微内核插件控制面...')
      return
    }
    const rev = Number(snap.revision || 0)
    if (rev === lastRenderedRev && sectionsBox.childElementCount > 0) return
    lastRenderedRev = rev

    const plugins = Array.isArray(snap.plugins) ? snap.plugins : []
    const activeCnt = plugins.filter((p) => p.runtimeState === 'active').length
    const quarCnt = plugins.filter((p) => p.runtimeState === 'quarantined').length
    const pipe = snap.pipeline || {}

    setText(
      heroSub,
      `Kernel v${snap.version || '19.0.0'} · 修订 rev #${rev} · RCU 快照 v${pipe.version || 0} (在途锁定 ${pipe.activeRefs || 0}) · 外部目录: ${snap.extDir || '未启用'}`,
    )

    kpiRow.replaceChildren(
      makeKpi('已激活插件', `${activeCnt} / ${plugins.length}`, 'is-ok'),
      makeKpi('RCU 快照版本', `v${pipe.version || 0}`, 'is-accent'),
      makeKpi('穿甲弹轨道数', `${(snap.swordTracks || []).length} 轨`, 'is-ok'),
      makeKpi('GUI 宿主面', `${snap.surfaces?.console ? 'Console' : 'Headless'} · ${snap.surfaces?.pet ? 'Pet' : 'No-Pet'}`, ''),
      makeKpi('熔断隔离', `${quarCnt}`, quarCnt > 0 ? 'is-danger' : ''),
    )

    // 1. 分组插件列表
    const secFrag = document.createDocumentFragment()
    for (const cat of CATEGORY_META) {
      const list = plugins.filter((p) => p.category === cat.key)
      const sec = el('div', { class: 'al-card al-armory-group' })
      const gh = el('div', { class: 'al-armory-group-hd' })
      gh.append(
        el('strong', {}, cat.title),
        el('span', { class: 'al-muted' }, cat.sub),
      )
      sec.append(gh)

      if (list.length === 0) {
        const emptyHint = cat.key === 'external'
          ? `暂无外部插件。将 *.mjs 或 <name>/index.mjs 放入 ${snap.extDir || '~/.thzh-alice/plugins'} 后点击「重扫外部插件」即可免重启热加载。`
          : '该槽位当前无已注册插件'
        sec.append(el('div', { class: 'al-armory-empty' }, emptyHint))
        secFrag.append(sec)
        continue
      }

      const grid = el('div', { class: 'al-armory-grid' })
      for (const p of list) {
        const card = el('div', { class: `al-armory-item is-${p.runtimeState}` })
        const top = el('div', { class: 'al-armory-item-top' })
        const titleWrap = el('div', { class: 'al-armory-item-title' })
        titleWrap.append(
          el('strong', {}, p.displayName || p.id),
          el('code', { class: 'al-mono al-armory-id' }, `${p.id} v${p.version}`),
        )
        const [stLabel, stCls] = STATE_LABEL[p.runtimeState] || [p.runtimeState, '']
        top.append(titleWrap, el('span', { class: `al-armory-badge ${stCls}` }, stLabel))

        const desc = el('p', { class: 'al-armory-desc' }, p.description || '')

        const meta = el('div', { class: 'al-armory-tags' })
        for (const prov of (p.provides || [])) {
          meta.append(el('span', { class: 'al-armory-tag is-prov' }, `提供 ${prov}`))
        }
        for (const dep of (p.deps || [])) {
          const miss = (p.missingDeps || []).includes(dep)
          meta.append(el('span', { class: `al-armory-tag ${miss ? 'is-miss' : ''}` }, `${miss ? '缺少 ' : '依赖 '}${dep}`))
        }
        if (p.metrics && typeof p.metrics.totalTracks === 'number') {
          meta.append(el('span', { class: 'al-armory-tag is-prov' }, `${p.metrics.totalTracks} 轨活跃`))
        }

        const errEl = p.lastError
          ? el('div', { class: 'al-armory-err' }, `故障/阻塞：${p.lastError}`)
          : null

        const acts = el('div', { class: 'al-armory-item-acts' })
        const isRunning = p.runtimeState === 'active' || p.runtimeState === 'blocked'
        const toggleBtn = el(
          'button',
          { type: 'button', class: `al-btn al-btn-sm ${isRunning ? '' : 'al-btn-primary'}` },
          isRunning ? '停用' : (p.runtimeState === 'quarantined' ? '解除隔离并启动' : '启用'),
        )
        const reloadBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, '热重载')

        toggleBtn.addEventListener('click', async () => {
          if (p.id === 'console' && isRunning) {
            store.showToast('停用 console 将切换至 Headless 模式，恢复命令: POST /__alice/plugins/console/start', 4500)
          }
          toggleBtn.disabled = true
          const r = await transport.postAction(`/__alice/plugins/${encodeURIComponent(p.id)}/${isRunning ? 'stop' : 'start'}`, {})
          await transport.refreshPlugins(true)
          toggleBtn.disabled = false
          store.showToast(r?.ok ? `${p.displayName} 已${isRunning ? '停用' : '启用'}` : `操作失败：${r?.error || '未知错误'}`)
        })

        reloadBtn.addEventListener('click', async () => {
          reloadBtn.disabled = true
          const r = await transport.postAction(`/__alice/plugins/${encodeURIComponent(p.id)}/reload`, {})
          await transport.refreshPlugins(true)
          reloadBtn.disabled = false
          store.showToast(r?.ok ? `${p.displayName} 热重载完成（在途流 0 断连）` : `重载失败：${r?.error || '未知错误'}`)
        })

        acts.append(toggleBtn, reloadBtn)
        card.append(top, desc, meta)
        if (errEl) card.append(errEl)
        card.append(acts)
        grid.append(card)
      }
      sec.append(grid)
      secFrag.append(sec)
    }
    sectionsBox.replaceChildren(secFrag)

    // 2. 光之剑·穿甲弹实时轨道矩阵
    const tracks = Array.isArray(snap.swordTracks) ? snap.swordTracks : []
    const tFrag = document.createDocumentFragment()
    if (tracks.length === 0) {
      tFrag.append(el('span', { class: 'al-muted' }, '「光之剑·穿甲弹」当前未激活，代理运行在纯透明直通模式。'))
    } else {
      for (const t of tracks) {
        const pill = el('div', { class: `al-armory-track-pill ${t.builtin ? '' : 'is-ext'}` })
        pill.append(
          el('code', { class: 'al-mono' }, t.kind || t.id),
          el('span', {}, t.label || t.id),
        )
        tFrag.append(pill)
      }
    }
    tracksGrid.replaceChildren(tFrag)

    // 3. 声明式插件卡片区（外部插件安全渲染槽）
    const extCards = Array.isArray(snap.manifest?.cards) ? snap.manifest.cards : []
    const cFrag = document.createDocumentFragment()
    for (const c of extCards) {
      const box = el('div', { class: 'al-card al-armory-decl-card' })
      const head = el('div', { class: 'al-armory-item-top' })
      head.append(
        el('strong', {}, c.title || c.id),
        el('span', { class: `al-armory-badge is-${c.badgeTone || 'accent'}` }, c.badge || c.owner),
      )
      box.append(head)
      if (c.subtitle) box.append(el('p', { class: 'al-armory-desc' }, c.subtitle))
      if (Array.isArray(c.fields) && c.fields.length) {
        const fl = el('div', { class: 'al-armory-fields' })
        for (const f of c.fields) {
          const row = el('div', { class: 'al-armory-field' })
          row.append(el('span', { class: 'al-muted' }, f.label), el('b', { class: `al-mono is-${f.tone || 'muted'}` }, f.value))
          fl.append(row)
        }
        box.append(fl)
      }
      if (Array.isArray(c.actions) && c.actions.length) {
        const actRow = el('div', { class: 'al-armory-item-acts' })
        for (const a of c.actions) {
          const b = el('button', { type: 'button', class: 'al-btn al-btn-sm' }, a.label)
          b.addEventListener('click', async () => {
            b.disabled = true
            const r = a.method === 'POST'
              ? await transport.postAction(a.endpoint, {})
              : await transport.fetchJson(a.endpoint)
            b.disabled = false
            store.showToast(r?.ok ? `${a.label}完成${r.summary ? '：' + r.summary : ''}` : `${a.label}失败`)
          })
          actRow.append(b)
        }
        box.append(actRow)
      }
      cFrag.append(box)
    }
    cardsBox.replaceChildren(cFrag)
  }

  return { el: root, render }
}
