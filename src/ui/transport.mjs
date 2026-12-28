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
    const reqEpochGen = epochGen
    const reqEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    try {
      const method = String(opts.method || 'GET').toUpperCase()
      const domain = method === 'POST' ? inferWriteDomain(path) : ''
      const reqDomainSeq = domain ? (store.getDomainRevisionSeq?.(domain) ?? 0) : 0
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
        headers: { ...authHeaders(hasBody), ...(opts.headers || {}) },
        body: hasBody ? JSON.stringify(bodyPayload) : undefined,
        signal: ac.signal,
        ...(opts.noRedirect ? { redirect: 'error' } : {}),
      })
      if (opts.allow304 && res.status === 304) return { notModified: true, status: 304 }
      const data = await res.json().catch(() => ({ ok: false, error: 'invalid-json' }))
      const respEp = String(data?.epoch || data?.sseEpoch || '')
      const curEp = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
      const writeStale = Boolean((respEp && curEp && respEp !== curEp) || (!respEp && curEp && (reqEpoch !== curEp || reqEpochGen !== epochGen)))
      if (res.status === 409) {
        if (writeStale && method !== 'GET') return { ok: false, conflict: true, stale: true, status: 409 }
        if (!writeStale && domain && Number.isInteger(Number(data?.currentRevision))) {
          const tagEp = respEp || curEp
          store.setDomainRevision?.(domain, Number(data.currentRevision), { reset: true, expectedSeq: reqDomainSeq, ...(tagEp ? { epoch: tagEp } : {}) })
        }
        return { ok: false, conflict: true, status: 409, ...data }
      }
      if (!res.ok && data.ok === undefined) data.ok = false
      const nextDomainRev = domain === 'plugins'
        ? data?.domainRevision
        : (data?.domainRevision ?? data?.revision)
      if (!writeStale && domain && data?.ok && Number.isInteger(Number(nextDomainRev))) {
        const tagEp = respEp || curEp
        store.setDomainRevision?.(domain, Number(nextDomainRev), tagEp ? { epoch: tagEp } : null)
      }
      if (writeStale && method !== 'GET') return { ok: false, stale: true }
      return data
    } catch (e) {
      if (e?.name === 'AbortError') return { aborted: true }
      return { ok: false, error: String(e?.message || e) }
    } finally {
      if (key && inflightControllers.get(key) === ac) inflightControllers.delete(key)
    }
  }

  let epochGen = 0
  let stalePluginStreak = 0
  const syncEpoch = (nextEpoch) => {
    const next = String(nextEpoch || '')
    if (!next) return false
    const prevSse = store.state.sseEpoch || ''
    const prevMan = store.state.manifestEpoch || ''
    const firstEpochFromUntagged = !prevSse && !prevMan && !store.state.pluginsEpoch
    const changed = Boolean((prevSse && prevSse !== next) || (prevMan && prevMan !== next))
    const hasStalePlugins = Boolean(
      store.state.pluginsSnap
      && Array.isArray(store.state.pluginsSnap.plugins)
      && store.state.pluginsSnap.plugins.length > 0
      && store.state.pluginsEpoch !== next,
    )
    const hasStaleManifest = Boolean(store.state.pluginsSnap?.manifest && store.state.manifestEpoch !== next)
    if (prevSse !== next) {
      epochGen++
      store.state.sseEpoch = next
      store.state.sseSeq = 0
    }
    const resetDomains = () => {
      for (const k of Object.keys(store.state.domain || {})) {
        if (store.state.domain[k]?.epoch !== next) store.setDomainRevision?.(k, 0, { reset: true, epoch: '' })
      }
    }
    if (changed || firstEpochFromUntagged) {
      threadReqSeq++
      changesReqSeq++
      diffReqSeq++
      artifactReqSeq++
      threadSearchSeq++
      threadFilesSeq++
      threadCreatedSeq++
      threadWorkGlobalSeq++
      threadWorkPostSeq.clear()
      threadWorkCommitSeq.clear()
      store.resetThreadState?.()
    }
    if (changed || hasStalePlugins || hasStaleManifest) {
      stalePluginStreak = 0
      store.state.pluginsSnap = null
      store.state.pluginsEpoch = ''
      store.state.pluginsRevision = 0
      store.state.manifestUiRevision = 0
      store.state.manifestEtag = ''
      store.state.manifestEpoch = next
      resetDomains()
      store.notify('plugins')
    } else if (firstEpochFromUntagged) {
      resetDomains()
    }
    return changed
  }

  const isStaleEpochResp = (d, reqEpoch, reqEpochGen) => {
    const respEp = String(d?.epoch || d?.sseEpoch || '')
    const curEp = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    return Boolean(
      (respEp && curEp && respEp !== curEp)
      || (!respEp && curEp && (reqEpoch !== curEp || reqEpochGen !== epochGen))
      || (reqEpochGen !== epochGen && (!respEp || respEp !== curEp)),
    )
  }

  const isStaleDomainSnap = (domain, d, reqEpoch, reqEpochGen) => {
    if (isStaleEpochResp(d, reqEpoch, reqEpochGen)) return true
    const rev = Number(d?.revision)
    return Number.isInteger(rev) && rev < (store.getDomainRevision?.(domain) ?? 0)
  }

  let tasksReqSeq = 0
  let opsReqSeq = 0
  let marketReqSeq = 0

  const refreshAlive = async () => {
    const myEpochGen = epochGen
    const reqEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    const d = await fetchJson('/__alice/alive', { cancelKey: 'alive' })
    if (d?.aborted) return d
    store.state.aliveLoaded = true
    if (!d?.ok) {
      store.state.connected = false
      store.state.aliveError = String(d?.error || '内核未响应')
      store.notify('connection')
      return d
    }
    if (
      (d.sseEpoch && store.state.sseEpoch && d.sseEpoch !== store.state.sseEpoch && myEpochGen !== epochGen)
      || (!d.sseEpoch && store.state.sseEpoch && (reqEpoch !== store.state.sseEpoch || myEpochGen !== epochGen))
    ) {
      return { stale: true }
    }
    store.state.connected = true
    store.state.aliveError = ''
    store.state.alive = d
    const epochChanged = syncEpoch(d.sseEpoch)
    if (d.revisions) store.syncRevisions?.(d.revisions, { reset: epochChanged, epoch: d.sseEpoch || d.epoch || store.state.sseEpoch || '' })
    store.notify('alive')
    if (epochChanged) {
      refreshPlugins(true)
      refreshActiveTab(true)
    } else if (d.sseEpoch && store.state.pluginsEpoch !== d.sseEpoch) {
      refreshPlugins(true)
    }
    return d
  }

  const refreshTasks = async ({ deferAutoSelect = false } = {}) => {
    const mySeq = ++tasksReqSeq
    const myEpochGen = epochGen
    const reqEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    const u = store.state.ui
    const qs = new URLSearchParams()
    qs.set('limit', '80')
    if (u.taskShowArchived) qs.set('archived', '1')
    if (u.taskShowSubagents) qs.set('subagents', '1')
    const d = await fetchJson('/__alice/tasks?' + qs.toString(), { cancelKey: 'tasks' })
    if (d?.aborted || !Array.isArray(d?.tasks)) return d
    if (mySeq !== tasksReqSeq || isStaleDomainSnap('tasks', d, reqEpoch, myEpochGen)) return { stale: true }
    store.state.tasksSnap = d
    if (d.revision !== undefined) store.setDomainRevision?.('tasks', d.revision, { epoch: d.epoch || store.state.sseEpoch || '' })
    const prevSel = u.selectedTaskId
    if (!deferAutoSelect && !prevSel && d.tasks.length > 0) {
      store.state.ui.selectedTaskId = d.tasks[0].id
    }
    store.notify('tasks')
    const curSel = store.state.ui.selectedTaskId
    if (!deferAutoSelect && curSel && store.state.ui.taskViewMode !== 'vibe') {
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
  let threadFilesSeq = 0
  let threadCreatedSeq = 0
  let threadWorkGlobalSeq = 0
  const threadWorkPostSeq = new Map()
  const threadWorkCommitSeq = new Map()
  const bumpMap = (m, id) => { const s = (m.get(id) || 0) + 1; m.set(id, s); return s }
  const commitThreadWork = (taskId, work) => {
    threadWorkCommitSeq.set(taskId, ++threadWorkGlobalSeq)
    store.state.threadWorks[taskId] = work
    if (store.state.threadData.taskId === taskId) {
      store.state.threadData = { ...store.state.threadData, work }
    }
    store.notify('thread')
  }
  const curEpochTag = () => store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''

  const threadUrl = (id, tail) => `/__alice/threads/${encodeURIComponent(id)}/${tail}`
  const loadThread = async (taskId, { appendOlder = false, silent = false } = {}) => {
    if (!taskId) return null
    const mySeq = ++threadReqSeq
    const myEpochGen = epochGen
    const reqEpoch = curEpochTag()
    const myCommitSeq = threadWorkCommitSeq.get(taskId) || 0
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
    const d = await fetchJson(threadUrl(taskId, 'messages?') + qs.toString(), {
      cancelKey: appendOlder ? 'thread-more' : 'thread-msg',
    })
    if (d?.aborted) return d
    if (isStaleEpochResp(d, reqEpoch, myEpochGen)) return { stale: true }
    if (mySeq !== threadReqSeq) return d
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
    if (d.work && (threadWorkCommitSeq.get(taskId) || 0) === myCommitSeq) {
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
      work: store.state.threadWorks[taskId] || null,
    }
    store.notify('thread')
    return d
  }

  const loadThreadChanges = async (taskId, { silent = false } = {}) => {
    if (!taskId) return null
    const mySeq = ++changesReqSeq
    const myEpochGen = epochGen
    const reqEpoch = curEpochTag()
    if (!silent) {
      store.state.threadChanges = {
        ...store.state.threadChanges,
        taskId,
        loading: true,
      }
      store.notify('thread')
    }
    const d = await fetchJson(threadUrl(taskId, 'changes'), { cancelKey: 'thread-changes' })
    if (d?.aborted) return d
    if (isStaleEpochResp(d, reqEpoch, myEpochGen)) return { stale: true }
    if (mySeq !== changesReqSeq) return d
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
    const myEpochGen = epochGen
    const reqEpoch = curEpochTag()
    store.state.threadDiff = { taskId, file, loading: true, diff: '', error: '' }
    store.notify('thread')
    const qs = file ? ('?file=' + encodeURIComponent(file)) : ''
    const d = await fetchJson(threadUrl(taskId, `diff${qs}`), { cancelKey: 'thread-diff' })
    if (d?.aborted) return d
    if (isStaleEpochResp(d, reqEpoch, myEpochGen)) return { stale: true }
    if (mySeq !== diffReqSeq) return d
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
    const myEpochGen = epochGen
    const reqEpoch = curEpochTag()
    store.state.threadArtifact = { taskId, name, title: name, loading: true, content: '', checklist: null, error: '' }
    store.notify('thread')
    const d = await fetchJson(threadUrl(taskId, `artifact?name=${encodeURIComponent(name)}`), { cancelKey: 'thread-art' })
    if (d?.aborted) return d
    if (isStaleEpochResp(d, reqEpoch, myEpochGen)) return { stale: true }
    if (mySeq !== artifactReqSeq) return d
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
    const mySeq = ++threadFilesSeq
    const myEpochGen = epochGen
    const reqEpoch = curEpochTag()
    const qs = q ? ('?q=' + encodeURIComponent(q)) : ''
    const d = await fetchJson(threadUrl(taskId, `files${qs}`), { cancelKey: 'thread-files' })
    if (d?.aborted || isStaleEpochResp(d, reqEpoch, myEpochGen) || mySeq !== threadFilesSeq) return { ok: false, stale: true, files: [] }
    return d?.ok ? d : { ok: false, files: [] }
  }

  const searchThreadContent = async (query = '', engine = 'all') => {
    const q = String(query || '').trim()
    const mySeq = ++threadSearchSeq
    const myEpochGen = epochGen
    const reqEpoch = curEpochTag()
    if (q.length < 2) {
      store.state.threadSearch = { query: q, loading: false, hits: [] }
      store.notify('thread')
      return { ok: true, hits: [] }
    }
    store.state.threadSearch = { query: q, loading: true, hits: store.state.threadSearch.hits }
    store.notify('thread')
    const qs = new URLSearchParams({ q, engine: engine || 'all', limit: '24' })
    const d = await fetchJson('/__alice/threads/search?' + qs.toString(), { cancelKey: 'thread-search' })
    if (d?.aborted) return d
    if (isStaleEpochResp(d, reqEpoch, myEpochGen)) return { stale: true }
    if (mySeq !== threadSearchSeq) return d
    store.state.threadSearch = {
      query: q,
      loading: false,
      hits: Array.isArray(d?.hits) ? d.hits : [],
    }
    store.notify('thread')
    return d
  }

  const postThreadWork = async (taskId, tail, body) => {
    const myPostSeq = bumpMap(threadWorkPostSeq, taskId)
    const myCommitSeq = threadWorkCommitSeq.get(taskId) || 0
    const myEpochGen = epochGen
    const reqEpoch = curEpochTag()
    const d = await fetchJson(threadUrl(taskId, tail), { method: 'POST', body })
    if (!d?.ok || d.stale || isStaleEpochResp(d, reqEpoch, myEpochGen)) {
      return d?.stale ? d : (d?.ok ? { ok: false, stale: true } : d)
    }
    if (d.work && threadWorkPostSeq.get(taskId) === myPostSeq && (threadWorkCommitSeq.get(taskId) || 0) === myCommitSeq) {
      commitThreadWork(taskId, d.work)
    }
    return d
  }
  const sendThreadMessage = (taskId, payload = {}) => postThreadWork(taskId, 'send', payload)
  const actThreadWork = (taskId, action = '') => postThreadWork(taskId, 'action', { action })

  const createNewCodexThread = async (payload = {}) => {
    const myEpochGen = epochGen
    const reqEpoch = curEpochTag()
    const reqStartWorkSeq = threadWorkGlobalSeq
    const d = await fetchJson('/__alice/threads/new', { method: 'POST', body: payload })
    if (!d?.ok || d.stale || isStaleEpochResp(d, reqEpoch, myEpochGen)) {
      return d?.stale ? d : (d?.ok ? { ok: false, stale: true } : d)
    }
    if (d.tempTaskId && d.work && (threadWorkCommitSeq.get(d.tempTaskId) || 0) <= reqStartWorkSeq && !(threadWorkPostSeq.get(d.tempTaskId) > 0)) {
      commitThreadWork(d.tempTaskId, d.work)
    }
    return d
  }

  const refreshOps = async (force = false) => {
    const mySeq = ++opsReqSeq
    const myEpochGen = epochGen
    const reqEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    const u = store.state.ui
    const qs = new URLSearchParams()
    if (force) qs.set('force', '1')
    if (u.opsIncludeInternal) qs.set('internal', '1')
    const d = await fetchJson('/__alice/ops?' + qs.toString(), { cancelKey: 'ops' })
    if (d?.aborted) return d
    if (d?.ok) {
      if (mySeq !== opsReqSeq || isStaleDomainSnap('ops', d, reqEpoch, myEpochGen)) return { stale: true }
      store.state.opsSnap = {
        revision: d.revision || 0,
        services: d.services || [],
        processGroups: d.processGroups || [],
        internalHidden: Number(d.internalHidden || 0),
        ignoredPorts: d.ignoredPorts || [],
      }
      store.setDomainRevision?.('ops', d.revision || 0, { epoch: d.epoch || store.state.sseEpoch || '' })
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

  // v24.1 单飞 + 合并 dirty ('none' | 'manifest' | 'full') + 独立三修订号守卫
  let pluginsInFlight = false
  let pluginsDirty = 'none'
  const schedulePluginRefresh = (mode = 'full') => {
    if (mode === 'full' || pluginsDirty === 'none') pluginsDirty = mode
    if (pluginsInFlight) return
    queueMicrotask(() => {
      if (disposed || pluginsInFlight || pluginsDirty === 'none') return
      const next = pluginsDirty
      pluginsDirty = 'none'
      if (next === 'full') refreshPlugins(false)
      else refreshUiManifest()
    })
  }
  const refreshPlugins = async (force = false) => {
    if (pluginsInFlight) {
      pluginsDirty = 'full'
      return { deferred: true }
    }
    pluginsInFlight = true
    const myEpochGen = epochGen
    const reqEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    try {
      const d = await fetchJson('/__alice/plugins', { cancelKey: force ? 'plugins-force' : '' })
      if (d?.aborted || !d?.ok) return d
      const respEpoch = String(d.epoch || d.sseEpoch || '')
      const curEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
      if ((respEpoch && curEpoch && respEpoch !== curEpoch) || (!respEpoch && curEpoch && (reqEpoch !== curEpoch || myEpochGen !== epochGen))) {
        stalePluginStreak++
        if (stalePluginStreak <= 2) pluginsDirty = 'full'
        return { stale: true }
      }
      stalePluginStreak = 0
      const epochChanged = respEpoch && !store.state.sseEpoch ? syncEpoch(respEpoch) : false
      const domRev = Number(d.domainRevision ?? d.revisions?.plugins)
      if (Number.isInteger(domRev) && domRev >= 0) store.setDomainRevision?.('plugins', domRev)
      if (d.revisions) store.syncRevisions?.(d.revisions, { reset: epochChanged, epoch: d.sseEpoch || d.epoch || store.state.sseEpoch || '' })
      store.applyPluginSnapshot?.(d, d.manifest || null, respEpoch || curEpoch, force)
      return d
    } finally {
      pluginsInFlight = false
      if (pluginsDirty !== 'none' && !disposed) {
        const next = pluginsDirty
        pluginsDirty = 'none'
        queueMicrotask(() => (next === 'full' ? refreshPlugins(true) : refreshUiManifest()))
      }
    }
  }

  const refreshMarketCatalog = async () => {
    const mySeq = ++marketReqSeq
    const myEpochGen = epochGen
    const reqEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    store.state.marketLoading = true
    store.notify('market')
    const d = await fetchJson('/__alice/marketplace/catalog', { cancelKey: 'market-catalog' })
    if (d?.aborted) return d
    if (mySeq !== marketReqSeq) return { stale: true }
    if (d?.ok && isStaleDomainSnap('market', d, reqEpoch, myEpochGen)) {
      store.state.marketLoading = false
      store.notify('market')
      return { stale: true }
    }
    store.state.marketLoading = false
    if (d?.ok) {
      store.setDomainRevision?.('market', d.revision || 0, { epoch: d.epoch || store.state.sseEpoch || '' })
      store.state.marketSnap = d
    }
    store.notify('market')
    return d
  }
  const mpPost = (ep, body) => fetchJson('/__alice/marketplace/' + ep, { method: 'POST', body })
  const installMarketPlugin = (payload = {}) => mpPost('install', payload)
  const enableMarketPlugin = (id) => mpPost('enable', { id })
  const disableMarketPlugin = (id) => mpPost('disable', { id })
  const rollbackMarketPlugin = (id, targetDigest = '') => mpPost('rollback', { id, targetDigest })
  const uninstallMarketPlugin = (id) => mpPost('uninstall', { id })

  const loadSimpleSnap = async (ep, loadKey, snapKey, slice) => {
    store.state[loadKey] = true
    store.notify(slice)
    const d = await fetchJson(ep, { cancelKey: slice })
    if (d?.aborted) return d
    store.state[loadKey] = false
    if (d?.ok) store.state[snapKey] = d
    store.notify(slice)
    return d
  }
  const refreshLocalModels = () => loadSimpleSnap('/__alice/local-models', 'localModelsLoading', 'localModelsSnap', 'localModels')
  const refreshMcpHub = () => loadSimpleSnap('/__alice/mcp-hub', 'mcpHubLoading', 'mcpHubSnap', 'mcpHub')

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
    if (payload.epoch && payload.epoch !== store.state.sseEpoch) {
      const changed = syncEpoch(payload.epoch)
      if (changed) store.state.sseSeq = Number(payload.seq || 0)
      else if (Number(payload.seq || 0) > 0) store.state.sseSeq = Number(payload.seq || 0)
      if (changed || store.state.pluginsEpoch !== payload.epoch) {
        schedulePluginRefresh('full')
      }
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
    const myEpochGen = epochGen
    const reqEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    const hdrs = store.state.manifestEtag ? { 'if-none-match': store.state.manifestEtag } : {}
    const d = await fetchJson('/__alice/plugins/ui-manifest', { cancelKey: 'ui-manifest', headers: hdrs, allow304: true })
    if (d?.aborted || d?.notModified || !d || d.ok === false || !Array.isArray(d.tabs)) return d
    const respEpoch = String(d.epoch || d.sseEpoch || '')
    const curEpoch = store.state.sseEpoch || store.state.manifestEpoch || store.state.pluginsEpoch || ''
    if ((respEpoch && curEpoch && respEpoch !== curEpoch) || (!respEpoch && curEpoch && (reqEpoch !== curEpoch || myEpochGen !== epochGen))) {
      stalePluginStreak++
      if (stalePluginStreak <= 2) schedulePluginRefresh('full')
      return { stale: true }
    }
    stalePluginStreak = 0
    if (respEpoch && !store.state.sseEpoch) syncEpoch(respEpoch)
    store.applyPluginSnapshot?.(null, d, respEpoch || curEpoch)
    if (curEpoch && store.state.pluginsEpoch && store.state.pluginsEpoch !== curEpoch) {
      schedulePluginRefresh('full')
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
        const epochChanged = syncEpoch(d.epoch)
        const stalePlugins = Boolean(d.epoch && store.state.pluginsEpoch !== d.epoch)
        store.state.sseSeq = Number(d.seq || 0)
        store.state.connected = true
        store.state.aliveError = ''
        store.state.sseHealthy = true
        reconnectDelay = 1000
        stopFallbackPolling()
        store.notify('connection')
        if (epochChanged) {
          refreshAlive()
          refreshPlugins(true)
          refreshActiveTab(true)
        } else if (stalePlugins) {
          refreshPlugins(true)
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
          commitThreadWork(d.taskId, d.work)
          if (store.state.threadData.taskId === d.taskId && (d.work?.state === 'done' || d.work?.state === 'stopped')) {
            loadThread(d.taskId, { silent: true })
            loadThreadChanges(d.taskId, { silent: true })
          }
        } else if (d.kind === 'thread_created' && d.taskId) {
          const myEpochGen = epochGen
          const myCreatedSeq = ++threadCreatedSeq
          const prevSel = store.state.ui.selectedTaskId
          refreshTasks({ deferAutoSelect: !prevSel }).then((res) => {
            if (
              disposed
              || myEpochGen !== epochGen
              || myCreatedSeq !== threadCreatedSeq
              || !res || res.aborted || res.stale
              || !Array.isArray(res.tasks)
            ) return
            if (res.tasks.some((t) => t?.id === d.taskId)) {
              if (store.state.ui.selectedTaskId !== prevSel && store.state.ui.selectedTaskId !== d.taskId) return
              store.setUi({ selectedTaskId: d.taskId, t3NewThreadOpen: false }, 'tasks')
              loadThread(d.taskId)
              loadThreadChanges(d.taskId)
            } else if (!store.state.ui.selectedTaskId && res.tasks.length > 0 && store.state.ui.selectedTaskId === prevSel) {
              const fb = res.tasks[0].id
              store.setUi({ selectedTaskId: fb }, 'tasks')
              if (store.state.ui.taskViewMode !== 'vibe' && store.state.threadData.taskId !== fb) {
                loadThread(fb)
                loadThreadChanges(fb)
              }
            }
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
        if (d.manifest && Array.isArray(d.manifest.tabs)) {
          store.applyPluginSnapshot?.(null, d.manifest, store.state.sseEpoch)
        }
        if (store.state.ui.open || store.state.pluginsSnap) {
          if (d.kind === 'ui') {
            if (!d.manifest) schedulePluginRefresh('manifest')
          } else if (d.kind === 'market') {
            schedulePluginRefresh('full')
            if (store.state.marketSnap) refreshMarketCatalog()
          } else {
            schedulePluginRefresh('full')
          }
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
      if (store.state.ui.tab !== 'armory') refreshPlugins(false)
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
