/* THZH：上吧爱丽丝！v22.0 — 视图 01: T3 Code × AliceIsWatching 三栏实时 Agent 会话工作台 */
import { copyTextSafe, escHtml, fmtAge, fmtK, humanizeError, setText } from '../dom-patch.mjs'
import { getAgentIconHtml, getAgentInlineSvg } from '../agent-icons.mjs'

function t3QuickHash(str = '') {
  const s = String(str || '')
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

function t3ErrToast(prefix, raw) {
  const h = humanizeError(raw)
  return `${prefix}：${h.title}（${h.cause}）`
}

const T3_VLIST_THRESHOLD = 40
const T3_VLIST_ROW_H = 58
const T3_VLIST_GROUP_H = 28
const T3_VLIST_OVERSCAN = 6
const T3_DIFF_COLLAPSE_LINES = 500

const T3_AGENT_FILTERS = [
  { id: 'all', label: '全部引擎' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'codex', label: 'Codex · Astra' },
  { id: 'minimax', label: 'MiniMax · M4' },
  { id: 'dsh', label: 'DSH' },
]

const T3_SLASH_COMMANDS = [
  { cmd: '/diff', desc: '打开工作区 Git Diff 审查抽屉' },
  { cmd: '/tasks', desc: '打开任务清单与成果文档面板' },
  { cmd: '/plan', desc: '阅读实施计划 (implementation_plan.md)' },
  { cmd: '/walkthrough', desc: '阅读验收记录 (walkthrough.md)' },
  { cmd: '/handoff', desc: '生成并复制跨引擎交接胶囊' },
  { cmd: '/new', desc: '在指定工作区新建 Codex 线程' },
  { cmd: '/model', desc: '切换模型（例：/model gpt-6.3-astra）' },
  { cmd: '/permissions', desc: '切换审批权限（ask / read / strict / auto）' },
]

function t3StateBadge(t, work) {
  if (work?.state === 'approval') return { cls: 'al-pill is-warn', text: '待审批' }
  if (work?.state === 'running') return { cls: 'al-pill is-ok', text: '续跑中' }
  if (t.state === 'asking') return { cls: 'al-pill is-warn', text: '待决策' }
  if (t.state === 'running') return { cls: 'al-pill is-ok', text: '执行中' }
  if (t.hasCollision) return { cls: 'al-pill is-danger', text: '冲突风险' }
  return { cls: 'al-pill', text: t.archived ? '归档' : '已完成' }
}

function t3FmtIsoClock(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 零 XSS 轻量 Markdown 渲染器（支持围栏代码块 + 复制按钮、标题、列表、引用、行内代码与粗体） */
function t3RenderInline(raw) {
  let s = escHtml(raw)
  s = s.replace(/`([^`\n]+)`/g, '<code class="al-t3-icode">$1</code>')
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  return s
}

function t3RenderMarkdown(md = '', { streaming = false } = {}) {
  let src = String(md || '').replace(/\r\n/g, '\n')
  if (!src.trim()) return ''
  // 流式阶段若存在未闭合围栏代码块，临时补全闭合以防原文闪烁/布局跳变 (CLS)
  if (streaming) {
    const fences = src.match(/^```/gm)
    if (fences && fences.length % 2 === 1) {
      src += '\n```'
    }
  }
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g
  const parts = []
  let last = 0
  let m
  while ((m = fenceRe.exec(src)) !== null) {
    if (m.index > last) parts.push({ type: 'text', text: src.slice(last, m.index) })
    parts.push({ type: 'code', lang: m[1] || 'text', code: m[2] })
    last = fenceRe.lastIndex
  }
  if (last < src.length) parts.push({ type: 'text', text: src.slice(last) })

  const out = []
  for (const part of parts) {
    if (part.type === 'code') {
      const codeEsc = escHtml(part.code.replace(/\n$/, ''))
      out.push(
        `<div class="al-t3-codebox">` +
          `<div class="al-t3-codehd"><span class="al-mono">${escHtml(part.lang)}</span><button type="button" class="al-t3-copy-code" data-copy-code="1">复制</button></div>` +
          `<pre class="al-t3-codepre"><code>${codeEsc}</code></pre>` +
        `</div>`
      )
      continue
    }
    const lines = part.text.split('\n')
    let inList = false
    let para = []
    const flushPara = () => {
      if (!para.length) return
      out.push(`<p class="al-t3-p">${para.map((l) => t3RenderInline(l)).join('<br>')}</p>`)
      para = []
    }
    const closeList = () => {
      if (inList) { out.push('</ul>'); inList = false }
    }
    for (const ln of lines) {
      const trim = ln.trim()
      if (!trim) {
        flushPara()
        closeList()
        continue
      }
      const hd = trim.match(/^(#{1,4})\s+(.+)$/)
      if (hd) {
        flushPara()
        closeList()
        const lvl = Math.min(4, hd[1].length)
        out.push(`<div class="al-t3-h al-t3-h${lvl}">${t3RenderInline(hd[2])}</div>`)
        continue
      }
      const li = ln.match(/^\s*(?:[-*+]|\d+\.)\s+(.+)$/)
      if (li) {
        flushPara()
        if (!inList) { out.push('<ul class="al-t3-ul">'); inList = true }
        out.push(`<li>${t3RenderInline(li[1])}</li>`)
        continue
      }
      if (trim.startsWith('> ')) {
        flushPara()
        closeList()
        out.push(`<blockquote class="al-t3-quote">${t3RenderInline(trim.slice(2))}</blockquote>`)
        continue
      }
      closeList()
      para.push(ln)
    }
    flushPara()
    closeList()
  }
  return out.join('')
}

/** 统一 Diff 语法高亮渲染器（增行绿 / 删行红 / @@ 区块强调；超 500 行默认折叠） */
function t3RenderDiffLines(diffText = '', { expanded = false } = {}) {
  const lines = String(diffText || '').split('\n')
  const truncated = !expanded && lines.length > T3_DIFF_COLLAPSE_LINES
  const slice = truncated ? lines.slice(0, T3_DIFF_COLLAPSE_LINES) : lines
  const html = slice.map((ln) => {
    let cls = 'al-t3-dl'
    if (ln.startsWith('+++') || ln.startsWith('---') || ln.startsWith('# ===')) cls += ' is-meta'
    else if (ln.startsWith('@@')) cls += ' is-hunk'
    else if (ln.startsWith('+')) cls += ' is-add'
    else if (ln.startsWith('-')) cls += ' is-del'
    return `<div class="${cls}">${escHtml(ln || ' ')}</div>`
  }).join('')
  return { html, totalLines: lines.length, truncated }
}

export function createRadarView({ store, transport }) {
  const root = document.createElement('div')
  root.className = 'al-view-radar'

  // 1. 碰撞告警栏
  const collisionBox = document.createElement('div')
  collisionBox.style.display = 'none'
  root.appendChild(collisionBox)

  // 2. 顶部控制条（引擎芯片 + 新建 Codex 线程 + Vibe 看板切换 + 子代理/归档）
  const toolbar = document.createElement('div')
  toolbar.className = 'al-toolbar al-t3-toolbar'

  const filterRow = document.createElement('div')
  filterRow.className = 'al-filter-row'
  const filterBtns = new Map()
  for (const f of T3_AGENT_FILTERS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'al-chip'
    btn.dataset.agentFilter = f.id
    const ico = f.id === 'all' ? '' : `<span class="al-chip-ico">${getAgentInlineSvg(f.id)}</span>`
    btn.innerHTML = `${ico}<span class="al-chip-lbl">${f.label}</span>`
    btn.addEventListener('click', () => {
      store.setUi({ taskAgentFilter: f.id }, 'tasks')
      if (store.state.ui.taskSearchMode === 'content' && store.state.ui.taskSearch.trim().length >= 2) {
        transport.searchThreadContent(store.state.ui.taskSearch, f.id)
      }
    })
    filterRow.appendChild(btn)
    filterBtns.set(f.id, btn)
  }

  const rightTools = document.createElement('div')
  rightTools.className = 'al-t3-top-acts'

  const newThreadBtn = document.createElement('button')
  newThreadBtn.type = 'button'
  newThreadBtn.className = 'al-btn al-btn-primary al-btn-sm'
  newThreadBtn.dataset.act = 't3-new-thread'
  newThreadBtn.textContent = '+ 新建线程'
  newThreadBtn.addEventListener('click', () => {
    const nextOpen = !store.state.ui.t3NewThreadOpen
    store.setUi({ taskViewMode: 'stream', t3NewThreadOpen: nextOpen }, 'tasks')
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

  rightTools.append(newThreadBtn, viewModeBtn, subBtn, archBtn)
  toolbar.append(filterRow, rightTools)
  root.appendChild(toolbar)

  // 3. Vibe 项目看板（保留完整交互与 Gate 3 契约）
  const vibeBoardEl = document.createElement('div')
  vibeBoardEl.className = 'al-vibe-grid'
  vibeBoardEl.style.display = 'none'
  vibeBoardEl.addEventListener('click', async (e) => {
    const urlBtn = e.target.closest('[data-vibe-url]')
    if (urlBtn) {
      const r = await transport.postAction('/__alice/open', { kind: 'url', value: urlBtn.dataset.vibeUrl })
      store.showToast(r?.ok ? ('已打开本地端口 ' + urlBtn.dataset.vibeUrl) : t3ErrToast('打开端口失败', r?.error))
      return
    }
    const taskBtn = e.target.closest('[data-vibe-task]')
    if (taskBtn) {
      selectThread(taskBtn.dataset.vibeTask, { exitVibe: true })
    }
  })
  root.appendChild(vibeBoardEl)
  let lastVibeSig = ''

  // 4. T3 Code 三栏主工作台容器（左：线程收件箱 | 中：实时会话与 Composer | 右：可折叠 Diff/成果/管理抽屉）
  const workspaceEl = document.createElement('div')
  workspaceEl.className = 'al-t3-workspace'
  root.appendChild(workspaceEl)

  // ==================== 左栏：T3 Code 线程收件箱 ====================
  const sidebarEl = document.createElement('aside')
  sidebarEl.className = 'al-t3-sidebar'
  sidebarEl.setAttribute('aria-label', 'Agent 线程列表')

  const sideHeadEl = document.createElement('div')
  sideHeadEl.className = 'al-t3-side-hd'

  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'al-input al-t3-search'
  searchInput.placeholder = '过滤线程或工作区...'
  searchInput.setAttribute('aria-label', '搜索线程标题或正文')

  let searchDebounce = null
  let searchComposing = false
  searchInput.addEventListener('compositionstart', () => { searchComposing = true })
  searchInput.addEventListener('compositionend', (e) => {
    searchComposing = false
    const val = e.target.value
    store.setUi({ taskSearch: val }, 'tasks')
    if (store.state.ui.taskSearchMode === 'content') {
      if (searchDebounce) clearTimeout(searchDebounce)
      searchDebounce = setTimeout(() => {
        transport.searchThreadContent(val, store.state.ui.taskAgentFilter)
      }, 300)
    }
  })
  searchInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      workspaceEl.classList.remove('is-list-open')
    } else if (e.key === 'Enter' && store.state.ui.taskSearchMode === 'content') {
      if (searchDebounce) clearTimeout(searchDebounce)
      transport.searchThreadContent(searchInput.value, store.state.ui.taskAgentFilter)
    }
  })
  searchInput.addEventListener('input', (e) => {
    if (searchComposing || e.isComposing) return
    const val = e.target.value
    store.setUi({ taskSearch: val }, 'tasks')
    if (store.state.ui.taskSearchMode === 'content') {
      if (searchDebounce) clearTimeout(searchDebounce)
      searchDebounce = setTimeout(() => {
        transport.searchThreadContent(val, store.state.ui.taskAgentFilter)
      }, 300)
    }
  })

  const sideOptsRow = document.createElement('div')
  sideOptsRow.className = 'al-t3-side-opts'

  const modeTitleBtn = document.createElement('button')
  modeTitleBtn.type = 'button'
  modeTitleBtn.className = 'al-t3-mini-btn'
  modeTitleBtn.textContent = '搜标题'
  modeTitleBtn.addEventListener('click', () => {
    store.setUi({ taskSearchMode: 'title' }, 'tasks')
    searchInput.placeholder = '过滤线程或工作区...'
  })

  const modeContentBtn = document.createElement('button')
  modeContentBtn.type = 'button'
  modeContentBtn.className = 'al-t3-mini-btn'
  modeContentBtn.textContent = '查正文'
  modeContentBtn.addEventListener('click', () => {
    store.setUi({ taskSearchMode: 'content' }, 'tasks')
    searchInput.placeholder = '跨会话全文检索 (≥2字)...'
    if (store.state.ui.taskSearch.trim().length >= 2) {
      transport.searchThreadContent(store.state.ui.taskSearch, store.state.ui.taskAgentFilter)
    }
  })

  const groupBtn = document.createElement('button')
  groupBtn.type = 'button'
  groupBtn.className = 'al-t3-mini-btn'
  groupBtn.style.marginLeft = 'auto'
  groupBtn.addEventListener('click', () => {
    store.setUi({ taskGroupByProject: !store.state.ui.taskGroupByProject }, 'tasks')
  })

  const closeListMobileBtn = document.createElement('button')
  closeListMobileBtn.type = 'button'
  closeListMobileBtn.className = 'al-t3-mini-btn al-t3-overlay-close'
  closeListMobileBtn.textContent = '完成'
  closeListMobileBtn.addEventListener('click', () => {
    workspaceEl.classList.remove('is-list-open')
  })

  sideOptsRow.append(modeTitleBtn, modeContentBtn, groupBtn, closeListMobileBtn)
  sideHeadEl.append(searchInput, sideOptsRow)

  const listEl = document.createElement('div')
  listEl.className = 'al-task-list al-t3-thread-list'
  listEl.setAttribute('role', 'listbox')
  listEl.setAttribute('aria-label', 'Agent 会话线程')
  let vListItems = []
  let vListOffsets = []
  let vListTotalH = 0
  let vListSelectedId = ''
  let vListWorksRef = {}
  let vListEnabled = false
  let vListLastRange = ''
  let vListScrollRaf = 0

  const renderVListRowHtml = (t, isSel, works) => {
    const badge = t3StateBadge(t, works[t.id])
    return (
      `<div class="al-task-row al-t3-row ${vListEnabled ? 'al-t3-vlist-row' : ''} ${isSel ? 'is-selected' : ''}" role="option" tabindex="0" aria-selected="${isSel ? 'true' : 'false'}" data-al-key="${escHtml(t.id)}">` +
        `<div class="al-t3-row-ico">${getAgentIconHtml(t.agent || 'antigravity', 22)}</div>` +
        `<div class="al-task-main">` +
          `<div class="al-task-title">${t.pinned ? '★ ' : ''}${escHtml(t.title || t.id)}</div>` +
          `<div class="al-task-meta">` +
            `<span class="al-ws-dot" style="background:${escHtml(t.color || 'var(--accent)')}"></span>` +
            `<span class="al-t3-ws-lbl">${escHtml(t.workspace || '通用会话')}</span>` +
            (t.branch ? `<span class="al-mono">${escHtml(t.branch)}${t.gitDirty ? ` (${t.gitDirty})` : ''}</span>` : '') +
            `<span class="al-mono">${escHtml(fmtAge(t.mtime))}</span>` +
          `</div>` +
        `</div>` +
        `<span class="${badge.cls}">${escHtml(badge.text)}</span>` +
      `</div>`
    )
  }

  const renderVListGroupHtml = (g) => (
    `<div class="al-t3-group-hd ${vListEnabled ? 'al-t3-vlist-group' : ''}">` +
      `<span class="al-ws-dot" style="background:${escHtml(g.color || 'var(--accent)')}"></span>` +
      `<span class="al-t3-group-name">${escHtml(g.name)}</span>` +
      `<span class="al-t3-group-cnt al-mono">${g.count}</span>` +
    `</div>`
  )

  const paintVListWindow = (force = false) => {
    if (!vListEnabled) return
    const total = vListItems.length
    if (!total) return
    const scrollTop = listEl.scrollTop || 0
    const viewH = listEl.clientHeight || 560
    const viewEnd = scrollTop + viewH

    // 二分查找起始索引
    let lo = 0
    let hi = total - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const itemEnd = vListOffsets[mid] + vListItems[mid].h
      if (itemEnd < scrollTop) lo = mid + 1
      else hi = mid
    }
    const startIdx = Math.max(0, lo - T3_VLIST_OVERSCAN)
    let endIdx = lo
    while (endIdx < total && vListOffsets[endIdx] < viewEnd) endIdx++
    endIdx = Math.min(total - 1, endIdx + T3_VLIST_OVERSCAN)
    // 严格限制单窗口 DOM 行数上限（<= 28 行）
    if (endIdx - startIdx + 1 > 28) endIdx = startIdx + 27

    const rangeKey = `${startIdx}:${endIdx}:${vListTotalH}`
    if (!force && rangeKey === vListLastRange) return
    vListLastRange = rangeKey

    const activeFocusKey = document.activeElement?.closest?.('.al-task-row')?.dataset?.alKey || ''
    const topH = vListOffsets[startIdx] || 0
    const lastItem = vListItems[endIdx]
    const bottomH = Math.max(0, vListTotalH - ((vListOffsets[endIdx] || 0) + (lastItem?.h || 0)))

    const chunks = []
    if (topH > 0) chunks.push(`<div class="al-t3-vlist-spacer" style="height:${topH}px" aria-hidden="true"></div>`)
    for (let i = startIdx; i <= endIdx; i++) {
      const it = vListItems[i]
      if (it.type === 'group') chunks.push(renderVListGroupHtml(it))
      else chunks.push(renderVListRowHtml(it.task, it.task.id === vListSelectedId, vListWorksRef))
    }
    if (bottomH > 0) chunks.push(`<div class="al-t3-vlist-spacer" style="height:${bottomH}px" aria-hidden="true"></div>`)
    listEl.innerHTML = chunks.join('')

    if (activeFocusKey) {
      const restored = listEl.querySelector(`.al-task-row[data-al-key="${CSS?.escape ? CSS.escape(activeFocusKey) : activeFocusKey.replace(/"/g, '\\"')}"]`)
      if (restored) restored.focus({ preventScroll: true })
    }
  }

  const onListScroll = () => {
    if (!vListEnabled || vListScrollRaf) return
    vListScrollRaf = requestAnimationFrame(() => {
      vListScrollRaf = 0
      paintVListWindow(false)
    })
  }
  listEl.addEventListener('scroll', onListScroll, { passive: true })

  listEl.addEventListener('click', (e) => {
    const hitBtn = e.target.closest('[data-search-hit]')
    if (hitBtn) {
      selectThread(hitBtn.dataset.searchHit)
      workspaceEl.classList.remove('is-list-open')
      return
    }
    const row = e.target.closest('.al-task-row')
    if (row && row.dataset.alKey) {
      selectThread(row.dataset.alKey)
      workspaceEl.classList.remove('is-list-open')
    }
  })
  listEl.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' || e.key === ' ') {
      const row = e.target.closest('.al-task-row')
      if (row && row.dataset.alKey) {
        e.preventDefault()
        selectThread(row.dataset.alKey)
        workspaceEl.classList.remove('is-list-open')
      }
    }
  })

  sidebarEl.append(sideHeadEl, listEl)

  // ==================== 中栏：T3 Code 实时对话与 Composer ====================
  const stageEl = document.createElement('section')
  stageEl.className = 'al-t3-stage'
  stageEl.setAttribute('aria-label', '实时会话与控制舞台')

  const threadHeadEl = document.createElement('div')
  threadHeadEl.className = 'al-t3-head'
  threadHeadEl.addEventListener('click', async (e) => {
    const task = getSelectedTask()
    if (!task) return
    const actEl = e.target.closest('[data-t3-act]')
    if (!actEl) return
    const act = actEl.dataset.t3Act
    if (act === 'open-list') {
      workspaceEl.classList.toggle('is-list-open')
    } else if (act === 'open-diff') {
      openDrawer('diff')
      transport.loadThreadDiff(task.id, '')
    } else if (act === 'open-board') {
      openDrawer('board')
      const art = actEl.dataset.artifact || ''
      if (art) transport.loadThreadArtifact(task.id, art)
    } else if (act === 'toggle-drawer') {
      const next = !store.state.ui.t3DrawerOpen
      store.setUi({ t3DrawerOpen: next }, 'tasks')
      if (next && store.state.ui.t3DrawerTab === 'diff' && store.state.threadDiff.taskId !== task.id) {
        transport.loadThreadDiff(task.id, '')
      }
    } else if (act === 'pin') {
      await transport.postAction('/__alice/pin', { id: task.id, pinned: !task.pinned })
      store.showToast(task.pinned ? '已取消置顶' : '已置顶线程')
      transport.refreshTasks()
    } else if (act === 'open-ws' && task.workspacePath) {
      await transport.postAction('/__alice/open', { kind: 'path', value: task.workspacePath })
      store.showToast('已打开项目工作区目录')
    } else if (act === 'refresh-thread') {
      transport.loadThread(task.id)
      transport.loadThreadChanges(task.id)
      store.showToast('已刷新当前会话正文与 Diff')
    }
  })

  // 新建 Codex 线程内联工作表（不覆盖 Composer 焦点）
  const newSheetEl = document.createElement('div')
  newSheetEl.className = 'al-t3-new-sheet'
  newSheetEl.style.display = 'none'
  newSheetEl.innerHTML = `
    <div class="al-t3-new-hd">
      <strong>新建 Codex · Astra 交互线程</strong>
      <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-new-close>×</button>
    </div>
    <div class="al-t3-new-grid">
      <label class="al-t3-field">
        <span>目标项目工作区路径</span>
        <input type="text" class="al-input al-mono" data-new-ws placeholder="选择下方项目或粘贴本机绝对路径..." />
      </label>
      <div class="al-t3-ws-pills" data-new-ws-pills></div>
      <label class="al-t3-field">
        <span>首轮任务指令</span>
        <textarea class="al-input al-t3-new-ta" rows="2" data-new-prompt placeholder="例如：审查当前分支未提交代码并补充单测..."></textarea>
      </label>
      <div class="al-t3-new-foot">
        <span class="al-section-sub">通过官方 codex app-server stdio 后台创建，全程零弹窗</span>
        <div style="display:flex;gap:6px">
          <button type="button" class="al-btn al-btn-sm" data-new-close>取消</button>
          <button type="button" class="al-btn al-btn-primary al-btn-sm" data-new-submit>启动新线程</button>
        </div>
      </div>
    </div>
  `
  const newWsInput = newSheetEl.querySelector('[data-new-ws]')
  const newWsPills = newSheetEl.querySelector('[data-new-ws-pills]')
  const newPromptTa = newSheetEl.querySelector('[data-new-prompt]')
  const newSubmitBtn = newSheetEl.querySelector('[data-new-submit]')
  newWsInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter') {
      e.preventDefault()
      newPromptTa.focus()
    } else if (e.key === 'Escape') {
      store.setUi({ t3NewThreadOpen: false }, 'tasks')
    }
  })
  newPromptTa.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' && !e.shiftKey && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      newSubmitBtn.click()
    } else if (e.key === 'Escape') {
      store.setUi({ t3NewThreadOpen: false }, 'tasks')
    }
  })
  newSheetEl.addEventListener('click', async (e) => {
    if (e.target.closest('[data-new-close]')) {
      store.setUi({ t3NewThreadOpen: false }, 'tasks')
      return
    }
    const pill = e.target.closest('[data-pick-ws]')
    if (pill) {
      newWsInput.value = pill.dataset.pickWs || ''
      return
    }
    if (e.target.closest('[data-new-submit]')) {
      const ws = newWsInput.value.trim()
      const text = newPromptTa.value.trim()
      if (!ws) { store.showToast('请先填写或选择一个项目工作区路径'); return }
      if (!text) { store.showToast('请输入首轮任务指令'); return }
      newSubmitBtn.disabled = true
      newSubmitBtn.textContent = '启动中...'
      const u = store.state.ui
      const r = await transport.createNewCodexThread({
        workspacePath: ws,
        text,
        model: u.composerModel,
        effort: u.composerEffort,
        approval: u.composerApproval,
        speed: u.composerSpeed,
      })
      newSubmitBtn.disabled = false
      newSubmitBtn.textContent = '启动新线程'
      if (r?.ok) {
        newPromptTa.value = ''
        store.setUi({ t3NewThreadOpen: false }, 'tasks')
        store.showToast('已启动 Codex 新线程，正在等待首轮响应…')
      } else {
        store.showToast(t3ErrToast('启动失败', r?.error || '未知错误'))
      }
    }
  })

  // 审批 / Attention 告警条
  const bannerEl = document.createElement('div')
  bannerEl.className = 'al-t3-banner'
  bannerEl.style.display = 'none'
  bannerEl.addEventListener('click', async (e) => {
    const task = getSelectedTask()
    if (!task) return
    const btn = e.target.closest('[data-work-act]')
    if (!btn) return
    const act = btn.dataset.workAct
    const r = await transport.actThreadWork(task.id, act)
    if (r?.ok) {
      store.showToast(act === 'accept' ? '已批准命令执行' : act === 'decline' ? '已拒绝该命令' : '已发送中断信号')
    } else {
      store.showToast(t3ErrToast('操作失败', r?.error || '未知错误'))
    }
  })

  // 对话时间线（分离：历史缓存区 + O(1) 流式前沿区 + Diff 摘要底栏）
  const chatEl = document.createElement('div')
  chatEl.className = 'al-t3-chat'
  chatEl.setAttribute('aria-live', 'polite')
  const chatHistoryEl = document.createElement('div')
  chatHistoryEl.className = 'al-t3-chat-history'
  const chatFrontierEl = document.createElement('div')
  chatFrontierEl.className = 'al-t3-chat-frontier'
  const chatFooterEl = document.createElement('div')
  chatFooterEl.className = 'al-t3-chat-footer'
  chatEl.append(chatHistoryEl, chatFrontierEl, chatFooterEl)

  let chatNearBottom = true
  const onChatScroll = () => {
    chatNearBottom = (chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight) < 80
  }
  chatEl.addEventListener('scroll', onChatScroll, { passive: true })

  chatEl.addEventListener('click', async (e) => {
    const task = getSelectedTask()
    const copyBtn = e.target.closest('[data-copy-code]')
    if (copyBtn) {
      const code = copyBtn.closest('.al-t3-codebox')?.querySelector('code')?.textContent || ''
      const ok = await copyTextSafe(code)
      copyBtn.textContent = ok ? '已复制' : '失败'
      setTimeout(() => { copyBtn.textContent = '复制' }, 1400)
      return
    }
    if (e.target.closest('[data-t3-load-more]') && task) {
      const prevHeight = chatEl.scrollHeight
      await transport.loadThread(task.id, { appendOlder: true })
      requestAnimationFrame(() => {
        chatEl.scrollTop += Math.max(0, chatEl.scrollHeight - prevHeight)
      })
      return
    }
    if (e.target.closest('[data-t3-open-diff]') && task) {
      openDrawer('diff')
      transport.loadThreadDiff(task.id, '')
      return
    }
    const artBtn = e.target.closest('[data-t3-open-art]')
    if (artBtn && task) {
      openDrawer('board')
      transport.loadThreadArtifact(task.id, artBtn.dataset.t3OpenArt)
      return
    }
    const workBtn = e.target.closest('[data-work-act]')
    if (workBtn && task) {
      const act = workBtn.dataset.workAct
      if (act === 'copy-draft') {
        const w = getActiveWork(task.id)
        const ok = await copyTextSafe(w?.text || '')
        store.showToast(ok ? '已复制排队草稿，可直接粘贴到原 IDE' : t3ErrToast('复制失败', '剪贴板不可用'))
        return
      }
      const r = await transport.actThreadWork(task.id, act)
      store.showToast(r?.ok ? '状态已更新' : t3ErrToast('操作失败', r?.error || '未知错误'))
    }
  })

  // 底部 T3 Code Composer（固定 DOM，绝不打断中文 IME 输入！）
  const composerWrap = document.createElement('div')
  composerWrap.className = 'al-t3-composer'

  const popoverEl = document.createElement('div')
  popoverEl.className = 'al-t3-popover'
  popoverEl.style.display = 'none'

  let popoverState = { mode: '', items: [], activeIdx: 0 }
  let atFetchTimer = null

  const hidePopover = () => {
    popoverState = { mode: '', items: [], activeIdx: 0 }
    popoverEl.style.display = 'none'
    popoverEl.innerHTML = ''
  }

  const renderPopover = () => {
    if (!popoverState.mode || !popoverState.items.length) {
      popoverEl.style.display = 'none'
      return
    }
    popoverEl.style.display = ''
    popoverEl.innerHTML = popoverState.items.map((it, idx) => `
      <button type="button" class="al-t3-pop-item ${idx === popoverState.activeIdx ? 'is-active' : ''}" data-pop-idx="${idx}">
        <span class="al-mono al-t3-pop-key">${escHtml(it.label)}</span>
        <span class="al-t3-pop-desc">${escHtml(it.desc || '')}</span>
      </button>
    `).join('')
  }

  const applyPopoverItem = (item) => {
    if (!item) return
    if (popoverState.mode === 'slash') {
      if (item.label === '/model' || item.label === '/permissions') {
        promptTa.value = item.label + ' '
        promptTa.focus()
        hidePopover()
        return
      }
      promptTa.value = ''
      hidePopover()
      executeSlashCommand(item.label)
      return
    }
    if (popoverState.mode === 'at') {
      const pos = promptTa.selectionStart ?? promptTa.value.length
      const before = promptTa.value.slice(0, pos)
      const after = promptTa.value.slice(pos)
      const replaced = before.replace(/@([^\s@]*)$/, `@${item.label} `)
      promptTa.value = replaced + after
      promptTa.focus()
      hidePopover()
    }
  }

  popoverEl.addEventListener('mousedown', (e) => {
    const btn = e.target.closest('[data-pop-idx]')
    if (!btn) return
    e.preventDefault()
    applyPopoverItem(popoverState.items[Number(btn.dataset.popIdx)])
  })

  const promptTa = document.createElement('textarea')
  promptTa.className = 'al-t3-textarea'
  promptTa.rows = 2
  promptTa.placeholder = '输入指令继续与 Agent 协作（/ 快捷命令，@ 引用项目文件，Enter 发送，Shift+Enter 换行）...'
  promptTa.setAttribute('aria-label', '发送给 Agent 的指令输入框')

  promptTa.addEventListener('input', () => {
    const val = promptTa.value
    const pos = promptTa.selectionStart ?? val.length
    const before = val.slice(0, pos)
    if (val.startsWith('/') && !val.includes(' ')) {
      const q = val.toLowerCase()
      const matched = T3_SLASH_COMMANDS
        .filter((c) => c.cmd.startsWith(q))
        .map((c) => ({ label: c.cmd, desc: c.desc }))
      popoverState = { mode: 'slash', items: matched, activeIdx: 0 }
      renderPopover()
      return
    }
    const atMatch = before.match(/(?:^|\s)@([^\s@]{0,60})$/)
    if (atMatch) {
      const q = atMatch[1]
      const task = getSelectedTask()
      if (task) {
        if (atFetchTimer) clearTimeout(atFetchTimer)
        atFetchTimer = setTimeout(async () => {
          const r = await transport.fetchThreadFiles(task.id, q)
          const files = (r?.files || []).slice(0, 12)
          popoverState = {
            mode: 'at',
            items: files.map((f) => ({ label: f.name, desc: f.code ? `Git ${f.code}` : '工作区文件' })),
            activeIdx: 0,
          }
          renderPopover()
        }, 120)
      }
      return
    }
    hidePopover()
  })

  promptTa.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (popoverState.mode && popoverState.items.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        popoverState.activeIdx = (popoverState.activeIdx + 1) % popoverState.items.length
        renderPopover()
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        popoverState.activeIdx = (popoverState.activeIdx - 1 + popoverState.items.length) % popoverState.items.length
        renderPopover()
        return
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        applyPopoverItem(popoverState.items[popoverState.activeIdx])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        hidePopover()
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submitComposer()
    }
  })

  const composerFoot = document.createElement('div')
  composerFoot.className = 'al-t3-comp-foot'

  const compPickers = document.createElement('div')
  compPickers.className = 'al-t3-comp-pickers'

  const modelSel = document.createElement('select')
  modelSel.className = 'al-t3-select'
  modelSel.setAttribute('aria-label', '选择模型')
  modelSel.innerHTML = `
    <option value="">默认模型</option>
    <option value="gpt-6.3-astra">gpt-6.3-astra</option>
    <option value="gpt-6.2-astra">gpt-6.2-astra</option>
    <option value="o3">o3</option>
  `
  modelSel.addEventListener('change', () => store.setUi({ composerModel: modelSel.value }, 'tasks'))

  const effortSel = document.createElement('select')
  effortSel.className = 'al-t3-select'
  effortSel.setAttribute('aria-label', '推理强度')
  effortSel.innerHTML = `
    <option value="">默认思考</option>
    <option value="low">low</option>
    <option value="medium">medium</option>
    <option value="high">high</option>
    <option value="xhigh">xhigh</option>
    <option value="max">max</option>
  `
  effortSel.addEventListener('change', () => store.setUi({ composerEffort: effortSel.value }, 'tasks'))

  const approvalSel = document.createElement('select')
  approvalSel.className = 'al-t3-select'
  approvalSel.setAttribute('aria-label', '命令审批策略')
  approvalSel.innerHTML = `
    <option value="ask">按需审批</option>
    <option value="read">只读分析</option>
    <option value="strict">严格审批</option>
    <option value="auto">自动审查</option>
  `
  approvalSel.addEventListener('change', () => store.setUi({ composerApproval: approvalSel.value }, 'tasks'))

  const slashBtn = document.createElement('button')
  slashBtn.type = 'button'
  slashBtn.className = 'al-t3-mini-btn al-mono'
  slashBtn.textContent = '/'
  slashBtn.title = '快捷命令'
  slashBtn.addEventListener('click', () => {
    promptTa.value = '/'
    promptTa.focus()
    popoverState = { mode: 'slash', items: T3_SLASH_COMMANDS.map((c) => ({ label: c.cmd, desc: c.desc })), activeIdx: 0 }
    renderPopover()
  })

  const atBtn = document.createElement('button')
  atBtn.type = 'button'
  atBtn.className = 'al-t3-mini-btn al-mono'
  atBtn.textContent = '@'
  atBtn.title = '引用工作区文件'
  atBtn.addEventListener('click', async () => {
    const task = getSelectedTask()
    if (!task) return
    const cur = promptTa.value
    promptTa.value = (cur && !cur.endsWith(' ') ? cur + ' ' : cur) + '@'
    promptTa.focus()
    const r = await transport.fetchThreadFiles(task.id, '')
    const files = (r?.files || []).slice(0, 12)
    if (!files.length) {
      store.showToast('当前工作区暂未检测到可引用的 Git 文件')
      return
    }
    popoverState = { mode: 'at', items: files.map((f) => ({ label: f.name, desc: f.code ? `Git ${f.code}` : '工作区文件' })), activeIdx: 0 }
    renderPopover()
  })

  compPickers.append(modelSel, effortSel, approvalSel, slashBtn, atBtn)

  const sendBtn = document.createElement('button')
  sendBtn.type = 'button'
  sendBtn.className = 'al-btn al-btn-primary al-btn-sm al-t3-send-btn'
  sendBtn.textContent = '发送 ↵'
  sendBtn.addEventListener('click', () => {
    const task = getSelectedTask()
    const w = task ? getActiveWork(task.id) : null
    if (task && w?.stoppable) {
      transport.actThreadWork(task.id, 'stop').then((r) => {
        store.showToast(r?.ok ? '已发送中断信号' : t3ErrToast('中断失败', r?.error || '未知错误'))
      })
      return
    }
    submitComposer()
  })

  composerFoot.append(compPickers, sendBtn)
  composerWrap.append(popoverEl, promptTa, composerFoot)

  stageEl.append(threadHeadEl, newSheetEl, bannerEl, chatEl, composerWrap)

  // ==================== 右栏：可折叠 Diff / 任务成果 / 管理交接抽屉 ====================
  const drawerEl = document.createElement('aside')
  drawerEl.className = 'al-t3-drawer'
  drawerEl.setAttribute('aria-label', 'Diff 与任务成果抽屉')
  drawerEl.style.display = 'none'

  const drawerHead = document.createElement('div')
  drawerHead.className = 'al-t3-drawer-hd'
  drawerHead.innerHTML = `
    <div class="al-t3-drawer-tabs" role="tablist">
      <button type="button" class="al-t3-dtab" data-dtab="diff">Git Diff</button>
      <button type="button" class="al-t3-dtab" data-dtab="board">任务与成果</button>
      <button type="button" class="al-t3-dtab" data-dtab="manage">管理与交接</button>
    </div>
    <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-dclose title="收起抽屉">×</button>
  `
  drawerHead.addEventListener('click', (e) => {
    if (e.target.closest('[data-dclose]')) {
      store.setUi({ t3DrawerOpen: false }, 'tasks')
      return
    }
    const tb = e.target.closest('[data-dtab]')
    if (tb) {
      const nextTab = tb.dataset.dtab
      openDrawer(nextTab)
      const task = getSelectedTask()
      if (task && nextTab === 'diff' && store.state.threadDiff.taskId !== task.id) {
        transport.loadThreadDiff(task.id, '')
      }
      if (task && nextTab === 'board' && task.agent === 'antigravity') {
        const arts = store.state.threadData.artifacts || []
        if (arts.length && store.state.threadArtifact.taskId !== task.id) {
          transport.loadThreadArtifact(task.id, arts[0].name)
        }
      }
    }
  })

  const drawerBody = document.createElement('div')
  drawerBody.className = 'al-t3-drawer-body'
  const expandedDiffKeys = new Set()
  drawerBody.addEventListener('click', async (e) => {
    const task = getSelectedTask()
    if (!task) return
    const expBtn = e.target.closest('[data-expand-diff]')
    if (expBtn) {
      const k = expBtn.dataset.expandDiff
      if (k) {
        if (expandedDiffKeys.has(k)) expandedDiffKeys.delete(k)
        else expandedDiffKeys.add(k)
        lastDrawerSig = ''
        store.setUi({}, 'tasks')
      }
      return
    }
    const fileBtn = e.target.closest('[data-diff-file]')
    if (fileBtn) {
      transport.loadThreadDiff(task.id, fileBtn.dataset.diffFile)
      return
    }
    const artBtn = e.target.closest('[data-drawer-art]')
    if (artBtn) {
      transport.loadThreadArtifact(task.id, artBtn.dataset.drawerArt)
      return
    }
    const todoBtn = e.target.closest('[data-append-todo]')
    if (todoBtn) {
      const txt = todoBtn.dataset.appendTodo || ''
      if (txt) {
        promptTa.value = (promptTa.value ? promptTa.value.trimEnd() + '\n' : '') + `继续推进：${txt}`
        promptTa.focus()
        store.showToast('已将该任务条加入下方输入框')
      }
      return
    }
    const actBtn = e.target.closest('[data-manage-act]')
    if (actBtn) {
      const a = actBtn.dataset.manageAct
      if (a === 'handoff-codex' || a === 'handoff-minimax') {
        const targetAgent = a === 'handoff-codex' ? 'codex' : 'minimax'
        const r = await transport.postAction('/__alice/handoff', { taskId: task.id, targetAgent })
        if (r?.ok) {
          store.setUi({ handoffResult: r }, 'tasks')
          const copied = await copyTextSafe(r.markdown)
          store.showToast(copied ? `已生成并复制 ${targetAgent} 交接胶囊` : `已生成 ${targetAgent} 交接胶囊`)
        }
      } else if (a === 'copy-handoff') {
        const ok = await copyTextSafe(store.state.ui.handoffResult?.markdown || '')
        store.showToast(ok ? '交接胶囊已复制' : '复制失败')
      } else if (a === 'pin') {
        await transport.postAction('/__alice/pin', { id: task.id, pinned: !task.pinned })
        store.showToast(task.pinned ? '已取消置顶' : '已置顶线程')
        transport.refreshTasks()
      } else if (a === 'open-ws' && task.workspacePath) {
        await transport.postAction('/__alice/open', { kind: 'path', value: task.workspacePath })
        store.showToast('已打开项目目录')
      }
    }
  })

  drawerEl.append(drawerHead, drawerBody)
  workspaceEl.append(sidebarEl, stageEl, drawerEl)

  // ==================== 辅助方法 ====================
  const getSelectedTask = () => {
    const list = store.state.tasksSnap?.tasks || []
    return list.find((t) => t.id === store.state.ui.selectedTaskId) || list[0] || null
  }

  const getActiveWork = (taskId) => {
    return store.state.threadWorks?.[taskId] || (store.state.threadData.taskId === taskId ? store.state.threadData.work : null) || null
  }

  const openDrawer = (tab = 'diff') => {
    store.setUi({ t3DrawerOpen: true, t3DrawerTab: tab }, 'tasks')
  }

  const selectThread = (taskId, { exitVibe = false } = {}) => {
    if (!taskId) return
    const patch = { selectedTaskId: taskId, handoffResult: null, t3NewThreadOpen: false }
    if (exitVibe) patch.taskViewMode = 'stream'
    store.setUi(patch, 'tasks')
    transport.loadThread(taskId)
    transport.loadThreadChanges(taskId)
    if (store.state.ui.t3DrawerOpen) {
      if (store.state.ui.t3DrawerTab === 'diff') transport.loadThreadDiff(taskId, '')
    }
  }

  const executeSlashCommand = async (rawCmd) => {
    const parts = String(rawCmd || '').trim().split(/\s+/)
    const cmd = (parts[0] || '').toLowerCase()
    const arg = parts.slice(1).join(' ').trim()
    const task = getSelectedTask()

    if (cmd === '/new') {
      store.setUi({ t3NewThreadOpen: true }, 'tasks')
      return true
    }
    if (cmd === '/model') {
      if (!arg) { store.showToast('用法：/model gpt-6.3-astra 或使用下方模型选择器'); return true }
      store.setUi({ composerModel: arg }, 'tasks')
      store.showToast(`已切换发送模型为 ${arg}`)
      return true
    }
    if (cmd === '/permissions') {
      const valid = ['ask', 'read', 'strict', 'auto']
      const next = valid.includes(arg) ? arg : 'ask'
      store.setUi({ composerApproval: next }, 'tasks')
      store.showToast(`审批策略已切换为 ${next}`)
      return true
    }
    if (!task) return false
    if (cmd === '/diff') {
      openDrawer('diff')
      transport.loadThreadDiff(task.id, arg)
      return true
    }
    if (cmd === '/tasks' || cmd === '/todo' || cmd === '/turns') {
      openDrawer('board')
      if (task.agent === 'antigravity') transport.loadThreadArtifact(task.id, 'task.md')
      return true
    }
    if (cmd === '/plan') {
      openDrawer('board')
      transport.loadThreadArtifact(task.id, 'implementation_plan.md')
      return true
    }
    if (cmd === '/walkthrough') {
      openDrawer('board')
      transport.loadThreadArtifact(task.id, 'walkthrough.md')
      return true
    }
    if (cmd === '/handoff') {
      openDrawer('manage')
      const r = await transport.postAction('/__alice/handoff', { taskId: task.id, targetAgent: arg || 'codex' })
      if (r?.ok) {
        store.setUi({ handoffResult: r }, 'tasks')
        await copyTextSafe(r.markdown)
        store.showToast('已生成并复制跨引擎交接胶囊')
      }
      return true
    }
    return false
  }

  const submitComposer = async () => {
    const raw = promptTa.value.trim()
    if (!raw) return
    hidePopover()
    if (raw.startsWith('/')) {
      const handled = await executeSlashCommand(raw)
      if (handled) {
        promptTa.value = ''
        return
      }
    }
    const task = getSelectedTask()
    if (!task) {
      store.showToast('请先在左侧选择一个会话线程，或点击「+ 新建线程」')
      return
    }
    const u = store.state.ui
    sendBtn.disabled = true
    const r = await transport.sendThreadMessage(task.id, {
      text: raw,
      model: u.composerModel,
      effort: u.composerEffort,
      approval: u.composerApproval,
      speed: u.composerSpeed,
    })
    sendBtn.disabled = false
    if (r?.ok) {
      promptTa.value = ''
      if (r.queued) {
        const copied = await copyTextSafe(raw)
        store.showToast(copied ? '已保存排队草稿并复制到剪贴板，可在原 IDE 直接粘贴续接' : '已保存排队草稿')
      } else {
        store.showToast('已发送到 Codex 线程，正在实时执行…')
      }
    } else {
      store.showToast(t3ErrToast('发送失败', r?.error || '未知错误'))
    }
  }

  // ==================== 差分渲染签名缓存 ====================
  let lastListSig = ''
  let lastHeadSig = ''
  let lastChatHistSig = ''
  let lastChatFrontierSig = ''
  let lastChatFooterSig = ''
  let lastChatTaskId = ''
  let lastBannerSig = ''
  let lastDrawerSig = ''
  let lastWsPillsSig = ''
  const msgHtmlCache = new Map() // key -> rendered html (completed messages only)

  const renderCachedMsgHtml = (taskId, m, idx, agentLabel) => {
    const txt = String(m.text || '')
    const key = `${taskId}:${m.id ?? idx}:${m.role || ''}:${m.time || ''}:${m.model || ''}:${t3QuickHash(txt)}`
    const hit = msgHtmlCache.get(key)
    if (hit !== undefined) return hit
    let html = ''
    if (m.role === 'me') {
      html =
        `<div class="al-t3-msg is-me">` +
          `<div class="al-t3-bubble">${t3RenderMarkdown(txt)}</div>` +
          (m.time ? `<div class="al-t3-time al-mono">${escHtml(t3FmtIsoClock(m.time))}</div>` : '') +
        `</div>`
    } else if (m.role === 'activity_group') {
      const actKey = `${taskId}:${m.id ?? idx}:${m.summary || ''}:${(m.items || []).length}`
      const hitAct = msgHtmlCache.get(actKey)
      if (hitAct !== undefined) return hitAct
      html =
        `<details class="al-t3-act-group">` +
          `<summary class="al-t3-act-sum">` +
            `<span class="al-t3-act-dot"></span>` +
            `<span>${escHtml(m.summary)}</span>` +
            (m.time ? `<span class="al-t3-time al-mono">${escHtml(t3FmtIsoClock(m.time))}</span>` : '') +
          `</summary>` +
          `<div class="al-t3-act-items">${(m.items || []).map((it) =>
            `<div class="al-t3-act-row"><span>${escHtml(it.text)}</span><span class="al-mono">${escHtml(t3FmtIsoClock(it.time))}</span></div>`
          ).join('')}</div>` +
        `</details>`
      if (msgHtmlCache.size > 400) msgHtmlCache.clear()
      msgHtmlCache.set(actKey, html)
      return html
    } else {
      html =
        `<div class="al-t3-msg is-agent">` +
          `<div class="al-t3-agent-meta">` +
            `<span>${escHtml(m.model || agentLabel || 'Agent')}</span>` +
            (m.time ? `<span class="al-mono">${escHtml(t3FmtIsoClock(m.time))}</span>` : '') +
          `</div>` +
          `<div class="al-t3-md">${t3RenderMarkdown(txt)}</div>` +
        `</div>`
    }
    if (msgHtmlCache.size > 400) msgHtmlCache.clear()
    msgHtmlCache.set(key, html)
    return html
  }

  return {
    el: root,
    render(state) {
      const snap = state.tasksSnap || { tasks: [], workspaces: [], collisions: [], summary: {} }
      const u = state.ui
      const sum = snap.summary || {}
      const eng = sum.engines || {}
      const works = state.threadWorks || {}

      // 1. 碰撞告警条
      const cols = Array.isArray(snap.collisions) ? snap.collisions : []
      if (cols.length > 0) {
        collisionBox.style.display = ''
        collisionBox.className = 'al-alert-banner'
        collisionBox.innerHTML = `<div><strong>Collision Guard · 并发冲突预警</strong> — ${escHtml(cols[0].summary)}</div><span class="al-pill is-danger">${cols.length} 处冲突</span>`
      } else {
        collisionBox.style.display = 'none'
      }

      // 2. 顶栏状态同步
      for (const f of T3_AGENT_FILTERS) {
        const btn = filterBtns.get(f.id)
        if (!btn) continue
        btn.classList.toggle('is-active', u.taskAgentFilter === f.id)
        const cnt = f.id === 'all' ? (sum.total || 0) : (eng[f.id] || 0)
        setText(btn.querySelector('.al-chip-lbl'), cnt > 0 ? `${f.label} (${cnt})` : f.label)
      }
      subBtn.classList.toggle('is-active', u.taskShowSubagents)
      setText(subBtn, `子代理 (${sum.subagents || 0})`)
      archBtn.classList.toggle('is-active', u.taskShowArchived)
      setText(archBtn, `归档 (${sum.archived || 0})`)
      const isVibe = u.taskViewMode === 'vibe'
      viewModeBtn.classList.toggle('is-active', isVibe)
      setText(viewModeBtn, isVibe ? '返回 T3 会话' : `Vibe 看板 (${(state.vibeProjects || []).length})`)
      subBtn.style.display = isVibe ? 'none' : ''
      archBtn.style.display = isVibe ? 'none' : ''

      if (document.activeElement !== searchInput && searchInput.value !== u.taskSearch) {
        searchInput.value = u.taskSearch
      }

      const q = String(u.taskSearch || '').trim().toLowerCase()

      // 3. Vibe 项目看板分支
      if (isVibe) {
        workspaceEl.style.display = 'none'
        vibeBoardEl.style.display = ''
        const projs = (state.vibeProjects || []).filter((p) => {
          if (u.taskAgentFilter !== 'all' && !(p.agents || []).includes(u.taskAgentFilter)) return false
          if (q && !`${p.workspace} ${p.branch} ${(p.agents || []).join(' ')} ${(p.ports || []).map((x) => x.port).join(' ')}`.toLowerCase().includes(q)) return false
          return true
        })
        const vibeSig = JSON.stringify(projs.map((p) => [p.workspace, p.runningCount, p.askingCount, p.totalCount, p.branch, p.gitDirty, p.latestMtime, p.agents, p.ports, p.tasks?.map((t) => t.id + ':' + t.mtime)]))
        if (vibeSig !== lastVibeSig) {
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
        }
        return
      }

      workspaceEl.style.display = ''
      vibeBoardEl.style.display = 'none'
      workspaceEl.classList.toggle('has-drawer', Boolean(u.t3DrawerOpen))
      drawerEl.style.display = u.t3DrawerOpen ? '' : 'none'

      // 4. 左栏：搜索模式按钮 + 线程列表 / 正文检索结果
      modeTitleBtn.classList.toggle('is-active', u.taskSearchMode !== 'content')
      modeContentBtn.classList.toggle('is-active', u.taskSearchMode === 'content')
      groupBtn.classList.toggle('is-active', Boolean(u.taskGroupByProject))
      setText(groupBtn, u.taskGroupByProject ? '按项目' : '按时间')

      const filtered = (snap.tasks || []).filter((t) => {
        if (u.taskAgentFilter !== 'all' && t.agent !== u.taskAgentFilter) return false
        if (u.taskSearchMode !== 'content' && q) {
          const hay = `${t.title} ${t.workspace} ${t.branch} ${t.agentLabel}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })

      let selected = filtered.find((t) => t.id === u.selectedTaskId) || (snap.tasks || []).find((t) => t.id === u.selectedTaskId) || filtered[0] || null
      if (selected && u.selectedTaskId !== selected.id) {
        u.selectedTaskId = selected.id
        transport.loadThread(selected.id)
        transport.loadThreadChanges(selected.id)
      }

      if (u.taskSearchMode === 'content' && q.length >= 2) {
        vListEnabled = false
        vListItems = []
        vListOffsets = []
        vListTotalH = 0
        vListLastRange = ''
        const ts = state.threadSearch || { loading: false, hits: [] }
        const hitSig = `search:${ts.loading}:${ts.query}:${ts.hits.map((h) => h.taskId + ':' + h.messageId).join(',')}`
        if (hitSig !== lastListSig) {
          lastListSig = hitSig
          if (ts.loading) {
            listEl.innerHTML = '<div class="al-empty">正在检索各引擎会话正文…</div>'
          } else if (!ts.hits.length) {
            listEl.innerHTML = '<div class="al-empty">未在近期会话正文中找到匹配段落。</div>'
          } else {
            listEl.innerHTML = ts.hits.map((h) => `
              <button type="button" class="al-t3-hit-card" data-search-hit="${escHtml(h.taskId)}">
                <div class="al-t3-hit-hd">
                  ${getAgentIconHtml(h.engine || 'antigravity', 18)}
                  <strong class="al-t3-hit-title">${escHtml(h.title)}</strong>
                  <span class="al-pill">${h.role === 'me' ? '我' : 'Agent'}</span>
                </div>
                <div class="al-t3-hit-excerpt">${escHtml(h.excerpt)}</div>
              </button>
            `).join('')
          }
        }
      } else {
        let sigParts = `${u.taskGroupByProject ? 1 : 0}|${selected?.id || ''}|${filtered.length}`
        for (let i = 0; i < filtered.length; i++) {
          const t = filtered[i]
          sigParts += `|${t.id}:${t.title}:${t.state}:${t.pinned ? 1 : 0}:${t.branch || ''}:${t.gitDirty || 0}:${t.mtime || 0}:${works[t.id]?.state || ''}`
        }
        if (sigParts !== lastListSig) {
          lastListSig = sigParts
          vListSelectedId = selected?.id || ''
          vListWorksRef = works
          if (!filtered.length) {
            vListEnabled = false
            vListItems = []
            vListOffsets = []
            vListTotalH = 0
            vListLastRange = ''
            listEl.innerHTML = '<div class="al-empty">当前筛选条件下暂无活跃线程，可切换「归档」或点击「+ 新建线程」。</div>'
          } else {
            const flat = []
            if (u.taskGroupByProject) {
              const groups = new Map()
              for (const t of filtered) {
                const gk = t.workspace || '通用会话'
                if (!groups.has(gk)) groups.set(gk, { name: gk, color: t.color, rows: [] })
                groups.get(gk).rows.push(t)
              }
              for (const g of groups.values()) {
                flat.push({ type: 'group', name: g.name, color: g.color, count: g.rows.length, h: T3_VLIST_GROUP_H })
                for (const t of g.rows) flat.push({ type: 'row', task: t, h: T3_VLIST_ROW_H })
              }
            } else {
              for (const t of filtered) flat.push({ type: 'row', task: t, h: T3_VLIST_ROW_H })
            }

            if (flat.length > T3_VLIST_THRESHOLD) {
              vListEnabled = true
              vListItems = flat
              vListOffsets = new Array(flat.length)
              let y = 0
              for (let i = 0; i < flat.length; i++) {
                vListOffsets[i] = y
                y += flat[i].h
              }
              vListTotalH = y
              paintVListWindow(true)
            } else {
              vListEnabled = false
              vListItems = []
              vListOffsets = []
              vListTotalH = 0
              vListLastRange = ''
              const chunks = []
              for (const it of flat) {
                if (it.type === 'group') chunks.push(renderVListGroupHtml(it))
                else chunks.push(renderVListRowHtml(it.task, it.task.id === vListSelectedId, works))
              }
              listEl.innerHTML = chunks.join('')
            }
          }
        }
      }

      // 5. 新建 Codex 线程工作表同步
      newSheetEl.style.display = u.t3NewThreadOpen ? '' : 'none'
      if (u.t3NewThreadOpen) {
        const wsList = (snap.workspaces || []).filter((w) => w.path).slice(0, 8)
        const wsSig = wsList.map((w) => w.path).join('|')
        if (wsSig !== lastWsPillsSig) {
          lastWsPillsSig = wsSig
          newWsPills.innerHTML = wsList.map((w) =>
            `<button type="button" class="al-chip" data-pick-ws="${escHtml(w.path)}" title="${escHtml(w.path)}">${escHtml(w.name)}</button>`
          ).join('')
          if (!newWsInput.value && wsList[0]?.path) newWsInput.value = wsList[0].path
        }
      }

      // 6. 中栏顶部线程头
      const td = state.threadData || {}
      const tc = state.threadChanges || {}
      const activeWork = selected ? getActiveWork(selected.id) : null
      const matchData = selected && td.taskId === selected.id
      const matchChanges = selected && tc.taskId === selected.id && tc.ok
      const totalDiffFiles = matchChanges ? (Number(tc.unstaged?.count || 0) + Number(tc.staged?.count || 0)) : 0
      const totalPlus = matchChanges ? (Number(tc.unstaged?.plus || 0) + Number(tc.staged?.plus || 0)) : 0
      const totalMinus = matchChanges ? (Number(tc.unstaged?.minus || 0) + Number(tc.staged?.minus || 0)) : 0

      const headSig = selected
        ? JSON.stringify([
            selected.id, selected.title, selected.state, selected.pinned, selected.branch, selected.workspace,
            matchData ? td.model : selected.model, matchData ? td.effort : '',
            matchData ? (td.artifacts || []).length : 0,
            matchData && td.harness ? `${td.harness.doneTodos}/${td.harness.totalTodos}:${td.harness.deliverables?.length}:${td.harness.turns?.length}` : '',
            totalDiffFiles, totalPlus, totalMinus, u.t3DrawerOpen, activeWork?.state || '',
          ])
        : 'no-task'

      if (headSig !== lastHeadSig) {
        lastHeadSig = headSig
        if (!selected) {
          threadHeadEl.innerHTML = '<div class="al-t3-head-empty">未选择会话线程</div>'
        } else {
          const badge = t3StateBadge(selected, activeWork)
          const modelDisp = (matchData && td.model) || selected.model || selected.agentLabel
          const effortDisp = (matchData && td.effort) ? ` · ${td.effort}` : ''
          const branchDisp = (matchChanges && tc.branch) || selected.branch || ''
          const diffBtnText = totalDiffFiles > 0
            ? `+${totalPlus} -${totalMinus} · ${totalDiffFiles} 文件`
            : 'Diff'

          let extraStrip = ''
          if (matchData && selected.agent === 'antigravity' && (td.artifacts || []).length > 0) {
            extraStrip = `<div class="al-t3-substrip">${td.artifacts.map((a) => {
              const prog = a.checklist && a.checklist.total > 0 ? ` (${a.checklist.done}/${a.checklist.total})` : ''
              return `<button type="button" class="al-t3-mini-btn" data-t3-act="open-board" data-artifact="${escHtml(a.name)}">${escHtml(a.title)}${prog}</button>`
            }).join('')}</div>`
          } else if (matchData && selected.agent === 'dsh' && td.harness) {
            const h = td.harness
            extraStrip = `<div class="al-t3-substrip">` +
              `<button type="button" class="al-t3-mini-btn" data-t3-act="open-board">任务 ${h.doneTodos}/${h.totalTodos}</button>` +
              `<button type="button" class="al-t3-mini-btn" data-t3-act="open-board">交付 ${(h.deliverables || []).length}</button>` +
              `<button type="button" class="al-t3-mini-btn" data-t3-act="open-board">轮次 ${(h.turns || []).length}</button>` +
            `</div>`
          }

          threadHeadEl.innerHTML = `
            <div class="al-t3-head-main">
              <div class="al-t3-head-left">
                ${getAgentIconHtml(selected.agent || 'antigravity', 28)}
                <div class="al-t3-head-txt">
                  <div class="al-t3-head-title">${escHtml(selected.title || selected.id)}</div>
                  <div class="al-t3-head-meta">
                    <span class="${badge.cls}">${escHtml(badge.text)}</span>
                    <span>${escHtml(selected.workspace || '通用会话')}</span>
                    ${branchDisp ? `<span class="al-mono al-t3-branch-pill">${escHtml(branchDisp)}</span>` : ''}
                    <span class="al-mono">${escHtml(modelDisp + effortDisp)}</span>
                    <span class="al-mono">${escHtml(fmtAge(selected.mtime))}</span>
                  </div>
                </div>
              </div>
              <div class="al-t3-head-acts">
                <button type="button" class="al-btn al-btn-sm al-t3-mobile-nav" data-t3-act="open-list" title="打开线程列表">线程</button>
                <button type="button" class="al-btn al-btn-sm ${totalDiffFiles > 0 ? 'al-t3-diff-pill' : ''}" data-t3-act="open-diff" title="查看工作区 Git Diff">${escHtml(diffBtnText)}</button>
                <button type="button" class="al-btn al-btn-sm ${u.t3DrawerOpen ? 'al-btn-primary' : ''}" data-t3-act="toggle-drawer" title="展开/收起右侧审查抽屉">抽屉</button>
                <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-t3-act="pin" title="置顶/取消置顶">${selected.pinned ? '★' : '☆'}</button>
                ${selected.workspacePath ? '<button type="button" class="al-btn al-btn-ghost al-btn-sm" data-t3-act="open-ws" title="打开工作区目录">目录</button>' : ''}
                <button type="button" class="al-btn al-btn-ghost al-btn-sm" data-t3-act="refresh-thread" title="刷新正文">↻</button>
              </div>
            </div>
            ${extraStrip}
          `
        }
      }

      // 7. 审批 / Attention 告警条
      const bannerSig = selected
        ? JSON.stringify([selected.id, activeWork?.state || '', activeWork?.request || '', selected.attentionQuestion || ''])
        : 'none'
      if (bannerSig !== lastBannerSig) {
        lastBannerSig = bannerSig
        if (selected && activeWork?.state === 'approval') {
          bannerEl.style.display = ''
          bannerEl.className = 'al-t3-banner is-approval'
          bannerEl.innerHTML = `
            <div class="al-t3-banner-txt">
              <strong>Codex 请求命令执行审批</strong>
              <code class="al-mono">${escHtml(activeWork.request || '执行项目命令')}</code>
            </div>
            <div class="al-t3-banner-acts">
              <button type="button" class="al-btn al-btn-primary al-btn-sm" data-work-act="accept">允许本次</button>
              <button type="button" class="al-btn al-btn-danger al-btn-sm" data-work-act="decline">拒绝</button>
            </div>
          `
        } else if (selected && selected.attentionQuestion) {
          bannerEl.style.display = ''
          bannerEl.className = 'al-t3-banner is-attention'
          bannerEl.innerHTML = `
            <div class="al-t3-banner-txt">
              <strong>Attention Inbox · 待决问题</strong>
              <span>${escHtml(selected.attentionQuestion)}</span>
            </div>
          `
        } else {
          bannerEl.style.display = 'none'
        }
      }

      // 8. 实时会话时间线（历史缓存区 + O(1) 流式前沿区 + 底栏 Diff 摘要卡，彻底消灭流式全量重解析）
      const switchedThread = (selected?.id || '') !== lastChatTaskId
      if (switchedThread) {
        msgHtmlCache.clear()
        lastChatTaskId = selected?.id || ''
        chatNearBottom = true
      }

      const histSig = selected
        ? `${selected.id}|${matchData ? td.loading : 1}|${matchData ? td.loadingMore : 0}|${matchData ? (td.rev || '') : ''}|${matchData ? td.more : 0}|${matchData ? (td.messages || []).length : 0}|${matchData ? (td.messages?.slice(-1)[0]?.id || 0) : 0}|${matchData ? (td.messages?.slice(-1)[0]?.text?.length || 0) : 0}|${matchData ? (td.error || '') : ''}|${matchData ? (td.hint || '') : ''}`
        : 'empty-chat'

      let shouldScrollBottom = false
      if (histSig !== lastChatHistSig) {
        lastChatHistSig = histSig
        if (!selected) {
          chatHistoryEl.innerHTML = '<div class="al-empty">在左侧选择一个本地 Agent 会话，即可在此处直接阅读对话记录、审查 Git Diff 并下发指令。</div>'
        } else if (!matchData || td.loading) {
          chatHistoryEl.innerHTML = '<div class="al-empty">正在读取会话对话记录…</div>'
        } else if (td.error) {
          chatHistoryEl.innerHTML = `<div class="al-empty">读取会话记录失败：${escHtml(td.error)}</div>`
        } else {
          const blocks = []
          if (td.more) {
            blocks.push(
              `<div class="al-t3-more-wrap">` +
                `<button type="button" class="al-btn al-btn-sm" data-t3-load-more ${td.loadingMore ? 'disabled' : ''}>` +
                  `${td.loadingMore ? '加载中…' : '↑ 加载更早消息'}` +
                `</button>` +
              `</div>`
            )
          }
          const msgs = Array.isArray(td.messages) ? td.messages : []
          if (!msgs.length) {
            blocks.push(`<div class="al-empty">${escHtml(td.hint || '当前会话尚无可展示的文本对话轮次。')}</div>`)
          } else {
            for (let i = 0; i < msgs.length; i++) {
              blocks.push(renderCachedMsgHtml(selected.id, msgs[i], i, selected.agentLabel))
            }
          }
          chatHistoryEl.innerHTML = blocks.join('')
        }
        if (switchedThread || chatNearBottom) shouldScrollBottom = true
      }

      // 前沿流式块：O(1) 增量更新（绝不触碰 chatHistoryEl！）
      const showFrontier = Boolean(selected && matchData && !td.loading && !td.error && activeWork && activeWork.state && activeWork.state !== 'idle')
      const frontierStreamHash = showFrontier && activeWork.streamText ? t3QuickHash(activeWork.streamText) : ''
      const frontierTextHash = showFrontier && activeWork.text ? t3QuickHash(activeWork.text) : ''
      const frontierSig = showFrontier
        ? `${selected.id}|${activeWork.state}|${activeWork.note || ''}|${activeWork.plan || ''}|${frontierStreamHash}|${frontierTextHash}`
        : 'idle'

      if (frontierSig !== lastChatFrontierSig) {
        lastChatFrontierSig = frontierSig
        if (!showFrontier) {
          chatFrontierEl.innerHTML = ''
        } else if (activeWork.state === 'running') {
          chatFrontierEl.innerHTML =
            `<div class="al-t3-work-card is-running">` +
              `<div class="al-t3-work-hd">` +
                `<span class="al-pill is-ok">实时执行中</span>` +
                `<span>${escHtml(activeWork.note || '正在执行…')}</span>` +
                (activeWork.plan ? `<span class="al-mono al-t3-work-plan">${escHtml(activeWork.plan)}</span>` : '') +
                `<button type="button" class="al-btn al-btn-danger al-btn-sm" style="margin-left:auto" data-work-act="stop">中断</button>` +
              `</div>` +
              (activeWork.streamText ? `<div class="al-t3-md">${t3RenderMarkdown(activeWork.streamText, { streaming: true })}</div>` : '') +
            `</div>`
        } else if (activeWork.state === 'queued') {
          chatFrontierEl.innerHTML =
            `<div class="al-t3-work-card is-queued">` +
              `<div class="al-t3-work-hd">` +
                `<span class="al-pill is-warn">待交接草稿</span>` +
                `<span>${escHtml(activeWork.note || '')}</span>` +
                `<div style="margin-left:auto;display:flex;gap:6px">` +
                  `<button type="button" class="al-btn al-btn-sm" data-work-act="copy-draft">复制草稿</button>` +
                  `<button type="button" class="al-btn al-btn-ghost al-btn-sm" data-work-act="clear">清除</button>` +
                `</div>` +
              `</div>` +
              `<div class="al-t3-md">${t3RenderMarkdown(activeWork.text || '')}</div>` +
            `</div>`
        } else if (activeWork.state === 'error' || activeWork.state === 'stopped') {
          chatFrontierEl.innerHTML =
            `<div class="al-t3-work-card is-error">` +
              `<div class="al-t3-work-hd">` +
                `<span class="al-pill ${activeWork.state === 'error' ? 'is-danger' : ''}">${activeWork.state === 'error' ? '执行中断/错误' : '已停止'}</span>` +
                `<span>${escHtml(activeWork.note || '')}</span>` +
                `<button type="button" class="al-btn al-btn-ghost al-btn-sm" style="margin-left:auto" data-work-act="clear">收起</button>` +
              `</div>` +
            `</div>`
        } else {
          chatFrontierEl.innerHTML = ''
        }
        if (chatNearBottom) shouldScrollBottom = true
      }

      // 底栏 Diff 摘要卡独立更新
      const footerSig = selected && matchData && !td.loading && !td.error && totalDiffFiles > 0
        ? `${selected.id}|${totalDiffFiles}|${totalPlus}|${totalMinus}`
        : 'none'
      if (footerSig !== lastChatFooterSig) {
        lastChatFooterSig = footerSig
        if (footerSig === 'none') {
          chatFooterEl.innerHTML = ''
        } else {
          chatFooterEl.innerHTML =
            `<button type="button" class="al-t3-diff-summary" data-t3-open-diff="1">` +
              `<span><strong>${totalDiffFiles} 个未提交文件</strong> · 工作区实时变更</span>` +
              `<span class="al-mono"><b class="al-t3-plus">+${totalPlus}</b> <b class="al-t3-minus">-${totalMinus}</b> · 审查 Diff →</span>` +
            `</button>`
        }
      }

      if (shouldScrollBottom) {
        requestAnimationFrame(() => { chatEl.scrollTop = chatEl.scrollHeight })
      }

      // 9. Composer 控件同步（绝不重置用户正在输入的 textarea）
      if (modelSel.value !== u.composerModel) modelSel.value = u.composerModel
      if (effortSel.value !== u.composerEffort) effortSel.value = u.composerEffort
      if (approvalSel.value !== u.composerApproval) approvalSel.value = u.composerApproval
      const isCodex = selected?.agent === 'codex'
      modelSel.style.display = isCodex ? '' : 'none'
      effortSel.style.display = isCodex ? '' : 'none'
      approvalSel.style.display = isCodex ? '' : 'none'
      if (activeWork?.stoppable) {
        sendBtn.className = 'al-btn al-btn-danger al-btn-sm al-t3-send-btn'
        setText(sendBtn, '■ 中断')
      } else {
        sendBtn.className = 'al-btn al-btn-primary al-btn-sm al-t3-send-btn'
        setText(sendBtn, isCodex ? '发送至 Codex ↵' : '保存交接草稿 ↵')
      }

      // 10. 右侧抽屉渲染
      for (const b of drawerHead.querySelectorAll('[data-dtab]')) {
        b.classList.toggle('is-active', b.dataset.dtab === u.t3DrawerTab)
      }
      if (u.t3DrawerOpen) {
        const diffState = state.threadDiff || {}
        const artState = state.threadArtifact || {}
        const ho = u.handoffResult
        const diffHash = t3QuickHash(diffState.diff || '')
        const artHash = t3QuickHash(artState.content || '')
        const diffExpandKey = `${selected?.id || ''}:${diffState.file || ''}:${diffHash}`
        const isDiffExpanded = expandedDiffKeys.has(diffExpandKey)
        const drawerSig = JSON.stringify([
          selected?.id || '',
          u.t3DrawerTab,
          tc.taskId, tc.loading, tc.ok, tc.branch, tc.unstaged?.count, tc.staged?.count,
          diffState.taskId, diffState.file, diffState.loading, diffHash, isDiffExpanded, diffState.error,
          artState.taskId, artState.name, artState.loading, artHash, artState.error,
          matchData ? (td.artifacts || []).map((a) => a.name + ':' + a.mtime).join(',') : '',
          matchData && td.harness ? `${td.harness.doneTodos}/${td.harness.totalTodos}:${td.harness.turns?.length}` : '',
          ho?.taskId, ho?.targetAgent,
          selected?.pinned, selected?.gitDirty,
        ])
        if (drawerSig !== lastDrawerSig) {
          lastDrawerSig = drawerSig
          if (!selected) {
            drawerBody.innerHTML = '<div class="al-empty">请先选择会话线程。</div>'
          } else if (u.t3DrawerTab === 'diff') {
            if (tc.loading && tc.taskId === selected.id) {
              drawerBody.innerHTML = '<div class="al-empty">正在扫描 Git 工作区变更…</div>'
            } else if (!matchChanges) {
              drawerBody.innerHTML = `<div class="al-empty">${escHtml(tc.error || '当前线程工作区未绑定 Git 仓库或无变更。')}</div>`
            } else {
              const renderFiles = (label, grp) => {
                if (!grp || !grp.files?.length) return ''
                return `
                  <div class="al-t3-dsec">
                    <div class="al-t3-dsec-hd"><span>${label} (${grp.files.length})</span><span class="al-mono"><b class="al-t3-plus">+${grp.plus}</b> <b class="al-t3-minus">-${grp.minus}</b></span></div>
                    <div class="al-t3-flist">
                      ${grp.files.map((f) => `
                        <button type="button" class="al-t3-fitem ${diffState.file === f.name ? 'is-active' : ''}" data-diff-file="${escHtml(f.name)}">
                          <span class="al-mono al-t3-fname">${escHtml(f.name)}</span>
                          <span class="al-mono al-t3-fstat">${f.untracked ? 'NEW' : `+${f.plus} -${f.minus}`}</span>
                        </button>
                      `).join('')}
                    </div>
                  </div>
                `
              }
              let diffHtml = ''
              if (diffState.loading) {
                diffHtml = '<div class="al-empty">正在读取 Diff…</div>'
              } else if (diffState.error) {
                diffHtml = `<div class="al-empty">${escHtml(diffState.error)}</div>`
              } else {
                const diffRes = t3RenderDiffLines(
                  diffState.diff || '点击上方任意文件或「全部 Diff」查看详细改动。',
                  { expanded: isDiffExpanded },
                )
                const moreBar = diffRes.totalLines > T3_DIFF_COLLAPSE_LINES
                  ? `<div class="al-t3-diff-more">` +
                      `<span>${diffRes.truncated ? `已折叠：仅显示前 ${T3_DIFF_COLLAPSE_LINES} / ${diffRes.totalLines} 行` : `已展开全部 ${diffRes.totalLines} 行`}</span>` +
                      `<button type="button" class="al-btn al-btn-sm" data-expand-diff="${escHtml(diffExpandKey)}">${diffRes.truncated ? '展开全部' : '折叠超长 Diff'}</button>` +
                    `</div>`
                  : ''
                diffHtml = `<div class="al-t3-diffbox al-mono">${diffRes.html}${moreBar}</div>`
              }

              drawerBody.innerHTML = `
                <div class="al-t3-dbar">
                  <span class="al-mono">分支 ${escHtml(tc.branch || 'HEAD')}</span>
                  <button type="button" class="al-btn al-btn-sm" data-diff-file="">查看全部 Diff</button>
                </div>
                ${renderFiles('已暂存 Staged', tc.staged)}
                ${renderFiles('未暂存 Unstaged', tc.unstaged)}
                ${(!tc.staged?.files?.length && !tc.unstaged?.files?.length) ? '<div class="al-empty">工作区非常干净，暂无未提交改动。</div>' : ''}
                <div class="al-t3-dsec">
                  <div class="al-t3-dsec-hd"><span>变更预览</span><span class="al-mono">${escHtml(diffState.file || '')}</span></div>
                  ${diffHtml}
                </div>
              `
            }
          } else if (u.t3DrawerTab === 'board') {
            if (selected.agent === 'antigravity') {
              const arts = (matchData && td.artifacts) || []
              const artTabs = arts.length
                ? `<div class="al-t3-art-tabs">${arts.map((a) =>
                    `<button type="button" class="al-chip ${artState.name === a.name ? 'is-active' : ''}" data-drawer-art="${escHtml(a.name)}">${escHtml(a.title)}</button>`
                  ).join('')}</div>`
                : '<div class="al-empty">该 Antigravity 会话暂无 task.md / implementation_plan.md / walkthrough.md 成果文档。</div>'

              let artDetail = ''
              if (artState.taskId === selected.id && artState.name) {
                if (artState.loading) {
                  artDetail = '<div class="al-empty">正在加载文档…</div>'
                } else if (artState.error) {
                  artDetail = `<div class="al-empty">${escHtml(artState.error)}</div>`
                } else {
                  const ck = artState.checklist
                  const ckHtml = (ck && ck.items?.length)
                    ? `<div class="al-t3-dsec">
                         <div class="al-t3-dsec-hd"><span>进度清单（点击填入输入框）</span><span class="al-mono">${ck.done}/${ck.total}</span></div>
                         <div class="al-t3-todo-list">${ck.items.map((it) => `
                           <button type="button" class="al-t3-todo-row is-${it.status}" data-append-todo="${escHtml(it.content)}">
                             <span class="al-mono">${it.status === 'completed' ? '✓' : it.status === 'in_progress' ? '▶' : '○'}</span>
                             <span>${escHtml(it.content)}</span>
                           </button>
                         `).join('')}</div>
                       </div>`
                    : ''
                  artDetail = `${ckHtml}<div class="al-t3-md al-t3-art-md">${t3RenderMarkdown(artState.content)}</div>`
                }
              }
              drawerBody.innerHTML = artTabs + artDetail
            } else if (selected.agent === 'dsh' && matchData && td.harness) {
              const h = td.harness
              drawerBody.innerHTML = `
                <div class="al-t3-dsec">
                  <div class="al-t3-dsec-hd"><span>DSH 任务清单</span><span class="al-mono">${h.doneTodos}/${h.totalTodos}</span></div>
                  ${(h.todos || []).length
                    ? `<div class="al-t3-todo-list">${h.todos.map((it) => `
                        <button type="button" class="al-t3-todo-row is-${it.status}" data-append-todo="${escHtml(it.content)}">
                          <span class="al-mono">${it.status === 'completed' ? '✓' : it.status === 'in_progress' ? '▶' : '○'}</span>
                          <span>${escHtml(it.content)}</span>
                        </button>
                      `).join('')}</div>`
                    : '<div class="al-section-sub">暂无任务条目</div>'}
                </div>
                <div class="al-t3-dsec">
                  <div class="al-t3-dsec-hd"><span>交付物 (${(h.deliverables || []).length})</span></div>
                  ${(h.deliverables || []).length
                    ? `<div class="al-file-list">${h.deliverables.map((d) => `<div class="al-file-item"><strong>${escHtml(d.name)}</strong><span>${escHtml(d.description)}</span></div>`).join('')}</div>`
                    : '<div class="al-section-sub">暂无显式交付物</div>'}
                </div>
                <div class="al-t3-dsec">
                  <div class="al-t3-dsec-hd"><span>轮次消耗账本 (${(h.turns || []).length})</span></div>
                  <div class="al-t3-todo-list">${(h.turns || []).slice(0, 12).map((tr) => `
                    <div class="al-t3-turn-row">
                      <div><strong>#${tr.turn}</strong> ${escHtml(tr.title || tr.status)}</div>
                      <div class="al-mono">${tr.steps} 步 · ${tr.calls} 工具 · In ${fmtK(tr.input)} / Out ${fmtK(tr.output)}</div>
                    </div>
                  `).join('')}</div>
                </div>
              `
            } else {
              const tools = selected.recentTools || []
              drawerBody.innerHTML = `
                <div class="al-t3-dsec">
                  <div class="al-t3-dsec-hd"><span>近期工具轨迹</span></div>
                  <div style="display:flex;flex-wrap:wrap;gap:6px">
                    ${tools.length ? tools.map((x) => `<span class="al-pill">${escHtml(x)}</span>`).join('') : '<span class="al-section-sub">暂无工具轨迹</span>'}
                  </div>
                </div>
                <div class="al-t3-dsec">
                  <div class="al-t3-dsec-hd"><span>当前轮次状态</span></div>
                  <div class="al-section-sub">${escHtml(activeWork?.plan || activeWork?.note || selected.stateNote || '空闲就绪，可在下方输入框继续派发任务。')}</div>
                </div>
              `
            }
          } else {
            // 管理与交接 Tab
            const hoHtml = (ho && ho.taskId === selected.id && ho.markdown)
              ? `<div class="al-t3-dsec">
                   <div class="al-t3-dsec-hd">
                     <span>Handoff Capsule (${escHtml(ho.targetAgent)})</span>
                     <button type="button" class="al-btn al-btn-sm" data-manage-act="copy-handoff">复制</button>
                   </div>
                   <pre class="al-handoff-pre">${escHtml(ho.markdown)}</pre>
                 </div>`
              : ''

            drawerBody.innerHTML = `
              <div class="al-t3-dsec">
                <div class="al-t3-dsec-hd"><span>工作区与会话元数据</span></div>
                <div class="al-mono" style="font-size:12px;color:var(--ink-2);word-break:break-all">${escHtml(selected.workspacePath || selected.workspace || '通用会话')}</div>
                <div style="font-size:12px;color:var(--ink-3);margin-top:4px">
                  引擎：${escHtml(selected.agentLabel)} · 会话 ID：<span class="al-mono">${escHtml(selected.id)}</span>
                </div>
              </div>
              <div class="al-t3-dsec">
                <div class="al-t3-dsec-hd"><span>跨引擎无损交接</span></div>
                <div style="display:flex;flex-wrap:wrap;gap:6px">
                  <button type="button" class="al-btn al-btn-primary al-btn-sm" data-manage-act="handoff-codex">交接给 Codex</button>
                  <button type="button" class="al-btn al-btn-sm" data-manage-act="handoff-minimax">交接给 MiniMax M4</button>
                  <button type="button" class="al-btn al-btn-sm" data-manage-act="pin">${selected.pinned ? '取消置顶' : '置顶线程'}</button>
                  ${selected.workspacePath ? '<button type="button" class="al-btn al-btn-sm" data-manage-act="open-ws">打开工作区</button>' : ''}
                </div>
              </div>
              ${hoHtml}
            `
          }
        }
      }
    },
    dispose() {
      if (searchDebounce) clearTimeout(searchDebounce)
      if (atFetchTimer) clearTimeout(atFetchTimer)
      if (vListScrollRaf) cancelAnimationFrame(vListScrollRaf)
      listEl.removeEventListener('scroll', onListScroll)
      chatEl.removeEventListener('scroll', onChatScroll)
      msgHtmlCache.clear()
      expandedDiffKeys.clear()
    },
  }
}
