/* THZH：上吧爱丽丝！v24.0 — 视图 02: PID 聚合端口与服务（零 innerHTML / 零 activeElement / 无静默跳行 / startTime 校验） */
import {
  copyTextSafe, createImeGuard, el, getDeepActiveElement, humanizeError, patchKeyedList, setText,
} from '../dom-patch.mjs'
import { createAgentIconEl } from '../agent-icons.mjs'

function mapOpsStackToIcon(g) {
  if (g.self || g.stackId === 'alice') return 'alice'
  if (g.stackId === 'astra' || g.stackId === 'codex') return 'codex'
  if (g.stackId === 'antigravity') return 'antigravity'
  if (g.stackId === 'minimax') return 'minimax'
  if (g.stackId === 'dsh') return 'dsh'
  if (g.stackId === 'local-llm') return 'local-llm'
  return 'other'
}

export function createOpsView({ store, transport }) {
  const root = el('div', {
    class: 'al-view-ops',
    style: { display: 'flex', flexDirection: 'column', gap: '12px', minHeight: '0', flex: '1' },
  })
  const ime = createImeGuard()

  const searchInput = el('input', {
    type: 'search',
    class: 'al-input',
    id: 'al-ops-search',
    style: { maxWidth: '280px' },
    placeholder: '按端口、进程名、技术栈或工作区过滤...',
    'aria-label': '过滤监听服务与进程',
    onInput: (e) => store.setUi({ opsSearch: e.target.value }, 'ops'),
    onKeydown: (e) => { if (ime.isPostCompositionEnter(searchInput, e)) return },
  })
  ime.attach(searchInput)

  const internalBtn = el('button', {
    type: 'button', class: 'al-chip',
    onClick: () => { store.setUi({ opsIncludeInternal: !store.state.ui.opsIncludeInternal }, 'ops'); transport.refreshOps(false) },
  }, '')
  const ignoredBtn = el('button', {
    type: 'button', class: 'al-chip',
    onClick: () => store.setUi({ opsShowIgnored: !store.state.ui.opsShowIgnored }, 'ops'),
  }, '')
  const refreshBtn = el('button', {
    type: 'button', class: 'al-btn al-btn-sm',
    onClick: () => transport.refreshOps(true),
  }, '重新扫描')

  const toolbar = el('div', { class: 'al-toolbar' }, searchInput, el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, internalBtn, ignoredBtn, refreshBtn))
  const ignoredDrawer = el('div', { class: 'al-card', style: { display: 'none' } })
  const portStrip = el('div', { class: 'al-port-strip' })
  const listEl = el('div', { class: 'al-ops-list' })
  const detailEl = el('aside', { class: 'al-inspector' })
  const split = el('div', { class: 'al-radar-split' }, listEl, detailEl)
  root.append(toolbar, ignoredDrawer, portStrip, split)

  const createGroupRow = () => {
    const icoEl = el('div', { class: 'al-o-ico' })
    const titleEl = el('strong', { class: 'al-o-title', style: { fontSize: '13px', color: 'var(--ink-1)' } }, '')
    const stackEl = el('span', { class: 'al-o-stack al-pill' }, '')
    const lanEl = el('span', { class: 'al-o-lan al-pill is-warn', style: { display: 'none' } }, 'LAN')
    const portsEl = el('div', { class: 'al-ops-ports' })
    const subEl = el('div', { class: 'al-ops-sub' })
    const openBtn = el('button', { type: 'button', class: 'al-btn al-btn-sm al-o-open', title: '在浏览器打开' }, '打开 ↗')
    const copyBtn = el('button', { type: 'button', class: 'al-btn al-btn-ghost al-btn-sm al-o-copy', title: '复制地址' }, '复制')
    const killBtn = el('button', { type: 'button', class: 'al-btn al-btn-ghost al-btn-sm al-o-kill', title: '安全停止进程' }, '停止')

    const row = el('div', { class: 'al-ops-row', tabindex: '0' },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: '0' } },
        icoEl,
        el('div', { class: 'al-ops-info' },
          el('div', { class: 'al-ops-top' }, titleEl, stackEl, lanEl),
          portsEl, subEl,
        ),
      ),
      el('div', { class: 'al-ops-act', style: { display: 'flex', alignItems: 'center', gap: '5px', flexShrink: '0' } }, openBtn, copyBtn, killBtn),
    )

    const selectRow = () => {
      const pid = Number(row.dataset.alKey || 0)
      if (pid) store.setUi({ selectedPid: pid, confirmKillPid: 0 }, 'ops')
    }
    row.addEventListener('click', (e) => { if (!e.target.closest?.('.al-o-open, .al-o-copy, .al-o-kill')) selectRow() })
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectRow() } })
    openBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const url = row.dataset.primaryUrl
      if (url) { await transport.postAction('/__alice/open', { kind: 'url', value: url }); store.showToast('已在浏览器打开 ' + url) }
    })
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const url = row.dataset.primaryUrl
      if (url) store.showToast((await copyTextSafe(url)) ? ('已复制地址 ' + url) : '复制失败')
    })
    killBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const pid = Number(row.dataset.alKey || 0)
      if (!pid || row.dataset.protected === '1') return
      if (store.state.ui.confirmKillPid !== pid) {
        store.setUi({ selectedPid: pid, confirmKillPid: pid }, 'ops')
        store.showToast(`再次点击「确认停止」终止 PID ${pid}`)
        return
      }
      const r = await transport.postAction('/__alice/ops/kill', { pid, startTime: row.dataset.startTime || '' })
      store.setUi({ confirmKillPid: 0 }, 'ops')
      if (r?.ok) store.showToast(`已优雅停止进程 PID ${pid}`)
      else {
        const hErr = humanizeError(r?.error)
        store.showToast(`停止失败 — ${hErr.title}：${hErr.cause}`)
      }
      transport.refreshOps(true)
    })
    row._refs = { icoEl, titleEl, stackEl, lanEl, portsEl, subEl, killBtn }
    return row
  }

  const updateGroupRow = (row, g) => {
    const r = row._refs
    row.classList.toggle('is-selected', store.state.ui.selectedPid === g.pid)
    row.dataset.primaryUrl = g.primaryUrl || ''
    row.dataset.startTime = g.startTime || ''
    row.dataset.protected = (g.self || g.protected) ? '1' : '0'
    if (g.self || g.protected) r.killBtn.style.display = 'none'
    else {
      r.killBtn.style.display = ''
      const confirming = store.state.ui.confirmKillPid === g.pid
      setText(r.killBtn, confirming ? '确认停止' : '停止')
      r.killBtn.className = 'al-btn al-btn-sm al-o-kill ' + (confirming ? 'al-btn-danger' : 'al-btn-ghost')
    }
    const ik = mapOpsStackToIcon(g)
    if (r.icoEl.dataset.ik !== ik) {
      r.icoEl.dataset.ik = ik
      r.icoEl.replaceChildren(createAgentIconEl(ik, 26))
    }
    setText(r.titleEl, g.title || g.name)
    setText(r.stackEl, g.self ? '核心' : (g.stack || g.categoryLabel))
    r.stackEl.className = 'al-o-stack al-pill ' + (g.self ? 'is-accent' : (g.category === 'agent' ? 'is-info' : ''))
    r.lanEl.style.display = g.lanExposed ? '' : 'none'
    const portSig = (g.listenerPorts || []).join(',')
    if (r.portsEl.dataset.sig !== portSig) {
      r.portsEl.dataset.sig = portSig
      r.portsEl.replaceChildren(...(g.listenerPorts || []).map((p) => el('span', { class: 'al-pill al-mono' }, `:${p}`)))
    }
    setText(r.subEl, `PID ${g.pid} · ${g.memMB || 0}MB${g.cwd ? ' · ' + g.cwd : ''}`)
  }

  let lastDetailSig = ''
  const renderDetail = (g, missingSelectedPid) => {
    const confirmPid = store.state.ui.confirmKillPid
    const sig = g ? JSON.stringify([g.pid, g.listenerPorts, g.memMB, g.lanExposed, confirmPid]) : `empty:${missingSelectedPid || 0}`
    if (sig === lastDetailSig) return
    lastDetailSig = sig

    if (!g) {
      const msg = missingSelectedPid
        ? `原选中进程 PID ${missingSelectedPid} 已退出或被隐藏，请在左侧重新选择。`
        : '在左侧选择任意进程组，可查看监听端口或执行安全停止。'
      detailEl.replaceChildren(el('div', { class: 'al-empty' }, msg))
      return
    }

    const portsNodes = (g.ports || []).map((p) => el('div', { class: 'al-file-item', style: { justifyContent: 'space-between' } },
      el('span', {}, `:${p.port} `, el('small', { style: { color: 'var(--ink-3)' } }, `(${p.bind})`), p.lanExposed ? el('strong', { style: { color: 'var(--warn)', marginLeft: '4px' } }, 'LAN') : null),
      el('span', { style: { display: 'flex', gap: '4px' } },
        el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => transport.postAction('/__alice/open', { kind: 'url', value: p.url }) }, '访问'),
        el('button', {
          type: 'button', class: 'al-btn al-btn-ghost al-btn-sm',
          onClick: async () => {
            await transport.postAction('/__alice/ops/ignore', { port: p.port, ignore: true })
            store.showToast(`已隐藏端口 :${p.port}`)
            transport.refreshOps(false)
          },
        }, '隐藏'),
      ),
    ))

    const killBlock = g.self
      ? el('span', { class: 'al-section-sub' }, '当前为爱丽丝自身核心进程，已受保护。')
      : (confirmPid === g.pid
        ? el('div', { class: 'al-alert-banner', style: { flexDirection: 'column', alignItems: 'stretch', gap: '8px' } },
            el('div', {}, el('strong', {}, `二次确认：终止进程树 (PID ${g.pid})`), el('div', { style: { marginTop: '3px', fontSize: '12px' } }, `关闭端口：${(g.listenerPorts || []).map((p) => ':' + p).join(', ')}`)),
            el('div', { style: { display: 'flex', gap: '6px' } },
              el('button', {
                type: 'button', class: 'al-btn al-btn-danger al-btn-sm',
                onClick: async () => {
                  const r = await transport.postAction('/__alice/ops/kill', { pid: g.pid, startTime: g.startTime || '' })
                  store.setUi({ confirmKillPid: 0 }, 'ops')
                  if (r?.ok) { store.showToast(`已终止 PID ${g.pid}`); transport.refreshOps(true) }
                  else { const hErr = humanizeError(r?.error); store.showToast(`终止失败 — ${hErr.title}：${hErr.cause}`) }
                },
              }, '确认终止'),
              el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => store.setUi({ confirmKillPid: 0 }, 'ops') }, '取消'),
            ),
          )
        : el('button', { type: 'button', class: 'al-btn al-btn-danger al-btn-sm', onClick: () => store.setUi({ confirmKillPid: g.pid }, 'ops') }, '终止进程及子进程'))

    detailEl.replaceChildren(
      el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
        el('div', {},
          el('div', { style: { fontSize: '15px', fontWeight: '700' } }, g.title || g.name),
          el('div', { class: 'al-mono', style: { fontSize: '12px', color: 'var(--ink-3)' } }, `PID ${g.pid} · ${g.name} · ${g.memMB || 0} MB`),
        ),
        el('span', { class: `al-pill ${g.lanExposed ? 'is-warn' : 'is-ok'}` }, g.lanExposed ? '0.0.0.0 暴露' : '仅本机'),
      ),
      g.cwd ? el('div', { class: 'al-mono', style: { fontSize: '12px', color: 'var(--ink-2)', wordBreak: 'break-all' } }, g.cwd) : null,
      el('div', {},
        el('div', { class: 'al-section-hd' }, el('span', { class: 'al-section-title' }, `监听端口 (${(g.ports || []).length})`)),
        el('div', { class: 'al-file-list' }, portsNodes),
      ),
      el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', paddingTop: '8px', borderTop: '1px solid var(--border)' } },
        g.cwd ? el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => transport.postAction('/__alice/open', { kind: 'path', value: g.cwd }) }, '打开目录') : null,
        killBlock,
      ),
    )
  }

  return {
    el: root,
    searchInput,
    render(state) {
      const snap = state.opsSnap || { processGroups: [], internalHidden: 0, ignoredPorts: [] }
      const u = state.ui
      const ignored = Array.isArray(snap.ignoredPorts) ? snap.ignoredPorts : []
      const ignoredSet = new Set(ignored)

      internalBtn.classList.toggle('is-active', u.opsIncludeInternal)
      setText(internalBtn, u.opsIncludeInternal ? '隐藏内部服务' : `系统内部 (+${snap.internalHidden || 0})`)
      ignoredBtn.classList.toggle('is-active', u.opsShowIgnored)
      setText(ignoredBtn, `已隐藏端口 (${ignored.length})`)

      if (u.opsShowIgnored) {
        ignoredDrawer.style.display = ''
        const ignSig = ignored.join(',')
        if (ignoredDrawer.dataset.sig !== ignSig) {
          ignoredDrawer.dataset.sig = ignSig
          if (!ignored.length) {
            ignoredDrawer.replaceChildren(el('span', { class: 'al-section-sub' }, '暂无隐藏端口。'))
          } else {
            ignoredDrawer.replaceChildren(
              el('div', { class: 'al-section-hd' }, el('span', { class: 'al-section-title' }, '已隐藏端口（点击恢复）')),
              el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                ignored.map((p) => el('button', {
                  type: 'button', class: 'al-chip al-mono',
                  onClick: async () => { await transport.postAction('/__alice/ops/ignore', { port: p, ignore: false }); store.showToast(`已恢复 :${p}`); transport.refreshOps(false) },
                }, `:${p} × 恢复`)),
              ),
            )
          }
        }
      } else {
        ignoredDrawer.style.display = 'none'
      }

      if (getDeepActiveElement(root) !== searchInput && searchInput.value !== u.opsSearch) {
        searchInput.value = u.opsSearch
      }

      const q = String(u.opsSearch || '').trim().toLowerCase()
      const groups = (snap.processGroups || []).filter((g) => {
        if ((g.listenerPorts || []).length > 0 && g.listenerPorts.every((p) => ignoredSet.has(p))) return false
        if (q) {
          const hay = `${g.title} ${g.name} ${g.stack} ${g.pid} ${g.cwd} ${(g.listenerPorts || []).join(' ')}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })

      const flatPorts = []
      for (const g of groups) {
        for (const pt of (g.ports || [])) {
          if (ignoredSet.has(pt.port)) continue
          flatPorts.push({ ...pt, pid: g.pid, stack: g.self ? '核心' : (g.stack || g.categoryLabel || g.name), ik: mapOpsStackToIcon(g), title: g.title || g.name })
          if (flatPorts.length >= 8) break
        }
        if (flatPorts.length >= 8) break
      }
      const stripSig = flatPorts.map((x) => `${x.port}:${x.pid}:${x.lanExposed}:${x.stack}`).join('|')
      if (portStrip.dataset.sig !== stripSig) {
        portStrip.dataset.sig = stripSig
        if (!flatPorts.length) portStrip.style.display = 'none'
        else {
          portStrip.style.display = ''
          portStrip.replaceChildren(...flatPorts.map((p) => el('div', {
            class: 'al-port-tile', style: { cursor: 'pointer' },
            onClick: () => store.setUi({ selectedPid: p.pid, confirmKillPid: 0 }, 'ops'),
          },
            el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
              el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, createAgentIconEl(p.ik, 18), el('strong', { class: 'al-mono', style: { fontSize: '13px', color: 'var(--ink-1)' } }, `:${p.port}`)),
              el('span', { style: { display: 'inline-flex', gap: '4px', flexShrink: '0' } }, el('span', { class: 'al-pill' }, p.stack), p.lanExposed ? el('span', { class: 'al-pill is-warn' }, 'LAN') : null),
            ),
            el('div', { style: { fontSize: '11px', color: 'var(--ink-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.title),
            el('div', { style: { display: 'flex', gap: '5px', marginTop: '2px' } },
              el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: (e) => { e.stopPropagation(); transport.postAction('/__alice/open', { kind: 'url', value: p.url }) } }, '预览'),
              el('button', { type: 'button', class: 'al-btn al-btn-ghost al-btn-sm', onClick: async (e) => { e.stopPropagation(); store.showToast((await copyTextSafe(p.url)) ? '已复制 ' + p.url : '复制失败') } }, '复制'),
            ),
          )))
        }
      }

      if (!groups.length) {
        listEl.replaceChildren(el('div', { class: 'al-empty' }, '未匹配到监听服务进程。'))
        renderDetail(null, u.selectedPid || 0)
        return
      }
      patchKeyedList(listEl, groups, (g) => g.pid, createGroupRow, updateGroupRow)
      // 严禁静默跳回 groups[0]！仅在未选中时保持空态或精确匹配当前 selectedPid
      const sel = u.selectedPid ? (groups.find((g) => g.pid === u.selectedPid) || null) : null
      renderDetail(sel, sel ? 0 : (u.selectedPid || 0))
    },
  }
}
