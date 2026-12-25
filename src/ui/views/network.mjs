/* THZH：上吧爱丽丝！v21.0 — 视图 03: Clash Verge/Mihomo 单 Agent 独立节点路由 + 网络一体化诊断与地域绕过 */
import { escHtml, fmtAge, humanizeError } from '../dom-patch.mjs'
import { getAgentIconHtml } from '../agent-icons.mjs'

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
  const formatNetErr = (raw) => {
    const h = humanizeError(raw)
    return `${h.title}：${h.cause}`
  }
  const routeSwitchSeq = new Map()
  const clashSwitchSeq = new Map()
  const routeAbortMap = new Map()
  const clashAbortMap = new Map()
  const postWithAbort = async (path, body, cancelKey, abortMap) => {
    const prev = abortMap.get(cancelKey)
    if (prev) {
      try { prev.abort() } catch {}
    }
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    if (ac) abortMap.set(cancelKey, ac)
    try {
      if (typeof transport.fetchJson === 'function') {
        return await transport.fetchJson(path, { method: 'POST', body, cancelKey })
      }
      return await transport.postAction(path, body)
    } finally {
      if (ac && abortMap.get(cancelKey) === ac) abortMap.delete(cancelKey)
    }
  }
  const root = document.createElement('div')
  root.className = 'al-view-network'
  root.style.display = 'flex'
  root.style.flexDirection = 'column'
  root.style.gap = '12px'

  const bar = document.createElement('div')
  bar.className = 'al-toolbar'
  bar.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <span class="al-pill is-ok">账号地区锁剥离 (GEO-STRIP) · 常开</span>
      <span class="al-pill is-accent">6.3 cyber_policy / L0 / 假通过 / 补帧 · 常开</span>
      <span class="al-pill" data-sim-badge style="display:none">离线模拟夹具</span>
    </div>
    <div style="display:flex;gap:6px">
      <button type="button" class="al-btn al-btn-primary al-btn-sm" data-act="probe-net">重新全链路测速与地域诊断</button>
    </div>
  `
  const probeBtn = bar.querySelector('[data-act="probe-net"]')
  const simBadge = bar.querySelector('[data-sim-badge]')
  probeBtn.addEventListener('click', () => {
    transport.refreshNetwork(true)
    transport.refreshMihomo(true)
    store.showToast('正在并发测速四大上游、刷新 Mihomo 节点与出口地域资格...')
  })
  root.appendChild(bar)

  // v21.0 独立 Clash Verge / Mihomo 单 Agent 节点分流区（零抖动局部更新）
  const mihomoHost = document.createElement('div')
  mihomoHost.className = 'al-mihomo-host'
  root.appendChild(mihomoHost)

  mihomoHost.addEventListener('click', async (e) => {
    const pingBtn = e.target.closest('[data-act="mihomo-ping"]')
    if (pingBtn) {
      store.state.mihomoPinging = true
      store.notify('mihomo')
      const r = await transport.postAction('/__alice/mihomo/ping', {})
      store.state.mihomoPinging = false
      if (r?.status?.ok) {
        store.state.mihomoSnap = r.status
      } else {
        await transport.refreshMihomo(true)
      }
      store.notify('mihomo')
      const okCnt = r?.delays ? Object.values(r.delays).filter((v) => typeof v === 'number' && v > 0).length : 0
      store.showToast(r?.ok ? `Mihomo 节点测速完成（${okCnt} 个节点可用）` : `测速失败 — ${formatNetErr(r?.error || 'Mihomo 未在线')}`)
      return
    }
    const refreshBtn = e.target.closest('[data-act="mihomo-refresh"]')
    if (refreshBtn) {
      transport.refreshMihomo(true)
      store.showToast('正在通过 Named Pipe 刷新 Clash Verge / Mihomo 拓扑...')
      return
    }
    const installBtn = e.target.closest('[data-act="mihomo-install-listeners"]')
    if (installBtn) {
      installBtn.disabled = true
      const r = await transport.postAction('/__alice/mihomo/install-listeners', {})
      installBtn.disabled = false
      await transport.refreshMihomo(true)
      store.showToast(r?.ok ? (r.message || '已写入 5 端并发独立分流脚本，请在 Clash Verge 刷新配置生效') : `写入失败 — ${formatNetErr(r?.error)}`)
      return
    }
    const uninstallBtn = e.target.closest('[data-act="mihomo-uninstall-listeners"]')
    if (uninstallBtn) {
      uninstallBtn.disabled = true
      const r = await transport.postAction('/__alice/mihomo/uninstall-listeners', {})
      uninstallBtn.disabled = false
      await transport.refreshMihomo(true)
      store.showToast(r?.ok ? (r.message || '已恢复 Clash Verge 原始扩展脚本') : `卸载失败 — ${formatNetErr(r?.error)}`)
    }
  })

  mihomoHost.addEventListener('change', async (e) => {
    const sel = e.target.closest('[data-mihomo-agent]')
    if (!sel) return
    const agent = sel.dataset.mihomoAgent
    const rawVal = sel.value
    const prevVal = sel.dataset.prevVal || '__default__'
    let payload = { agent, mode: 'clash-default', node: '' }
    if (rawVal === '__direct__') {
      payload = { agent, mode: 'direct', node: '' }
    } else if (rawVal.startsWith('node:')) {
      payload = { agent, mode: 'node', node: rawVal.slice(5) }
    }
    const seq = (routeSwitchSeq.get(agent) || 0) + 1
    routeSwitchSeq.set(agent, seq)
    const r = await postWithAbort('/__alice/mihomo/route', payload, `mihomo-route:${agent}`, routeAbortMap)
    if (r?.aborted || routeSwitchSeq.get(agent) !== seq) return
    if (r?.ok) {
      sel.dataset.prevVal = rawVal
      if (r.status?.ok) {
        store.state.mihomoSnap = r.status
        store.notify('mihomo')
      } else {
        transport.refreshMihomo(true)
      }
      const desc = payload.mode === 'direct' ? '直连 DIRECT' : (payload.mode === 'node' ? payload.node : '跟随 Clash Verge')
      store.showToast(`已将 ${agent.toUpperCase()} 出口切至「${desc}」（旧连接池已清空）`)
    } else {
      sel.value = prevVal
      store.showToast(`切换失败 — ${formatNetErr(r?.error)}`)
    }
  })

  const content = document.createElement('div')
  content.style.display = 'flex'
  content.style.flexDirection = 'column'
  content.style.gap = '12px'
  root.appendChild(content)

  content.addEventListener('click', async (e) => {
    const clashBtn = e.target.closest('[data-clash-group]')
    if (clashBtn) {
      const group = clashBtn.dataset.clashGroup
      const node = clashBtn.dataset.clashNode
      const seq = (clashSwitchSeq.get(group) || 0) + 1
      clashSwitchSeq.set(group, seq)
      clashBtn.disabled = true
      const r = await postWithAbort('/__alice/network/clash-switch', { group, node }, `clash-switch:${group}`, clashAbortMap)
      clashBtn.disabled = false
      if (r?.aborted || clashSwitchSeq.get(group) !== seq) return
      store.showToast(r?.ok ? `已将「${group}」切至「${node}」` : `切换失败 — ${formatNetErr(r?.error)}`)
      if (r?.ok) transport.refreshNetwork(true)
      return
    }
    if (e.target.closest('[data-act="retry-net"]')) {
      transport.refreshNetwork(true)
    }
  })

  let lastSig = ''
  let lastMihomoSig = ''

  const renderMihomoCard = (state) => {
    const mh = state.mihomoSnap
    const mhLoading = Boolean(state.mihomoLoading)
    const mhPinging = Boolean(state.mihomoPinging)
    const mhSig = JSON.stringify([
      mhLoading,
      mhPinging,
      mh?.connected,
      mh?.version,
      mh?.transport,
      mh?.mixedPort,
      mh?.dedicatedListenersReady,
      mh?.scriptInstalled,
      mh?.error,
      mh?.updatedAt,
      mh?.nodes?.length,
      (mh?.nodes || []).slice(0, 6).map((n) => n.delay),
      (mh?.agentRoutes || []).map((r) => `${r.agent}:${r.mode}:${r.effectiveNode}:${r.dedicatedActive}:${r.circuitState || 'healthy'}:${r.failures || 0}`),
    ])
    if (mhSig === lastMihomoSig) return
    lastMihomoSig = mhSig

    if (!mh && mhLoading) {
      mihomoHost.innerHTML = `
        <div class="al-card al-mihomo-card">
          <div class="al-section-hd"><h3 class="al-section-title">Clash Verge / Mihomo 单 Agent 专属节点路由</h3><span class="al-pill">Named Pipe 连接中...</span></div>
          <div class="al-skel-line" style="width:60%"></div>
        </div>
      `
      return
    }

    const connected = Boolean(mh?.connected)
    const nodes = Array.isArray(mh?.nodes) ? mh.nodes : []
    const routes = Array.isArray(mh?.agentRoutes) ? mh.agentRoutes : []
    const nodeDelayMap = new Map(nodes.map((n) => [n.name, n.delay]))
    const transportLabel = mh?.transport === 'named-pipe'
      ? 'Named Pipe 直连'
      : mh?.transport === 'unix-socket'
        ? 'Unix Socket'
        : mh?.transport === 'tcp'
          ? 'TCP Controller'
          : '未连接'

    const waveHtml = mhPinging
      ? '<span class="al-wave-bars" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>'
      : ''

    const modeBadge = mh?.dedicatedListenersReady
      ? '<span class="al-pill is-ok">5 端真并发独立分流 (:17891–17895)</span>'
      : mh?.scriptInstalled
        ? '<span class="al-pill is-warn">脚本已写入 · 请在 Clash Verge 刷新配置激活</span>'
        : `<span class="al-pill is-accent">共享出口 :${Number(mh?.mixedPort || 7897)} · 支持一键升级独立分流</span>`

    const scriptBtnHtml = mh?.scriptInstalled
      ? '<button type="button" class="al-btn al-btn-sm" data-act="mihomo-uninstall-listeners" title="恢复 Clash Verge 原始扩展脚本">卸载独立分流脚本</button>'
      : '<button type="button" class="al-btn al-btn-sm" data-act="mihomo-install-listeners" title="向 Clash Verge profiles/Script.js 注入 5 个隔离监听端口，让不同 Agent 真并发走不同节点">启用 5 端并发分流</button>'

    const rowsHtml = routes.map((r) => {
      const selVal = r.mode === 'direct' ? '__direct__' : (r.mode === 'node' && r.node ? `node:${r.node}` : '__default__')
      const activeDelay = r.mode === 'node' ? nodeDelayMap.get(r.effectiveNode || r.node) : null
      const portBadge = r.mode === 'direct'
        ? '<span class="al-pill is-ok">直连 DIRECT</span>'
        : r.dedicatedActive && r.mode === 'node'
          ? `<span class="al-pill is-accent al-mono">独立 :${r.dedicatedPort}</span>`
          : `<span class="al-pill al-mono">:${Number(mh?.mixedPort || 7897)}</span>`
      const circuitPill = r.circuitState === 'open'
        ? `<span class="al-pill is-danger al-mono">熔断回退${r.failures ? ` ×${Number(r.failures)}` : ''}</span>`
        : (r.dedicatedActive ? '<span class="al-pill is-ok">物理隔离</span>' : '')
      const delayPill = typeof activeDelay === 'number' && activeDelay > 0
        ? `<span class="al-pill al-mono ${delayTone(activeDelay)}">${activeDelay}ms</span>`
        : (r.mode === 'direct' ? '<span class="al-pill al-mono is-ok">0 hop</span>' : '<span class="al-pill al-mono">--</span>')

      const optsHtml = [
        `<option value="__default__"${selVal === '__default__' ? ' selected' : ''}>跟随 Clash Verge 默认 (${escHtml(mh?.defaultGroup || '自动')})</option>`,
        `<option value="__direct__"${selVal === '__direct__' ? ' selected' : ''}>直连 DIRECT（绕过代理）</option>`,
        ...nodes.map((n) => {
          const val = `node:${n.name}`
          const dStr = typeof n.delay === 'number' && n.delay > 0 ? ` · ${n.delay}ms` : ''
          return `<option value="${escHtml(val)}"${selVal === val ? ' selected' : ''}>${escHtml(n.name)}${dStr}</option>`
        }),
      ].join('')

      return `
        <div class="al-mihomo-row">
          <div class="al-mihomo-agent">
            ${getAgentIconHtml(r.agent, 18)}
            <div class="al-mihomo-agent-meta">
              <strong>${escHtml(r.label)}</strong>
              <span class="al-mono">${escHtml(r.effectiveNode || '跟随 Clash')}</span>
            </div>
          </div>
          <div class="al-mihomo-badges">
            ${portBadge}
            ${circuitPill}
            ${delayPill}
          </div>
          <select class="al-select al-mihomo-select" data-mihomo-agent="${escHtml(r.agent)}" data-prev-val="${escHtml(selVal)}" aria-label="选择 ${escHtml(r.label)} 专属代理节点">
            ${optsHtml}
          </select>
        </div>
      `
    }).join('')

    mihomoHost.innerHTML = `
      <div class="al-card al-mihomo-card">
        <div class="al-section-hd al-mihomo-hd">
          <div class="al-mihomo-title-wrap">
            <h3 class="al-section-title">Clash Verge Rev / Mihomo 单 Agent 节点路由插件</h3>
            <div class="al-mihomo-sub-pills">
              <span class="al-pill ${connected ? 'is-ok' : 'is-warn'}">${connected ? `verge-mihomo ${escHtml(mh.version || '')} · ${transportLabel}` : `未检测到运行中 Mihomo（${escHtml(mh?.error ? formatNetErr(mh.error) : '请确认 Clash Verge 已启动')}）`}</span>
              ${connected ? `<span class="al-pill al-mono">${nodes.length} 节点 / ${(mh.groups || []).length} 策略组</span>` : ''}
              ${modeBadge}
            </div>
          </div>
          <div class="al-mihomo-acts">
            <button type="button" class="al-btn al-btn-primary al-btn-sm" data-act="mihomo-ping"${!connected || mhPinging ? ' disabled' : ''}>${waveHtml}${mhPinging ? '测速中...' : '⚡ 节点测速'}</button>
            ${scriptBtnHtml}
            <button type="button" class="al-btn al-btn-sm" data-act="mihomo-refresh"${mhLoading ? ' disabled' : ''}>刷新</button>
          </div>
        </div>
        ${routes.length
          ? `<div class="al-mihomo-list">${rowsHtml}</div>`
          : '<div class="al-section-sub">启动 Clash Verge Rev 后将自动通过本机 Named Pipe 发现全部代理节点（无需手动开放 9097 TCP 端口）。</div>'}
      </div>
    `
  }

  return {
    el: root,
    render(state) {
      renderMihomoCard(state)

      const net = state.networkSnap
      const loading = Boolean(state.networkLoading)
      probeBtn.disabled = loading
      probeBtn.textContent = loading ? '正在测速诊断...' : '重新全链路测速与地域诊断'
      simBadge.style.display = net?.simulated ? '' : 'none'

      const c = net?.counters || {}
      const eg = net?.egress || {}
      const sig = JSON.stringify([
        loading,
        net?.ok,
        net?.error,
        net?.probedAt,
        net?.simulated,
        eg.mode,
        eg.selfLoopBlocked,
        eg.stackingRisk,
        c.geoStripped,
        c.location400,
        c.directFallbacks,
        c.l0Rescues,
        c.fakePassRescues,
        c.noVisibleRescues,
        c.eofSeals,
        c.oversizedTrims,
        c.selfLoopBlocks,
        c.cyberPolicyRescues,
        c.astra63Fallbacks,
        c.recentEvents?.length,
        c.recentEvents?.[0]?.at,
        net?.advice,
        net?.clash?.groups?.map((g) => g.now),
      ])
      if (sig === lastSig) return
      lastSig = sig

      if (loading && !net) {
        content.innerHTML = `
          <div class="al-skel" aria-busy="true">
            <div class="al-skel-line" style="width:42%"></div>
            <div class="al-skel-line" style="width:88%"></div>
            <div class="al-skel-line" style="width:68%"></div>
          </div>
        `
        return
      }
      if (!net) {
        content.innerHTML = '<div class="al-card"><div class="al-section-sub">点击右上角按钮执行一次网络一体化诊断。</div></div>'
        return
      }
      if (!net.ok) {
        content.innerHTML = `
          <div class="al-card">
            <div class="al-section-hd">
              <h3 class="al-section-title">网络诊断暂未就绪</h3>
              <button type="button" class="al-btn al-btn-primary al-btn-sm" data-act="retry-net">重试诊断</button>
            </div>
            <div class="al-section-sub">${escHtml(formatNetErr(net.error || '内核未响应'))}</div>
          </div>
        `
        return
      }

      const topo = net.topology || {}
      const px = net.proxyExit || {}
      const dx = net.directExit || {}
      const activeExit = topo.proxyUrl ? px : dx
      const totalRescues = Number(c.l0Rescues || 0) + Number(c.fakePassRescues || 0) + Number(c.noVisibleRescues || 0) + Number(c.eofSeals || 0)
      const exitBadgeCls = activeExit.status === 'blocked' ? 'is-danger' : (activeExit.eligible ? 'is-ok' : 'is-warn')
      const exitKpiCls = activeExit.status === 'blocked' ? 'is-danger' : (activeExit.eligible ? 'is-ok' : 'is-warn')

      // 仅在检测到自指环回或 TUN+代理叠车风险时渲染高亮告警条，平时零噪音
      let routeAlertHtml = ''
      if (eg.selfLoopBlocked) {
        routeAlertHtml = `
          <div class="al-alert-banner is-danger">
            <div>
              <strong>已拦截自指环回代理 (${escHtml(eg.selfLoopEndpoint || 'loopback')})</strong>
              <div style="font-size:12px;color:var(--ink-2);margin-top:2px">上级代理地址命中爱丽丝自身监听端口，已强制熔断防止环回死锁；请检查系统代理或 config.json。</div>
            </div>
            <button type="button" class="al-btn al-btn-sm" data-act="retry-net">重新检测</button>
          </div>
        `
      } else if (eg.stackingRisk) {
        routeAlertHtml = `
          <div class="al-alert-banner">
            <div>
              <strong>TUN (${escHtml(topo.tunAdapter || 'virtual')}) 与系统代理并存 · 可能两段叠车</strong>
              <div style="font-size:12px;color:var(--ink-2);margin-top:2px">Antigravity v2.39+ 自身也会读系统代理；若体感高延迟，建议关闭 TUN 仅留系统代理，或将 config.json 的 proxy 设为 "direct"。</div>
            </div>
            <button type="button" class="al-btn al-btn-sm" data-act="retry-net">重新检测</button>
          </div>
        `
      }

      const kpiHtml = `
        <div class="al-kpi-grid">
          <div class="al-kpi">
            <span class="al-kpi-lbl">本机代理拓扑</span>
            <span class="al-kpi-val" style="font-size:16px">${escHtml(modeLabel(topo.mode))}</span>
            <span class="al-kpi-sub al-mono">${escHtml(topo.proxyUrl || 'direct')} · ${escHtml(eg.source || 'auto')}</span>
          </div>
          <div class="al-kpi">
            <span class="al-kpi-lbl">活动出口地域资格</span>
            <span class="al-kpi-val ${exitKpiCls}">${escHtml(activeExit.country || '--')}${activeExit.colo ? ' · ' + escHtml(activeExit.colo) : ''}</span>
            <span class="al-kpi-sub">${escHtml(activeExit.label || '等待探测')}</span>
          </div>
          <div class="al-kpi">
            <span class="al-kpi-lbl">地区锁剥离 / 五层自愈</span>
            <span class="al-kpi-val is-ok">${Number(c.geoStripped || 0)} / ${totalRescues}</span>
            <span class="al-kpi-sub">GEO ${Number(c.geoStripped || 0)} · no-vis ${Number(c.noVisibleRescues || 0)} · 瘦身 ${Number(c.oversizedTrims || 0)}</span>
          </div>
          <div class="al-kpi">
            <span class="al-kpi-lbl">400 地区拒绝 / 直连回退</span>
            <span class="al-kpi-val ${Number(c.location400 || 0) > 0 ? 'is-warn' : ''}">${Number(c.location400 || 0)} / ${Number(c.directFallbacks || 0)}</span>
            <span class="al-kpi-sub">探测于 ${fmtAge(net.probedAt)}</span>
          </div>
        </div>
      `

      const adviceHtml = (net.advice || []).length
        ? `<div class="al-card">
             <div class="al-section-hd"><h3 class="al-section-title">智能链路诊断结论</h3><span class="al-pill ${exitBadgeCls}">${activeExit.eligible ? '地域绿灯' : '需切换出口'}</span></div>
             <div style="display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--ink-2)">
               ${net.advice.map((a) => `<div>• ${escHtml(a)}</div>`).join('')}
             </div>
           </div>`
        : ''

      const pxMeta = px.ok ? `${escHtml(px.label || '已连通')} · ${px.rttMs || 0}ms` : escHtml(px.label || '未走代理')
      const dxMeta = dx.ok ? `${escHtml(dx.label || '已连通')} · ${dx.rttMs || 0}ms` : escHtml(dx.label || '探测失败')

      const exitCompareHtml = `
        <div class="al-net-grid">
          <div class="al-card">
            <div class="al-section-hd"><h3 class="al-section-title">出口双路对比（代理 vs 裸直连）</h3></div>
            <div style="display:flex;flex-direction:column;gap:8px">
              <div class="al-file-item" style="justify-content:space-between;padding:8px 10px">
                <div><strong>代理出口</strong> <span class="al-mono" style="color:var(--ink-3)">${escHtml(px.ip || '--')}</span></div>
                <span class="al-pill ${px.status === 'blocked' ? 'is-danger' : px.eligible ? 'is-ok' : ''}">${pxMeta}</span>
              </div>
              <div class="al-file-item" style="justify-content:space-between;padding:8px 10px">
                <div><strong>本机裸直连</strong> <span class="al-mono" style="color:var(--ink-3)">${escHtml(dx.ip || '--')}</span></div>
                <span class="al-pill ${dx.status === 'blocked' ? 'is-danger' : dx.eligible ? 'is-ok' : ''}">${dxMeta}</span>
              </div>
            </div>
          </div>

          <div class="al-card">
            <div class="al-section-hd"><h3 class="al-section-title">四大核心 AI 上游实时 RTT 测速</h3></div>
            <div style="display:flex;flex-direction:column;gap:6px">
              ${(net.upstreams || []).map((u) => {
                const cls = !u.ok ? 'is-danger' : (u.rttMs < 350 ? 'is-ok' : 'is-warn')
                return `
                  <div class="al-file-item" style="justify-content:space-between;padding:7px 10px">
                    <div style="min-width:0">
                      <div style="font-weight:600;color:var(--ink-1)">${escHtml(u.label)}</div>
                      <div class="al-mono" style="font-size:11px;color:var(--ink-3)">${escHtml(u.host)}</div>
                    </div>
                    <span class="al-pill al-mono ${cls}">${u.ok ? `${u.rttMs}ms (HTTP ${u.status})` : (u.error || '不可达')}</span>
                  </div>
                `
              }).join('')}
            </div>
          </div>
        </div>
      `

      const clash = net.clash || {}
      const mihomoConnected = Boolean(state.mihomoSnap?.connected)
      const clashInnerHtml = clash.available && (clash.groups || []).length
        ? `<div class="al-section-sub al-mono" style="margin-bottom:8px">Controller: ${escHtml(clash.controllerUrl)}</div>
             <div style="display:flex;flex-direction:column;gap:8px">
               ${clash.groups.map((g) => `
                 <div class="al-file-item" style="flex-direction:column;align-items:stretch;gap:6px;padding:9px 10px">
                   <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                     <span><strong>${escHtml(g.name)}</strong> <span class="al-pill">${escHtml(g.type)}</span></span>
                     <span class="al-pill ${g.isBlockedNode ? 'is-danger' : 'is-ok'}">当前：${escHtml(g.now || '--')}${g.isBlockedNode ? ' (高危不支持区!)' : ''}</span>
                   </div>
                   ${(g.suggested || []).length
                     ? `<div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center">
                          <span style="font-size:11px;color:var(--ink-3)">一键切换优选节点：</span>
                          ${g.suggested.map((n) => `<button type="button" class="al-chip" data-clash-group="${escHtml(g.name)}" data-clash-node="${escHtml(n)}">${escHtml(n)}</button>`).join('')}
                        </div>`
                     : ''}
                 </div>
               `).join('')}
             </div>`
        : `<div class="al-section-sub">未探测到开启外部控制端口的 Clash Controller（默认检查 127.0.0.1:9097）。若在 Clash Verge 开启 External Controller，可直接在此面板一键切换美/台/日/新节点。</div>`
      const clashHtml = `
        <details class="al-details al-net-legacy-details"${mihomoConnected ? '' : ' open'}>
          <summary>
            <span class="al-section-title">${mihomoConnected ? '旧版 Clash / Mihomo 策略组兜底（已由上方单 Agent 路由接管）' : 'Clash / Mihomo 策略组智能联动（回退入口）'}</span>
            <span class="al-pill ${mihomoConnected ? 'is-muted' : (clash.available ? 'is-ok' : 'is-warn')}">${mihomoConnected ? '已折叠兜底' : (clash.available ? '已回退展开' : '只读探测')}</span>
          </summary>
          <div class="al-details-body">
            ${clashInnerHtml}
          </div>
        </details>
      `

      const proxyLaneGuideHtml = `
        <details class="al-details">
          <summary>
            <span class="al-section-title">免 TUN 进程级透明代理协同指南（Antigravity v2.39+ / ProxyLane）</span>
            <span class="al-pill is-info">不改系统代理</span>
          </summary>
          <div class="al-details-body" style="display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--ink-2)">
            <div>• <strong>模式 A（推荐 · 零 TUN）</strong>：关闭虚拟网卡 TUN，仅开系统 HTTP 代理（如 <code class="al-mono">127.0.0.1:7897</code>），爱丽丝自动通过 CONNECT 隧道转发至上游并避开自身端口环回。</div>
            <div>• <strong>模式 B（单进程强劫持）</strong>：若某 IDE/CLI 忽略系统代理，可用 <code class="al-mono">threatexpert/ProxyLane</code> 或 <code class="al-mono">yuaotian/antigravity-proxy</code> 按进程树单独走 SOCKS5/HTTP，无需全局 TUN 虚拟网卡。</div>
          </div>
        </details>
      `

      const evs = Array.isArray(c.recentEvents) ? c.recentEvents : []
      const evHtml = `
        <div class="al-card">
          <div class="al-section-hd"><h3 class="al-section-title">实时绕过、地区剥离与穿甲自愈事件流</h3><span class="al-section-sub al-mono">${evs.length} 条记录</span></div>
          ${evs.length
            ? `<div class="al-file-list">${evs.map((e) => `<div class="al-file-item" style="justify-content:space-between"><span><span class="al-pill is-accent">${escHtml(e.kind)}</span> ${escHtml(e.detail)}</span><span class="al-mono" style="color:var(--ink-3)">${fmtAge(e.at)}</span></div>`).join('')}</div>`
            : '<div class="al-section-sub">当前会话暂无触发拦截或回退事件，链路运行顺畅。</div>'}
        </div>
      `

      content.innerHTML = routeAlertHtml + kpiHtml + adviceHtml + exitCompareHtml + clashHtml + proxyLaneGuideHtml + evHtml
    },
  }
}
