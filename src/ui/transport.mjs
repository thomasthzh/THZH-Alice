/* THZH：上吧爱丽丝！v14 — 唯一 (epoch, seq) SSE 传输层 + 零周期轮询架构 */

export function createAliceTransport({ apiBase = '', token = '', store }) {
  let disposed = false
  let es = null
  let reconnectTimer = null
  let fallbackTimer = null
  let reconnectDelay = 1000
  let bc = null
  const inflightControllers = new Map()

  const authHeaders = (json = false) => {
    const h = {}
    if (token) h['x-alice-token'] = token
    if (json) h['content-type'] = 'application/json'
    return h
  }

  const fetchJson = async (path, opts = {}) => {
    const key = opts.cancelKey || ''
    if (key && inflightControllers.has(key)) {
      try { inflightControllers.get(key).abort() } catch {}
    }
    const ac = new AbortController()
    if (key) inflightControllers.set(key, ac)
    try {
      const res = await fetch(apiBase + path, {
        method: opts.method || 'GET',
        headers: authHeaders(Boolean(opts.body)),
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: ac.signal,
      })
      const data = await res.json().catch(() => ({ ok: false, error: 'invalid-json' }))
      if (!res.ok && data.ok === undefined) data.ok = false
      return data
    } catch (e) {
      if (e?.name === 'AbortError') return { aborted: true }
      return { ok: false, error: String(e?.message || e) }
    } finally {
      if (key && inflightControllers.get(key) === ac) inflightControllers.delete(key)
    }
  }

  const refreshAlive = async () => {
    const d = await fetchJson('/__alice/alive', { cancelKey: 'alive' })
    if (d?.aborted || !d?.ok) return d
    store.state.connected = true
    store.state.alive = d
    if (d.sseEpoch) store.state.sseEpoch = d.sseEpoch
    store.notify('alive')
    return d
  }

  const refreshTasks = async () => {
    const u = store.state.ui
    const qs = new URLSearchParams()
    qs.set('limit', '80')
    if (u.taskShowArchived) qs.set('archived', '1')
    if (u.taskShowSubagents) qs.set('subagents', '1')
    const d = await fetchJson('/__alice/tasks?' + qs.toString(), { cancelKey: 'tasks' })
    if (d?.aborted || !Array.isArray(d?.tasks)) return d
    store.state.tasksSnap = d
    if (!u.selectedTaskId && d.tasks.length > 0) {
      store.state.ui.selectedTaskId = d.tasks[0].id
    }
    store.notify('tasks')
    return d
  }

  const refreshOps = async (force = false) => {
    const u = store.state.ui
    const qs = new URLSearchParams()
    if (force) qs.set('force', '1')
    if (u.opsIncludeInternal) qs.set('internal', '1')
    const d = await fetchJson('/__alice/ops?' + qs.toString(), { cancelKey: 'ops' })
    if (d?.aborted) return d
    if (d?.ok) {
      store.state.opsSnap = {
        revision: d.revision || 0,
        services: d.services || [],
        processGroups: d.processGroups || [],
        internalHidden: Number(d.internalHidden || 0),
        ignoredPorts: d.ignoredPorts || [],
      }
      store.notify('ops')
    }
    return d
  }

  const refreshStats = async () => {
    const d = await fetchJson('/__alice/stats', { cancelKey: 'stats' })
    if (d?.aborted || !d?.today) return d
    store.state.stats = d
    store.notify('stats')
    return d
  }

  let tokReqSeq = 0
  let netReqSeq = 0

  const refreshTokscale = async (rangeOverride = '', force = false) => {
    const range = rangeOverride || store.state.ui.tokscaleRange || 'today'
    const mySeq = ++tokReqSeq
    store.state.tokscaleLoading = true
    store.notify('tokscale')
    const qs = new URLSearchParams({ range })
    if (force) qs.set('refresh', '1')
    const d = await fetchJson('/__alice/tokscale?' + qs.toString(), { cancelKey: 'tokscale' })
    if (mySeq !== tokReqSeq || d?.aborted) return d
    store.state.tokscaleLoading = false
    store.state.tokscale = d
    store.notify('tokscale')
    return d
  }

  const refreshAgents = async () => {
    const d = await fetchJson('/__alice/agents', { cancelKey: 'agents' })
    if (d?.aborted || !d?.ok) return d
    store.state.agentsSnap = d
    store.notify('agents')
    return d
  }

  const refreshLogs = async () => {
    const d = await fetchJson('/__alice/logs', { cancelKey: 'logs' })
    if (d?.aborted || !d?.ok) return d
    store.state.logs = Array.isArray(d.lines) ? d.lines : []
    store.notify('logs')
    return d
  }

  const refreshNetwork = async (force = false) => {
    const mySeq = ++netReqSeq
    store.state.networkLoading = true
    store.notify('network')
    const d = await fetchJson('/__alice/network' + (force ? '?force=1' : ''), { cancelKey: 'network' })
    if (mySeq !== netReqSeq || d?.aborted) return d
    store.state.networkLoading = false
    store.state.networkSnap = d
    store.notify('network')
    return d
  }

  const refreshVibeProjects = async () => {
    const d = await fetchJson('/__alice/vibe-projects', { cancelKey: 'vibe' })
    if (d?.aborted || !Array.isArray(d?.projects)) return d
    store.state.vibeProjects = d.projects
    store.notify('tasks')
    return d
  }

  const refreshActiveTab = async (force = false) => {
    const tab = store.state.ui.tab
    if (tab === 'tasks') await Promise.all([refreshTasks(), refreshVibeProjects()])
    else if (tab === 'ops') await refreshOps(force)
    else if (tab === 'network') await refreshNetwork(force)
    else if (tab === 'tokens') await Promise.all([refreshStats(), refreshTokscale('', force)])
    else if (tab === 'settings') await Promise.all([refreshAgents(), refreshLogs()])
  }

  const stopFallbackPolling = () => {
    if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null }
  }

  const startFallbackPolling = () => {
    if (fallbackTimer || disposed) return
    // 仅在 SSE 断线降级期间每 10s 探活，SSE 健康时绝对保持 0 次定期 /alive 轮询！
    fallbackTimer = setInterval(() => {
      if (disposed || store.state.sseHealthy || document.hidden) return
      refreshAlive()
    }, 10000)
  }

  const acceptSeq = (payload) => {
    if (!payload) return true
    if (payload.epoch && store.state.sseEpoch && payload.epoch !== store.state.sseEpoch) {
      store.state.sseEpoch = payload.epoch
      store.state.sseSeq = Number(payload.seq || 0)
      return true
    }
    const seq = Number(payload.seq || 0)
    if (seq > 0 && seq <= store.state.sseSeq) return false
    if (seq > 0) store.state.sseSeq = seq
    if (payload.epoch) store.state.sseEpoch = payload.epoch
    return true
  }

  const connectSse = () => {
    if (disposed) return
    if (es) { try { es.close() } catch {} ; es = null }
    const url = `${apiBase}/__alice/stream${token ? ('?token=' + encodeURIComponent(token)) : ''}`
    try {
      es = new EventSource(url)
    } catch {
      startFallbackPolling()
      return
    }

    es.addEventListener('hello', (ev) => {
      if (disposed) return
      try {
        const d = JSON.parse(ev.data)
        const epochChanged = store.state.sseEpoch && d.epoch && store.state.sseEpoch !== d.epoch
        store.state.sseEpoch = d.epoch || store.state.sseEpoch
        store.state.sseSeq = Number(d.seq || 0)
        store.state.connected = true
        store.state.sseHealthy = true
        reconnectDelay = 1000
        stopFallbackPolling()
        store.notify('connection')
        if (epochChanged) {
          refreshAlive()
          refreshActiveTab(true)
        }
      } catch {}
    })

    es.addEventListener('pulse', (ev) => {
      if (disposed) return
      try {
        const d = JSON.parse(ev.data)
        if (!acceptSeq(d)) return
        if (store.state.alive) {
          if (typeof d.active === 'number') store.state.alive.active = d.active
          if (typeof d.total === 'number') store.state.alive.total = d.total
          if (d.today) store.state.alive.today = d.today
          if (d.last) store.state.alive.last = d.last
          if (d.quality) store.state.alive.quality = d.quality
          if (typeof d.savedUsd === 'number') store.state.alive.savedUsd = d.savedUsd
          if (typeof d.costUsd === 'number') store.state.alive.costUsd = d.costUsd
          if (d.contextGauge !== undefined) store.state.alive.contextGauge = d.contextGauge
          if (d.netCounters) store.state.alive.netCounters = d.netCounters
          store.notify('alive')
        }
        if (d.netCounters && store.state.networkSnap) {
          store.state.networkSnap = { ...store.state.networkSnap, counters: d.netCounters }
          store.notify('network')
        }
        if (d.kind === 'context' && store.state.stats) {
          store.state.stats = { ...store.state.stats, contextBreakdown: d.contextBreakdown }
          store.notify('stats')
        } else if (d.kind === 'usage' || d.kind === 'reset') {
          if (d.kind === 'reset' && store.state.stats) {
            store.state.stats = { ...store.state.stats, contextBreakdown: null }
          }
          if (store.state.ui.tab === 'tokens' || store.state.stats) refreshStats()
        } else if (d.kind === 'tokscale') {
          if (store.state.ui.tab === 'tokens') refreshTokscale(d.range || '', false)
        } else if (d.kind === 'network') {
          if (store.state.ui.tab === 'network') refreshNetwork(true)
        } else if (d.kind === 'agents') {
          refreshAgents()
        }
      } catch {}
    })

    es.addEventListener('radar_delta', (ev) => {
      if (disposed) return
      try {
        const d = JSON.parse(ev.data)
        if (!acceptSeq(d)) return
        if (store.state.alive && d.summary) {
          store.state.alive.taskMeta = {
            ...(store.state.alive.taskMeta || {}),
            revision: d.revision,
            summary: d.summary,
          }
          store.notify('alive')
        }
        if (store.state.ui.tab === 'tasks' && store.state.ui.open) {
          refreshTasks()
          if (store.state.ui.taskViewMode === 'vibe') refreshVibeProjects()
        }
      } catch {}
    })

    es.addEventListener('ops_delta', (ev) => {
      if (disposed) return
      try {
        const d = JSON.parse(ev.data)
        if (!acceptSeq(d)) return
        if (typeof d.processCount === 'number' || typeof d.serviceCount === 'number') {
          store.state.opsSummary = {
            processCount: Number(d.processCount || 0),
            serviceCount: Number(d.serviceCount || 0),
            lanExposedCount: Number(d.lanExposedCount || 0),
          }
          store.notify('ops')
        }
        if (store.state.ui.open) {
          if (store.state.ui.tab === 'ops') refreshOps(false)
          else if (store.state.ui.tab === 'tasks' && store.state.ui.taskViewMode === 'vibe') refreshVibeProjects()
        }
      } catch {}
    })

    es.addEventListener('log', (ev) => {
      if (disposed) return
      try {
        const d = JSON.parse(ev.data)
        if (!acceptSeq(d)) return
        if (d.line) {
          store.state.logs.push(d.line)
          if (store.state.logs.length > 60) store.state.logs.shift()
          if (store.state.ui.tab === 'settings') store.notify('logs')
        }
      } catch {}
    })

    es.onerror = () => {
      if (disposed) return
      store.state.sseHealthy = false
      store.notify('connection')
      try { es.close() } catch {}
      es = null
      startFallbackPolling()
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          reconnectDelay = Math.min(12000, Math.round(reconnectDelay * 1.6))
          connectSse()
        }, reconnectDelay)
      }
    }
  }

  const onVisibility = () => {
    if (disposed || document.hidden) return
    if (!store.state.sseHealthy) connectSse()
    if (store.state.ui.open) refreshActiveTab(false)
  }
  document.addEventListener('visibilitychange', onVisibility)

  try {
    if (typeof BroadcastChannel === 'function') {
      bc = new BroadcastChannel('thzh-alice-sync')
      bc.onmessage = (ev) => {
        if (disposed) return
        if (ev?.data?.type === 'theme' && ev.data.mode && ev.data.mode !== store.state.ui.themeMode) {
          store.setThemeMode(ev.data.mode)
        }
      }
    }
  } catch {}

  const broadcastTheme = (mode) => {
    try { bc?.postMessage({ type: 'theme', mode }) } catch {}
  }

  // 引导拉取首屏数据 + 启动单一 SSE 通道（先保证当前激活 Tab 完整加载，再静默补全其余概览，绝不漏 #ops/#settings！）
  const bootstrap = async () => {
    connectSse()
    await refreshAlive()
    await refreshActiveTab(false)
    const tab = store.state.ui.tab
    const bg = []
    if (tab !== 'tasks') { bg.push(refreshTasks()); bg.push(refreshVibeProjects()) }
    if (tab !== 'tokens') bg.push(refreshStats())
    if (tab !== 'settings') bg.push(refreshAgents())
    if (bg.length) Promise.all(bg).catch(() => {})
  }

  return {
    bootstrap,
    fetchJson,
    refreshAlive,
    refreshTasks,
    refreshVibeProjects,
    refreshOps,
    refreshNetwork,
    refreshStats,
    refreshTokscale,
    refreshAgents,
    refreshLogs,
    refreshActiveTab,
    broadcastTheme,
    // 业务动作封装
    async postAction(path, body) {
      return fetchJson(path, { method: 'POST', body })
    },
    dispose() {
      disposed = true
      stopFallbackPolling()
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      if (es) { try { es.close() } catch {} ; es = null }
      for (const [, ac] of inflightControllers) { try { ac.abort() } catch {} }
      inflightControllers.clear()
      document.removeEventListener('visibilitychange', onVisibility)
      try { bc?.close() } catch {} ; bc = null
    },
  }
}
