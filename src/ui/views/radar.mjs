/* THZH：上吧爱丽丝！v24.0 — 视图 01: 会话工作台（零 innerHTML / 零 activeElement / IME 守卫 / 正常流待决条 / 草稿 409 保全） */
import {
  copyTextSafe, createImeGuard, el, fmtAge, getDeepActiveElement, humanizeError, setText,
} from '../dom-patch.mjs'
import { createAgentIconEl } from '../agent-icons.mjs'

const AGENT_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'codex', label: 'Codex' },
  { id: 'minimax', label: 'MiniMax' },
  { id: 'dsh', label: 'DSH' },
]

function stateBadge(t, work) {
  if (work?.state === 'approval') return { cls: 'al-pill is-warn', text: '待审批' }
  if (work?.state === 'running') return { cls: 'al-pill is-ok', text: '续跑中' }
  if (t.state === 'asking') return { cls: 'al-pill is-warn', text: '待决策' }
  if (t.state === 'running') return { cls: 'al-pill is-ok', text: '执行中' }
  if (t.hasCollision) return { cls: 'al-pill is-danger', text: '冲突' }
  return { cls: 'al-pill', text: t.archived ? '归档' : '已完成' }
}

function fmtErr(prefix, raw) {
  const h = humanizeError(raw)
  return `${prefix}：${h.title}（${h.cause}）`
}

function humanizeThreadTitle(raw, fallback = '未命名会话') {
  const s = String(raw || '').trim()
  if (!s) return fallback
  if (s.startsWith('{') || s.startsWith('[')) {
    const keyM = s.match(/"([a-zA-Z0-9_-]{2,28})"\s*:/)
    if (keyM) return `配置 · ${keyM[1]}`
    return '结构化 JSON 会话'
  }
  return s
}

function renderInlineNodes(raw) {
  const text = String(raw || '')
  const out = []
  const re = /(\[[^\]\n]+\]\((?:https?:|sidecar:)[^)\s]+\)|`[^`\n]+`|\*\*[^*\n]+\*\*)/g
  let last = 0
  let m
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const tok = m[0]
    if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      if (lm) {
        const label = lm[1]
        const href = lm[2]
        if (/^https?:/i.test(href)) {
          out.push(el('a', { class: 'al-t3-link', href, target: '_blank', rel: 'noopener noreferrer' }, label))
        } else {
          out.push(el('span', { class: 'al-t3-link al-mono', title: href }, label))
        }
      } else out.push(tok)
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      out.push(el('code', { class: 'al-t3-icode' }, tok.slice(1, -1)))
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      out.push(el('strong', {}, tok.slice(2, -2)))
    } else {
      out.push(tok)
    }
    last = re.lastIndex
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function renderMarkdownContainer(md = '', { store } = {}) {
  const wrap = el('div', { class: 'al-t3-md' })
  const src = String(md || '').replace(/\r\n/g, '\n')
  if (!src.trim()) return wrap
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g
  const parts = []
  let last = 0
  let m
  while ((m = fenceRe.exec(src)) !== null) {
    if (m.index > last) parts.push({ type: 'text', text: src.slice(last, m.index) })
    parts.push({ type: 'code', lang: (m[1] || 'text').trim(), code: m[2] || '' })
    last = fenceRe.lastIndex
  }
  if (last < src.length) parts.push({ type: 'text', text: src.slice(last) })

  for (const part of parts) {
    if (part.type === 'code') {
      const cleanCode = part.code.replace(/\n$/, '')
      if (!cleanCode.trim()) continue // 杜绝空白代码块占位条
      wrap.appendChild(el('div', { class: 'al-t3-codebox' },
        el('div', { class: 'al-t3-codehd' },
          el('span', { class: 'al-mono' }, part.lang || 'text'),
          el('button', {
            type: 'button', class: 'al-t3-copy-code',
            onClick: async () => store?.showToast?.((await copyTextSafe(cleanCode)) ? '已复制代码' : '复制失败'),
          }, '复制'),
        ),
        el('pre', { class: 'al-t3-codepre' }, el('code', {}, cleanCode)),
      ))
      continue
    }
    const lines = part.text.split('\n')
    let listEl = null
    let para = []
    const flushPara = () => {
      if (!para.length) return
      const p = el('p', { class: 'al-t3-p' })
      para.forEach((ln, i) => {
        if (i > 0) p.appendChild(document.createElement('br'))
        for (const n of renderInlineNodes(ln)) p.append(n)
      })
      wrap.appendChild(p)
      para = []
    }
    const closeList = () => { if (listEl) { wrap.appendChild(listEl); listEl = null } }
    for (const ln of lines) {
      const t = ln.trim()
      if (!t) { flushPara(); closeList(); continue }
      const hd = t.match(/^(#{1,4})\s+(.+)$/)
      if (hd) {
        flushPara(); closeList()
        wrap.appendChild(el('div', { class: `al-t3-h al-t3-h${Math.min(4, hd[1].length)}` }, ...renderInlineNodes(hd[2])))
        continue
      }
      const li = ln.match(/^\s*(?:[-*+]|\d+\.)\s+(.+)$/)
      if (li) {
        flushPara()
        if (!listEl) listEl = el('ul', { class: 'al-t3-ul' })
        listEl.appendChild(el('li', {}, ...renderInlineNodes(li[1])))
        continue
      }
      if (t.startsWith('> ')) {
        flushPara(); closeList()
        wrap.appendChild(el('blockquote', { class: 'al-t3-quote' }, ...renderInlineNodes(t.slice(2))))
        continue
      }
      closeList()
      para.push(ln)
    }
    flushPara()
    closeList()
  }
  return wrap
}

export function createRadarView({ store, transport }) {
  const ime = createImeGuard()
  const root = el('div', { class: 'al-view-radar al-t3-shell' })

  // 正常文档流待决策提示条（严禁 absolute 覆压首条消息气泡！）
  const attnStrip = el('div', { class: 'al-t3-attn-bar', style: { display: 'none' } })

  // 顶部过滤工具栏
  const filterBtns = new Map()
  const filterRow = el('div', { class: 'al-t3-filters' })
  for (const f of AGENT_FILTERS) {
    const b = el('button', {
      type: 'button', class: `al-chip ${f.id === 'all' ? 'is-active' : ''}`,
      onClick: () => {
        store.setUi({ taskAgentFilter: f.id }, 'tasks')
        if (store.state.ui.taskSearchMode === 'content' && store.state.ui.taskSearch.trim().length >= 2) {
          transport.searchThreadContent(store.state.ui.taskSearch, f.id)
        }
      },
    }, f.id !== 'all' ? createAgentIconEl(f.id, 14) : null, el('span', { class: 'al-chip-lbl' }, f.label))
    filterBtns.set(f.id, b)
    filterRow.appendChild(b)
  }

  const searchInput = el('input', {
    type: 'search', class: 'al-input al-t3-search', placeholder: '搜索会话标题或内容...', 'aria-label': '搜索会话',
    onInput: (e) => {
      const val = e.target.value
      store.setUi({ taskSearch: val }, 'tasks')
      if (store.state.ui.taskSearchMode === 'content' && val.trim().length >= 2) {
        transport.searchThreadContent(val, store.state.ui.taskAgentFilter)
      }
    },
    onKeydown: (e) => {
      if (ime.isPostCompositionEnter(searchInput, e)) return
      if (e.key === 'Enter' && store.state.ui.taskSearchMode === 'content') {
        transport.searchThreadContent(searchInput.value, store.state.ui.taskAgentFilter)
      }
    },
  })
  ime.attach(searchInput)

  const summaryBadge = el('span', { class: 'al-pill al-mono' }, '0 会话')
  const archivedBtn = el('button', {
    type: 'button', class: 'al-chip',
    onClick: () => { store.setUi({ taskShowArchived: !store.state.ui.taskShowArchived }, 'tasks'); transport.refreshTasks() },
  }, '归档')
  const subagentBtn = el('button', {
    type: 'button', class: 'al-chip',
    onClick: () => { store.setUi({ taskShowSubagents: !store.state.ui.taskShowSubagents }, 'tasks'); transport.refreshTasks() },
  }, '子代理')
  const refreshBtn = el('button', {
    type: 'button', class: 'al-btn al-btn-sm',
    onClick: () => transport.refreshTasks(),
  }, '刷新')

  const toolbar = el('div', { class: 'al-toolbar al-t3-toolbar' },
    filterRow,
    el('div', { class: 'al-t3-toolbar-right' }, searchInput, archivedBtn, subagentBtn, summaryBadge, refreshBtn),
  )

  // 三栏主工作区：左会话列表 / 中消息与输入框 / 右 Git Diff（空时自动折叠 <= 40px）
  const listEl = el('div', { class: 'al-task-list al-t3-thread-list', role: 'listbox', 'aria-label': '会话列表' })
  const leftCol = el('aside', { class: 'al-t3-left' }, listEl)

  const threadHeadTitle = el('strong', { class: 'al-t3-head-title' }, '选择一个会话')
  const threadHeadMeta = el('span', { class: 'al-muted al-mono' }, '')
  const threadHead = el('div', { class: 'al-t3-head' },
    el('div', { class: 'al-t3-head-left' }, threadHeadTitle, threadHeadMeta),
    el('div', { style: { display: 'flex', gap: '6px' } },
      el('button', {
        type: 'button', class: 'al-btn al-btn-ghost al-btn-sm',
        onClick: () => {
          const tid = store.state.ui.selectedTaskId
          if (tid) { transport.loadThread(tid, { silent: false }); transport.loadThreadChanges(tid, { silent: false }) }
        },
      }, '同步'),
    ),
  )

  const messagesEl = el('div', { class: 'al-t3-messages' })
  const conflictBanner = el('div', { class: 'al-alert-banner is-warn', style: { display: 'none' } })
  const composerInput = el('textarea', {
    class: 'al-input al-t3-composer-input',
    rows: '2',
    placeholder: '继续输入指令（Enter 发送，Shift+Enter 换行；支持输入法组合保护）...',
    'aria-label': '发送消息',
  })
  ime.attach(composerInput)
  composerInput.addEventListener('input', () => {
    const tid = store.state.ui.selectedTaskId
    if (tid) store.setDraft(`thread:${tid}`, composerInput.value)
  })
  const sendBtn = el('button', { type: 'button', class: 'al-btn al-btn-primary al-btn-sm' }, '发送')
  const doSend = async () => {
    const tid = store.state.ui.selectedTaskId
    const text = composerInput.value.trim()
    if (!tid || !text) return
    sendBtn.disabled = true
    const r = await transport.sendThreadMessage(tid, { text })
    sendBtn.disabled = false
    if (r?.conflict || r?.status === 409) {
      // 严禁清空草稿或跳到下一会话！
      store.setDraft(`thread:${tid}`, composerInput.value)
      conflictBanner.style.display = ''
      conflictBanner.replaceChildren(
        el('span', {}, '版本冲突 (409)：会话状态已更新，你的草稿已完整保留。'),
        el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => { conflictBanner.style.display = 'none'; transport.refreshTasks() } }, '刷新状态'),
      )
      return
    }
    if (r?.ok) {
      conflictBanner.style.display = 'none'
      store.clearDraft(`thread:${tid}`)
      composerInput.value = ''
      store.showToast('消息已发送')
    } else {
      store.setDraft(`thread:${tid}`, composerInput.value)
      store.showToast(fmtErr('发送失败', r?.error || '未成功投递'))
    }
  }
  sendBtn.addEventListener('click', doSend)
  composerInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      if (ime.isPostCompositionEnter(composerInput, e)) return
      e.preventDefault()
      doSend()
    }
  })
  const composerBar = el('div', { class: 'al-t3-composer' },
    composerInput,
    el('div', { class: 'al-t3-composer-foot' },
      el('span', { class: 'al-t3-composer-hint al-mono' }, 'Enter 发送 · Shift+Enter 换行'),
      sendBtn,
    ),
  )
  const centerCol = el('section', { class: 'al-t3-center' }, threadHead, conflictBanner, messagesEl, composerBar)

  const rightBody = el('div', { class: 'al-t3-right-body' })
  const rightCol = el('aside', { class: 'al-t3-right is-collapsed' }, rightBody)
  const split = el('div', { class: 'al-t3-grid' }, leftCol, centerCol, rightCol)

  root.append(toolbar, attnStrip, split)

  let lastListSig = '', lastMsgSig = '', lastDiffSig = '', lastAttnSig = '', lastSelTaskForDraft = ''
  let attnExpanded = false

  const selectThread = (tid) => {
    if (!tid) return
    const prev = store.state.ui.selectedTaskId
    if (prev && composerInput.value) store.setDraft(`thread:${prev}`, composerInput.value)
    conflictBanner.style.display = 'none'
    store.setUi({ selectedTaskId: tid }, 'tasks')
    composerInput.value = store.getDraft(`thread:${tid}`)
    lastSelTaskForDraft = tid
    transport.loadThread(tid)
    transport.loadThreadChanges(tid)
  }

  const renderAttentionBar = (state) => {
    const decisions = Array.isArray(state.tasksSnap?.decisions) ? state.tasksSnap.decisions : []
    const sig = `${attnExpanded ? 1 : 0}|` + decisions.map((d) => `${d.decisionId}:${d.generation}:${d.taskId}`).join('|')
    if (sig === lastAttnSig) return
    lastAttnSig = sig
    if (!decisions.length) {
      attnStrip.style.display = 'none'
      attnStrip.replaceChildren()
      return
    }
    attnStrip.style.display = ''
    const resolveDecision = async (d, decision) => {
      const r = await transport.postAction(`/__alice/decisions/${encodeURIComponent(d.decisionId)}/resolve`, {
        decisionId: d.decisionId, decision, generation: Number(d.generation || 1),
      })
      store.showToast(r?.ok ? (decision === 'approve' ? '已批准决策' : '已拒绝决策') : fmtErr('决策提交失败', r?.error || '可能已过期或冲突'))
      transport.refreshTasks()
    }
    const first = decisions[0]
    const head = el('div', { class: 'al-t3-attn-hd' },
      el('span', { class: 'al-t3-attn-badge' }, `待决策 ${decisions.length}`),
      el('span', { class: 'al-t3-attn-preview' }, humanizeThreadTitle(first.title || first.taskId, first.taskId)),
      el('div', { class: 'al-t3-attn-acts' },
        el('button', { type: 'button', class: 'al-btn al-btn-primary al-btn-sm', onClick: () => resolveDecision(first, 'approve') }, '批准'),
        el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => resolveDecision(first, 'reject') }, '拒绝'),
        decisions.length > 1
          ? el('button', {
              type: 'button', class: 'al-btn al-btn-ghost al-btn-sm',
              onClick: () => { attnExpanded = !attnExpanded; renderAttentionBar(state) },
            }, attnExpanded ? '收起' : `展开 +${decisions.length - 1}`)
          : null,
      ),
    )
    const rest = attnExpanded && decisions.length > 1
      ? el('div', { class: 'al-t3-attn-list' }, decisions.slice(1, 5).map((d) => el('div', { class: 'al-t3-attn-item' },
          el('span', { class: 'al-t3-attn-title' }, humanizeThreadTitle(d.title || d.taskId, d.taskId)),
          el('button', { type: 'button', class: 'al-btn al-btn-primary al-btn-sm', onClick: () => resolveDecision(d, 'approve') }, '批准'),
          el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => resolveDecision(d, 'reject') }, '拒绝'),
        )))
      : null
    attnStrip.replaceChildren(head, ...(rest ? [rest] : []))
  }

  const renderThreadList = (state) => {
    const u = state.ui
    const allTasks = Array.isArray(state.tasksSnap?.tasks) ? state.tasksSnap.tasks : []
    const q = String(u.taskSearch || '').trim().toLowerCase()
    const filtered = allTasks.filter((t) => {
      if (u.taskAgentFilter && u.taskAgentFilter !== 'all' && t.agent !== u.taskAgentFilter) return false
      if (q && u.taskSearchMode !== 'content') {
        const hay = `${t.title || ''} ${t.id || ''} ${t.project || ''} ${t.agent || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    // 诚实摘要：绝不出现 引擎 0/5 与 执行中 自相矛盾
    const runningCount = allTasks.filter((t) => t.state === 'running').length
    const askingCount = Array.isArray(state.tasksSnap?.decisions) ? state.tasksSnap.decisions.length : 0
    setText(summaryBadge, `${filtered.length} 会话${runningCount ? ' · ' + runningCount + ' 运行' : ''}${askingCount ? ' · ' + askingCount + ' 待决' : ''}`)

    const activeFocusKey = getDeepActiveElement(root)?.closest?.('.al-task-row')?.dataset?.alKey || ''
    const sig = JSON.stringify([u.selectedTaskId, filtered.map((t) => `${t.id}:${t.state}:${t.mtimeMs}:${t.pinned ? 1 : 0}`)])
    if (sig === lastListSig) return
    lastListSig = sig

    if (!filtered.length) {
      listEl.replaceChildren(el('div', { class: 'al-empty' }, '暂无匹配会话。'))
      return
    }
    const rows = filtered.map((t) => {
      const isSel = t.id === u.selectedTaskId
      const b = stateBadge(t, state.threadWorks?.[t.id])
      return el('div', {
        class: `al-task-row al-t3-row ${isSel ? 'is-selected' : ''}`,
        role: 'option', tabindex: '0', 'aria-selected': isSel ? 'true' : 'false',
        dataset: { alKey: t.id },
        onClick: () => selectThread(t.id),
        onKeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectThread(t.id) } },
      },
        el('div', { class: 'al-task-main' },
          el('div', { class: 'al-task-title', title: t.title || t.id }, t.pinned ? `★ ${humanizeThreadTitle(t.title, t.id)}` : humanizeThreadTitle(t.title, t.id)),
          el('div', { class: 'al-task-meta' },
            createAgentIconEl(t.agent || 'other', 14),
            el('span', { class: 'al-muted' }, fmtAge(t.mtimeMs)),
            el('span', { class: b.cls }, b.text),
          ),
        ),
      )
    })
    listEl.replaceChildren(...rows)
    if (activeFocusKey) {
      const restored = listEl.querySelector(`.al-task-row[data-al-key="${activeFocusKey.replace(/"/g, '\\"')}"]`)
      if (restored && typeof restored.focus === 'function') restored.focus()
    }
  }

  const renderMessages = (state) => {
    const td = state.threadData || {}
    const task = (state.tasksSnap?.tasks || []).find((t) => t.id === state.ui.selectedTaskId)
    if (state.ui.selectedTaskId && state.ui.selectedTaskId !== lastSelTaskForDraft) {
      lastSelTaskForDraft = state.ui.selectedTaskId
      if (getDeepActiveElement(root) !== composerInput) {
        composerInput.value = store.getDraft(`thread:${state.ui.selectedTaskId}`)
      }
    }
    setText(threadHeadTitle, task ? humanizeThreadTitle(task.title, task.id) : '选择一个会话')
    threadHeadTitle.title = task ? (task.title || task.id) : ''
    setText(threadHeadMeta, task ? `${task.agentLabel || task.agent || ''}${td.model ? ' · ' + td.model : ''}` : '')

    const sig = JSON.stringify([td.taskId, td.loading, td.error, td.rev, (td.messages || []).length, td.messages?.[(td.messages || []).length - 1]?.id])
    if (sig === lastMsgSig) return
    lastMsgSig = sig

    if (!state.ui.selectedTaskId) {
      messagesEl.replaceChildren(el('div', { class: 'al-empty' }, '在左侧选择一个会话开始查看记录。'))
      return
    }
    if (td.loading && !(td.messages || []).length) {
      messagesEl.replaceChildren(el('div', { class: 'al-section-sub' }, '正在加载会话记录...'))
      return
    }
    if (td.error && !(td.messages || []).length) {
      messagesEl.replaceChildren(el('div', { class: 'al-empty' }, fmtErr('读取失败', td.error)))
      return
    }
    const msgs = Array.isArray(td.messages) ? td.messages : []
    if (!msgs.length) {
      messagesEl.replaceChildren(el('div', { class: 'al-empty' }, '暂无消息记录。'))
      return
    }
    const bubbles = msgs.map((m) => el('div', { class: `al-t3-msg al-t3-msg-${m.role === 'user' ? 'user' : 'assistant'}` },
      el('div', { class: 'al-t3-msg-hd' },
        el('strong', {}, m.role === 'user' ? 'Sensei' : (task?.agentLabel || 'Agent')),
        m.ts ? el('span', { class: 'al-t3-time al-mono' }, fmtAge(Date.parse(m.ts) || 0)) : null,
      ),
      renderMarkdownContainer(m.text || m.content || '', { store }),
    ))
    messagesEl.replaceChildren(...bubbles)
  }

  const renderChanges = (state) => {
    const ch = state.threadChanges || {}
    const files = [...(ch.unstaged?.files || []), ...(ch.staged?.files || [])]
    const sig = JSON.stringify([ch.taskId, ch.branch, files.length, state.threadDiff?.file, state.threadDiff?.diff?.length])
    if (sig === lastDiffSig) return
    lastDiffSig = sig

    // 无变更时折叠右侧 Diff 列至 <= 40px
    rightCol.classList.toggle('is-collapsed', files.length === 0)
    if (!files.length) {
      rightBody.replaceChildren(el('div', { class: 'al-t3-right-empty', title: '无未提交变更' }, '0'))
      return
    }
    rightBody.replaceChildren(
      el('div', { class: 'al-section-hd' }, el('strong', { style: { fontSize: '12px' } }, `变更 (${files.length})`), ch.branch ? el('span', { class: 'al-pill al-mono' }, ch.branch) : null),
      el('div', { class: 'al-file-list' }, files.slice(0, 20).map((f) => {
        const path = typeof f === 'string' ? f : (f.path || f.file || '')
        return el('button', {
          type: 'button', class: 'al-file-item',
          onClick: () => transport.loadThreadDiff(state.ui.selectedTaskId, path),
        }, path)
      })),
      state.threadDiff?.diff ? el('pre', { class: 'al-diff-box al-mono' }, String(state.threadDiff.diff).slice(0, 4000)) : null,
    )
  }

  return {
    el: root,
    render(state) {
      for (const [id, b] of filterBtns) b.classList.toggle('is-active', (state.ui.taskAgentFilter || 'all') === id)
      archivedBtn.classList.toggle('is-active', Boolean(state.ui.taskShowArchived))
      subagentBtn.classList.toggle('is-active', Boolean(state.ui.taskShowSubagents))
      if (getDeepActiveElement(root) !== searchInput && searchInput.value !== state.ui.taskSearch) {
        searchInput.value = state.ui.taskSearch || ''
      }
      renderAttentionBar(state)
      renderThreadList(state)
      renderMessages(state)
      renderChanges(state)
    },
    handleEscape() {
      if (conflictBanner.style.display !== 'none') { conflictBanner.style.display = 'none'; return true }
      return false
    },
    dispose() {
      lastListSig = ''; lastMsgSig = ''; lastDiffSig = ''; lastAttnSig = ''
    },
  }
}
