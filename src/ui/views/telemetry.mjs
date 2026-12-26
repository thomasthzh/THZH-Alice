/* THZH：上吧爱丽丝！v24.0 — 视图 04: 用量与遥测（零 innerHTML / 保留 data-locked-rid / .al-bar-col / .al-tok-client-card） */
import { el, fmtAge, fmtK, fmtTimeShort, humanizeError, patchKeyedList, setText } from '../dom-patch.mjs'
import { createAgentIconEl } from '../agent-icons.mjs'

const TOK_RANGES = [
  { id: 'today', label: '今日' },
  { id: 'week', label: '近 7 天' },
  { id: 'month', label: '本月' },
  { id: 'all', label: '累计全部' },
]

export function createTelemetryView({ store, transport }) {
  const root = el('div', { class: 'al-view-telemetry', style: { display: 'flex', flexDirection: 'column', gap: '12px' } })

  const makeKpi = (lbl, cls = '') => {
    const val = el('span', { class: `al-kpi-val ${cls}` }, '--')
    const sub = el('span', { class: 'al-kpi-sub' }, '--')
    return { box: el('div', { class: 'al-kpi' }, el('span', { class: 'al-kpi-lbl' }, lbl), val, sub), val, sub }
  }
  const kNet = makeKpi('今日净消耗')
  const kSave = makeKpi('KV-Cache 省费 / 命中率', 'is-ok')
  const kTps = makeKpi('最新速率 / TTFT')
  const kReqs = makeKpi('今日请求 / 自动重试')
  const kpiGrid = el('div', { class: 'al-kpi-grid' }, kNet.box, kSave.box, kTps.box, kReqs.box)

  const ctxCard = el('div', { class: 'al-card' })
  const qualityCard = el('div', { class: 'al-card' })
  const barsWrap = el('div', { class: 'al-bar-wrap' })
  const chartCard = el('div', { class: 'al-card' },
    el('div', { class: 'al-section-hd' },
      el('h3', { class: 'al-section-title' }, '近期请求审计流水（按 requestId 锁定）'),
      el('div', { style: { display: 'flex', gap: '6px' } },
        el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => store.setUi({ lockedRequestId: '' }, 'stats') }, '跟随最新'),
        el('button', {
          type: 'button', class: 'al-btn al-btn-sm',
          onClick: async () => {
            const r = await transport.postAction('/__alice/stats/reset', {})
            if (r && r.ok === false) { const h = humanizeError(r.error); store.showToast(`重置失败 — ${h.title}：${h.cause}`); return }
            store.setUi({ lockedRequestId: '' }, 'stats')
            store.showToast('已重置今日统计')
            transport.refreshStats()
          },
        }, '清空今日'),
      ),
    ),
    barsWrap,
  )
  const hourlyCard = el('div', { class: 'al-card' })
  const reqInspector = el('div', { class: 'al-card' })
  const quotaCard = el('div', { class: 'al-card' })

  const split = el('div', { class: 'al-telem-split' },
    el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } }, qualityCard, chartCard, hourlyCard),
    el('aside', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } }, reqInspector, quotaCard),
  )

  const tsMetaEl = el('span', { class: 'al-section-sub' }, '统计本机各引擎会话用量（Rust Tokscale）')
  const tsRangeBtns = new Map()
  const tsControls = el('div', { style: { display: 'flex', alignItems: 'center', gap: '5px' } })
  for (const rg of TOK_RANGES) {
    const b = el('button', {
      type: 'button', class: 'al-chip',
      onClick: () => { store.setUi({ tokscaleRange: rg.id }, 'tokscale'); transport.refreshTokscale(rg.id, false) },
    }, rg.label)
    tsControls.appendChild(b)
    tsRangeBtns.set(rg.id, b)
  }
  const tsRefreshBtn = el('button', {
    type: 'button', class: 'al-btn al-btn-sm',
    onClick: () => transport.refreshTokscale(store.state.ui.tokscaleRange, true),
  }, '重新扫描')
  tsControls.appendChild(tsRefreshBtn)
  const tsBody = el('div', {})
  const tokscaleCard = el('section', { class: 'al-card' },
    el('div', { class: 'al-section-hd', style: { flexWrap: 'wrap' } },
      el('div', {}, el('h3', { class: 'al-section-title' }, '跨引擎 Token 账单全景（Tokscale 离线直扫）'), tsMetaEl),
      tsControls,
    ),
    tsBody,
  )

  root.append(kpiGrid, ctxCard, split, tokscaleCard)

  const createBar = () => {
    const fill = el('div', { class: 'al-bar-fill' })
    const col = el('div', { class: 'al-bar-col', tabindex: '0' }, fill)
    const lock = () => { const rid = col.dataset.alKey; if (rid) store.setUi({ lockedRequestId: rid }, 'stats') }
    col.addEventListener('click', lock)
    col.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); lock() } })
    return col
  }

  let lastCtxSig = '', lastQualitySig = '', lastReqSig = '', lastHourlySig = '', lastQuotaSig = '', lastTsSig = ''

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

      setText(kNet.val, fmtK(net))
      setText(kNet.sub, `60m 燃速 ${fmtK(an.burnNetTokPerMin || 0)}/m · $${Number(an.costUsd || 0).toFixed(2)}`)
      setText(kSave.val, '$' + Number(an.savedUsd || 0).toFixed(2))
      setText(kSave.sub, `命中 ${hitPct}% · 省流 ${an.savedPct || 0}%`)
      setText(kTps.val, last ? `${last.streamTps || last.tps || 0} t/s` : '--')
      setText(kTps.sub, last ? `TTFT ${last.ttftMs || 0}ms · 总 ${last.elapsedMs || 0}ms` : 'TTFT --')
      setText(kReqs.val, String(td.requests || 0))
      setText(kReqs.sub, `重试/兜底 ${rescuedTotal} 次`)

      const cg = an.contextGauge
      const cb = st.contextBreakdown
      const ctxSig = JSON.stringify([cg, cb?.updatedAt, cb?.total])
      if (ctxSig !== lastCtxSig) {
        lastCtxSig = ctxSig
        const cbItems = Array.isArray(cb?.items) ? cb.items.filter((x) => x.tokens > 0) : []
        const colorOf = (x) => `var(--ctx-${x.id}, ${x.color || 'var(--accent)'})`
        const cbNode = cbItems.length
          ? el('div', { style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--border)' } },
              el('div', { class: 'al-section-hd', style: { marginBottom: '6px' } }, el('span', { class: 'al-section-title' }, '10 类上下文构成拆解'), el('span', { class: 'al-section-sub' }, cb.hint || '')),
              el('div', { class: 'al-ctx-stack' }, cbItems.map((x) => el('span', { title: `${x.label}: ${fmtK(x.tokens)} (${x.pct}%)`, style: { flex: `${Math.max(1, x.tokens)} 1 0`, minWidth: '3px', background: colorOf(x) } }))),
              el('div', { class: 'al-ctx-legend' }, cbItems.map((x) => el('span', { class: 'al-ctx-tag' }, el('i', { style: { background: colorOf(x) } }), `${x.label} `, el('b', { class: 'al-mono' }, fmtK(x.tokens)), ` (${x.pct}%)`))),
            )
          : null
        if (cg) {
          const cls = cg.level === 'critical' ? 'is-crit' : cg.level === 'warm' ? 'is-warm' : ''
          ctxCard.replaceChildren(
            el('div', { class: 'al-section-hd', style: { marginBottom: '6px' } },
              el('span', { class: 'al-section-title' }, '当前上下文窗口水位'),
              el('span', { class: 'al-mono', style: { fontSize: '12px' } }, el('b', {}, `${cg.pct}%`), ` · ${fmtK(cg.used)} / ${fmtK(cg.limit)} · ${cg.model}`),
            ),
            el('div', { class: 'al-meter-track' }, el('div', { class: `al-meter-fill ${cls}`, style: { width: `${Math.min(100, cg.pct)}%` } })),
            cbNode,
          )
        } else {
          ctxCard.replaceChildren(el('div', { class: 'al-section-sub' }, '暂无上下文窗口水位数据。'), cbNode)
        }
      }

      const qSig = JSON.stringify([q.totalSettled, q.clientCancel, q.pass1Complete, q.pass2Rescued, q.pass3Failover, q.eofTruncated, q.upstreamError])
      if (qSig !== lastQualitySig) {
        lastQualitySig = qSig
        qualityCard.replaceChildren(
          el('div', { class: 'al-section-hd' },
            el('h3', { class: 'al-section-title' }, '四维交付品质账本'),
            el('span', { class: 'al-section-sub al-mono' }, `已结算 ${Number(q.totalSettled || 0)} · 499 ${Number(q.clientCancel || 0)}`),
          ),
          el('div', { class: 'al-quality-grid' },
            el('div', { class: 'al-quality-cell' }, el('span', {}, 'Pass 1 直出'), el('strong', {}, String(Number(q.pass1Complete || 0)))),
            el('div', { class: 'al-quality-cell' }, el('span', {}, 'Pass 2 重试'), el('strong', { style: { color: 'var(--ok)' } }, String(Number(q.pass2Rescued || 0)))),
            el('div', { class: 'al-quality-cell' }, el('span', {}, 'Pass 3 兜底'), el('strong', { style: { color: 'var(--accent)' } }, String(Number(q.pass3Failover || 0)))),
            el('div', { class: 'al-quality-cell' }, el('span', {}, 'EOF / 异常'), el('strong', { style: { color: 'var(--warn)' } }, `${Number(q.eofTruncated || 0)} / ${Number(q.upstreamError || 0)}`)),
          ),
        )
      }

      const recent = hist.slice(-32).map((h) => ({ ...h, _rid: h.requestId || `legacy_${h.at}_${h.model || ''}_${h.input || 0}_${h.output || 0}` }))
      const maxTok = Math.max(1, ...recent.map((h) => Number(h.input || 0) + Number(h.output || 0) + Number(h.thoughts || 0)))
      const lockedId = state.ui.lockedRequestId
      if (!recent.length) {
        barsWrap.replaceChildren(el('div', { class: 'al-section-sub', style: { margin: 'auto' } }, '暂无请求历史'))
      } else {
        patchKeyedList(barsWrap, recent, (h) => h._rid, createBar, (col, h) => {
          const tot = Number(h.input || 0) + Number(h.output || 0) + Number(h.thoughts || 0)
          col.classList.toggle('is-locked', lockedId === h._rid)
          col.title = `${h.model} · in ${fmtK(h.input)} / out ${fmtK(h.output)} / think ${fmtK(h.thoughts)}`
          const fill = col.firstElementChild
          if (fill) {
            fill.style.height = Math.max(8, Math.round((tot / maxTok) * 100)) + '%'
            fill.classList.toggle('is-rescued', String(h.servedBy || '').includes('pass2') || String(h.servedBy || '').includes('crosscloud'))
          }
        })
      }

      const inspected = (lockedId ? recent.find((h) => h._rid === lockedId) : null) || recent[recent.length - 1] || null
      const reqSig = inspected ? `${inspected._rid}:${lockedId === inspected._rid}:${inspected.output}` : 'empty'
      if (reqSig !== lastReqSig) {
        lastReqSig = reqSig
        if (inspected) {
          const isLocked = Boolean(lockedId && inspected._rid === lockedId)
          const inHit = inspected.input > 0 ? Math.round((inspected.cached / inspected.input) * 100) : 0
          const kv = (k, v, bold = false) => el('div', { style: { display: 'flex', justifyContent: 'space-between' } },
            el('span', { style: { color: 'var(--ink-3)' } }, k),
            el(bold ? 'b' : 'span', { class: 'al-mono' }, v),
          )
          reqInspector.replaceChildren(
            el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, '单笔请求检视'), el('span', { class: `al-pill ${isLocked ? 'is-accent' : ''}` }, isLocked ? '已锁定' : '最新')),
            el('div', { class: 'al-mono', style: { fontSize: '11px', color: 'var(--ink-3)', marginBottom: '8px' }, dataset: { lockedRid: inspected._rid } }, `${inspected._rid} · ${fmtTimeShort(inspected.at)}`),
            el('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px' } },
              kv('模型 / 车道', inspected.model, true),
              kv('实际承接', inspected.servedBy || 'primary'),
              kv('输入 / 命中', `${fmtK(inspected.input)} (${inHit}%)`),
              kv('输出 / 思考', `${fmtK(inspected.output)} / ${fmtK(inspected.thoughts)}`),
              kv('速率 / TTFT', `${inspected.streamTps || inspected.tps || 0} t/s · ${inspected.ttftMs || 0}ms`),
            ),
          )
        } else {
          reqInspector.replaceChildren(el('div', { class: 'al-empty' }, '点击左侧柱条锁定 requestId 检视。'))
        }
      }

      const hourly = Array.isArray(an.hourly) ? an.hourly : []
      const hSig = hourly.map((x) => x.requests + ':' + x.net).join(',')
      if (hSig !== lastHourlySig) {
        lastHourlySig = hSig
        const maxH = Math.max(1, ...hourly.map((x) => Number(x.net || 0)))
        hourlyCard.replaceChildren(
          el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, '今日 24 小时净消耗'), el('span', { class: 'al-section-sub al-mono' }, '00:00 – 23:00')),
          el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(24,1fr)', gap: '3px', alignItems: 'end', height: '44px' } },
            hourly.map((x) => el('div', {
              title: `${String(x.hour).padStart(2, '0')}:00 · ${x.requests} req · ${fmtK(x.net)}`,
              style: { height: `${x.net > 0 ? Math.max(12, Math.round((x.net / maxH) * 100)) : 4}%`, borderRadius: '2px', background: x.net > 0 ? 'var(--accent)' : 'var(--bg-hover)' },
            })),
          ),
        )
      }

      const qCards = Array.isArray(an.quotaCards) ? an.quotaCards : []
      const quotaSig = JSON.stringify(qCards)
      if (quotaSig !== lastQuotaSig) {
        lastQuotaSig = quotaSig
        if (qCards.length) {
          quotaCard.replaceChildren(
            el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, '上游配额进度')),
            el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              qCards.map((c) => el('div', {},
                el('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '3px' } },
                  el('span', {}, c.name),
                  el('span', { class: 'al-mono' }, `${c.pct}% · ${c.paceLabel}${c.resetLabel ? ' · ' + c.resetLabel : ''}`),
                ),
                el('div', { class: 'al-meter-track' }, el('div', { class: `al-meter-fill ${c.pace === 'critical' ? 'is-crit' : c.pace === 'fast' ? 'is-warm' : ''}`, style: { width: `${c.pct}%` } })),
              )),
            ),
          )
        } else {
          quotaCard.replaceChildren(el('div', { class: 'al-section-hd' }, el('h3', { class: 'al-section-title' }, '上游配额进度')), el('div', { class: 'al-section-sub' }, '等待上游配额数据。'))
        }
      }

      const activeRange = state.ui.tokscaleRange || 'today'
      for (const rg of TOK_RANGES) tsRangeBtns.get(rg.id)?.classList.toggle('is-active', activeRange === rg.id)
      tsRefreshBtn.disabled = Boolean(state.tokscaleLoading)
      const ts = state.tokscale
      const tsSig = JSON.stringify([activeRange, Boolean(state.tokscaleLoading), ts?.ok, ts?.range, ts?.updatedAt, ts?.refreshing, ts?.error, ts?.totals?.cost, ts?.entries?.length])
      if (tsSig !== lastTsSig) {
        lastTsSig = tsSig
        if (state.tokscaleLoading && (!ts || ts.range !== activeRange)) {
          tsBody.replaceChildren(el('div', { class: 'al-section-sub', style: { padding: '12px 0' } }, '正在扫描本机跨引擎日志...'))
        } else if (ts === null) {
          tsBody.replaceChildren(el('div', { class: 'al-section-sub', style: { padding: '12px 0' } }, '点击「重新扫描」初始化 Tokscale 统计。'))
        } else if (ts?.ok) {
          const tot = ts.totals || {}
          setText(tsMetaEl, `Tokscale · ${ts.processingTimeMs || 0}ms · ${fmtAge(ts.updatedAt)}`)
          const clients = Array.isArray(ts.byClient) ? ts.byClient : []
          const maxCost = Math.max(0.01, ...clients.map((c) => Number(c.cost || 0)))
          const clientsEl = clients.length
            ? el('div', { class: 'al-tok-clients' }, clients.map((c) => el('div', { class: 'al-tok-client-card' },
                el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
                  el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: '600', fontSize: '12px' } }, createAgentIconEl(c.agent, 20), c.label),
                  el('b', { class: 'al-mono', style: { color: 'var(--ok)' } }, `$${Number(c.cost || 0).toFixed(2)}`),
                ),
                el('div', { class: 'al-mono', style: { fontSize: '11px', color: 'var(--ink-3)' } }, `${c.messages} 条 · 入 ${fmtK(c.input)} / 缓 ${fmtK(c.cacheRead)} / 出 ${fmtK(c.output)}`),
                el('div', { class: 'al-meter-track' }, el('div', { class: 'al-meter-fill', style: { width: `${Math.max(4, Math.min(100, Math.round((Number(c.cost || 0) / maxCost) * 100)))}%` } })),
              )))
            : null
          const rows = Array.isArray(ts.entries) ? ts.entries.slice(0, 12) : []
          const tableEl = rows.length
            ? el('div', { style: { overflowX: 'auto' }, dataset: { tsScroll: '1' } },
                el('table', { class: 'al-tok-table' },
                  el('thead', {}, el('tr', {},
                    ['客户端', '模型', '输入', '缓存读', '输出', '推理', '速度', '费用'].map((h, i) => el('th', { class: i >= 2 ? 'al-tok-num' : '' }, h)),
                  )),
                  el('tbody', {}, rows.map((r) => el('tr', {},
                    el('td', {}, el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontFamily: 'var(--font-sans)' } }, createAgentIconEl(r.agent, 18), r.clientLabel)),
                    el('td', {}, r.model),
                    el('td', { class: 'al-tok-num' }, fmtK(r.input)),
                    el('td', { class: 'al-tok-num' }, fmtK(r.cacheRead)),
                    el('td', { class: 'al-tok-num' }, fmtK(r.output)),
                    el('td', { class: 'al-tok-num' }, fmtK(r.reasoning)),
                    el('td', { class: 'al-tok-num' }, r.msPer1K ? `${r.msPer1K}ms/1K` : '--'),
                    el('td', { class: 'al-tok-num', style: { color: 'var(--ok)', fontWeight: '600' } }, `$${Number(r.cost || 0).toFixed(2)}`),
                  ))),
                ),
              )
            : el('div', { class: 'al-empty' }, '该时间范围内暂无会话消耗记录。')
          tsBody.replaceChildren(
            el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '14px', padding: '6px 0 10px', fontSize: '12px', color: 'var(--ink-2)' } },
              el('span', {}, '总等价 ', el('b', { class: 'al-mono', style: { color: 'var(--ok)' } }, `$${Number(tot.cost || 0).toFixed(2)}`)),
              el('span', {}, '消息 ', el('b', { class: 'al-mono', style: { color: 'var(--ink-1)' } }, fmtK(tot.messages || 0))),
              el('span', {}, '净入 ', el('b', { class: 'al-mono', style: { color: 'var(--ink-1)' } }, fmtK(tot.input || 0))),
              el('span', {}, '缓存 ', el('b', { class: 'al-mono', style: { color: 'var(--ink-1)' } }, fmtK(tot.cacheRead || 0))),
              el('span', {}, '输出 ', el('b', { class: 'al-mono', style: { color: 'var(--ink-1)' } }, fmtK(tot.output || 0))),
            ),
            clientsEl, tableEl,
          )
        } else {
          const h = humanizeError(ts?.error || '未检测到 Tokscale')
          tsBody.replaceChildren(el('div', { class: 'al-section-sub', style: { padding: '8px 0' } }, `账单源未就绪（${h.title}：${h.cause}）`))
        }
      }
    },
  }
}
