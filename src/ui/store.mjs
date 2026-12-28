/* THZH：上吧爱丽丝！v15.2 — 规范化单一响应式 Store（严格区分加载/真空/失败/旧快照） */

const THEME_KEY = 'thzh_alice_theme_mode'

export function resolveThemeMode(mode) {
  if (mode === 'light' || mode === 'dark') return mode
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) return 'light'
  } catch {}
  return 'dark'
}

export function createAliceStore({ layout = 'compact', initialTab = 'tasks' } = {}) {
  let savedTheme = 'dark'
  try { savedTheme = localStorage.getItem(THEME_KEY) || 'dark' } catch {}

  const makeThreadSlices = () => ({
    threadData: {
      taskId: '',
      loading: false,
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
      work: null,
    },
    threadChanges: {
      taskId: '',
      loading: false,
      ok: false,
      error: '',
      branch: '',
      unstaged: { plus: 0, minus: 0, count: 0, files: [] },
      staged: { plus: 0, minus: 0, count: 0, files: [] },
    },
    threadDiff: {
      taskId: '',
      file: '',
      loading: false,
      diff: '',
      error: '',
    },
    threadArtifact: {
      taskId: '',
      name: '',
      title: '',
      loading: false,
      content: '',
      checklist: null,
      error: '',
    },
    threadWorks: {},
    threadSearch: {
      query: '',
      loading: false,
      hits: [],
    },
  })
  const state = {
    connected: false,
    aliveLoaded: false,
    aliveError: '',
    sseHealthy: false,
    sseEpoch: '',
    sseSeq: 0,
    alive: null,
    stats: null,
    tokscale: null,
    tokscaleLoading: false,
    networkSnap: null,
    networkLoading: false,
    mihomoSnap: null,
    mihomoLoading: false,
    mihomoPinging: false,
    localModelsSnap: null,
    localModelsLoading: false,
    mcpHubSnap: null,
    mcpHubLoading: false,
    vibeProjects: [],
    tasksSnap: { revision: 0, tasks: [], workspaces: [], collisions: [], decisions: [], summary: { running: 0, asking: 0, done: 0, total: 0, engines: { antigravity: 0, codex: 0, minimax: 0, dsh: 0 } } },
    ...makeThreadSlices(),
    opsSnap: { revision: 0, services: [], processGroups: [], internalHidden: 0, ignoredPorts: [] },
    agentsSnap: { ok: false, observedAt: 0, agents: [], failoverSlot: null, tailscaleHost: '', remoteTailscale: false, port: 50100, compatPort: 18899 },
    liveAgentsSnap: { ok: false, scannedAt: 0, agents: [], summary: { total: 0, installed: 0, running: 0, wired: 0, needsAction: 0 } },
    swordCharge: { phase: 'idle', kind: '', reason: '', model: '', source: '', banner: '⚡ 核心引擎就绪...', at: 0 },
    domain: {
      tasks: { revision: 0, queryKey: '', epoch: '' },
      ops: { revision: 0 },
      plugins: { revision: 0 },
      market: { revision: 0 },
      config: { revision: 0 },
    },
    drafts: new Map(),
    pluginsSnap: null,
    marketSnap: null,
    marketLoading: false,
    pluginsRevision: 0,
    manifestUiRevision: 0,
    manifestEtag: '',
    manifestEpoch: '',
    pluginsEpoch: '',
    pendingHashTab: '',
    logs: [],
    ui: {
      layout,
      open: layout === 'console',
      tab: initialTab,
      themeMode: savedTheme,
      resolvedTheme: resolveThemeMode(savedTheme),
      selectedTaskId: '',
      selectedPid: 0,
      lockedRequestId: '', // 严格按稳定 requestId 锁定遥测条目，绝不按数组下标漂移！
      tokscaleRange: 'today',
      taskSearch: '',
      taskSearchMode: 'title', // 'title' | 'content'
      taskAgentFilter: 'all',
      taskViewMode: 'stream', // 'stream' | 'vibe'
      taskShowArchived: false,
      taskShowSubagents: false,
      taskGroupByProject: true,
      t3DrawerOpen: false,
      t3DrawerTab: 'diff', // 'diff' | 'board' | 'manage'
      t3NewThreadOpen: false,
      composerModel: '',
      composerEffort: '',
      composerApproval: 'ask',
      composerSpeed: 'default',
      opsSearch: '',
      opsIncludeInternal: false,
      opsShowIgnored: false,
      confirmKillPid: 0,
      paletteOpen: false,
      paletteQuery: '',
      paletteActiveIdx: 0,
      codexDiff: null,
      l5Preview: null,
      mcpPreview: null,
      handoffResult: null,
      pairResult: null,
      toast: '',
      toastSeq: 0,
      toastDuration: 3400,
      toastTimer: 0,
    },
  }

  const BUILTIN_TABS = ['tasks', 'ops', 'network', 'tokens', 'armory', 'settings']
  const listeners = new Set()
  const notify = (slice = 'all') => {
    for (const entry of listeners) {
      if (entry.slices && slice !== 'all' && !entry.slices.has(slice)) continue
      try { entry.fn(state, slice) } catch {}
    }
  }

  const isAllowedTab = (tab) => {
    if (!tab || typeof tab !== 'string') return false
    if (BUILTIN_TABS.includes(tab)) return true
    const extraTabs = state.pluginsSnap?.manifest?.tabs
    if (Array.isArray(extraTabs)) {
      return extraTabs.some((t) => t && t.id === tab)
    }
    return false
  }

  const setUi = (patch, slice = 'ui') => {
    Object.assign(state.ui, patch)
    notify(slice)
  }

  const setThemeMode = (mode) => {
    const valid = ['light', 'dark', 'auto'].includes(mode) ? mode : 'dark'
    try { localStorage.setItem(THEME_KEY, valid) } catch {}
    state.ui.themeMode = valid
    state.ui.resolvedTheme = resolveThemeMode(valid)
    notify('theme')
  }

  const showToast = (msg, durationMs = 3400) => {
    if (state.ui.toastTimer) clearTimeout(state.ui.toastTimer)
    state.ui.toast = String(msg || '')
    state.ui.toastSeq = (state.ui.toastSeq || 0) + 1
    state.ui.toastDuration = durationMs
    state.ui.toastTimer = setTimeout(() => {
      state.ui.toast = ''
      state.ui.toastTimer = 0
      notify('toast')
    }, durationMs)
    notify('toast')
  }

  let mediaQuery = null
  const onMediaChange = () => {
    if (state.ui.themeMode === 'auto') {
      const next = resolveThemeMode('auto')
      if (next !== state.ui.resolvedTheme) {
        state.ui.resolvedTheme = next
        notify('theme')
      }
    }
  }
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      mediaQuery = window.matchMedia('(prefers-color-scheme: light)')
      if (typeof mediaQuery.addEventListener === 'function') mediaQuery.addEventListener('change', onMediaChange)
    }
  } catch {}

  const setDomainRevision = (name, rev, meta = null) => {
    const slot = state.domain?.[name]
    if (!slot) return 0
    if (meta?.epoch && state.sseEpoch && meta.epoch !== state.sseEpoch && !meta?.reset) return slot.revision
    if (meta?.expectedSeq !== undefined && Number(slot.seq || 0) !== meta.expectedSeq) return slot.revision
    const next = Number(rev)
    const hasMeta = Boolean(meta && typeof meta === 'object')
    let accepted = false
    if (Number.isInteger(next) && next >= 0) {
      const sameTaggedEpoch = Boolean(meta?.epoch && slot.epoch && meta.epoch === slot.epoch)
      const diffTaggedEpoch = Boolean(meta?.epoch && slot.epoch && meta.epoch !== slot.epoch)
      const canDown = Boolean(meta?.reset) && (!sameTaggedEpoch || meta?.expectedSeq !== undefined) && (meta?.expectedSeq === undefined || Number(slot.seq || 0) === meta.expectedSeq)
      if (canDown || (diffTaggedEpoch ? next > slot.revision : next >= slot.revision)) {
        if (next !== slot.revision || canDown) slot.seq = Number(slot.seq || 0) + 1
        slot.revision = next
        accepted = true
      }
    }
    if (accepted && hasMeta) {
      const copy = { ...meta }
      delete copy.reset
      delete copy.revision
      delete copy.expectedSeq
      delete copy.seq
      Object.assign(slot, copy)
    }
    return slot.revision
  }

  return {
    state,
    subscribe(fn, slices = null) {
      const sliceSet = Array.isArray(slices) && slices.length > 0
        ? new Set(slices)
        : (typeof slices === 'string' && slices && slices !== 'all' ? new Set([slices]) : null)
      const entry = { fn, slices: sliceSet }
      listeners.add(entry)
      return () => listeners.delete(entry)
    },
    notify,
    setUi,
    setThemeMode,
    showToast,
    getDomainRevision(name) {
      return Number(state.domain?.[name]?.revision || 0)
    },
    getDomainRevisionSeq(name) {
      return Number(state.domain?.[name]?.seq || 0)
    },
    setDomainRevision,
    resetThreadState() {
      Object.assign(state, makeThreadSlices())
      notify('thread')
    },
    applyPluginSnapshot(snapshot = null, manifest = null, epoch = '', force = false) {
      const hasSnap = Boolean(snapshot && typeof snapshot === 'object')
      const nextMan = manifest && Array.isArray(manifest.tabs)
        ? manifest
        : (snapshot?.manifest && Array.isArray(snapshot.manifest.tabs) ? snapshot.manifest : null)
      if (!hasSnap && !nextMan) return false
      const curEpoch = String(epoch || '')
      const prevPluginsEpoch = state.pluginsEpoch || ''
      const prevManifestEpoch = state.manifestEpoch || ''
      const activeEpoch = state.sseEpoch || state.manifestEpoch || state.pluginsEpoch
      if (activeEpoch && curEpoch !== activeEpoch && !force) {
        return false
      }
      const effEpoch = curEpoch || activeEpoch || ''
      const epochSwitched = Boolean(curEpoch && curEpoch !== prevManifestEpoch)
      let nextPluginsRev = epochSwitched ? 0 : state.pluginsRevision
      let nextPluginsEpoch = prevPluginsEpoch
      let nextManRev = epochSwitched ? 0 : state.manifestUiRevision
      let nextManEtag = epochSwitched ? '' : state.manifestEtag
      let nextManEpoch = prevManifestEpoch || effEpoch
      let changed = false
      const prevSnap = (state.pluginsSnap && typeof state.pluginsSnap === 'object' && (!effEpoch || prevPluginsEpoch === effEpoch))
        ? state.pluginsSnap
        : null
      const prevManifest = (state.pluginsSnap?.manifest && (!effEpoch || prevManifestEpoch === effEpoch))
        ? state.pluginsSnap.manifest
        : null
      let nextSnap = prevSnap
      if (hasSnap) {
        const sRev = Number(snapshot.revision || 0)
        if (!prevSnap || sRev >= nextPluginsRev) {
          nextPluginsRev = sRev
          if (effEpoch) nextPluginsEpoch = effEpoch
          nextSnap = { ...snapshot, manifest: prevManifest }
          changed = true
        }
      }
      if (nextMan) {
        const uRev = Number(nextMan.uiRevision || 0)
        if (!prevManifest || uRev >= nextManRev) {
          nextManRev = uRev
          if (typeof nextMan.etag === 'string' && nextMan.etag) nextManEtag = nextMan.etag
          if (effEpoch) nextManEpoch = effEpoch
          nextSnap = { ...(nextSnap || { plugins: [] }), manifest: nextMan }
          changed = true
        }
      }
      if (!changed) return false
      state.pluginsRevision = nextPluginsRev
      state.pluginsEpoch = nextPluginsEpoch
      state.manifestUiRevision = nextManRev
      state.manifestEtag = nextManEtag
      state.manifestEpoch = nextManEpoch
      state.pluginsSnap = nextSnap
      let tabChanged = false
      if (state.pendingHashTab && isAllowedTab(state.pendingHashTab)) {
        state.ui.tab = state.pendingHashTab
        state.pendingHashTab = ''
        tabChanged = true
      } else if (!BUILTIN_TABS.includes(state.ui.tab) && !isAllowedTab(state.ui.tab)) {
        state.ui.tab = 'armory'
        if (state.ui.layout === 'console') { try { history.replaceState(null, '', '#armory') } catch {} }
        tabChanged = true
      }
      notify('plugins')
      if (tabChanged) notify('tab')
      return true
    },
    syncRevisions(revsObj, { reset = false, epoch = '' } = {}) {
      if (!revsObj || typeof revsObj !== 'object') return
      const meta = (reset || epoch) ? { ...(reset ? { reset: true } : {}), ...(epoch ? { epoch } : {}) } : null
      for (const [k, v] of Object.entries(revsObj)) {
        if (state.domain[k]) setDomainRevision(k, v, meta)
      }
    },
    setDraft(key, text) {
      if (!key) return
      const s = String(text ?? '')
      if (s) state.drafts.set(String(key), s)
      else state.drafts.delete(String(key))
    },
    getDraft(key) {
      return state.drafts.get(String(key || '')) || ''
    },
    clearDraft(key) {
      state.drafts.delete(String(key || ''))
    },
    setTab(tab) {
      if (!isAllowedTab(tab)) return
      if (state.ui.tab !== tab) {
        state.ui.tab = tab
        if (state.ui.layout === 'console') {
          try { history.replaceState(null, '', '#' + tab) } catch {}
        }
        notify('tab')
      }
    },
    setOpen(open) {
      if (state.ui.layout === 'console') {
        state.ui.open = true
        return
      }
      const next = Boolean(open)
      if (state.ui.open !== next) {
        state.ui.open = next
        notify('open')
      }
    },
    dispose() {
      if (state.ui.toastTimer) { clearTimeout(state.ui.toastTimer); state.ui.toastTimer = 0 }
      try {
        if (mediaQuery && typeof mediaQuery.removeEventListener === 'function') {
          mediaQuery.removeEventListener('change', onMediaChange)
        }
      } catch {}
      listeners.clear()
    },
  }
}
