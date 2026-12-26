/* THZH：上吧爱丽丝！v23.0 — 独立全局 Command Palette Modal（全 6 Tab + 动态插件命令 + 两步 kill 确认 + 焦点归还 + aria-activedescendant + IME 守卫） */
import { copyTextSafe, el, getDeepActiveElement, humanizeError } from '../dom-patch.mjs'

function formatPaletteErr(raw) {
  const h = humanizeError(raw)
  return `${h.title}：${h.cause}`
}

function isSafeAliceEndpoint(ep) {
  if (typeof ep !== 'string') return false
  const raw = ep.trim()
  if (!raw || raw.startsWith('//') || !raw.startsWith('/__alice/')) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return false
  try {
    const parsed = new URL(raw, 'http://localhost')
    if (parsed.origin !== 'http://localhost') return false
    const decoded = decodeURIComponent(parsed.pathname)
    if (raw.includes('..') || parsed.pathname.includes('..') || decoded.includes('..')) return false
    if (!parsed.pathname.startsWith('/__alice/') || !decoded.startsWith('/__alice/')) return false
    return true
  } catch {
    return false
  }
}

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
  input.placeholder = '输入端口号 (如 5173) 直接打开/复制/停止，或输入 插件 / 自检 / 战报 / 切页...'
  input.setAttribute('aria-label', '搜索命令')
  input.setAttribute('role', 'combobox')
  input.setAttribute('aria-autocomplete', 'list')
  input.setAttribute('aria-expanded', 'false')
  input.setAttribute('aria-controls', 'al-palette-list')

  const list = document.createElement('div')
  list.className = 'al-palette-list'
  list.id = 'al-palette-list'
  list.setAttribute('role', 'listbox')

  dlg.append(input, list)
  mask.appendChild(dlg)

  const goTab = (id) => {
    store.setOpen(true)
    store.setTab(id)
    transport.refreshActiveTab(false)
  }

  let confirmKillKey = ''
  let prevFocusEl = null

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
          else store.showToast(`自检失败 — ${formatPaletteErr(r?.error)}`)
        },
      },
      {
        id: 'open-breakthrough-report',
        label: '打开 Astra 6.3 实时穿甲深度战报页',
        hint: '战报 ↗',
        run: async () => {
          const url = `http://127.0.0.1:${port}/__alice/report`
          const r = await transport.postAction('/__alice/open', { kind: 'url', value: url })
          store.showToast(r?.ok !== false ? '已在浏览器打开穿甲实弹战报' : `打开失败 — ${formatPaletteErr(r?.error)}`)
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
      { id: 'tab-ops', label: '前往 02 · 端口与服务', hint: 'Alt+2', run: () => goTab('ops') },
      { id: 'tab-network', label: '前往 03 · 网络与分流', hint: 'Alt+3', run: () => goTab('network') },
      { id: 'tab-tokens', label: '前往 04 · 用量统计与遥测', hint: 'Alt+4', run: () => goTab('tokens') },
      { id: 'tab-armory', label: '前往 05 · 武装舱·插件', hint: 'Alt+5', run: () => goTab('armory') },
      { id: 'tab-settings', label: '前往 06 · 引擎与控制', hint: 'Alt+6', run: () => goTab('settings') },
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
          store.showToast(r?.ok ? `L5 自检完成：待清理 ${r.plannedEdits || 0} 处` : `L5 自检异常 — ${formatPaletteErr(r?.error)}`)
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
      { id: 'theme-light', label: '切换主题：浅色模式', hint: '外观', run: () => { store.setThemeMode('light'); transport.broadcastTheme('light') } },
      { id: 'theme-dark', label: '切换主题：深色模式', hint: '外观', run: () => { store.setThemeMode('dark'); transport.broadcastTheme('dark') } },
      { id: 'theme-auto', label: '切换主题：跟随系统明暗', hint: '外观', run: () => { store.setThemeMode('auto'); transport.broadcastTheme('auto') } },
      {
        id: 'reload',
        label: '热重载代理配置与低熵内核帧',
        hint: '内核',
        run: async () => {
          const r = await transport.postAction('/__alice/reload', {})
          store.showToast(r?.ok ? '已完成热重载' : `热重载失败 — ${formatPaletteErr(r?.error)}`)
        },
      },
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

    // 动态消费插件 UIRegistry 注册的命令（manifest.commands）
    const extCommands = Array.isArray(state.pluginsSnap?.manifest?.commands)
      ? state.pluginsSnap.manifest.commands
      : []
    for (const ec of extCommands) {
      if (!ec || !ec.id || !ec.title) continue
      const safeAction = isSafeAliceEndpoint(ec.action) ? ec.action.trim() : ''
      cmds.push({
        id: `ext-cmd-${ec.id}`,
        label: ec.title,
        hint: ec.subtitle || (ec.owner ? `插件 · ${ec.owner}` : '插件命令'),
        run: async () => {
          if (ec.tab) {
            goTab(ec.tab)
          }
          if (safeAction) {
            const r = await transport.postAction(safeAction, {})
            if (r?.ok) store.showToast(`${ec.title} 完成${r.summary ? '：' + r.summary : ''}`)
            else store.showToast(`${ec.title} 失败 — ${formatPaletteErr(r?.error)}`)
          } else if (ec.action) {
            store.showToast(`已拦截不安全的插件命令路径：${ec.id}`)
          }
        },
      })
    }

    for (const s of (state.opsSnap?.services || []).slice(0, 10)) {
      const url = s.url || `http://127.0.0.1:${s.port}`
      cmds.push({
        id: 'port-open-' + s.port + '-' + s.pid,
        label: `打开端口 :${s.port} · ${s.title || s.name}`,
        hint: `${s.stack || '端口'} · 打开 ↗`,
        run: async () => {
          const r = await transport.postAction('/__alice/open', { kind: 'url', value: url })
          store.showToast(r?.ok !== false ? '已在浏览器打开 ' + url : `打开失败 — ${formatPaletteErr(r?.error)}`)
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
        const killId = 'port-stop-' + s.port + '-' + s.pid
        const isArmed = confirmKillKey === killId
        cmds.push({
          id: killId,
          label: isArmed
            ? `确认终止？ :${s.port} · ${s.title || s.name} (PID ${s.pid})`
            : `停止进程 :${s.port} · ${s.title || s.name} (PID ${s.pid})`,
          hint: isArmed ? '再按 Enter 执行' : '两步确认',
          keepOpen: !isArmed,
          danger: isArmed,
          run: async () => {
            if (confirmKillKey !== killId) {
              confirmKillKey = killId
              store.showToast(`危险操作：再次点击或按 Enter 确认终止 PID ${s.pid} (:${s.port})`)
              store.notify('palette')
              return
            }
            confirmKillKey = ''
            const r = await transport.postAction('/__alice/ops/kill', {
              pid: s.pid,
              startTime: s.startTime || '',
            })
            store.showToast(
              r?.ok
                ? `已优雅终止 PID ${s.pid} (:${s.port})`
                : `停止失败 — ${formatPaletteErr(r?.error)}`,
            )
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

  const restoreFocus = () => {
    const target = prevFocusEl
    prevFocusEl = null
    if (target && target !== input && typeof target.focus === 'function') {
      try {
        if (target.isConnected !== false) target.focus()
      } catch {}
    }
  }

  const close = () => {
    confirmKillKey = ''
    store.setUi({ paletteOpen: false, paletteQuery: '', paletteActiveIdx: 0 }, 'palette')
    restoreFocus()
  }

  const execCommand = (cmd) => {
    if (!cmd || typeof cmd.run !== 'function') return
    if (cmd.keepOpen) {
      cmd.run()
      return
    }
    close()
    cmd.run()
  }

  mask.addEventListener('mousedown', (e) => {
    if (e.target === mask) close()
  })

  list.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pidx]')
    if (!btn) return
    execCommand(currentMatches[Number(btn.dataset.pidx)])
  })

  mask.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (mask.classList.contains('is-hidden')) return
    if (e.key === 'Tab') {
      const focusables = [
        input,
        ...Array.from(list.querySelectorAll('button:not([disabled]), [tabindex]:not([tabindex="-1"])')),
      ].filter((el) => el && el.offsetParent !== null)
      if (!focusables.length) {
        e.preventDefault()
        input.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = getDeepActiveElement(mask)
      if (e.shiftKey) {
        if (active === first || !dlg.contains(active)) {
          e.preventDefault()
          last.focus()
        }
      } else if (active === last || !dlg.contains(active)) {
        e.preventDefault()
        first.focus()
      }
      return
    }
    if (e.key === 'Escape' && getDeepActiveElement(mask) !== input) {
      e.preventDefault()
      if (confirmKillKey) {
        confirmKillKey = ''
        store.notify('palette')
        input.focus()
        return
      }
      close()
    }
  })

  input.addEventListener('input', (e) => {
    confirmKillKey = ''
    store.setUi({ paletteQuery: e.target.value, paletteActiveIdx: 0 }, 'palette')
  })

  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      if (confirmKillKey) {
        confirmKillKey = ''
        store.notify('palette')
        return
      }
      close()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      confirmKillKey = ''
      const next = (store.state.ui.paletteActiveIdx + 1) % Math.max(1, currentMatches.length)
      store.setUi({ paletteActiveIdx: next }, 'palette')
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      confirmKillKey = ''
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
      input.setAttribute('aria-expanded', open ? 'true' : 'false')
      if (!open) {
        if (wasOpen) {
          wasOpen = false
          confirmKillKey = ''
          lastRenderSig = ''
          input.removeAttribute('aria-activedescendant')
          restoreFocus()
        }
        return
      }

      if (!wasOpen) {
        wasOpen = true
        prevFocusEl = getDeepActiveElement(mask)
        input.value = state.ui.paletteQuery || ''
        try { input.focus() } catch {}
      }

      const q = String(state.ui.paletteQuery || '').trim().toLowerCase()
      const all = buildCommands(state)
      currentMatches = q ? all.filter((c) => (c.label + ' ' + c.hint).toLowerCase().includes(q)) : all
      const activeIdx = Math.min(state.ui.paletteActiveIdx || 0, Math.max(0, currentMatches.length - 1))

      const activeOptId = currentMatches[activeIdx] ? `al-pal-opt-${activeIdx}` : ''
      if (activeOptId) input.setAttribute('aria-activedescendant', activeOptId)
      else input.removeAttribute('aria-activedescendant')

      const sig = JSON.stringify([q, activeIdx, confirmKillKey, currentMatches.map((c) => c.id + ':' + c.label + ':' + (c.danger ? 1 : 0))])
      if (sig === lastRenderSig) return
      lastRenderSig = sig

      if (currentMatches.length) {
        list.replaceChildren(...currentMatches.map((c, idx) => el('button', {
          type: 'button',
          id: `al-pal-opt-${idx}`,
          role: 'option',
          'aria-selected': idx === activeIdx ? 'true' : 'false',
          class: `al-palette-item ${idx === activeIdx ? 'is-active' : ''} ${c.danger ? 'is-danger' : ''}`,
          dataset: { pidx: String(idx) },
        }, el('span', {}, c.label), el('small', {}, c.hint))))
      } else {
        list.replaceChildren(el('div', { class: 'al-empty' }, '未找到匹配命令'))
      }
    },
  }
}
