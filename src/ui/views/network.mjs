/* THZH：上吧爱丽丝！v15.1 — 视图 03: 网络一体化分析与智能绕过限制（完整签名守卫 + 事件委托 + 清晰异常/模拟态） */
import { escHtml, fmtAge } from '../dom-patch.mjs'

function modeLabel(mode) {
  if (mode === 'tun') return 'TUN 虚拟网卡'
  if (mode === 'system-proxy') return '免 TUN 系统代理'
  return '直连模式'
}

export function createNetworkView({ store, transport }) {
  const root = document.createElement('div')
  root.className = 'al-view-network'
  root.style.display = 'flex'
  root.style.flexDirection = 'column'
  root.style.gap = '12px'

  // 顶部控制条
  const bar = document.createElement('div')
  bar.className = 'al-toolbar'
  bar.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <span class="al-pill is-ok">账号地区锁剥离 (GEO-STRIP) · 常开</span>
      <span class="al-pill is-accent">L0 策略 400 / 假通过 / 缺尾补帧 · 常开</span>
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
    store.showToast('正在并发测速四大上游与出口地域资格...')
  })
  root.appendChild(bar)

  const content = document.createElement('div')
  content.style.display = 'flex'
  content.style.flexDirection = 'column'
  content.style.gap = '12px'
  root.appendChild(content)

  // 事件委托：避免高频重绘反复绑监听
  content.addEventListener('click', async (e) => {
    const clashBtn = e.target.closest('[data-clash-group]')
    if (clashBtn) {
      const group = clashBtn.dataset.clashGroup
      const node = clashBtn.dataset.clashNode
      clashBtn.disabled = true
      const r = await transport.postAction('/__alice/network/clash-switch', { group, node })
      clashBtn.disabled = false
      store.showToast(r?.ok ? `已将「${group}」切至「${node}」` : `切换失败：${r?.error || 'unknown'}`)
      if (r?.ok) transport.refreshNetwork(true)
      return
    }
    if (e.target.closest('[data-act="retry-net"]')) {
      transport.refreshNetwork(true)
    }
  })

  let lastSig = ''

  return {
    el: root,
    render(state) {
      const net = state.networkSnap
      const loading = Boolean(state.networkLoading)
      probeBtn.disabled = loading
      probeBtn.textContent = loading ? '正在测速诊断...' : '重新全链路测速与地域诊断'
      simBadge.style.display = net?.simulated ? '' : 'none'

      const c = net?.counters || {}
      const sig = JSON.stringify([
        loading,
        net?.ok,
        net?.error,
        net?.probedAt,
        net?.simulated,
        c.geoStripped,
        c.location400,
        c.directFallbacks,
        c.l0Rescues,
        c.fakePassRescues,
        c.eofSeals,
        c.oversizedTrims,
        c.recentEvents?.length,
        c.recentEvents?.[0]?.at,
        net?.advice,
        net?.clash?.groups?.map((g) => g.now),
      ])
      if (sig === lastSig) return
      lastSig = sig

      if (loading && !net) {
        content.innerHTML = '<div class="al-card"><div class="al-section-sub">正在并发探测本机出口地域、TUN/系统代理拓扑、四大 AI 上游 RTT 与 Clash 控制器...</div></div>'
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
            <div class="al-section-sub">原因：${escHtml(net.error || '内核未响应')}</div>
          </div>
        `
        return
      }

      const topo = net.topology || {}
      const px = net.proxyExit || {}
      const dx = net.directExit || {}
      const activeExit = topo.proxyUrl ? px : dx
      const totalRescues = Number(c.l0Rescues || 0) + Number(c.fakePassRescues || 0) + Number(c.eofSeals || 0)
      const exitBadgeCls = activeExit.status === 'blocked' ? 'is-danger' : (activeExit.eligible ? 'is-ok' : 'is-warn')
      const exitKpiCls = activeExit.status === 'blocked' ? 'is-danger' : (activeExit.eligible ? 'is-ok' : 'is-warn')

      const kpiHtml = `
        <div class="al-kpi-grid">
          <div class="al-kpi">
            <span class="al-kpi-lbl">本机代理拓扑</span>
            <span class="al-kpi-val">${escHtml(modeLabel(topo.mode))}</span>
            <span class="al-kpi-sub al-mono">${escHtml(topo.proxyUrl || 'direct')}</span>
          </div>
          <div class="al-kpi">
            <span class="al-kpi-lbl">活动出口地域资格</span>
            <span class="al-kpi-val ${exitKpiCls}">${escHtml(activeExit.country || '--')}${activeExit.colo ? ' · ' + escHtml(activeExit.colo) : ''}</span>
            <span class="al-kpi-sub">${escHtml(activeExit.label || '等待探测')}</span>
          </div>
          <div class="al-kpi">
            <span class="al-kpi-lbl">地区锁剥离 / 五层自愈</span>
            <span class="al-kpi-val is-ok">${Number(c.geoStripped || 0)} / ${totalRescues}</span>
            <span class="al-kpi-sub">GEO-STRIP ${Number(c.geoStripped || 0)} · 瘦身 ${Number(c.oversizedTrims || 0)} · 自愈 ${totalRescues}</span>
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
      const clashHtml = clash.available && (clash.groups || []).length
        ? `<div class="al-card">
             <div class="al-section-hd">
               <div>
                 <h3 class="al-section-title">Clash / Mihomo 策略组智能联动（一键切至支持地区节点）</h3>
                 <span class="al-section-sub al-mono">Controller: ${escHtml(clash.controllerUrl)}</span>
               </div>
             </div>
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
             </div>
           </div>`
        : `<div class="al-card">
             <div class="al-section-hd"><h3 class="al-section-title">Clash / Mihomo 联动状态</h3><span class="al-pill">只读探测</span></div>
             <div class="al-section-sub">未探测到开启外部控制端口的 Clash Controller（默认检查 127.0.0.1:9097）。若在 Clash Verge 开启 External Controller，可直接在此面板一键切换美/台/日/新节点。</div>
           </div>`

      const evs = Array.isArray(c.recentEvents) ? c.recentEvents : []
      const evHtml = `
        <div class="al-card">
          <div class="al-section-hd"><h3 class="al-section-title">实时绕过、地区剥离与穿甲自愈事件流</h3><span class="al-section-sub al-mono">${evs.length} 条记录</span></div>
          ${evs.length
            ? `<div class="al-file-list">${evs.map((e) => `<div class="al-file-item" style="justify-content:space-between"><span><span class="al-pill is-accent">${escHtml(e.kind)}</span> ${escHtml(e.detail)}</span><span class="al-mono" style="color:var(--ink-3)">${fmtAge(e.at)}</span></div>`).join('')}</div>`
            : '<div class="al-section-sub">当前会话暂无触发拦截或回退事件，链路运行顺畅。</div>'}
        </div>
      `

      content.innerHTML = kpiHtml + adviceHtml + exitCompareHtml + clashHtml + evHtml
    },
  }
}
