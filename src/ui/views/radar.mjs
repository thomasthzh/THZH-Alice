/* THZH：上吧爱丽丝！v14.2 — 视图 01: 四引擎增量任务雷达（带专属 Agent 品牌图标 + Attention Inbox + Collision Guard + Handoff Capsule） */
import { copyTextSafe, escHtml, fmtAge, patchKeyedList, setText } from '../dom-patch.mjs'
import { getAgentIconHtml, getAgentInlineSvg } from '../agent-icons.mjs'

const AGENT_FILTERS = [
  { id: 'all', label: '全部引擎' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'codex', label: 'Codex · Astra' },
  { id: 'minimax', label: 'MiniMax · M4' },
  { id: 'dsh', label: 'DSH' },
]

function stateBadgeInfo(t) {
  if (t.state === 'asking') return { cls: 'al-pill is-warn', text: '待决策' }
  if (t.state === 'running') return { cls: 'al-pill is-ok', text: '执行中' }
  if (t.hasCollision) return { cls: 'al-pill is-danger', text: '冲突风险' }
  return { cls: 'al-pill', text: t.archived ? '归档' : '已完成' }
}

export function createRadarView({ store, transport }) {
  const root = document.createElement('div')
  root.className = 'al-view-radar'
  root.style.display = 'flex'
  root.style.flexDirection = 'column'
  root.style.gap = '12px'
  root.style.minHeight = '0'
  root.style.flex = '1'

  // 固定碰撞告警栏
  const collisionBox = document.createElement('div')
  collisionBox.style.display = 'none'
  root.appendChild(collisionBox)

  // 固定工具栏（搜索框永不销毁，零 IME 中断！）
  const toolbar = document.createElement('div')
  toolbar.className = 'al-toolbar'

  const filterRow = document.createElement('div')
  filterRow.className = 'al-filter-row'
  const filterBtns = new Map()
  for (const f of AGENT_FILTERS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'al-chip'
    btn.dataset.agentFilter = f.id
    const ico = f.id === 'all' ? '' : `<span class="al-chip-ico">${getAgentInlineSvg(f.id)}</span>`
    btn.innerHTML = `${ico}<span class="al-chip-lbl">${f.label}</span>`
    btn.addEventListener('click', () => store.setUi({ taskAgentFilter: f.id }, 'tasks'))
    filterRow.appendChild(btn)
    filterBtns.set(f.id, btn)
  }

  const rightTools = document.createElement('div')
  rightTools.style.display = 'flex'
  rightTools.style.alignItems = 'center'
  rightTools.style.gap = '6px'

  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'al-input'
  searchInput.style.width = '180px'
  searchInput.placeholder = '过滤任务或工作区...'
  searchInput.setAttribute('aria-label', '过滤任务或工作区')
  searchInput.addEventListener('input', (e) => {
    store.setUi({ taskSearch: e.target.value }, 'tasks')
  })

  const subBtn = document.createElement('button')
  subBtn.type = 'button'
  subBtn.className = 'al-chip'
  subBtn.addEventListener('click', () => {
    store.setUi({ taskShowSubagents: !store.state.ui.taskShowSubagents }, 'tasks')
    transport.refreshTasks()
  })

  const archBtn = document.createElement('button')
  archBtn.type = 'button'
  archBtn.className = 'al-chip'
  archBtn.addEventListener('click', () => {
    store.setUi({ taskShowArchived: !store.state.ui.taskShowArchived }, 'tasks')
    transport.refreshTasks()
  })

  const viewModeBtn = document.createElement('button')
  viewModeBtn.type = 'button'
  viewModeBtn.className = 'al-chip'
  viewModeBtn.dataset.act = 'toggle-vibe-board'
  viewModeBtn.textContent = 'Vibe 项目看板'
  viewModeBtn.addEventListener('click', () => {
    const next = store.state.ui.taskViewMode === 'vibe' ? 'stream' : 'vibe'
    store.setUi({ taskViewMode: next }, 'tasks')
    if (next === 'vibe') transport.refreshVibeProjects()
  })

  rightTools.append(viewModeBtn, searchInput, subBtn, archBtn)
  toolbar.append(filterRow, rightTools)
  root.appendChild(toolbar)

  // Vibe 项目看板画布（事件委托 + 签名防抖动 + 引擎筛选同步！）
  const vibeBoardEl = document.createElement('div')
  vibeBoardEl.className = 'al-vibe-grid'
  vibeBoardEl.style.display = 'none'
  vibeBoardEl.addEventListener('click', async (e) => {
    const urlBtn = e.target.closest('[data-vibe-url]')
    if (urlBtn) {
      const r = await transport.postAction('/__alice/open', { kind: 'url', value: urlBtn.dataset.vibeUrl })
      store.showToast(r?.ok ? ('已打开本地端口 ' + urlBtn.dataset.vibeUrl) : '打开端口失败')
      return
    }
    const taskBtn = e.target.closest('[data-vibe-task]')
    if (taskBtn) {
      store.setUi({ taskViewMode: 'stream', selectedTaskId: taskBtn.dataset.vibeTask, handoffResult: null }, 'tasks')
    }
  })
  root.appendChild(vibeBoardEl)
  let lastVibeSig = ''

  // 双栏主画布：42% 列表 + 58% Sticky Inspector
  const split = document.createElement('div')
  split.className = 'al-radar-split'

  const listEl = document.createElement('div')
  listEl.className = 'al-task-list'
  listEl.setAttribute('role', 'listbox')
  listEl.setAttribute('aria-label', 'Agent 任务列表')

  const inspectorEl = document.createElement('aside')
  inspectorEl.className = 'al-inspector'
  inspectorEl.setAttribute('aria-label', '任务详情检视栏')

  split.append(listEl, inspectorEl)
  root.appendChild(split)

  const createTaskRow = () => {
    const row = document.createElement('div')
    row.className = 'al-task-row'
    row.setAttribute('role', 'option')
    row.tabIndex = 0
    row.innerHTML = `
      <div style="display:flex;align-items:flex-start;gap:10px;min-width:0;flex:1">
        <div class="al-m-ico" style="margin-top:2px"></div>
        <div class="al-task-main">
          <div class="al-task-title"></div>
          <div class="al-task-meta">
            <span class="al-ws-dot"></span>
            <span class="al-m-agent"></span>
            <span class="al-m-ws"></span>
            <span class="al-m-branch al-mono"></span>
            <span class="al-m-age al-mono"></span>
          </div>
        </div>
      </div>
      <div class="al-task-right" style="display:flex;align-items:center;gap:6px;flex-shrink:0">
        <span class="al-m-badge"></span>
      </div>
    `
    row.addEventListener('click', () => {
      const id = row.dataset.alKey
      if (id) store.setUi({ selectedTaskId: id, handoffResult: null }, 'tasks')
    })
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        const id = row.dataset.alKey
        if (id) store.setUi({ selectedTaskId: id, handoffResult: null }, 'tasks')
      }
    })
    return row
  }

  const updateTaskRow = (row, t) => {
    const isSel = store.state.ui.selectedTaskId === t.id
    row.classList.toggle('is-selected', isSel)
    row.setAttribute('aria-selected', isSel ? 'true' : 'false')
    const icoWrap = row.querySelector('.al-m-ico')
    const agKey = t.agent || 'antigravity'
    if (icoWrap && icoWrap.dataset.agent !== agKey) {
      icoWrap.dataset.agent = agKey
      icoWrap.innerHTML = getAgentIconHtml(agKey, 26)
    }
    setText(row.querySelector('.al-task-title'), (t.pinned ? '★ ' : '') + (t.title || t.id))
    const dot = row.querySelector('.al-ws-dot')
    if (dot) dot.style.background = t.color || 'var(--accent)'
    setText(row.querySelector('.al-m-agent'), t.agentLabel || t.agent)
    setText(row.querySelector('.al-m-ws'), t.workspace || '通用会话')
    setText(row.querySelector('.al-m-branch'), t.branch ? `${t.branch}${t.gitDirty ? ` (${t.gitDirty})` : ''}` : '')
    setText(row.querySelector('.al-m-age'), fmtAge(t.mtime))
    const badge = row.querySelector('.al-m-badge')
    const info = stateBadgeInfo(t)
    if (badge) {
      if (badge.className !== 'al-m-badge ' + info.cls) badge.className = 'al-m-badge ' + info.cls
      setText(badge, info.text)
    }
  }

  let lastInspectorSig = ''

  const renderInspector = (task) => {
    const ho = store.state.ui.handoffResult
    const sig = task
      ? JSON.stringify([task.id, task.state, task.stateNote, task.pinned, task.gitDirty, task.branch, task.mtime, task.recentTools, task.changedFiles, ho?.taskId, ho?.targetAgent])
      : 'empty'
    if (sig === lastInspectorSig) return
    lastInspectorSig = sig

    if (!task) {
      inspectorEl.innerHTML = '<div class="al-empty">在左侧选择任意会话，即可查看工具轨迹、工作区 Git 变更与跨引擎交接包。</div>'
      return
    }

    const badge = stateBadgeInfo(task)
    const toolsHtml = (task.recentTools || []).length
      ? task.recentTools.map((x) => `<span class="al-pill">${escHtml(x)}</span>`).join('')
      : '<span class="al-section-sub">暂无工具调用记录</span>'

    const filesHtml = (task.changedFiles || []).length
      ? `<div class="al-file-list">${task.changedFiles.map((f) => `<div class="al-file-item"><span class="al-pill">${escHtml(f.status)}</span><span>${escHtml(f.path)}</span></div>`).join('')}</div>`
      : '<span class="al-section-sub">当前工作区干净或非 Git 仓库</span>'

    const qHtml = task.attentionQuestion
      ? `<div class="al-inspector-q"><strong>Attention Inbox · 待决问题</strong><div style="margin-top:4px">${escHtml(task.attentionQuestion)}</div></div>`
      : ''

    const hoHtml = (ho && ho.taskId === task.id && ho.markdown)
      ? `<div>
           <div class="al-section-hd"><span class="al-section-title">Handoff Capsule (${escHtml(ho.targetAgent)})</span>
             <button type="button" class="al-btn al-btn-sm" data-act="copy-handoff">复制交接包</button>
           </div>
           <pre class="al-handoff-pre">${escHtml(ho.markdown)}</pre>
         </div>`
      : ''

    inspectorEl.innerHTML = `
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px">
        <div style="display:flex;align-items:flex-start;gap:10px;min-width:0">
          ${getAgentIconHtml(task.agent || 'antigravity', 30)}
          <div style="min-width:0">
            <div style="font-size:15px;font-weight:700;color:var(--ink-1);word-break:break-word">${escHtml(task.title)}</div>
            <div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px;color:var(--ink-3)">
              <span>${escHtml(task.agentLabel)}</span>
              <span>·</span>
              <span class="al-mono">${escHtml(task.model || '')}</span>
              <span>·</span>
              <span>${escHtml(String(task.turns || 1))} 轮</span>
              <span>·</span>
              <span>${escHtml(fmtAge(task.mtime))}</span>
            </div>
          </div>
        </div>
        <span class="${badge.cls}">${escHtml(badge.text)}</span>
      </div>
      ${qHtml}
      <div style="display:flex;flex-direction:column;gap:4px;font-size:12px">
        <div class="al-section-title">工作区上下文</div>
        <div class="al-mono" style="color:var(--ink-2);word-break:break-all">${escHtml(task.workspacePath || task.workspace || '通用会话')}</div>
        ${task.branch ? `<div style="color:var(--ink-3)">分支 <b class="al-mono" style="color:var(--ink-1)">${escHtml(task.branch)}</b> · ${Number(task.gitDirty || 0)} 处未提交改动</div>` : ''}
      </div>
      <div>
        <div class="al-section-hd"><span class="al-section-title">近期工具轨迹</span></div>
        <div style="display:flex;flex-wrap:wrap;gap:5px">${toolsHtml}</div>
      </div>
      <div>
        <div class="al-section-hd"><span class="al-section-title">Git 未提交文件</span></div>
        ${filesHtml}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;padding-top:6px;border-top:1px solid var(--border)">
        <button type="button" class="al-btn al-btn-primary al-btn-sm" data-act="handoff-codex">交接给 Codex</button>
        <button type="button" class="al-btn al-btn-sm" data-act="handoff-minimax">交接给 MiniMax M4</button>
        <button type="button" class="al-btn al-btn-sm" data-act="pin">${task.pinned ? '取消置顶' : '置顶任务'}</button>
        ${task.workspacePath ? '<button type="button" class="al-btn al-btn-sm" data-act="open-ws">打开工作区</button>' : ''}
      </div>
      ${hoHtml}
    `

    inspectorEl.querySelector('[data-act="pin"]')?.addEventListener('click', async () => {
      await transport.postAction('/__alice/pin', { id: task.id, pinned: !task.pinned })
      store.showToast(task.pinned ? '已取消置顶' : '已置顶任务')
      transport.refreshTasks()
    })
    inspectorEl.querySelector('[data-act="open-ws"]')?.addEventListener('click', async () => {
      await transport.postAction('/__alice/open', { kind: 'path', value: task.workspacePath })
      store.showToast('已呼出系统目录')
    })
    const triggerHandoff = async (targetAgent) => {
      const r = await transport.postAction('/__alice/handoff', { taskId: task.id, targetAgent })
      if (r?.ok) {
        store.setUi({ handoffResult: r }, 'tasks')
        const copied = await copyTextSafe(r.markdown)
        store.showToast(copied ? `已生成并复制 ${targetAgent} 交接包` : `已生成 ${targetAgent} 交接包`)
      }
    }
    inspectorEl.querySelector('[data-act="handoff-codex"]')?.addEventListener('click', () => triggerHandoff('codex'))
    inspectorEl.querySelector('[data-act="handoff-minimax"]')?.addEventListener('click', () => triggerHandoff('minimax'))
    inspectorEl.querySelector('[data-act="copy-handoff"]')?.addEventListener('click', async () => {
      const ok = await copyTextSafe(store.state.ui.handoffResult?.markdown || '')
      store.showToast(ok ? '交接包已复制到剪贴板' : '剪贴板不可用，请手动选中复制')
    })
  }

  return {
    el: root,
    render(state) {
      const snap = state.tasksSnap || { tasks: [], collisions: [], summary: {} }
      const u = state.ui
      const sum = snap.summary || {}
      const eng = sum.engines || {}

      // 碰撞守卫横幅
      const cols = Array.isArray(snap.collisions) ? snap.collisions : []
      if (cols.length > 0) {
        collisionBox.style.display = ''
        collisionBox.className = 'al-alert-banner'
        collisionBox.innerHTML = `<div><strong>Collision Guard · 并发冲突预警</strong> — ${escHtml(cols[0].summary)}</div><span class="al-pill is-danger">${cols.length} 处冲突</span>`
      } else {
        collisionBox.style.display = 'none'
      }

      // 更新筛选按钮激活态与计数（保留专属图标不覆写 innerHTML）
      for (const f of AGENT_FILTERS) {
        const btn = filterBtns.get(f.id)
        if (!btn) continue
        btn.classList.toggle('is-active', u.taskAgentFilter === f.id)
        const cnt = f.id === 'all' ? (sum.total || 0) : (eng[f.id] || 0)
        setText(btn.querySelector('.al-chip-lbl'), cnt > 0 ? `${f.label} (${cnt})` : f.label)
      }
      subBtn.classList.toggle('is-active', u.taskShowSubagents)
      setText(subBtn, `子代理 (${sum.subagents || 0})`)
      archBtn.classList.toggle('is-active', u.taskShowArchived)
      setText(archBtn, `历史归档 (${sum.archived || 0})`)
      const isVibe = u.taskViewMode === 'vibe'
      viewModeBtn.classList.toggle('is-active', isVibe)
      setText(viewModeBtn, isVibe ? '返回会话流' : `Vibe 看板 (${(state.vibeProjects || []).length})`)
      subBtn.style.display = isVibe ? 'none' : ''
      archBtn.style.display = isVibe ? 'none' : ''

      if (document.activeElement !== searchInput && searchInput.value !== u.taskSearch) {
        searchInput.value = u.taskSearch
      }

      // 过滤任务列表
      const q = String(u.taskSearch || '').trim().toLowerCase()

      if (isVibe) {
        split.style.display = 'none'
        vibeBoardEl.style.display = ''
        const projs = (state.vibeProjects || []).filter((p) => {
          if (u.taskAgentFilter !== 'all' && !(p.agents || []).includes(u.taskAgentFilter)) return false
          if (q && !`${p.workspace} ${p.branch} ${(p.agents || []).join(' ')} ${(p.ports || []).map((x) => x.port).join(' ')}`.toLowerCase().includes(q)) return false
          return true
        })
        const vibeSig = JSON.stringify(projs.map((p) => [p.workspace, p.runningCount, p.askingCount, p.totalCount, p.branch, p.gitDirty, p.latestMtime, p.agents, p.ports, p.tasks?.map((t) => t.id + ':' + t.mtime)]))
        if (vibeSig === lastVibeSig) return
        lastVibeSig = vibeSig

        if (!projs.length) {
          vibeBoardEl.innerHTML = '<div class="al-empty">当前筛选条件下暂无活跃 Vibe 项目工作区，可切换引擎筛选或启动任意本地 Agent 会话。</div>'
        } else {
          vibeBoardEl.innerHTML = projs.map((p) => `
            <div class="al-vibe-card">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                <div style="display:flex;align-items:center;gap:8px;min-width:0">
                  <span class="al-ws-dot" style="background:${escHtml(p.color)}"></span>
                  <strong style="font-size:14px;color:var(--ink-1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(p.workspace)}</strong>
                </div>
                <div style="display:flex;gap:4px;flex-shrink:0">
                  ${p.askingCount > 0 ? `<span class="al-pill is-warn">${p.askingCount} 待决</span>` : ''}
                  ${p.runningCount > 0 ? `<span class="al-pill is-ok">${p.runningCount} 执行中</span>` : `<span class="al-pill">${p.totalCount} 会话</span>`}
                </div>
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--ink-3)">
                <span style="display:inline-flex;align-items:center;gap:4px">${p.agents.map((a) => getAgentIconHtml(a, 18)).join('')}</span>
                <span class="al-mono">${p.branch ? `${escHtml(p.branch)}${p.gitDirty ? ` (${p.gitDirty} 脏)` : ''}` : fmtAge(p.latestMtime)}</span>
              </div>
              ${(p.ports || []).length
                ? `<div style="display:flex;flex-wrap:wrap;gap:5px;padding-top:4px">
                     ${p.ports.map((pt) => `<button type="button" class="al-chip al-mono" data-vibe-url="${escHtml(pt.url)}" title="${escHtml(pt.name)} (PID ${pt.pid})">:${pt.port} ${escHtml(pt.stack || pt.name)}${pt.lanExposed ? ' · LAN' : ''}</button>`).join('')}
                   </div>`
                : ''}
              <div style="display:flex;flex-direction:column;gap:4px;padding-top:4px;border-top:1px solid var(--border)">
                ${(p.tasks || []).slice(0, 3).map((t) => `
                  <button type="button" class="al-vibe-task-btn" data-vibe-task="${escHtml(t.id)}">
                    ${getAgentIconHtml(t.agent || 'antigravity', 16)}
                    <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left">${escHtml(t.title)}</span>
                    <span class="al-mono" style="color:var(--ink-3)">${fmtAge(t.mtime)}</span>
                  </button>
                `).join('')}
              </div>
            </div>
          `).join('')
        }
        return
      }
      split.style.display = ''
      vibeBoardEl.style.display = 'none'

      const filtered = (snap.tasks || []).filter((t) => {
        if (u.taskAgentFilter !== 'all' && t.agent !== u.taskAgentFilter) return false
        if (q) {
          const hay = `${t.title} ${t.workspace} ${t.branch} ${t.agentLabel}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })

      if (filtered.length === 0) {
        listEl.innerHTML = '<div class="al-empty">当前筛选条件下暂无活跃 Agent 任务，可切换「历史归档」或启动任意本地 Agent 会话。</div>'
        renderInspector(null)
        return
      }

      patchKeyedList(listEl, filtered, (t) => t.id, createTaskRow, updateTaskRow)

      let selected = filtered.find((t) => t.id === u.selectedTaskId) || filtered[0]
      if (selected && u.selectedTaskId !== selected.id) {
        u.selectedTaskId = selected.id
        const selNode = listEl.querySelector(`[data-al-key="${CSS.escape(selected.id)}"]`)
        if (selNode) selNode.classList.add('is-selected')
      }
      renderInspector(selected)
    },
  }
}
