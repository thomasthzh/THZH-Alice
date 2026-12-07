/* THZH：上吧爱丽丝！v14 — 独立全局 Command Palette Modal（Ctrl/Cmd/Alt+K，与列表搜索解耦） */
import { copyTextSafe, escHtml } from '../dom-patch.mjs'

export function createCommandPalette({ store, transport }) {
  const mask = document.createElement('div')
  mask.className = 'al-palette-mask is-hidden'
  mask.setAttribute('role', 'dialog')
  mask.setAttribute('aria-modal', 'true')
  mask.setAttribute('aria-label', '爱丽丝全局命令面板')

  const dlg = document.createElement('div')
  dlg.className = 'al-palette-dlg'

  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'al-palette-in'
  input.placeholder = '输入命令：切页、切换主题、复制 Codex 配置、热重载或跳往任务...'
  input.setAttribute('aria-label', '搜索命令')

  const list = document.createElement('div')
  list.className = 'al-palette-list'

  dlg.append(input, list)
  mask.appendChild(dlg)

  const buildCommands = (state) => {
    const port = state.agentsSnap?.port || 50100
    const cmds = [
      { id: 'tab-tasks', label: '前往 01 · Agent 任务雷达', hint: '页面', run: () => { store.setOpen(true); store.setTab('tasks'); transport.refreshTasks() } },
      { id: 'tab-ops', label: '前往 02 · Agent 服务栈', hint: '页面', run: () => { store.setOpen(true); store.setTab('ops'); transport.refreshOps(false) } },
      { id: 'tab-tokens', label: '前往 03 · Token 遥测与品质', hint: '页面', run: () => { store.setOpen(true); store.setTab('tokens'); transport.refreshStats() } },
      { id: 'tab-settings', label: '前往 04 · 引擎矩阵与控制', hint: '页面', run: () => { store.setOpen(true); store.setTab('settings'); transport.refreshAgents() } },
      { id: 'theme-light', label: '切换主题：暖纸松烟墨 (Archive Paper)', hint: '外观', run: () => { store.setThemeMode('light'); transport.broadcastTheme('light') } },
      { id: 'theme-dark', label: '切换主题：深空石板 (Obsidian Dark)', hint: '外观', run: () => { store.setThemeMode('dark'); transport.broadcastTheme('dark') } },
      { id: 'reload', label: '热重载代理配置与低熵内核帧', hint: '内核', run: async () => { await transport.postAction('/__alice/reload', {}); store.showToast('已完成热重载') } },
      {
        id: 'copy-codex',
        label: `复制 Codex / Astra 6.2 统一接入配置 (:${port})`,
        hint: '配置',
        run: async () => {
          const txt = `[model_providers.astra-local]\nname = "THZH-Alice Unified"\nbase_url = "http://127.0.0.1:${port}/backend-api/codex"\nwire_api = "responses"`
          const ok = await copyTextSafe(txt)
          store.showToast(ok ? '已复制 Codex 配置片段' : '复制失败')
        },
      },
    ]
    for (const t of (state.tasksSnap?.tasks || []).slice(0, 6)) {
      cmds.push({
        id: 'task-' + t.id,
        label: `任务：${t.title}`,
        hint: t.agentLabel,
        run: () => {
          store.setOpen(true)
          store.setUi({ selectedTaskId: t.id }, 'tasks')
          store.setTab('tasks')
        },
      })
    }
    return cmds
  }

  let currentMatches = []

  const close = () => store.setUi({ paletteOpen: false, paletteQuery: '', paletteActiveIdx: 0 }, 'palette')

  const execCommand = (cmd) => {
    close()
    if (cmd && typeof cmd.run === 'function') cmd.run()
  }

  mask.addEventListener('mousedown', (e) => {
    if (e.target === mask) close()
  })

  input.addEventListener('input', (e) => {
    store.setUi({ paletteQuery: e.target.value, paletteActiveIdx: 0 }, 'palette')
  })

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const next = (store.state.ui.paletteActiveIdx + 1) % Math.max(1, currentMatches.length)
      store.setUi({ paletteActiveIdx: next }, 'palette')
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      const len = Math.max(1, currentMatches.length)
      const next = (store.state.ui.paletteActiveIdx - 1 + len) % len
      store.setUi({ paletteActiveIdx: next }, 'palette')
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (currentMatches[store.state.ui.paletteActiveIdx]) {
        execCommand(currentMatches[store.state.ui.paletteActiveIdx])
      }
    }
  })

  let wasOpen = false

  return {
    el: mask,
    render(state) {
      const open = Boolean(state.ui.paletteOpen)
      mask.classList.toggle('is-hidden', !open)
      if (!open) { wasOpen = false; return }

      if (!wasOpen) {
        wasOpen = true
        input.value = state.ui.paletteQuery || ''
        requestAnimationFrame(() => input.focus())
      }

      const q = String(state.ui.paletteQuery || '').trim().toLowerCase()
      const all = buildCommands(state)
      currentMatches = q ? all.filter((c) => (c.label + ' ' + c.hint).toLowerCase().includes(q)) : all
      const activeIdx = Math.min(state.ui.paletteActiveIdx || 0, Math.max(0, currentMatches.length - 1))

      list.innerHTML = currentMatches.length
        ? currentMatches.map((c, idx) => `
            <button type="button" class="al-palette-item ${idx === activeIdx ? 'is-active' : ''}" data-pidx="${idx}">
              <span>${escHtml(c.label)}</span>
              <small>${escHtml(c.hint)}</small>
            </button>
          `).join('')
        : '<div class="al-empty">未找到匹配命令</div>'

      list.querySelectorAll('[data-pidx]').forEach((btn) => {
        btn.addEventListener('click', () => execCommand(currentMatches[Number(btn.dataset.pidx)]))
      })
    },
  }
}
