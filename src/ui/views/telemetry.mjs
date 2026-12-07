/* THZH：上吧爱丽丝！v14 — 视图 03: Token 遥测（8/4 宽屏布局 + 稳定 requestId 锁定 + 独立窗口%/缓存% + 四维品质卡） */
import { escHtml, fmtK, fmtTimeShort, patchKeyedList } from '../dom-patch.mjs'

export function createTelemetryView({ store, transport }) {
  const root = document.createElement('div')
  root.className = 'al-view-telemetry'
  root.style.display = 'flex'
  root.style.flexDirection = 'column'
  root.style.gap = '12px'

  // 顶部 4 格 KPI
  const kpiGrid = document.createElement('div')
  kpiGrid.className = 'al-kpi-grid'
  kpiGrid.innerHTML = `
    <div class="al-kpi"><span class="al-kpi-lbl">今日净消耗</span><span class="al-kpi-val" data-k="net">0</span><span class="al-kpi-sub" data-k="burn">--</span></div>
    <div class="al-kpi"><span class="al-kpi-lbl">KV-Cache 省费 / 命中率</span><span class="al-kpi-val is-ok" data-k="save">$0.00</span><span class="al-kpi-sub" data-k="hit">缓存命中 0%</span></div>
    <div class="al-kpi"><span class="al-kpi-lbl">最新输出速率 / TTFT</span><span class="al-kpi-val" data-k="tps">--</span><span class="al-kpi-sub" data-k="ttft">首字耗时 --</span></div>
    <div class="al-kpi"><span class="al-kpi-lbl">今日请求 / 无感救援</span><span class="al-kpi-val" data-k="reqs">0</span><span class="al-kpi-sub" data-k="rescued">Pass2/3 救援 0 次</span></div>
  `
  root.appendChild(kpiGrid)

  // 独立上下文窗口水位卡（彻底与缓存命中率分开）
  const ctxCard = document.createElement('div')
  ctxCard.className = 'al-card'
  root.appendChild(ctxCard)

  // 8/4 宽屏网格
  const split = document.createElement('div')
  split.className = 'al-telem-split'

  const leftCol = document.createElement('div')
  leftCol.style.display = 'flex'
  leftCol.style.flexDirection = 'column'
  leftCol.style.gap = '12px'

  const qualityCard = document.createElement('div')
  qualityCard.className = 'al-card'

  const chartCard = document.createElement('div')
  chartCard.className = 'al-card'
  chartCard.innerHTML = `
    <div class="al-section-hd">
      <div><h3 class="al-section-title">近期请求审计流水（点击柱条按 requestId 锁定）</h3></div>
      <div style="display:flex;gap:6px">
        <button type="button" class="al-btn al-btn-sm" data-act="unlock">跟随最新</button>
        <button type="button" class="al-btn al-btn-sm" data-act="reset">清空今日</button>
      </div>
    </div>
    <div class="al-bar-wrap" data-bars></div>
  `
  const barsWrap = chartCard.querySelector('[data-bars]')
  chartCard.querySelector('[data-act="unlock"]').addEventListener('click', () => {
    store.setUi({ lockedRequestId: '' }, 'stats')
  })
  chartCard.querySelector('[data-act="reset"]').addEventListener('click', async () => {
    await transport.postAction('/__alice/stats/reset', {})
    store.setUi({ lockedRequestId: '' }, 'stats')
    store.showToast('已重置今日遥测与品质账本')
    transport.refreshStats()
  })

  const hourlyCard = document.createElement('div')
  hourlyCard.className = 'al-card'

  leftCol.append(qualityCard, chartCard, hourlyCard)

  const rightCol = document.createElement('aside')
  rightCol.style.display = 'flex'
  rightCol.style.flexDirection = 'column'
  rightCol.style.gap = '12px'

  const reqInspector = document.createElement('div')
  reqInspector.className = 'al-card'

  const quotaCard = document.createElement('div')
  quotaCard.className = 'al-card'

  rightCol.append(reqInspector, quotaCard)
  split.append(leftCol, rightCol)
  root.appendChild(split)

  const createBar = () => {
    const col = document.createElement('div')
    col.className = 'al-bar-col'
    col.tabIndex = 0
    col.innerHTML = '<div class="al-bar-fill"></div>'
    const lock = () => {
      const rid = col.dataset.alKey
      if (rid) store.setUi({ lockedRequestId: rid }, 'stats')
    }
    col.addEventListener('click', lock)
    col.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); lock() } })
    return col
  }

  return {
    el: root,
    render(state) {
      const st = state.stats || {}
      const td = st.today || { input: 0, cached: 0, output: 0, thoughts: 0, requests: 0, rescued: 0 }
      const an = st.analytics || {}
      const q = st.quality || state.alive?.quality || {}
      const hist = Array.isArray(st.history) ? st.history : []
      const last = st.last || hist[hist.length - 1] || null

      const net = Math.max(0, (td.input || 0) - (td.cached || 0)) + (td.output || 0) + (td.thoughts || 0)
      const hitPct = td.input > 0 ? Math.round((td.cached / td.input) * 100) : 0
      const rescuedTotal = (q.pass2Rescued || 0) + (q.pass3Failover || 0) || (td.rescued || 0)

      kpiGrid.querySelector('[data-k="net"]').textContent = fmtK(net)
      kpiGrid.querySelector('[data-k="burn"]').textContent = `60m 燃速 ${fmtK(an.burnNetTokPerMin || 0)}/m · 等价 $${Number(an.costUsd || 0).toFixed(2)}`
      kpiGrid.querySelector('[data-k="save"]').textContent = '$' + Number(an.savedUsd || 0).toFixed(2)
      kpiGrid.querySelector('[data-k="hit"]').textContent = `缓存命中 ${hitPct}% · 省流 ${an.savedPct || 0}%`
      kpiGrid.querySelector('[data-k="tps"]').textContent = last ? `${last.streamTps || last.tps || 0} t/s` : '--'
      kpiGrid.querySelector('[data-k="ttft"]').textContent = last ? `首字耗时 ${last.ttftMs || 0}ms · 总 ${last.elapsedMs || 0}ms` : '首字耗时 --'
      kpiGrid.querySelector('[data-k="reqs"]').textContent = String(td.requests || 0)
      kpiGrid.querySelector('[data-k="rescued"]').textContent = `Pass2/3 无感救援 ${rescuedTotal} 次`

      // 上下文窗口独立计量条
      const cg = an.contextGauge
      if (cg) {
        const cls = cg.level === 'critical' ? 'is-crit' : cg.level === 'warm' ? 'is-warm' : ''
        ctxCard.innerHTML = `
          <div class="al-section-hd" style="margin-bottom:6px">
            <span class="al-section-title">当前上下文窗口水位（独立于 KV-Cache 命中率）</span>
            <span class="al-mono" style="font-size:12px"><b>${cg.pct}%</b> · ${fmtK(cg.used)} / ${fmtK(cg.limit)} · ${escHtml(cg.model)}</span>
          </div>
          <div class="al-meter-track"><div class="al-meter-fill ${cls}" style="width:${Math.min(100, cg.pct)}%"></div></div>
        `
      } else {
        ctxCard.innerHTML = '<div class="al-section-sub">暂无上下文窗口水位数据（收到任意生成请求后自动显示）。</div>'
      }

      // 四维交付品质评分卡（Pass 1 / Pass 2 / Pass 3 / 截断 EOF）
      qualityCard.innerHTML = `
        <div class="al-section-hd">
          <h3 class="al-section-title">四维交付品质账本（绝不虚报截断流）</h3>
          <span class="al-section-sub al-mono">已结算 ${Number(q.totalSettled || 0)} 笔 · 499 取消 ${Number(q.clientCancel || 0)}</span>
        </div>
        <div class="al-quality-grid">
          <div class="al-quality-cell"><span>Pass 1 首轮直出</span><strong>${Number(q.pass1Complete || 0)}</strong></div>
          <div class="al-quality-cell"><span>Pass 2 破甲救援</span><strong style="color:var(--ok)">${Number(q.pass2Rescued || 0)}</strong></div>
          <div class="al-quality-cell"><span>Pass 3 跨云兜底</span><strong style="color:var(--accent)">${Number(q.pass3Failover || 0)}</strong></div>
          <div class="al-quality-cell"><span>EOF 截断 / 异常</span><strong style="color:var(--warn)">${Number(q.eofTruncated || 0)} / ${Number(q.upstreamError || 0)}</strong></div>
        </div>
      `

      // 柱状图（严格按稳定 requestId keyed 差分，锁定条绝不随新请求漂移！）
      const recent = hist.slice(-32).map((h, i) => ({
        ...h,
        _rid: h.requestId || `legacy_${h.at}_${i}`,
      }))
      const maxTok = Math.max(1, ...recent.map((h) => Number(h.input || 0) + Number(h.output || 0) + Number(h.thoughts || 0)))
      const lockedId = state.ui.lockedRequestId

      if (recent.length === 0) {
        barsWrap.innerHTML = '<div class="al-section-sub" style="margin:auto">暂无请求历史</div>'
      } else {
        patchKeyedList(barsWrap, recent, (h) => h._rid, createBar, (col, h) => {
          const tot = Number(h.input || 0) + Number(h.output || 0) + Number(h.thoughts || 0)
          const pct = Math.max(8, Math.round((tot / maxTok) * 100))
          const isLocked = lockedId === h._rid
          col.classList.toggle('is-locked', isLocked)
          col.title = `${h.model} · in ${fmtK(h.input)} / out ${fmtK(h.output)} / think ${fmtK(h.thoughts)}`
          const fill = col.querySelector('.al-bar-fill')
          fill.style.height = pct + '%'
          fill.classList.toggle('is-rescued', h.servedBy === 'pass2_rescued' || String(h.servedBy || '').includes('crosscloud'))
        })
      }

      // Sticky Request Inspector（锁定按 requestId 精确查找）
      const inspected = (lockedId ? recent.find((h) => h._rid === lockedId) : null) || recent[recent.length - 1] || null
      if (inspected) {
        const isLocked = Boolean(lockedId && inspected._rid === lockedId)
        const inHit = inspected.input > 0 ? Math.round((inspected.cached / inspected.input) * 100) : 0
        reqInspector.innerHTML = `
          <div class="al-section-hd">
            <h3 class="al-section-title">单笔请求检视</h3>
            <span class="al-pill ${isLocked ? 'is-accent' : ''}">${isLocked ? '已锁定 ID' : '最新一笔'}</span>
          </div>
          <div class="al-mono" style="font-size:11px;color:var(--ink-3);margin-bottom:8px" data-locked-rid="${escHtml(inspected._rid)}">${escHtml(inspected._rid)} · ${fmtTimeShort(inspected.at)}</div>
          <div style="display:flex;flex-direction:column;gap:5px;font-size:12px">
            <div style="display:flex;justify-content:space-between"><span style="color:var(--ink-3)">模型 / 车道</span><b class="al-mono">${escHtml(inspected.model)}</b></div>
            <div style="display:flex;justify-content:space-between"><span style="color:var(--ink-3)">实际承接</span><span class="al-mono">${escHtml(inspected.servedBy || 'primary')}</span></div>
            <div style="display:flex;justify-content:space-between"><span style="color:var(--ink-3)">输入 / 缓存命中</span><span class="al-mono">${fmtK(inspected.input)} (${inHit}%)</span></div>
            <div style="display:flex;justify-content:space-between"><span style="color:var(--ink-3)">可见输出 / 思考</span><span class="al-mono">${fmtK(inspected.output)} / ${fmtK(inspected.thoughts)}</span></div>
            <div style="display:flex;justify-content:space-between"><span style="color:var(--ink-3)">流式速率 / TTFT</span><span class="al-mono">${inspected.streamTps || inspected.tps || 0} t/s · ${inspected.ttftMs || 0}ms</span></div>
          </div>
        `
      } else {
        reqInspector.innerHTML = '<div class="al-empty">点击左侧任意请求柱条，即可按稳定 requestId 锁定检视。</div>'
      }

      // 24h 活跃桶
      const hourly = Array.isArray(an.hourly) ? an.hourly : []
      const maxH = Math.max(1, ...hourly.map((x) => Number(x.net || 0)))
      hourlyCard.innerHTML = `
        <div class="al-section-hd"><h3 class="al-section-title">今日 24 小时净消耗热力</h3><span class="al-section-sub al-mono">00:00 – 23:00</span></div>
        <div style="display:grid;grid-template-columns:repeat(24,1fr);gap:3px;align-items:end;height:44px">
          ${hourly.map((x) => {
            const hPct = x.net > 0 ? Math.max(12, Math.round((x.net / maxH) * 100)) : 4
            return `<div title="${String(x.hour).padStart(2, '0')}:00 · ${x.requests} req · ${fmtK(x.net)}" style="height:${hPct}%;border-radius:2px;background:${x.net > 0 ? 'var(--accent)' : 'var(--bg-hover)'}"></div>`
          }).join('')}
        </div>
      `

      // 上游双轨配额卡（quota.groups）
      const qCards = Array.isArray(an.quotaCards) ? an.quotaCards : []
      if (qCards.length > 0) {
        quotaCard.innerHTML = `
          <div class="al-section-hd"><h3 class="al-section-title">上游双轨配额与 Pacing</h3></div>
          <div style="display:flex;flex-direction:column;gap:8px">
            ${qCards.map((c) => {
              const mCls = c.pace === 'critical' ? 'is-crit' : c.pace === 'fast' ? 'is-warm' : ''
              return `<div>
                <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:3px">
                  <span>${escHtml(c.name)}</span>
                  <span class="al-mono">${c.pct}% · ${escHtml(c.paceLabel)}${c.resetLabel ? ' · ' + escHtml(c.resetLabel) : ''}</span>
                </div>
                <div class="al-meter-track"><div class="al-meter-fill ${mCls}" style="width:${c.pct}%"></div></div>
              </div>`
            }).join('')}
          </div>
        `
      } else {
        quotaCard.innerHTML = '<div class="al-section-hd"><h3 class="al-section-title">上游双轨配额</h3></div><div class="al-section-sub">等待上游 quota.groups 数据同步。</div>'
      }
    },
  }
}
