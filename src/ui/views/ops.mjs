/* THZH：上吧爱丽丝！v14.2 — 视图 02: PID 聚合 Agent 服务栈（带引擎图标 + 固定输入框不丢 IME + 安全两步终止 + 可撤销忽略抽屉） */
import { copyTextSafe, escHtml, humanizeError, patchKeyedList, setText } from '../dom-patch.mjs'
import { getAgentIconHtml } from '../agent-icons.mjs'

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
  const root = document.createElement('div')
  root.className = 'al-view-ops'
  root.style.display = 'flex'
  root.style.flexDirection = 'column'
  root.style.gap = '12px'
  root.style.minHeight = '0'
  root.style.flex = '1'

  // 固定工具栏：搜索 <input> 在整个会话生命周期内仅创建一次，绝不重建！
  const toolbar = document.createElement('div')
  toolbar.className = 'al-toolbar'

  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'al-input'
  searchInput.id = 'al-ops-search'
  searchInput.style.maxWidth = '280px'
  searchInput.placeholder = '按端口、进程名、技术栈或工作区过滤...'
  searchInput.setAttribute('aria-label', '过滤监听服务与进程')
  searchInput.addEventListener('input', (e) => {
    store.setUi({ opsSearch: e.target.value }, 'ops')
  })
  searchInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
  })

  const rightBtns = document.createElement('div')
  rightBtns.style.display = 'flex'
  rightBtns.style.alignItems = 'center'
  rightBtns.style.gap = '6px'

  const internalBtn = document.createElement('button')
  internalBtn.type = 'button'
  internalBtn.className = 'al-chip'
  internalBtn.addEventListener('click', () => {
    store.setUi({ opsIncludeInternal: !store.state.ui.opsIncludeInternal }, 'ops')
    transport.refreshOps(false)
  })

  const ignoredBtn = document.createElement('button')
  ignoredBtn.type = 'button'
  ignoredBtn.className = 'al-chip'
  ignoredBtn.addEventListener('click', () => {
    store.setUi({ opsShowIgnored: !store.state.ui.opsShowIgnored }, 'ops')
  })

  const refreshBtn = document.createElement('button')
  refreshBtn.type = 'button'
  refreshBtn.className = 'al-btn al-btn-sm'
  refreshBtn.textContent = '重新扫描'
  refreshBtn.addEventListener('click', () => transport.refreshOps(true))

  rightBtns.append(internalBtn, ignoredBtn, refreshBtn)
  toolbar.append(searchInput, rightBtns)
  root.appendChild(toolbar)

  // 可撤销的忽略端口管理抽屉（事件委托 + 签名防抖动）
  const ignoredDrawer = document.createElement('div')
  ignoredDrawer.className = 'al-card'
  ignoredDrawer.style.display = 'none'
  ignoredDrawer.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-restore-port]')
    if (!b) return
    const p = Number(b.dataset.restorePort)
    await transport.postAction('/__alice/ops/ignore', { port: p, ignore: false })
    store.showToast(`已恢复显示端口 :${p}`)
    transport.refreshOps(false)
  })
  root.appendChild(ignoredDrawer)

  // v15.1 Vibe 端口可视化速览卡片条（点击瓷砖同步选中下方 PID，独立展示 LAN 徽标）
  const portStrip = document.createElement('div')
  portStrip.className = 'al-port-strip'
  portStrip.addEventListener('click', async (e) => {
    const openBtn = e.target.closest('[data-tile-open]')
    if (openBtn) {
      await transport.postAction('/__alice/open', { kind: 'url', value: openBtn.dataset.tileOpen })
      store.showToast('已在浏览器打开 ' + openBtn.dataset.tileOpen)
      return
    }
    const copyBtn = e.target.closest('[data-tile-copy]')
    if (copyBtn) {
      const ok = await copyTextSafe(copyBtn.dataset.tileCopy)
      store.showToast(ok ? '已复制 ' + copyBtn.dataset.tileCopy : '复制失败')
      return
    }
    const tile = e.target.closest('[data-tile-pid]')
    if (tile) {
      const pid = Number(tile.dataset.tilePid || 0)
      if (pid) store.setUi({ selectedPid: pid, confirmKillPid: 0 }, 'ops')
    }
  })
  root.appendChild(portStrip)

  // 双栏：左 PID 聚合进程表 + 右进程详情与安全终止抽屉
  const split = document.createElement('div')
  split.className = 'al-radar-split'

  const listEl = document.createElement('div')
  listEl.className = 'al-ops-list'

  const detailEl = document.createElement('aside')
  detailEl.className = 'al-inspector'

  split.append(listEl, detailEl)
  root.appendChild(split)

  const createGroupRow = () => {
    const row = document.createElement('div')
    row.className = 'al-ops-row'
    row.tabIndex = 0
    row.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;min-width:0">
        <div class="al-o-ico"></div>
        <div class="al-ops-info">
          <div class="al-ops-top">
            <strong class="al-o-title" style="font-size:13px;color:var(--ink-1)"></strong>
            <span class="al-o-stack al-pill"></span>
            <span class="al-o-lan al-pill is-warn" style="display:none">0.0.0.0 LAN</span>
          </div>
          <div class="al-ops-ports"></div>
          <div class="al-ops-sub"></div>
        </div>
      </div>
      <div class="al-ops-act" style="display:flex;align-items:center;gap:5px;flex-shrink:0">
        <button type="button" class="al-btn al-btn-sm al-o-open" title="在浏览器打开">打开 ↗</button>
        <button type="button" class="al-btn al-btn-ghost al-btn-sm al-o-copy" title="复制本地地址">复制</button>
        <button type="button" class="al-btn al-btn-ghost al-btn-sm al-o-kill" title="安全停止进程">停止</button>
      </div>
    `
    row.addEventListener('click', (e) => {
      if (e.target.closest('.al-o-open, .al-o-copy, .al-o-kill')) return
      const pid = Number(row.dataset.alKey || 0)
      if (pid) store.setUi({ selectedPid: pid, confirmKillPid: 0 }, 'ops')
    })
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        const pid = Number(row.dataset.alKey || 0)
        if (pid) store.setUi({ selectedPid: pid, confirmKillPid: 0 }, 'ops')
      }
    })
    row.querySelector('.al-o-open').addEventListener('click', async (e) => {
      e.stopPropagation()
      const url = row.dataset.primaryUrl
      if (url) {
        await transport.postAction('/__alice/open', { kind: 'url', value: url })
        store.showToast('已在浏览器打开 ' + url)
      }
    })
    row.querySelector('.al-o-copy').addEventListener('click', async (e) => {
      e.stopPropagation()
      const url = row.dataset.primaryUrl
      if (url) {
        const ok = await copyTextSafe(url)
        store.showToast(ok ? ('已复制地址 ' + url) : '复制失败')
      }
    })
    row.querySelector('.al-o-kill').addEventListener('click', async (e) => {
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
      if (r?.ok) {
        store.showToast(`已优雅停止进程 PID ${pid}`)
      } else {
        const hErr = humanizeError(r?.error)
        store.showToast(`停止失败 — ${hErr.title}：${hErr.cause}`)
      }
      transport.refreshOps(true)
    })
    return row
  }

  const updateGroupRow = (row, g) => {
    const isSel = store.state.ui.selectedPid === g.pid
    row.classList.toggle('is-selected', isSel)
    row.dataset.primaryUrl = g.primaryUrl || ''
    row.dataset.startTime = g.startTime || ''
    row.dataset.protected = (g.self || g.protected) ? '1' : '0'
    const killBtn = row.querySelector('.al-o-kill')
    if (killBtn) {
      if (g.self || g.protected) {
        killBtn.style.display = 'none'
      } else {
        killBtn.style.display = ''
        const confirming = store.state.ui.confirmKillPid === g.pid
        setText(killBtn, confirming ? '确认停止' : '停止')
        killBtn.className = 'al-btn al-btn-sm al-o-kill ' + (confirming ? 'al-btn-danger' : 'al-btn-ghost')
      }
    }
    const icoEl = row.querySelector('.al-o-ico')
    const ik = mapOpsStackToIcon(g)
    if (icoEl && icoEl.dataset.ik !== ik) {
      icoEl.dataset.ik = ik
      icoEl.innerHTML = getAgentIconHtml(ik, 26)
    }
    setText(row.querySelector('.al-o-title'), g.title || g.name)
    const stackEl = row.querySelector('.al-o-stack')
    setText(stackEl, g.self ? '爱丽丝核心' : (g.stack || g.categoryLabel))
    stackEl.className = 'al-o-stack al-pill ' + (g.self ? 'is-accent' : (g.category === 'agent' ? 'is-info' : ''))
    const lanEl = row.querySelector('.al-o-lan')
    lanEl.style.display = g.lanExposed ? '' : 'none'

    const portsEl = row.querySelector('.al-ops-ports')
    const portSig = (g.listenerPorts || []).join(',')
    if (portsEl.dataset.sig !== portSig) {
      portsEl.dataset.sig = portSig
      portsEl.innerHTML = (g.listenerPorts || []).map((p) => `<span class="al-pill al-mono">:${p}</span>`).join('')
    }

    setText(row.querySelector('.al-ops-sub'), `PID ${g.pid} · ${g.memMB || 0}MB${g.cwd ? ' · ' + g.cwd : ''}`)
  }

  let lastDetailSig = ''

  const renderDetail = (g, ignoredPorts) => {
    const confirmPid = store.state.ui.confirmKillPid
    const sig = g ? JSON.stringify([g.pid, g.listenerPorts, g.memMB, g.lanExposed, confirmPid, ignoredPorts]) : 'empty'
    if (sig === lastDetailSig) return
    lastDetailSig = sig

    if (!g) {
      detailEl.innerHTML = '<div class="al-empty">在左侧选择任意进程组，可查看全部监听端口、工作目录或执行安全进程终止。</div>'
      return
    }

    const portsHtml = (g.ports || []).map((p) => `
      <div class="al-file-item" style="justify-content:space-between">
        <span>:${p.port} <small style="color:var(--ink-3)">(${escHtml(p.bind)})</small>${p.lanExposed ? ' <strong style="color:var(--warn)">LAN</strong>' : ''}</span>
        <span style="display:flex;gap:4px">
          <button type="button" class="al-btn al-btn-sm" data-open-port="${escHtml(p.url)}">访问</button>
          <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-ignore-port="${p.port}">隐藏</button>
        </span>
      </div>
    `).join('')

    const killBlock = g.self
      ? '<span class="al-section-sub">当前为爱丽丝自身核心进程，已受保护锁定。</span>'
      : (confirmPid === g.pid
        ? `<div class="al-alert-banner" style="flex-direction:column;align-items:stretch;gap:8px">
             <div><strong>二次确认：终止进程及子进程 (PID ${g.pid})</strong><div style="margin-top:3px;font-size:12px">此操作将同时关闭端口：${(g.listenerPorts || []).map((p) => ':' + p).join(', ')}</div></div>
             <div style="display:flex;gap:6px">
               <button type="button" class="al-btn al-btn-danger al-btn-sm" data-act="kill-exec">确认终止进程树</button>
               <button type="button" class="al-btn al-btn-sm" data-act="kill-cancel">取消</button>
             </div>
           </div>`
        : `<button type="button" class="al-btn al-btn-danger al-btn-sm" data-act="kill-arm">终止进程及子进程</button>`)

    detailEl.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <div>
          <div style="font-size:15px;font-weight:700">${escHtml(g.title || g.name)}</div>
          <div class="al-mono" style="font-size:12px;color:var(--ink-3)">PID ${g.pid} · ${escHtml(g.name)} · ${g.memMB || 0} MB</div>
        </div>
        <span class="al-pill ${g.lanExposed ? 'is-warn' : 'is-ok'}">${g.lanExposed ? '0.0.0.0 暴露' : '仅本机 127.0.0.1'}</span>
      </div>
      ${g.cwd ? `<div class="al-mono" style="font-size:12px;color:var(--ink-2);word-break:break-all">${escHtml(g.cwd)}</div>` : ''}
      <div>
        <div class="al-section-hd"><span class="al-section-title">该 PID 持有的全部监听端口 (${(g.ports || []).length})</span></div>
        <div class="al-file-list">${portsHtml}</div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;padding-top:8px;border-top:1px solid var(--border)">
        ${g.cwd ? '<button type="button" class="al-btn al-btn-sm" data-act="open-cwd">打开目录</button>' : ''}
        ${killBlock}
      </div>
    `

    detailEl.querySelectorAll('[data-open-port]').forEach((btn) => {
      btn.addEventListener('click', () => transport.postAction('/__alice/open', { kind: 'url', value: btn.dataset.openPort }))
    })
    detailEl.querySelectorAll('[data-ignore-port]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const p = Number(btn.dataset.ignorePort)
        await transport.postAction('/__alice/ops/ignore', { port: p, ignore: true })
        store.showToast(`已隐藏端口 :${p}（可在顶部「已隐藏端口」随时恢复）`)
        transport.refreshOps(false)
      })
    })
    detailEl.querySelector('[data-act="open-cwd"]')?.addEventListener('click', () => {
      transport.postAction('/__alice/open', { kind: 'path', value: g.cwd })
    })
    detailEl.querySelector('[data-act="kill-arm"]')?.addEventListener('click', () => {
      store.setUi({ confirmKillPid: g.pid }, 'ops')
    })
    detailEl.querySelector('[data-act="kill-cancel"]')?.addEventListener('click', () => {
      store.setUi({ confirmKillPid: 0 }, 'ops')
    })
    detailEl.querySelector('[data-act="kill-exec"]')?.addEventListener('click', async () => {
      const r = await transport.postAction('/__alice/ops/kill', { pid: g.pid, startTime: g.startTime || '' })
      store.setUi({ confirmKillPid: 0 }, 'ops')
      if (r?.ok) {
        store.showToast(`已终止 PID ${g.pid}`)
        transport.refreshOps(true)
      } else {
        const hErr = humanizeError(r?.error)
        store.showToast(`终止失败 — ${hErr.title}：${hErr.cause}`)
      }
    })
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

      // 渲染可撤销忽略端口抽屉（签名守卫防重建闪烁）
      if (u.opsShowIgnored) {
        ignoredDrawer.style.display = ''
        const ignSig = ignored.join(',')
        if (ignoredDrawer.dataset.sig !== ignSig) {
          ignoredDrawer.dataset.sig = ignSig
          if (ignored.length === 0) {
            ignoredDrawer.innerHTML = '<span class="al-section-sub">暂无隐藏端口。可在右侧进程详情中点击「隐藏」，并随时在此恢复。</span>'
          } else {
            ignoredDrawer.innerHTML = `
              <div class="al-section-hd"><span class="al-section-title">已隐藏端口（点击恢复显示）</span></div>
              <div style="display:flex;flex-wrap:wrap;gap:6px">
                ${ignored.map((p) => `<button type="button" class="al-chip al-mono" data-restore-port="${p}">:${p} × 恢复</button>`).join('')}
              </div>
            `
          }
        }
      } else {
        ignoredDrawer.style.display = 'none'
      }

      // 绝不覆写正在聚焦输入的搜索框！
      if (document.activeElement !== searchInput && searchInput.value !== u.opsSearch) {
        searchInput.value = u.opsSearch
      }

      const q = String(u.opsSearch || '').trim().toLowerCase()
      const groups = (snap.processGroups || []).filter((g) => {
        const allIgnored = (g.listenerPorts || []).length > 0 && g.listenerPorts.every((p) => ignoredSet.has(p))
        if (allIgnored) return false
        if (q) {
          const hay = `${g.title} ${g.name} ${g.stack} ${g.pid} ${g.cwd} ${(g.listenerPorts || []).join(' ')}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })

      // 渲染顶部 Vibe 端口可视化速览条（最多 8 个核心端口，拆开技术栈与 LAN 徽标，点击联动下方详情）
      const flatPorts = []
      for (const g of groups) {
        for (const pt of (g.ports || [])) {
          if (ignoredSet.has(pt.port)) continue
          flatPorts.push({ ...pt, pid: g.pid, stack: g.self ? '爱丽丝' : (g.stack || g.categoryLabel || g.name), ik: mapOpsStackToIcon(g), title: g.title || g.name })
          if (flatPorts.length >= 8) break
        }
        if (flatPorts.length >= 8) break
      }
      const stripSig = flatPorts.map((x) => `${x.port}:${x.pid}:${x.lanExposed}:${x.stack}`).join('|')
      if (portStrip.dataset.sig !== stripSig) {
        portStrip.dataset.sig = stripSig
        if (!flatPorts.length) {
          portStrip.style.display = 'none'
        } else {
          portStrip.style.display = ''
          portStrip.innerHTML = flatPorts.map((p) => `
            <div class="al-port-tile" data-tile-pid="${p.pid}" style="cursor:pointer">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                <span style="display:inline-flex;align-items:center;gap:6px">${getAgentIconHtml(p.ik, 18)}<strong class="al-mono" style="font-size:13px;color:var(--ink-1)">:${p.port}</strong></span>
                <span style="display:inline-flex;gap:4px;flex-shrink:0">
                  <span class="al-pill">${escHtml(p.stack)}</span>
                  ${p.lanExposed ? '<span class="al-pill is-warn">LAN</span>' : ''}
                </span>
              </div>
              <div style="font-size:11px;color:var(--ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(p.title)}</div>
              <div style="display:flex;gap:5px;margin-top:2px">
                <button type="button" class="al-btn al-btn-sm" data-tile-open="${escHtml(p.url)}">预览</button>
                <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-tile-copy="${escHtml(p.url)}">复制</button>
              </div>
            </div>
          `).join('')
        }
      }

      if (groups.length === 0) {
        listEl.innerHTML = '<div class="al-empty">未匹配到监听服务进程，可清空搜索词或点击「重新扫描」。</div>'
        renderDetail(null, ignored)
        return
      }

      patchKeyedList(listEl, groups, (g) => g.pid, createGroupRow, updateGroupRow)

      const sel = groups.find((g) => g.pid === u.selectedPid) || groups[0]
      if (sel && u.selectedPid !== sel.pid) {
        u.selectedPid = sel.pid
        const node = listEl.querySelector(`[data-al-key="${sel.pid}"]`)
        if (node) node.classList.add('is-selected')
      }
      renderDetail(sel, ignored)
    },
  }
}
