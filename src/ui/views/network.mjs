/* THZH：上吧爱丽丝！v24.0 — 视图 03: 网络与 Mihomo 单引擎路由（零 innerHTML / 保留 .al-mihomo-row / 区分传输与服务状态） */
import { el, fmtAge, humanizeError } from '../dom-patch.mjs'
import { createAgentIconEl } from '../agent-icons.mjs'

function modeLabel(mode) {
  if (mode === 'tun+proxy') return 'TUN + 系统代理（可能叠车）'
  if (mode === 'tun') return 'TUN 虚拟网卡'
  if (mode === 'system-proxy') return '免 TUN 系统代理'
  return '直连模式'
}

function delayTone(ms) {
  if (typeof ms !== 'number' || ms <= 0) return ''
  if (ms < 140) return 'is-ok'
  if (ms < 320) return 'is-warn'
  return 'is-danger'
}

export function createNetworkView({ store, transport }) {
  const fmtErr = (raw) => { const h = humanizeError(raw); return `${h.title}：${h.cause}` }
  const routeSwitchSeq = new Map()
  const clashSwitchSeq = new Map()
  const routeAbortMap = new Map()
  const clashAbortMap = new Map()

  const postWithAbort = async (path, body, cancelKey, abortMap) => {
    const prev = abortMap.get(cancelKey)
    if (prev) { try { prev.abort() } catch {} }
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    if (ac) abortMap.set(cancelKey, ac)
    try {
      return typeof transport.fetchJson === 'function'
        ? await transport.fetchJson(path, { method: 'POST', body, cancelKey })
        : await transport.postAction(path, body)
    } finally {
      if (ac && abortMap.get(cancelKey) === ac) abortMap.delete(cancelKey)
    }
  }

  const root = el('div', { class: 'al-view-network', style: { display: 'flex', flexDirection: 'column', gap: '12px' } })
  const simBadge = el('span', { class: 'al-pill', style: { display: 'none' } }, '离线模拟')
  const probeBtn = el('button', {
    type: 'button', class: 'al-btn al-btn-primary al-btn-sm',
    onClick: () => {
      transport.refreshNetwork(true)
      transport.refreshMihomo(true)
      store.showToast('正在并发测速上游与出口状态...')
    },
  }, '重新全链路测速')

  const bar = el('div', { class: 'al-toolbar' },
    el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
      el('span', { class: 'al-pill is-ok' }, '地区锁剥离 · 常开'),
      el('span', { class: 'al-pill is-accent' }, '流式自愈 · 常开'),
      simBadge,
    ),
    probeBtn,
  )
  const mihomoHost = el('div', { class: 'al-mihomo-host' })
  const content = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } })
  root.append(bar, mihomoHost, content)

  let lastSig = ''
  let lastMihomoSig = ''

  const renderMihomoCard = (state) => {
    const mh = state.mihomoSnap
    const mhLoading = Boolean(state.mihomoLoading)
    const mhPinging = Boolean(state.mihomoPinging)
    const mhSig = JSON.stringify([
      mhLoading, mhPinging, mh?.connected, mh?.stale, mh?.version, mh?.transport, mh?.mixedPort,
      mh?.dedicatedListenersReady, mh?.scriptInstalled, mh?.error, mh?.updatedAt,
      mh?.nodes?.length, (mh?.nodes || []).slice(0, 6).map((n) => n.delay),
      (mh?.agentRoutes || []).map((r) => `${r.agent}:${r.mode}:${r.effectiveNode}:${r.dedicatedActive}:${r.circuitState || 'healthy'}:${r.failures || 0}`),
    ])
    if (mhSig === lastMihomoSig) return
    lastMihomoSig = mhSig

    if (!mh && mhLoading) {
      mihomoHost.replaceChildren(el('div', { class: 'al-card al-mihomo-card' },
        el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, 'Clash Verge / Mihomo 单引擎节点路由'), el('span', { class: 'al-pill' }, '连接中...')),
        el('div', { class: 'al-skel-line', style: { width: '60%' } }),
      ))
      return
    }

    const connected = Boolean(mh?.connected)
    const nodes = Array.isArray(mh?.nodes) ? mh.nodes : []
    const routes = Array.isArray(mh?.agentRoutes) ? mh.agentRoutes : []
    const nodeDelayMap = new Map(nodes.map((n) => [n.name, n.delay]))
    const transportLabel = mh?.transport === 'named-pipe' ? 'Named Pipe' : mh?.transport === 'unix-socket' ? 'Unix Socket' : mh?.transport === 'tcp' ? 'TCP Controller' : '未连接'

    const pingBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-primary al-btn-sm', disabled: !connected || mhPinging,
      onClick: async () => {
        store.state.mihomoPinging = true
        store.notify('mihomo')
        const r = await transport.postAction('/__alice/mihomo/ping', {})
        store.state.mihomoPinging = false
        if (r?.status?.ok) store.state.mihomoSnap = r.status
        else await transport.refreshMihomo(true)
        store.notify('mihomo')
        const okCnt = r?.delays ? Object.values(r.delays).filter((v) => typeof v === 'number' && v > 0).length : 0
        store.showToast(r?.ok ? `节点测速完成（${okCnt} 可用）` : `测速失败 — ${fmtErr(r?.error || 'Mihomo 未在线')}`)
      },
    }, mhPinging ? '测速中...' : '节点测速')

    const scriptBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-sm',
      onClick: async (e) => {
        const btn = e.currentTarget
        btn.disabled = true
        const endpoint = mh?.scriptInstalled ? '/__alice/mihomo/uninstall-listeners' : '/__alice/mihomo/install-listeners'
        const r = await transport.postAction(endpoint, {})
        btn.disabled = false
        await transport.refreshMihomo(true)
        store.showToast(r?.ok ? (r.message || '操作已完成') : `操作失败 — ${fmtErr(r?.error)}`)
      },
    }, mh?.scriptInstalled ? '卸载独立分流脚本' : '启用 5 端并发分流')

    const refreshBtn = el('button', {
      type: 'button', class: 'al-btn al-btn-sm', disabled: mhLoading,
      onClick: () => { transport.refreshMihomo(true); store.showToast('正在刷新 Mihomo 拓扑...') },
    }, '刷新')

    const rowNodes = routes.map((r) => {
      const selVal = r.mode === 'direct' ? '__direct__' : (r.mode === 'node' && r.node ? `node:${r.node}` : '__default__')
      const activeDelay = r.mode === 'node' ? nodeDelayMap.get(r.effectiveNode || r.node) : null
      const portBadge = r.mode === 'direct'
        ? el('span', { class: 'al-pill is-ok' }, '直连')
        : (r.dedicatedActive && r.mode === 'node'
          ? el('span', { class: 'al-pill is-accent al-mono' }, `独立 :${r.dedicatedPort}`)
          : el('span', { class: 'al-pill al-mono' }, `:${Number(mh?.mixedPort || 7897)}`))
      const circuitPill = r.circuitState === 'open'
        ? el('span', { class: 'al-pill is-danger al-mono' }, `熔断回退${r.failures ? ' ×' + r.failures : ''}`)
        : (r.dedicatedActive ? el('span', { class: 'al-pill is-ok' }, '隔离') : null)
      const delayPill = (typeof activeDelay === 'number' && activeDelay > 0)
        ? el('span', { class: `al-pill al-mono ${delayTone(activeDelay)}` }, `${activeDelay}ms`)
        : el('span', { class: 'al-pill al-mono' }, r.mode === 'direct' ? '0 hop' : '--')

      const sel = el('select', {
        class: 'al-select al-mihomo-select',
        'aria-label': `选择 ${r.label} 专属代理节点`,
        dataset: { mihomoAgent: r.agent, prevVal: selVal },
      },
        el('option', { value: '__default__', selected: selVal === '__default__' }, `跟随 Clash 默认 (${mh?.defaultGroup || '自动'})`),
        el('option', { value: '__direct__', selected: selVal === '__direct__' }, '直连 DIRECT'),
        ...nodes.map((n) => {
          const val = `node:${n.name}`
          const dStr = (typeof n.delay === 'number' && n.delay > 0) ? ` · ${n.delay}ms` : ''
          return el('option', { value: val, selected: selVal === val }, `${n.name}${dStr}`)
        }),
      )
      sel.addEventListener('change', async () => {
        const rawVal = sel.value
        const prevVal = sel.dataset.prevVal || '__default__'
        const payload = rawVal === '__direct__'
          ? { agent: r.agent, mode: 'direct', node: '' }
          : (rawVal.startsWith('node:') ? { agent: r.agent, mode: 'node', node: rawVal.slice(5) } : { agent: r.agent, mode: 'clash-default', node: '' })
        const seq = (routeSwitchSeq.get(r.agent) || 0) + 1
        routeSwitchSeq.set(r.agent, seq)
        const res = await postWithAbort('/__alice/mihomo/route', payload, `mihomo-route:${r.agent}`, routeAbortMap)
        if (res?.aborted || routeSwitchSeq.get(r.agent) !== seq) return
        if (res?.ok) {
          sel.dataset.prevVal = rawVal
          if (res.status?.ok) { store.state.mihomoSnap = res.status; store.notify('mihomo') }
          else transport.refreshMihomo(true)
          store.showToast(`已切换 ${r.agent.toUpperCase()} 出口`)
        } else {
          sel.value = prevVal
          store.showToast(`切换失败 — ${fmtErr(res?.error)}`)
        }
      })

      return el('div', { class: 'al-mihomo-row' },
        el('div', { class: 'al-mihomo-agent' },
          createAgentIconEl(r.agent, 18),
          el('div', { class: 'al-mihomo-agent-meta' }, el('strong', {}, r.label), el('span', { class: 'al-mono' }, r.effectiveNode || '跟随 Clash')),
        ),
        el('div', { class: 'al-mihomo-badges' }, portBadge, circuitPill, delayPill),
        sel,
      )
    })

    const modeBadge = mh?.dedicatedListenersReady
      ? el('span', { class: 'al-pill is-ok' }, '5 端独立分流 (:17891–17895)')
      : (mh?.scriptInstalled
        ? el('span', { class: 'al-pill is-warn' }, '脚本已写入 · 待 Clash 刷新')
        : el('span', { class: 'al-pill is-accent' }, `共享出口 :${Number(mh?.mixedPort || 7897)}`))

    mihomoHost.replaceChildren(el('div', { class: 'al-card al-mihomo-card' },
      el('div', { class: 'al-section-hd al-mihomo-hd' },
        el('div', { class: 'al-mihomo-title-wrap' },
          el('h3', { class: 'al-section-title' }, 'Clash Verge / Mihomo 单引擎节点路由'),
          el('div', { class: 'al-mihomo-sub-pills' },
            el('span', { class: `al-pill ${connected ? 'is-ok' : 'is-warn'}` }, connected ? `verge-mihomo ${mh.version || ''} · ${transportLabel}` : `未连接 Mihomo${mh?.stale ? ' (保留旧快照)' : ''}`),
            connected ? el('span', { class: 'al-pill al-mono' }, `${nodes.length} 节点 / ${(mh.groups || []).length} 组`) : null,
            modeBadge,
          ),
        ),
        el('div', { class: 'al-mihomo-acts' }, pingBtn, scriptBtn, refreshBtn),
      ),
      rowNodes.length
        ? el('div', { class: 'al-mihomo-list' }, rowNodes)
        : el('div', { class: 'al-section-sub' }, '启动 Clash Verge 后自动通过本机命名管道发现节点。'),
    ))
  }

  return {
    el: root,
    render(state) {
      renderMihomoCard(state)
      const net = state.networkSnap
      const loading = Boolean(state.networkLoading)
      probeBtn.disabled = loading
      probeBtn.textContent = loading ? '测速中...' : '重新全链路测速'
      simBadge.style.display = net?.simulated ? '' : 'none'

      const c = net?.counters || {}
      const eg = net?.egress || {}
      const sig = JSON.stringify([loading, net?.ok, net?.error, net?.probedAt, net?.simulated, eg.mode, eg.selfLoopBlocked, eg.stackingRisk, c.geoStripped, c.location400, c.directFallbacks, c.l0Rescues, c.fakePassRescues, c.noVisibleRescues, c.eofSeals, c.oversizedTrims, c.recentEvents?.length, net?.advice, net?.clash?.groups?.map((g) => g.now)])
      if (sig === lastSig) return
      lastSig = sig

      if (loading && !net) {
        content.replaceChildren(el('div', { class: 'al-skel', 'aria-busy': 'true' },
          el('div', { class: 'al-skel-line', style: { width: '42%' } }),
          el('div', { class: 'al-skel-line', style: { width: '88%' } }),
        ))
        return
      }
      if (!net) {
        content.replaceChildren(el('div', { class: 'al-card' }, el('div', { class: 'al-section-sub' }, '点击右上角按钮执行网络诊断。')))
        return
      }
      if (!net.ok) {
        content.replaceChildren(el('div', { class: 'al-card' },
          el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, '网络诊断暂未就绪'), el('button', { type: 'button', class: 'al-btn al-btn-primary al-btn-sm', onClick: () => transport.refreshNetwork(true) }, '重试')),
          el('div', { class: 'al-section-sub' }, fmtErr(net.error || '内核未响应')),
        ))
        return
      }

      const topo = net.topology || {}
      const px = net.proxyExit || {}
      const dx = net.directExit || {}
      const activeExit = topo.proxyUrl ? px : dx
      const totalRescues = Number(c.l0Rescues || 0) + Number(c.fakePassRescues || 0) + Number(c.noVisibleRescues || 0) + Number(c.eofSeals || 0)
      const exitCls = activeExit.status === 'blocked' ? 'is-danger' : (activeExit.eligible ? 'is-ok' : 'is-warn')

      const alertNode = eg.selfLoopBlocked
        ? el('div', { class: 'al-alert-banner is-danger' },
            el('div', {}, el('strong', {}, `已拦截自指环回代理 (${eg.selfLoopEndpoint || 'loopback'})`), el('div', { style: { fontSize: '12px', color: 'var(--ink-2)', marginTop: '2px' } }, '请检查系统代理或 config.json。')),
            el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => transport.refreshNetwork(true) }, '重检'),
          )
        : (eg.stackingRisk
          ? el('div', { class: 'al-alert-banner' },
              el('div', {}, el('strong', {}, `TUN (${topo.tunAdapter || 'virtual'}) 与系统代理并存`), el('div', { style: { fontSize: '12px', color: 'var(--ink-2)', marginTop: '2px' } }, '如遇高延迟可仅保留单一代理路径。')),
              el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => transport.refreshNetwork(true) }, '重检'),
            )
          : null)

      const kpiNode = el('div', { class: 'al-kpi-grid' },
        el('div', { class: 'al-kpi' }, el('span', { class: 'al-kpi-lbl' }, '代理拓扑'), el('span', { class: 'al-kpi-val', style: { fontSize: '16px' } }, modeLabel(topo.mode)), el('span', { class: 'al-kpi-sub al-mono' }, `${topo.proxyUrl || 'direct'} · ${eg.source || 'auto'}`)),
        el('div', { class: 'al-kpi' }, el('span', { class: 'al-kpi-lbl' }, '出口地域'), el('span', { class: `al-kpi-val ${exitCls}` }, `${activeExit.country || '--'}${activeExit.colo ? ' · ' + activeExit.colo : ''}`), el('span', { class: 'al-kpi-sub' }, activeExit.label || '等待探测')),
        el('div', { class: 'al-kpi' }, el('span', { class: 'al-kpi-lbl' }, '地区剥离 / 自愈'), el('span', { class: 'al-kpi-val is-ok' }, `${Number(c.geoStripped || 0)} / ${totalRescues}`), el('span', { class: 'al-kpi-sub' }, `瘦身 ${Number(c.oversizedTrims || 0)} 次`)),
        el('div', { class: 'al-kpi' }, el('span', { class: 'al-kpi-lbl' }, '400 / 回退'), el('span', { class: `al-kpi-val ${Number(c.location400 || 0) > 0 ? 'is-warn' : ''}` }, `${Number(c.location400 || 0)} / ${Number(c.directFallbacks || 0)}`), el('span', { class: 'al-kpi-sub' }, `探测于 ${fmtAge(net.probedAt)}`)),
      )

      const upstreamNodes = (net.upstreams || []).map((u) => {
        const transportOk = u.transportOk !== undefined ? Boolean(u.transportOk) : Boolean(u.ok)
        const serviceOk = u.serviceOk !== undefined ? Boolean(u.serviceOk) : Boolean(u.ok)
        const cls = !transportOk ? 'is-danger' : (serviceOk ? (u.rttMs < 350 ? 'is-ok' : 'is-warn') : 'is-warn')
        const txt = transportOk ? `${u.rttMs}ms (HTTP ${u.status}${serviceOk ? '' : ' 受限'})` : (u.error || '不可达')
        return el('div', { class: 'al-file-item', style: { justifyContent: 'space-between', padding: '7px 10px' } },
          el('div', { style: { minWidth: '0' } }, el('div', { style: { fontWeight: '600', color: 'var(--ink-1)' } }, u.label), el('div', { class: 'al-mono', style: { fontSize: '11px', color: 'var(--ink-3)' } }, u.host)),
          el('span', { class: `al-pill al-mono ${cls}` }, txt),
        )
      })

      const compareNode = el('div', { class: 'al-net-grid' },
        el('div', { class: 'al-card' },
          el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, '出口双路对比')),
          el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            el('div', { class: 'al-file-item', style: { justifyContent: 'space-between', padding: '8px 10px' } },
              el('div', {}, el('strong', {}, '代理出口 '), el('span', { class: 'al-mono', style: { color: 'var(--ink-3)' } }, px.ip || '--')),
              el('span', { class: `al-pill ${px.status === 'blocked' ? 'is-danger' : px.eligible ? 'is-ok' : ''}` }, px.ok ? `${px.label || '已连通'} · ${px.rttMs || 0}ms` : (px.label || '未走代理')),
            ),
            el('div', { class: 'al-file-item', style: { justifyContent: 'space-between', padding: '8px 10px' } },
              el('div', {}, el('strong', {}, '本机直连 '), el('span', { class: 'al-mono', style: { color: 'var(--ink-3)' } }, dx.ip || '--')),
              el('span', { class: `al-pill ${dx.status === 'blocked' ? 'is-danger' : dx.eligible ? 'is-ok' : ''}` }, dx.ok ? `${dx.label || '已连通'} · ${dx.rttMs || 0}ms` : (dx.label || '失败')),
            ),
          ),
        ),
        el('div', { class: 'al-card' },
          el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, 'AI 上游 RTT 测速')),
          el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, upstreamNodes),
        ),
      )

      const clash = net.clash || {}
      const clashDetails = el('details', { class: 'al-details al-net-legacy-details', open: !state.mihomoSnap?.connected },
        el('summary', {},
          el('span', { class: 'al-section-title' }, state.mihomoSnap?.connected ? 'Clash 策略组（回退入口）' : 'Clash / Mihomo 策略组联动'),
          el('span', { class: `al-pill ${clash.available ? 'is-ok' : 'is-warn'}` }, clash.available ? '可用' : '只读探测'),
        ),
        el('div', { class: 'al-details-body' },
          clash.available && (clash.groups || []).length
            ? clash.groups.map((g) => el('div', { class: 'al-file-item', style: { flexDirection: 'column', alignItems: 'stretch', gap: '6px', padding: '9px 10px' } },
                el('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
                  el('span', {}, el('strong', {}, g.name), ' ', el('span', { class: 'al-pill' }, g.type)),
                  el('span', { class: `al-pill ${g.isBlockedNode ? 'is-danger' : 'is-ok'}` }, `当前：${g.now || '--'}`),
                ),
                (g.suggested || []).length
                  ? el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px' } },
                      g.suggested.map((n) => el('button', {
                        type: 'button', class: 'al-chip',
                        onClick: async (e) => {
                          const btn = e.currentTarget
                          btn.disabled = true
                          const seq = (clashSwitchSeq.get(g.name) || 0) + 1
                          clashSwitchSeq.set(g.name, seq)
                          const r = await postWithAbort('/__alice/network/clash-switch', { group: g.name, node: n }, `clash-switch:${g.name}`, clashAbortMap)
                          btn.disabled = false
                          if (r?.aborted || clashSwitchSeq.get(g.name) !== seq) return
                          store.showToast(r?.ok ? `已切换 ${g.name} -> ${n}` : `切换失败 — ${fmtErr(r?.error)}`)
                          if (r?.ok) transport.refreshNetwork(true)
                        },
                      }, n)),
                    )
                  : null,
              ))
            : el('div', { class: 'al-section-sub' }, '未检测到开启外部控制端口的 Clash Controller。'),
        ),
      )

      const evs = Array.isArray(c.recentEvents) ? c.recentEvents : []
      const evNode = el('div', { class: 'al-card' },
        el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, '近期链路事件'), el('span', { class: 'al-section-sub al-mono' }, `${evs.length} 条`)),
        evs.length
          ? el('div', { class: 'al-file-list' }, evs.map((ev) => el('div', { class: 'al-file-item', style: { justifyContent: 'space-between' } },
              el('span', {}, el('span', { class: 'al-pill is-accent' }, ev.kind), ' ', ev.detail),
              el('span', { class: 'al-mono', style: { color: 'var(--ink-3)' } }, fmtAge(ev.at)),
            )))
          : el('div', { class: 'al-section-sub' }, '当前会话暂无异常事件。'),
      )

      content.replaceChildren(...[alertNode, kpiNode, compareNode, clashDetails, evNode].filter(Boolean))
    },
  }
}
