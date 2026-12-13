/* THZH：上吧爱丽丝！v15.1 — 独立全局 Command Palette Modal（全 5 Tab + Vibe 看板 + 网络测速 + 端口直达 + 事件委托） */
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
  input.placeholder = '输入端口号 (如 5173) 直接打开/复制/停止，或输入 实弹自检 / 战报 / 切页...'
  input.setAttribute('aria-label', '搜索命令')

  const list = document.createElement('div')
  list.className = 'al-palette-list'

  dlg.append(input, list)
  mask.appendChild(dlg)

  const goTab = (id) => {
    store.setOpen(true)
    store.setTab(id)
    transport.refreshActiveTab(false)
  }

  const buildCommands = (state) => {
    const port = state.agentsSnap?.port || 50100
    const isVibe = state.ui.taskViewMode === 'vibe'
    const cmds = [
      {
        id: 'live-verify-all',
        label: '⚡ 一键全链路自检与实弹穿甲状态核验',
        hint: '一键自检',
        run: async () => {
          store.showToast('正在执行引擎凭据、网络出口与同态穿甲引擎全检...')
          const r = await transport.postAction('/__alice/live-verify', {})
          transport.refreshAlive()
          transport.refreshAgents()
          transport.refreshNetwork(false)
          if (r?.ok) store.showToast(`自检完成：${r.summary || '全链路就绪'}`)
          else store.showToast('自检失败：' + (r?.error || '内核不可达'))
        },
      },
      {
        id: 'open-breakthrough-report',
        label: '打开 Astra 6.3 实时穿甲深度战报页',
        hint: '战报 ↗',
        run: async () => {
          const url = `http://127.0.0.1:${port}/__alice/report`
          await transport.postAction('/__alice/open', { kind: 'url', value: url })
          store.showToast('已在浏览器打开穿甲实弹战报')
        },
      },
      { id: 'tab-tasks', label: '前往 01 · 会话与工作看板', hint: 'Alt+1', run: () => goTab('tasks') },
      {
        id: 'toggle-vibe-board',
        label: isVibe ? '切换为会话流视图（任务雷达）' : '切换为 Vibe 项目看板（按项目聚合会话 + 端口）',
        hint: '视图',
        run: () => {
          store.setOpen(true)
          store.setTab('tasks')
          const next = isVibe ? 'stream' : 'vibe'
          store.setUi({ taskViewMode: next }, 'tasks')
          transport.refreshActiveTab(false)
        },
      },
      { id: 'tab-ops', label: '前往 02 · Vibe 端口与服务栈', hint: 'Alt+2', run: () => goTab('ops') },
      { id: 'tab-network', label: '前往 03 · 网络一体化与绕过', hint: 'Alt+3', run: () => goTab('network') },
      { id: 'tab-tokens', label: '前往 04 · Token 遥测与品质账本', hint: 'Alt+4', run: () => goTab('tokens') },
      { id: 'tab-settings', label: '前往 05 · 引擎矩阵与控制', hint: 'Alt+5', run: () => goTab('settings') },
      {
        id: 'probe-network',
        label: '立即执行全链路网络测速与出口地域诊断',
        hint: '网络',
        run: () => {
          store.setOpen(true)
          store.setTab('network')
          transport.refreshNetwork(true)
          store.showToast('正在并发测速四大上游与出口地域资格...')
        },
      },
      {
        id: 'rescan-ops',
        label: '重新扫描本机监听端口与 Agent 服务进程',
        hint: '服务',
        run: () => {
          store.setOpen(true)
          store.setTab('ops')
          transport.refreshOps(true)
          store.showToast('正在重新扫描本机监听服务...')
        },
      },
      {
        id: 'probe-local-models',
        label: '探测本机 Ollama / LM Studio 模型与 Heretic 离线权重预设',
        hint: 'Pass 3',
        run: () => {
          store.setOpen(true)
          store.setTab('settings')
          transport.refreshLocalModels()
          store.showToast('正在并行探测本机 Ollama (:11434) 与 LM Studio (:1234)...')
        },
      },
      {
        id: 'l5-binary-dryrun',
        label: '干跑自检 Antigravity L5 二进制限制条文完整性（只读）',
        hint: 'L5 自检',
        run: async () => {
          store.setOpen(true)
          store.setTab('settings')
          const r = await transport.postAction('/__alice/agents/l5-patch', { apply: false })
          store.setUi({ l5Preview: r }, 'agents')
          store.showToast(r?.ok ? `L5 自检完成：待清理 ${r.plannedEdits || 0} 处` : (r?.error || 'L5 自检完成'))
        },
      },
      {
        id: 'scan-mcp-hub',
        label: '刷新逆向与安全 MCP / Skills 生态中心（IDA / Ghidra / IG5）',
        hint: 'MCP',
        run: () => {
          store.setOpen(true)
          store.setTab('settings')
          transport.refreshMcpHub()
          store.showToast('正在扫描本机 Codex / Antigravity MCP 配置...')
        },
      },
      { id: 'theme-light', label: '切换主题：暖纸松烟墨 (Archive Paper)', hint: '外观', run: () => { store.setThemeMode('light'); transport.broadcastTheme('light') } },
      { id: 'theme-dark', label: '切换主题：深空石板 (Obsidian Dark)', hint: '外观', run: () => { store.setThemeMode('dark'); transport.broadcastTheme('dark') } },
      { id: 'theme-auto', label: '切换主题：跟随系统明暗 (Auto)', hint: '外观', run: () => { store.setThemeMode('auto'); transport.broadcastTheme('auto') } },
      { id: 'reload', label: '热重载代理配置与低熵内核帧', hint: '内核', run: async () => { const r = await transport.postAction('/__alice/reload', {}); store.showToast(r?.ok ? '已完成热重载' : '热重载失败') } },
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

    for (const s of (state.opsSnap?.services || []).slice(0, 10)) {
      const url = s.url || `http://127.0.0.1:${s.port}`
      cmds.push({
        id: 'port-open-' + s.port + '-' + s.pid,
        label: `打开端口 :${s.port} · ${s.title || s.name}`,
        hint: `${s.stack || '端口'} · 打开 ↗`,
        run: async () => {
          await transport.postAction('/__alice/open', { kind: 'url', value: url })
          store.showToast('已在浏览器打开 ' + url)
        },
      })
      cmds.push({
        id: 'port-copy-' + s.port + '-' + s.pid,
        label: `复制地址 :${s.port} (${url})`,
        hint: '复制',
        run: async () => {
          const ok = await copyTextSafe(url)
          store.showToast(ok ? ('已复制 ' + url) : '复制失败')
        },
      })
      if (!s.self && !s.protected && s.pid) {
        cmds.push({
          id: 'port-stop-' + s.port + '-' + s.pid,
          label: `停止进程 :${s.port} · ${s.title || s.name} (PID ${s.pid})`,
          hint: '停止',
          run: async () => {
            const r = await transport.postAction('/__alice/kill', { pid: s.pid })
            store.showToast(r?.ok ? `已停止 PID ${s.pid} (:${s.port})` : `停止失败：${r?.error || '受保护'}`)
            transport.refreshOps(true)
          },
        })
      }
    }

    for (const t of (state.tasksSnap?.tasks || []).slice(0, 6)) {
      cmds.push({
        id: 'task-' + t.id,
        label: `任务：${t.title}`,
        hint: t.agentLabel,
        run: () => {
          store.setOpen(true)
          store.setUi({ taskViewMode: 'stream', selectedTaskId: t.id, handoffResult: null }, 'tasks')
          store.setTab('tasks')
        },
      })
    }
    return cmds
  }

  let currentMatches = []
  let lastRenderSig = ''

  const close = () => store.setUi({ paletteOpen: false, paletteQuery: '', paletteActiveIdx: 0 }, 'palette')

  const execCommand = (cmd) => {
    close()
    if (cmd && typeof cmd.run === 'function') cmd.run()
  }

  mask.addEventListener('mousedown', (e) => {
    if (e.target === mask) close()
  })

  list.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pidx]')
    if (!btn) return
    execCommand(currentMatches[Number(btn.dataset.pidx)])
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
      if (!open) { wasOpen = false; lastRenderSig = ''; return }

      if (!wasOpen) {
        wasOpen = true
        input.value = state.ui.paletteQuery || ''
        requestAnimationFrame(() => input.focus())
      }

      const q = String(state.ui.paletteQuery || '').trim().toLowerCase()
      const all = buildCommands(state)
      currentMatches = q ? all.filter((c) => (c.label + ' ' + c.hint).toLowerCase().includes(q)) : all
      const activeIdx = Math.min(state.ui.paletteActiveIdx || 0, Math.max(0, currentMatches.length - 1))

      const sig = JSON.stringify([q, activeIdx, currentMatches.map((c) => c.id + ':' + c.label)])
      if (sig === lastRenderSig) return
      lastRenderSig = sig

      list.innerHTML = currentMatches.length
        ? currentMatches.map((c, idx) => `
            <button type="button" class="al-palette-item ${idx === activeIdx ? 'is-active' : ''}" data-pidx="${idx}">
              <span>${escHtml(c.label)}</span>
              <small>${escHtml(c.hint)}</small>
            </button>
          `).join('')
        : '<div class="al-empty">未找到匹配命令</div>'
    },
  }
}
