/* THZH：上吧爱丽丝！v14.2 — 视图 03: 双擎 Token 监控（爱丽丝实时流遥测 + Rust Tokscale 全机跨引擎账单全景） */
import { escHtml, fmtAge, fmtK, fmtTimeShort, humanizeError, patchKeyedList } from '../dom-patch.mjs'
import { getAgentIconHtml } from '../agent-icons.mjs'

const TOK_RANGES = [
  { id: 'today', label: '今日' },
  { id: 'week', label: '近 7 天' },
  { id: 'month', label: '本月' },
  { id: 'all', label: '累计全部' },
]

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
    const r = await transport.postAction('/__alice/stats/reset', {})
    if (r && r.ok === false) {
      const hErr = humanizeError(r.error)
      store.showToast(`重置失败 — ${hErr.title}：${hErr.cause}`)
      return
    }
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

  // 重磅新增：全机跨引擎 Token 监控全景（驱动本机 Rust tokscale --json --offline）
  const tokscaleCard = document.createElement('section')
  tokscaleCard.className = 'al-card'
  const tsHead = document.createElement('div')
  tsHead.className = 'al-section-hd'
  tsHead.style.flexWrap = 'wrap'
  const tsTitleWrap = document.createElement('div')
  tsTitleWrap.innerHTML = `
    <h3 class="al-section-title">全机跨引擎 Token 监控全景（Rust Tokscale 离线直扫）</h3>
    <span class="al-section-sub" data-ts-meta>穿透统计本机 Codex · Antigravity · DSH · MiniMax · Kimi 等全部本地会话（含未走代理的历史用量）</span>
  `
  const tsControls = document.createElement('div')
  tsControls.style.display = 'flex'
  tsControls.style.alignItems = 'center'
  tsControls.style.gap = '5px'
  const tsRangeBtns = new Map()
  for (const rg of TOK_RANGES) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'al-chip'
    b.textContent = rg.label
    b.addEventListener('click', () => {
      store.setUi({ tokscaleRange: rg.id }, 'tokscale')
      transport.refreshTokscale(rg.id, false)
    })
    tsControls.appendChild(b)
    tsRangeBtns.set(rg.id, b)
  }
  const tsRefreshBtn = document.createElement('button')
  tsRefreshBtn.type = 'button'
  tsRefreshBtn.className = 'al-btn al-btn-sm'
  tsRefreshBtn.textContent = '重新扫描'
  tsRefreshBtn.addEventListener('click', () => transport.refreshTokscale(store.state.ui.tokscaleRange, true))
  tsControls.appendChild(tsRefreshBtn)
  tsHead.append(tsTitleWrap, tsControls)

  const tsBody = document.createElement('div')
  tokscaleCard.append(tsHead, tsBody)
  root.appendChild(tokscaleCard)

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

  let lastCtxSig = ''
  let lastQualitySig = ''
  let lastReqSig = ''
  let lastHourlySig = ''
  let lastQuotaSig = ''
  let lastTsSig = ''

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

      // 上下文窗口独立计量条 + 10 类上下文构成拆解（双主题 CSS 变量 + flex 防总宽裁切 + 局部签名防抖动）
      const cg = an.contextGauge
      const cb = st.contextBreakdown
      const ctxSig = JSON.stringify([cg, cb?.updatedAt, cb?.total])
      if (ctxSig !== lastCtxSig) {
        lastCtxSig = ctxSig
        const cbItems = Array.isArray(cb?.items) ? cb.items.filter((x) => x.tokens > 0) : []
        const colorOf = (x) => `var(--ctx-${x.id}, ${x.color || 'var(--accent)'})`
        const cbHtml = cbItems.length
          ? `<div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">
               <div class="al-section-hd" style="margin-bottom:6px">
                 <span class="al-section-title">10 类上下文构成拆解</span>
                 <span class="al-section-sub">${escHtml(cb.hint || '')}</span>
               </div>
               <div class="al-ctx-stack">
                 ${cbItems.map((x) => `<span title="${escHtml(x.label)}: ${fmtK(x.tokens)} (${x.pct}%)" style="flex:${Math.max(1, x.tokens)} 1 0;min-width:3px;background:${colorOf(x)}"></span>`).join('')}
               </div>
               <div class="al-ctx-legend">
                 ${cbItems.map((x) => `<span class="al-ctx-tag"><i style="background:${colorOf(x)}"></i>${escHtml(x.label)} <b class="al-mono">${fmtK(x.tokens)}</b> (${x.pct}%)</span>`).join('')}
               </div>
             </div>`
          : ''
        if (cg) {
          const cls = cg.level === 'critical' ? 'is-crit' : cg.level === 'warm' ? 'is-warm' : ''
          ctxCard.innerHTML = `
            <div class="al-section-hd" style="margin-bottom:6px">
              <span class="al-section-title">当前上下文窗口水位（独立于 KV-Cache 命中率）</span>
              <span class="al-mono" style="font-size:12px"><b>${cg.pct}%</b> · ${fmtK(cg.used)} / ${fmtK(cg.limit)} · ${escHtml(cg.model)}</span>
            </div>
            <div class="al-meter-track"><div class="al-meter-fill ${cls}" style="width:${Math.min(100, cg.pct)}%"></div></div>
            ${cbHtml}
          `
        } else {
          ctxCard.innerHTML = `<div class="al-section-sub">暂无上下文窗口水位数据（收到任意生成请求后自动显示）。</div>${cbHtml}`
        }
      }

      // 四维交付品质评分卡
      const qSig = JSON.stringify([q.totalSettled, q.clientCancel, q.pass1Complete, q.pass2Rescued, q.pass3Failover, q.eofTruncated, q.upstreamError])
      if (qSig !== lastQualitySig) {
        lastQualitySig = qSig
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
      }

      // 柱状图（严格按稳定 requestId 或时间戳复合键 keyed 差分，锁定条绝不漂移！）
      const recent = hist.slice(-32).map((h) => ({
        ...h,
        _rid: h.requestId || `legacy_${h.at}_${h.model || ''}_${h.input || 0}_${h.output || 0}`,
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
          fill.classList.toggle('is-rescued', String(h.servedBy || '').includes('pass2') || String(h.servedBy || '').includes('crosscloud'))
        })
      }

      // Sticky Request Inspector
      const inspected = (lockedId ? recent.find((h) => h._rid === lockedId) : null) || recent[recent.length - 1] || null
      const reqSig = inspected ? `${inspected._rid}:${lockedId === inspected._rid}:${inspected.output}` : 'empty'
      if (reqSig !== lastReqSig) {
        lastReqSig = reqSig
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
      }

      // 24h 活跃桶
      const hourly = Array.isArray(an.hourly) ? an.hourly : []
      const hSig = hourly.map((x) => x.requests + ':' + x.net).join(',')
      if (hSig !== lastHourlySig) {
        lastHourlySig = hSig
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
      }

      // 上游双轨配额卡
      const qCards = Array.isArray(an.quotaCards) ? an.quotaCards : []
      const quotaSig = JSON.stringify(qCards)
      if (quotaSig !== lastQuotaSig) {
        lastQuotaSig = quotaSig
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
      }

      // 渲染全机跨引擎 Rust Tokscale 监控面板（清晰区分 null 待加载 / loading / ok / error，保留横向滚动）
      const activeRange = state.ui.tokscaleRange || 'today'
      for (const rg of TOK_RANGES) {
        tsRangeBtns.get(rg.id)?.classList.toggle('is-active', activeRange === rg.id)
      }
      tsRefreshBtn.disabled = Boolean(state.tokscaleLoading)
      const ts = state.tokscale
      const metaEl = tsTitleWrap.querySelector('[data-ts-meta]')
      const tsSig = JSON.stringify([activeRange, Boolean(state.tokscaleLoading), ts?.ok, ts?.range, ts?.updatedAt, ts?.refreshing, ts?.error, ts?.totals?.cost, ts?.entries?.length])
      if (tsSig !== lastTsSig) {
        lastTsSig = tsSig
        const prevScroll = tsBody.querySelector('[data-ts-scroll]')?.scrollLeft || 0
        if (state.tokscaleLoading && (!ts || ts.range !== activeRange)) {
          tsBody.innerHTML = '<div class="al-section-sub" style="padding:12px 0">Rust Tokscale 引擎正在高速扫描本机全量 Agent 会话日志...</div>'
        } else if (ts === null) {
          tsBody.innerHTML = '<div class="al-section-sub" style="padding:12px 0">正在初始化 Rust Tokscale 账单源，点击右上角「重新扫描」可立即刷新...</div>'
        } else if (ts && ts.ok) {
          const tot = ts.totals || {}
          if (metaEl) {
            metaEl.textContent = `Rust Tokscale 直扫 · 耗时 ${ts.processingTimeMs || 0}ms · 更新于 ${fmtAge(ts.updatedAt)}${ts.refreshing ? ' · 后台静默更新中...' : ''}`
          }
          const clients = Array.isArray(ts.byClient) ? ts.byClient : []
          const maxCost = Math.max(0.01, ...clients.map((c) => Number(c.cost || 0)))
          const clientCardsHtml = clients.length
            ? `<div class="al-tok-clients">${clients.map((c) => {
                const share = Math.max(4, Math.min(100, Math.round((Number(c.cost || 0) / maxCost) * 100)))
                return `
                  <div class="al-tok-client-card">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                      <span style="display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:12px">${getAgentIconHtml(c.agent, 20)}${escHtml(c.label)}</span>
                      <b class="al-mono" style="color:var(--ok)">$${Number(c.cost || 0).toFixed(2)}</b>
                    </div>
                    <div class="al-mono" style="font-size:11px;color:var(--ink-3)">${c.messages} 条 · 入 ${fmtK(c.input)} / 缓 ${fmtK(c.cacheRead)} / 出 ${fmtK(c.output)}</div>
                    <div class="al-meter-track"><div class="al-meter-fill" style="width:${share}%"></div></div>
                  </div>
                `
              }).join('')}</div>`
            : ''

          const rows = Array.isArray(ts.entries) ? ts.entries.slice(0, 12) : []
          const tableHtml = rows.length
            ? `<div style="overflow-x:auto" data-ts-scroll><table class="al-tok-table">
                <thead><tr><th>客户端</th><th>模型</th><th class="al-tok-num">输入</th><th class="al-tok-num">缓存读</th><th class="al-tok-num">输出</th><th class="al-tok-num">推理</th><th class="al-tok-num">速度</th><th class="al-tok-num">等价费用</th></tr></thead>
                <tbody>
                  ${rows.map((r) => `
                    <tr>
                      <td><span style="display:inline-flex;align-items:center;gap:6px;font-family:var(--font-sans)">${getAgentIconHtml(r.agent, 18)}${escHtml(r.clientLabel)}</span></td>
                      <td>${escHtml(r.model)}</td>
                      <td class="al-tok-num">${fmtK(r.input)}</td>
                      <td class="al-tok-num">${fmtK(r.cacheRead)}</td>
                      <td class="al-tok-num">${fmtK(r.output)}</td>
                      <td class="al-tok-num">${fmtK(r.reasoning)}</td>
                      <td class="al-tok-num">${r.msPer1K ? r.msPer1K + 'ms/1K' : '--'}</td>
                      <td class="al-tok-num" style="color:var(--ok);font-weight:600">$${Number(r.cost || 0).toFixed(2)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table></div>`
            : '<div class="al-empty">该时间范围内暂无离线会话消耗记录。</div>'

          tsBody.innerHTML = `
            <div style="display:flex;flex-wrap:wrap;gap:14px;padding:6px 0 10px;font-size:12px;color:var(--ink-2)">
              <span>总等价费用 <b class="al-mono" style="color:var(--ok)">$${Number(tot.cost || 0).toFixed(2)}</b></span>
              <span>总消息 <b class="al-mono" style="color:var(--ink-1)">${fmtK(tot.messages || 0)}</b></span>
              <span>净输入 <b class="al-mono" style="color:var(--ink-1)">${fmtK(tot.input || 0)}</b></span>
              <span>缓存读 <b class="al-mono" style="color:var(--ink-1)">${fmtK(tot.cacheRead || 0)}</b></span>
              <span>总输出 <b class="al-mono" style="color:var(--ink-1)">${fmtK(tot.output || 0)}</b></span>
            </div>
            ${clientCardsHtml}
            ${tableHtml}
          `
          const nextScroll = tsBody.querySelector('[data-ts-scroll]')
          if (nextScroll && prevScroll > 0) nextScroll.scrollLeft = prevScroll
        } else {
          const hErr = humanizeError(ts?.error || '未检测到本机 Rust Tokscale')
          tsBody.innerHTML = `<div class="al-section-sub" style="padding:8px 0">账单源未就绪（${escHtml(hErr.title)}：${escHtml(hErr.cause)}；可执行 <code class="al-mono">bun add -g tokscale</code> 开启 60+ 客户端离线账单全景，当前实时代理统计仍完整可用）。</div>`
        }
      }
    },
  }
}
