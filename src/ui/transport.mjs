/* THZH：上吧爱丽丝！v23.0 — 唯一 (epoch, seq) SSE 传输层 + stream-ticket 鉴权 + 零周期轮询架构 */
import { humanizeError } from './dom-patch.mjs'

export function createAliceTransport({ apiBase = '', token = '', store }) {
  let disposed = false
  let es = null
  let sseGen = 0
  let reconnectTimer = null
  let fallbackTimer = null
  let reconnectDelay = 1000
  let bc = null
  const inflightControllers = new Map()

  const formatError = (raw) => humanizeError(raw)
  const toastError = (raw, prefix = '') => {
    const info = humanizeError(raw)
    const msg = prefix ? `${prefix}：${info.title}（${info.actionLabel}）` : `${info.title}：${info.cause}`
    if (typeof store.showToast === 'function') store.showToast(msg)
    return info
  }

  const authHeaders = (json = false) => {
    const h = {}
    if (token) h['x-alice-token'] = token
    if (json) h['content-type'] = 'application/json'
    return h
  }

  let writeSeq = 0
  const inferWriteDomain = (path) => {
    const p = String(path || '').split('?')[0]
    if (p.startsWith('/__alice/plugins/')) return 'plugins'
    if (p.startsWith('/__alice/marketplace/')) return 'market'
    if (p.startsWith('/__alice/decisions/')) return 'tasks'
    if (p === '/__alice/ops/kill') return 'ops'
    if (p === '/__alice/settings' || p === '/__alice/pin') return 'config'
    return ''
  }

  const fetchJson = async (path, opts = {}) => {
    const key = opts.cancelKey || ''
    if (key && inflightControllers.has(key)) {
      try { inflightControllers.get(key).abort() } catch {}
    }
    const ac = new AbortController()
    if (key) inflightControllers.set(key, ac)
    try {
      const method = String(opts.method || 'GET').toUpperCase()
      const domain = method === 'POST' ? inferWriteDomain(path) : ''
      let bodyPayload = opts.body
      if (domain && bodyPayload && typeof bodyPayload === 'object' && !Array.isArray(bodyPayload)) {
        const next = { ...bodyPayload }
        if (next.expectedRevision === undefined && typeof store.getDomainRevision === 'function') {
          next.expectedRevision = store.getDomainRevision(domain)
        }
        if (!next.idempotencyKey) {
          next.idempotencyKey = `ui_${domain}_${Date.now()}_${++writeSeq}`
        }
        bodyPayload = next
      }
      const hasBody = bodyPayload !== undefined
      const res = await fetch(apiBase + path, {
        method,
        headers: authHeaders(hasBody),
        body: hasBody ? JSON.stringify(bodyPayload) : undefined,
        signal: ac.signal,
      })
      const data = await res.json().catch(() => ({ ok: false, error: 'invalid-json' }))
      if (res.status === 409) {
        if (domain && Number.isInteger(Number(data?.currentRevision))) {
          store.setDomainRevision?.(domain, Number(data.currentRevision))
        }
        return { ok: false, conflict: true, status: 409, ...data }
      }
      if (!res.ok && data.ok === undefined) data.ok = false
      if (domain && data?.ok && Number.isInteger(Number(data?.revision))) {
        store.setDomainRevision?.(domain, Number(data.revision))
      }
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
    if (d?.aborted) return d
    store.state.aliveLoaded = true
    if (!d?.ok) {
      store.state.connected = false
      store.state.aliveError = String(d?.error || '内核未响应')
      store.notify('connection')
      return d
    }
    store.state.connected = true
    store.state.aliveError = ''
    store.state.alive = d
    if (d.revisions) store.syncRevisions?.(d.revisions)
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
    if (d.revision !== undefined) store.setDomainRevision?.('tasks', d.revision, { epoch: d.epoch || '' })
    const prevSel = u.selectedTaskId
    if (!prevSel && d.tasks.length > 0) {
      store.state.ui.selectedTaskId = d.tasks[0].id
    }
    store.notify('tasks')
    const curSel = store.state.ui.selectedTaskId
    if (curSel && store.state.ui.taskViewMode !== 'vibe') {
      if (store.state.threadData.taskId !== curSel) {
        loadThread(curSel)
        loadThreadChanges(curSel)
      }
    }
    return d
  }

  let threadReqSeq = 0
  let changesReqSeq = 0
  let diffReqSeq = 0
  let artifactReqSeq = 0
  let threadSearchSeq = 0

  const loadThread = async (taskId, { appendOlder = false, silent = false } = {}) => {
    if (!taskId) return null
    const mySeq = ++threadReqSeq
    const cur = store.state.threadData
    const isSame = cur.taskId === taskId
    const before = appendOlder && isSame ? Number(cur.before || 0) : -1
    if (!silent) {
      store.state.threadData = isSame
        ? { ...cur, loading: !appendOlder, loadingMore: appendOlder, error: '' }
        : {
            taskId,
            loading: true,
            loadingMore: false,
            rev: '',
            before: 0,
            more: false,
            model: '',
            effort: '',
            turnStatus: 'unknown',
            messages: [],
            artifacts: [],
            harness: null,
            hint: '',
            error: '',
            work: store.state.threadWorks[taskId] || null,
          }
      store.notify('thread')
    }
    const qs = new URLSearchParams({ limit: '36' })
    if (appendOlder && before > 0) qs.set('before', String(before))
    const d = await fetchJson(`/__alice/threads/${encodeURIComponent(taskId)}/messages?` + qs.toString(), {
      cancelKey: appendOlder ? 'thread-more' : 'thread-msg',
    })
    if (d?.aborted || mySeq !== threadReqSeq) return d
    if (!d?.ok) {
      store.state.threadData = {
        ...store.state.threadData,
        taskId,
        loading: false,
        loadingMore: false,
        error: String(d?.error || '读取会话记录失败'),
      }
      store.notify('thread')
      return d
    }
    let nextMsgs = Array.isArray(d.messages) ? d.messages : []
    if (appendOlder && isSame && Array.isArray(cur.messages) && cur.messages.length > 0) {
      const seen = new Set(cur.messages.map((m) => String(m.id)))
      const older = nextMsgs.filter((m) => !seen.has(String(m.id)))
      nextMsgs = [...older, ...cur.messages]
    }
    if (d.work) {
      store.state.threadWorks[taskId] = d.work
    }
    store.state.threadData = {
      taskId,
      loading: false,
      loadingMore: false,
      rev: String(d.rev || ''),
      before: Number(d.before || 0),
      more: Boolean(d.more),
      model: String(d.model || ''),
      effort: String(d.effort || ''),
      turnStatus: String(d.turnStatus || 'unknown'),
      messages: nextMsgs,
      artifacts: Array.isArray(d.artifacts) ? d.artifacts : [],
      harness: d.harness || null,
      hint: String(d.hint || ''),
      error: '',
      work: d.work || store.state.threadWorks[taskId] || null,
    }
    store.notify('thread')
    return d
  }

  const loadThreadChanges = async (taskId, { silent = false } = {}) => {
    if (!taskId) return null
    const mySeq = ++changesReqSeq
    if (!silent) {
      store.state.threadChanges = {
        ...store.state.threadChanges,
        taskId,
        loading: true,
      }
      store.notify('thread')
    }
    const d = await fetchJson(`/__alice/threads/${encodeURIComponent(taskId)}/changes`, { cancelKey: 'thread-changes' })
    if (d?.aborted || mySeq !== changesReqSeq) return d
    store.state.threadChanges = {
      taskId,
      loading: false,
      ok: Boolean(d?.ok),
      error: String(d?.error || ''),
      branch: String(d?.branch || ''),
      unstaged: d?.unstaged || { plus: 0, minus: 0, count: 0, files: [] },
      staged: d?.staged || { plus: 0, minus: 0, count: 0, files: [] },
    }
    store.notify('thread')
    return d
  }

  const loadThreadDiff = async (taskId, file = '') => {
    if (!taskId) return null
    const mySeq = ++diffReqSeq
    store.state.threadDiff = { taskId, file, loading: true, diff: '', error: '' }
    store.notify('thread')
    const qs = file ? ('?file=' + encodeURIComponent(file)) : ''
    const d = await fetchJson(`/__alice/threads/${encodeURIComponent(taskId)}/diff${qs}`, { cancelKey: 'thread-diff' })
    if (d?.aborted || mySeq !== diffReqSeq) return d
    store.state.threadDiff = {
      taskId,
      file: d?.file || file || '(全部变更)',
      loading: false,
      diff: String(d?.diff || ''),
      error: d?.ok ? '' : String(d?.error || '无法读取 Diff'),
    }
    store.notify('thread')
    return d
  }

  const loadThreadArtifact = async (taskId, name = '') => {
    if (!taskId || !name) return null
    const mySeq = ++artifactReqSeq
    store.state.threadArtifact = { taskId, name, title: name, loading: true, content: '', checklist: null, error: '' }
    store.notify('thread')
    const d = await fetchJson(`/__alice/threads/${encodeURIComponent(taskId)}/artifact?name=${encodeURIComponent(name)}`, { cancelKey: 'thread-art' })
    if (d?.aborted || mySeq !== artifactReqSeq) return d
    store.state.threadArtifact = {
      taskId,
      name,
      title: String(d?.title || name),
      loading: false,
      content: String(d?.content || ''),
      checklist: d?.checklist || null,
      error: d?.ok ? '' : String(d?.error || '读取文档失败'),
    }
    store.notify('thread')
    return d
  }

  const fetchThreadFiles = async (taskId, q = '') => {
    if (!taskId) return { ok: true, files: [] }
    const qs = q ? ('?q=' + encodeURIComponent(q)) : ''
    const d = await fetchJson(`/__alice/threads/${encodeURIComponent(taskId)}/files${qs}`, { cancelKey: 'thread-files' })
    if (d?.aborted) return { ok: true, files: [] }
    return d?.ok ? d : { ok: false, files: [] }
  }

  const searchThreadContent = async (query = '', engine = 'all') => {
    const q = String(query || '').trim()
    const mySeq = ++threadSearchSeq
    if (q.length < 2) {
      store.state.threadSearch = { query: q, loading: false, hits: [] }
      store.notify('thread')
      return { ok: true, hits: [] }
    }
    store.state.threadSearch = { query: q, loading: true, hits: store.state.threadSearch.hits }
    store.notify('thread')
    const qs = new URLSearchParams({ q, engine: engine || 'all', limit: '24' })
    const d = await fetchJson('/__alice/threads/search?' + qs.toString(), { cancelKey: 'thread-search' })
    if (d?.aborted || mySeq !== threadSearchSeq) return d
    store.state.threadSearch = {
      query: q,
      loading: false,
      hits: Array.isArray(d?.hits) ? d.hits : [],
    }
    store.notify('thread')
    return d
  }

  const sendThreadMessage = async (taskId, payload = {}) => {
    const d = await fetchJson(`/__alice/threads/${encodeURIComponent(taskId)}/send`, { method: 'POST', body: payload })
    if (d?.work) {
      store.state.threadWorks[taskId] = d.work
      if (store.state.threadData.taskId === taskId) {
        store.state.threadData = { ...store.state.threadData, work: d.work }
      }
      store.notify('thread')
    }
    return d
  }

  const actThreadWork = async (taskId, action = '') => {
    const d = await fetchJson(`/__alice/threads/${encodeURIComponent(taskId)}/action`, { method: 'POST', body: { action } })
    if (d?.work) {
      store.state.threadWorks[taskId] = d.work
      if (store.state.threadData.taskId === taskId) {
        store.state.threadData = { ...store.state.threadData, work: d.work }
      }
      store.notify('thread')
    }
    return d
  }

  const createNewCodexThread = async (payload = {}) => {
    const d = await fetchJson('/__alice/threads/new', { method: 'POST', body: payload })
    if (d?.ok && d.tempTaskId && d.work) {
      store.state.threadWorks[d.tempTaskId] = d.work
      store.notify('thread')
    }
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
      store.setDomainRevision?.('ops', d.revision || 0)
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

  const refreshLiveAgents = async (force = false) => {
    const d = await fetchJson('/__alice/agents/live-scan' + (force ? '?force=1' : ''), { cancelKey: 'liveAgents' })
    if (d?.aborted || !d?.ok) return d
    store.state.liveAgentsSnap = d
    store.notify('liveAgents')
    return d
  }

  // v19.0 单飞 + dirty 尾追 + 单调 revision 守卫（绝不旧响应覆盖新插件状态，绝不触发 /alive 轮询！）
  let pluginsInFlight = false
  let pluginsDirty = false
  const refreshPlugins = async (force = false) => {
    if (pluginsInFlight) {
      pluginsDirty = true
      return { deferred: true }
    }
    pluginsInFlight = true
    pluginsDirty = false
    try {
      const d = await fetchJson('/__alice/plugins', { cancelKey: force ? 'plugins-force' : '' })
      if (d?.aborted || !d?.ok) return d
      const rev = Number(d.revision || 0)
      if (!force && rev < store.state.pluginsRevision) return d
      store.state.pluginsRevision = rev
      store.setDomainRevision?.('plugins', rev)
      if (d.revisions) store.syncRevisions?.(d.revisions)
      store.state.pluginsSnap = d
      store.notify('plugins')
      return d
    } finally {
      pluginsInFlight = false
      if (pluginsDirty && !disposed) {
        pluginsDirty = false
        queueMicrotask(() => refreshPlugins(false))
      }
    }
  }

  const refreshMarketCatalog = async () => {
    store.state.marketLoading = true
    store.notify('market')
    const d = await fetchJson('/__alice/marketplace/catalog', { cancelKey: 'market-catalog' })
    if (d?.aborted) return d
    store.state.marketLoading = false
    if (d?.ok) {
      store.setDomainRevision?.('market', d.revision || 0)
      store.state.marketSnap = d
    }
    store.notify('market')
    return d
  }
  const installMarketPlugin = (payload = {}) => fetchJson('/__alice/marketplace/install', { method: 'POST', body: payload })
  const enableMarketPlugin = (id) => fetchJson('/__alice/marketplace/enable', { method: 'POST', body: { id } })
  const disableMarketPlugin = (id) => fetchJson('/__alice/marketplace/disable', { method: 'POST', body: { id } })
  const rollbackMarketPlugin = (id, targetDigest = '') => fetchJson('/__alice/marketplace/rollback', { method: 'POST', body: { id, targetDigest } })
  const uninstallMarketPlugin = (id) => fetchJson('/__alice/marketplace/uninstall', { method: 'POST', body: { id } })

  const refreshLocalModels = async () => {
    store.state.localModelsLoading = true
    store.notify('localModels')
    const d = await fetchJson('/__alice/local-models', { cancelKey: 'localModels' })
    if (d?.aborted) return d
    store.state.localModelsLoading = false
    if (d?.ok) store.state.localModelsSnap = d
    store.notify('localModels')
    return d
  }

  const refreshMcpHub = async () => {
    store.state.mcpHubLoading = true
    store.notify('mcpHub')
    const d = await fetchJson('/__alice/mcp-hub', { cancelKey: 'mcpHub' })
    if (d?.aborted) return d
    store.state.mcpHubLoading = false
    if (d?.ok) store.state.mcpHubSnap = d
    store.notify('mcpHub')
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

  let mihomoReqSeq = 0
  const refreshMihomo = async (force = false) => {
    const mySeq = ++mihomoReqSeq
    store.state.mihomoLoading = true
    store.notify('mihomo')
    const d = await fetchJson('/__alice/mihomo/status' + (force ? '?force=1' : ''), { cancelKey: 'mihomo' })
    if (mySeq !== mihomoReqSeq || d?.aborted) return d
    store.state.mihomoLoading = false
    if (d?.ok) store.state.mihomoSnap = d
    store.notify('mihomo')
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
    if (tab === 'tasks') {
      const jobs = [refreshTasks()]
      if (store.state.ui.taskViewMode === 'vibe' || force) jobs.push(refreshVibeProjects())
      await Promise.all(jobs)
    } else if (tab === 'ops') {
      await refreshOps(force)
    } else if (tab === 'network') {
      await Promise.all([refreshNetwork(force), refreshMihomo(force)])
    } else if (tab === 'tokens') {
      await Promise.all([refreshStats(), refreshTokscale('', force)])
    } else if (tab === 'armory') {
      await refreshPlugins(force)
    } else if (tab === 'settings') {
      const jobs = [refreshAgents(), refreshLogs()]
      if (!store.state.mcpHubSnap || force) jobs.push(refreshMcpHub())
      if (!store.state.localModelsSnap || force) jobs.push(refreshLocalModels())
      await Promise.all(jobs)
    }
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

  let gapSyncScheduled = false
  const scheduleGapResync = () => {
    if (gapSyncScheduled || disposed) return
    gapSyncScheduled = true
    setTimeout(() => {
      gapSyncScheduled = false
      if (!disposed && store.state.ui.open) refreshActiveTab(false)
    }, 350)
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
    // 同 epoch 下若检测到序号跳空超过 1 帧，自动安排一次轻量增量快照补齐
    if (seq > 0 && store.state.sseSeq > 0 && seq > store.state.sseSeq + 1) {
      scheduleGapResync()
    }
    if (seq > 0) store.state.sseSeq = seq
    if (payload.epoch) store.state.sseEpoch = payload.epoch
    return true
  }

  const refreshUiManifest = async () => {
    const d = await fetchJson('/__alice/ui-manifest', { cancelKey: 'ui-manifest' })
    if (d?.aborted || !d || d.ok === false || !Array.isArray(d.tabs)) return d
    const cur = store.state.pluginsSnap
    if (cur && typeof cur === 'object') {
      store.state.pluginsSnap = { ...cur, manifest: d }
      store.notify('plugins')
    }
    return d
  }

  const acquireStreamTicket = async () => {
    try {
      const res = await fetch(apiBase + '/__alice/stream-ticket', {
        method: 'POST',
        headers: authHeaders(true),
        body: '{}',
      })
      if (!res.ok) return ''
      const d = await res.json().catch(() => null)
      return d?.ok && typeof d.ticket === 'string' && d.ticket ? d.ticket : ''
    } catch {
      return ''
    }
  }

  const connectSse = async () => {
    if (disposed) return
    const myGen = ++sseGen
    if (es) { try { es.close() } catch {} ; es = null }
    const ticket = await acquireStreamTicket()
    if (disposed || myGen !== sseGen) return
    const qs = ticket
      ? ('?ticket=' + encodeURIComponent(ticket))
      : (token ? ('?token=' + encodeURIComponent(token)) : '')
    const url = `${apiBase}/__alice/stream${qs}`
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
        store.state.aliveError = ''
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
        } else if (d.kind === 'mihomo') {
          if (store.state.ui.tab === 'network') refreshMihomo(true)
        } else if (d.kind === 'agents') {
          refreshAgents()
          refreshLiveAgents(true)
          if (store.state.ui.tab === 'settings') refreshMcpHub()
        } else if (d.kind === 'thread_work' && d.taskId) {
          store.state.threadWorks[d.taskId] = d.work
          if (store.state.threadData.taskId === d.taskId) {
            store.state.threadData = { ...store.state.threadData, work: d.work }
            if (d.work?.state === 'done' || d.work?.state === 'stopped') {
              loadThread(d.taskId, { silent: true })
              loadThreadChanges(d.taskId, { silent: true })
            }
          }
          store.notify('thread')
        } else if (d.kind === 'thread_created' && d.taskId) {
          refreshTasks().then(() => {
            store.setUi({ selectedTaskId: d.taskId, t3NewThreadOpen: false }, 'tasks')
            loadThread(d.taskId)
            loadThreadChanges(d.taskId)
          })
        }
      } catch {}
    })

    let chargeResetTimer = null
    es.addEventListener('sword_charge', (ev) => {
      if (disposed) return
      try {
        const d = JSON.parse(ev.data)
        if (!acceptSeq(d)) return
        store.state.swordCharge = {
          phase: String(d.phase || 'charging'),
          kind: String(d.kind || ''),
          reason: String(d.reason || ''),
          model: String(d.model || ''),
          source: String(d.source || ''),
          banner: String(d.banner || '⚡ 光之剑正在充能...'),
          at: Number(d.at || Date.now()),
        }
        store.notify('swordCharge')
        if (chargeResetTimer) clearTimeout(chargeResetTimer)
        if (d.phase === 'fired' || d.phase === 'charging') {
          const ttl = d.phase === 'fired' ? 2800 : 12000
          chargeResetTimer = setTimeout(() => {
            chargeResetTimer = null
            if (disposed) return
            store.state.swordCharge = { ...store.state.swordCharge, phase: 'idle' }
            store.notify('swordCharge')
          }, ttl)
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
          if (store.state.ui.taskViewMode === 'vibe') {
            refreshVibeProjects()
          } else if (store.state.ui.selectedTaskId) {
            loadThread(store.state.ui.selectedTaskId, { silent: true })
            loadThreadChanges(store.state.ui.selectedTaskId, { silent: true })
          }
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

    es.addEventListener('plugins_changed', (ev) => {
      if (disposed) return
      try {
        const d = JSON.parse(ev.data)
        if (!acceptSeq(d)) return
        // 若 IDE compact 模式检测到 pet GUI 插件被热停用，立即优雅卸载自身悬浮层！
        if (d.petEnabled === false && store.state.ui.layout === 'compact') {
          try { window.__THZH_ALICE__ && window.__THZH_ALICE__.dispose && window.__THZH_ALICE__.dispose() } catch {}
          return
        }
        if (d.manifest && store.state.pluginsSnap) {
          store.state.pluginsSnap = { ...store.state.pluginsSnap, manifest: d.manifest }
          store.notify('plugins')
        }
        if (store.state.ui.open || store.state.pluginsSnap) {
          refreshPlugins(false)
          if (!d.manifest) refreshUiManifest()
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

  // v20.0 轻量首屏引导：建 SSE + 拉取 alive + 当前激活 Tab；控制台模式并行首扫全机运行中 Agent（零 /alive 轮询）
  const bootstrap = async () => {
    connectSse()
    await refreshAlive()
    if (store.state.ui.layout === 'console') {
      refreshLiveAgents(false)
    }
    await refreshActiveTab(false)
  }

  return {
    bootstrap,
    fetchJson,
    refreshAlive,
    refreshTasks,
    refreshVibeProjects,
    loadThread,
    loadThreadChanges,
    loadThreadDiff,
    loadThreadArtifact,
    fetchThreadFiles,
    searchThreadContent,
    sendThreadMessage,
    actThreadWork,
    createNewCodexThread,
    refreshOps,
    refreshNetwork,
    refreshMihomo,
    refreshStats,
    refreshTokscale,
    refreshAgents,
    refreshLiveAgents,
    refreshPlugins,
    refreshMarketCatalog,
    installMarketPlugin,
    enableMarketPlugin,
    disableMarketPlugin,
    rollbackMarketPlugin,
    uninstallMarketPlugin,
    refreshUiManifest,
    formatError,
    toastError,
    refreshLocalModels,
    refreshMcpHub,
    refreshLogs,
    refreshActiveTab,
    broadcastTheme,
    // 业务动作封装（自动带 application/json 头匹配 guardAdminWrite）
    async postAction(path, body = {}) {
      return fetchJson(path, { method: 'POST', body })
    },
    dispose() {
      disposed = true
      sseGen++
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
