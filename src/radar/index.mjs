/**
 * THZH：上吧爱丽丝！v14 — 四引擎增量任务雷达、Attention Inbox、Collision Guard 与 Handoff Capsule
 *
 * 核心性能与架构突破：
 *  1. 统一聚合 4 大真实本机 Agent（Antigravity + Codex Astra 6.2 + MiniMax Code M4 + DeepSeek Harness）。
 *  2. 彻底消灭 HTTP 热路径中的同步 execFileSync('git') 阻塞（改由异步有界 Git 队列刷新内存快照）。
 *  3. 内置 Collision Guard：实时检测 2+ 个活跃（running/asking）会话落在同一工作区+分支的并发写入碰撞风险。
 *  4. 内置 Attention Inbox（结构化待决队列 decisionId）与 Handoff Capsule（跨 Agent 交接包）。
 *  5. 增量 revision 版本号 + 分页过滤（agent / state / offset / limit），热路径实测 <15ms。
 */
import { existsSync, watch } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, safeLoadJson } from '../state-store.mjs'
import { normalizeWorkspacePath } from './cursor.mjs'
import { clearGitQueueCache, getGitInfoNonBlocking, setGitQueueListener } from './git-queue.mjs'
import { clearAntigravityCache, DEFAULT_BRAIN_DIR, DEFAULT_CONV_DIR, detectSessionState, scanAntigravitySessions } from './adapters/antigravity.mjs'
import { clearCodexCache, DEFAULT_CODEX_SESSIONS_DIR, scanCodexSessions } from './adapters/codex.mjs'
import { clearMiniMaxCache, DEFAULT_MINIMAX_SESSIONS_DIR, scanMiniMaxSessions } from './adapters/minimax.mjs'
import { clearDshCache, DEFAULT_DSH_SESSIONS_DIR, scanDshSessions } from './adapters/dsh.mjs'

export { normalizeWorkspacePath, detectSessionState }

const DEFAULT_FOCUS_WINDOW_MS = 24 * 3600 * 1000
const LIVENESS_LEASE_MS = 120 * 1000
const MAX_THREAD_SOURCES = 2000
let globalRevision = 1
// 服务端私有会话源映射（绝不暴露给公开 /__alice/tasks JSON，严守 Gate 5 隐私契约，LRU 上限 2000 防泄漏）
const threadSources = new Map()
// 120s 单调进度租约表：仅在真实进度签名推进时续租，严禁靠扫描心跳假续命
const livenessLeases = new Map()

function buildProgressSig(r) {
  return `${Number(r.mtime || 0)}:${Number(r.turns || 0)}:${String(r.lastTool || '')}:${String(r.stateNote || '')}:${String(r.attentionQuestion || '')}`
}

function setThreadSource(id, rec) {
  const key = String(id || '')
  if (!key) return
  if (threadSources.has(key)) threadSources.delete(key)
  threadSources.set(key, rec)
  while (threadSources.size > MAX_THREAD_SOURCES) {
    const oldest = threadSources.keys().next().value
    if (oldest === undefined) break
    threadSources.delete(oldest)
  }
}

export function resolveThreadSource(id) {
  const key = String(id || '')
  const rec = threadSources.get(key)
  if (!rec) return null
  threadSources.delete(key)
  threadSources.set(key, rec)
  return rec
}

export function listThreadSources() {
  return [...threadSources.values()].sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
}

export function clearTaskCache() {
  clearAntigravityCache()
  clearCodexCache()
  clearMiniMaxCache()
  clearDshCache()
  clearGitQueueCache()
  threadSources.clear()
  livenessLeases.clear()
}

export function loadPins(stateDir) {
  return safeLoadJson(join(stateDir, 'alice-pins.json'), () => ({ pins: {}, aliases: {} }))
}

export function savePins(stateDir, data) {
  atomicWriteJson(join(stateDir, 'alice-pins.json'), data)
}

/**
 * Collision Guard：检测同一工作区（及同分支）下是否同时存在 2+ 个活跃会话（running / asking）
 */
export function detectWorkspaceCollisions(tasks) {
  const active = (tasks || []).filter((t) => !t.isSubagent && (t.state === 'running' || t.state === 'asking') && t.workspacePath)
  const buckets = new Map()
  for (const t of active) {
    const key = `${t.workspaceKey}::${(t.branch || 'default').toLowerCase()}`
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(t)
  }
  const collisions = []
  for (const [key, list] of buckets) {
    if (list.length < 2) continue
    const agents = [...new Set(list.map((x) => x.agentLabel))]
    const sample = list[0]
    collisions.push({
      id: 'col_' + key.replace(/[^a-z0-9]/gi, '_').slice(0, 48),
      kind: agents.length > 1 ? 'cross-agent-worktree' : 'same-agent-parallel',
      severity: agents.length > 1 ? 'high' : 'medium',
      workspace: sample.workspace,
      workspacePath: sample.workspacePath,
      branch: sample.branch || '',
      agents,
      sessionIds: list.map((x) => x.id),
      summary: `${list.length} 个活跃会话（${agents.join(' + ')}）正同时操作 ${sample.workspace}${sample.branch ? ` @ ${sample.branch}` : ''}`,
    })
  }
  return collisions
}

/**
 * 构建跨 Agent 交接包（Handoff Capsule）：用于把当前任务的工作区、分支、未提交文件与近期工具轨迹一键交给另一引擎续写
 */
export function buildHandoffCapsule(task, targetAgent = 'codex') {
  if (!task) return { ok: false, error: 'task-not-found' }
  const files = Array.isArray(task.changedFiles) ? task.changedFiles : []
  const tools = Array.isArray(task.recentTools) ? task.recentTools : []
  const lines = [
    `# THZH-Alice 跨引擎交接包 (${task.agentLabel} -> ${targetAgent})`,
    `- **任务标题**: ${task.title}`,
    `- **工作区**: ${task.workspace}${task.workspacePath ? ` (\`${task.workspacePath}\`)` : ''}`,
    `- **Git 分支 / 脏文件数**: ${task.branch || '未知'} (${Number(task.gitDirty || 0)} 处未提交变更)`,
    `- **来源会话 ID**: \`${task.id}\``,
    `- **当前状态**: ${task.state}${task.stateNote ? ` — ${task.stateNote}` : ''}`,
  ]
  if (task.attentionQuestion) {
    lines.push(`- **待决问题**: ${task.attentionQuestion}`)
  }
  if (tools.length) {
    lines.push(`- **近期工具轨迹**: ${tools.join(' → ')}`)
  }
  if (files.length) {
    lines.push('', '## 当前工作区未提交文件')
    for (const f of files) lines.push(`- [${f.status}] \`${f.path}\``)
  }
  lines.push('', '请基于以上上下文直接接续推进，勿重复已完成步骤。')
  return {
    ok: true,
    targetAgent,
    taskId: task.id,
    workspacePath: task.workspacePath || '',
    branch: task.branch || '',
    markdown: lines.join('\n'),
  }
}

export function scanTasks(stateDir, limit = 40, opts = {}) {
  const t0 = Date.now()
  const brainDir = opts.brainDir || DEFAULT_BRAIN_DIR
  const convDir = opts.convDir || DEFAULT_CONV_DIR
  // 测试传入自定义 brainDir 时默认不混入宿主机其他真实会话目录，保持测试严格隔离！
  const isCustomIsolation = Boolean(opts.brainDir)
  const codexDir = opts.codexSessionsDir !== undefined
    ? opts.codexSessionsDir
    : (isCustomIsolation ? '' : DEFAULT_CODEX_SESSIONS_DIR)
  const minimaxDir = opts.minimaxSessionsDir !== undefined
    ? opts.minimaxSessionsDir
    : (isCustomIsolation ? '' : DEFAULT_MINIMAX_SESSIONS_DIR)
  const dshDir = opts.dshSessionsDir !== undefined
    ? opts.dshSessionsDir
    : (isCustomIsolation ? '' : DEFAULT_DSH_SESSIONS_DIR)

  const includeSubagents = Boolean(opts.includeSubagents)
  const includeArchived = Boolean(opts.includeArchived)
  const agentFilter = String(opts.agent || '').trim().toLowerCase()
  const stateFilter = String(opts.state || '').trim().toLowerCase()
  const offset = Math.max(0, Number(opts.offset || 0))
  const nowMs = opts.nowMs ?? Date.now()
  const { pins, aliases } = loadPins(stateDir)

  const ag = scanAntigravitySessions({ brainDir, convDir, nowMs, pins, aliases, includeSubagents })
  const rows = [...ag.rows]

  if (codexDir) rows.push(...scanCodexSessions({ codexSessionsDir: codexDir, nowMs, pins, aliases }))
  if (minimaxDir) rows.push(...scanMiniMaxSessions({ minimaxSessionsDir: minimaxDir, nowMs, pins, aliases }))
  if (dshDir) rows.push(...scanDshSessions({ dshSessionsDir: dshDir, nowMs, pins, aliases }))

  // Stage 1 — 去重：按 canonical {engine, rawId, workspaceKey} 去重，保留最新 mtime / 更高进度
  const dedupedMap = new Map()
  for (const r of rows) {
    const rawId = r._source?.rawId || r.id
    const engine = r.engine || r.agent || 'antigravity'
    const wsKey = (r.workspaceKey || r.workspacePath || r.workspace || '').toLowerCase()
    const dedupKey = `${engine}::${rawId}::${wsKey}`
    const prev = dedupedMap.get(dedupKey)
    if (!prev || (r.mtime || 0) > (prev.mtime || 0) || ((r.mtime || 0) === (prev.mtime || 0) && (r.turns || 0) > (prev.turns || 0))) {
      dedupedMap.set(dedupKey, r)
    }
  }
  const uniqueRows = [...dedupedMap.values()]

  // 记录服务端私有 logPath / brainDir 索引，并从公开行对象彻底剥离 _source 字段
  for (const r of uniqueRows) {
    const src = r._source
    if (src) {
      setThreadSource(r.id, {
        id: r.id,
        engine: r.engine || r.agent || 'antigravity',
        title: r.title || r.id,
        workspace: r.workspace || '',
        workspacePath: r.workspacePath || '',
        model: r.model || '',
        mtime: r.mtime || 0,
        logPath: src.logPath || '',
        brainDir: src.brainDir || '',
        rawId: src.rawId || r.id,
      })
      delete r._source
    }
  }

  // Stage 2 — 120s 单调进度租约判活（仅真实进度变更且 mtime 新鲜才续租；停滞 >=120s 降级 done）
  for (const r of uniqueRows) {
    if (r.state !== 'running') continue
    const sig = buildProgressSig(r)
    const ageMs = nowMs - Number(r.mtime || 0)
    const prevLease = livenessLeases.get(r.id)
    if (ageMs >= LIVENESS_LEASE_MS) {
      // No monotonic progress within 120s window — NEVER fake-renew via scan ticks!
      r.state = 'done'
      r.livenessDemoted = true
      r.isRecentDone = (nowMs - Number(r.mtime || 0)) < 4 * 3600 * 1000
      if (prevLease) livenessLeases.delete(r.id)
    } else if (!prevLease || prevLease.progressSig !== sig) {
      livenessLeases.set(r.id, {
        progressSig: sig,
        leasedUntilMs: Number(r.mtime || nowMs) + LIVENESS_LEASE_MS,
        generation: (prevLease?.generation || 0) + 1,
      })
      r.leaseGeneration = (prevLease?.generation || 0) + 1
    } else if (nowMs >= prevLease.leasedUntilMs) {
      r.state = 'done'
      r.livenessDemoted = true
      livenessLeases.delete(r.id)
    } else {
      r.leaseGeneration = prevLease.generation
    }
  }

  // Stage 3 — 互斥归档（asking 满 24h 转入历史收件箱 staleAsking，保证 focused 与 archived 零重叠）
  const focusCutoff = nowMs - DEFAULT_FOCUS_WINDOW_MS
  let archivedCount = 0
  const focusedRows = []
  const archivedRows = []
  for (const r of uniqueRows) {
    const isStaleAsking = r.state === 'asking' && (nowMs - Number(r.mtime || 0)) >= DEFAULT_FOCUS_WINDOW_MS
    r.staleAsking = isStaleAsking
    const askingFresh = r.state === 'asking' && !isStaleAsking
    const isFresh = Boolean(r.pinned || r.state === 'running' || askingFresh || (r.mtime >= focusCutoff && !isStaleAsking))
    r.archived = !isFresh
    if (isFresh) focusedRows.push(r)
    else {
      archivedRows.push(r)
      archivedCount++
    }
  }

  // Stage 4 — 全量聚合（先于任何分页切片！）
  let fullPool = includeArchived ? uniqueRows : focusedRows
  const summary = {
    running: 0,
    asking: 0,
    done: 0,
    total: fullPool.length,
    focused: focusedRows.length,
    archived: archivedCount,
    subagents: ag.activeSubagentCount,
    subagentsRunning: ag.subagentRunning,
    engines: { antigravity: 0, codex: 0, minimax: 0, dsh: 0 },
  }
  const facets = {
    byEngine: { antigravity: 0, codex: 0, minimax: 0, dsh: 0 },
    byState: { running: 0, asking: 0, done: 0 },
    activeCount: 0,
    askingCount: 0,
    validDecisionCount: 0,
    staleAskingCount: 0,
  }
  for (const t of uniqueRows) {
    if (t.staleAsking) facets.staleAskingCount++
  }
  for (const t of fullPool) {
    if (t.state === 'running') { summary.running++; facets.byState.running++; facets.activeCount++ }
    else if (t.state === 'asking' && !t.staleAsking) { summary.asking++; facets.byState.asking++; facets.askingCount++; facets.validDecisionCount++ }
    else {
      facets.byState.done++
      if (t.isRecentDone) summary.done++
    }
    if (summary.engines[t.agent] !== undefined) {
      summary.engines[t.agent]++
      facets.byEngine[t.agent]++
    } else {
      summary.engines.antigravity++
      facets.byEngine.antigravity++
    }
  }

  // 过滤器应用（先算完过滤后的全量池再聚合工作区/项目/碰撞/待决，绝不受 limit 截断影响）
  let finalPool = fullPool
  if (agentFilter && agentFilter !== 'all') {
    finalPool = finalPool.filter((t) => t.agent === agentFilter)
  }
  if (stateFilter && stateFilter !== 'all') {
    finalPool = finalPool.filter((t) => t.state === stateFilter)
  }

  const rank = (t) => (t.pinned ? 0 : (t.state === 'asking' && !t.staleAsking) ? 1 : t.state === 'running' ? 2 : 3)
  finalPool.sort((a, b) => {
    const r = rank(a) - rank(b)
    if (r !== 0) return r
    return b.mtime - a.mtime
  })

  // 全量工作区聚合（零阻塞 Git 信息缓存）
  const wsMap = new Map()
  for (const t of finalPool) {
    if (!wsMap.has(t.workspaceKey)) {
      const gitInfo = t.workspacePath ? getGitInfoNonBlocking(t.workspacePath, nowMs, !isCustomIsolation) : { branch: '', dirty: 0, changedFiles: [] }
      wsMap.set(t.workspaceKey, {
        key: t.workspaceKey,
        name: t.workspace,
        path: t.workspacePath,
        color: t.color,
        branch: gitInfo.branch || t.branch || '',
        gitDirty: gitInfo.dirty || 0,
        changedFiles: gitInfo.changedFiles || [],
        count: 0,
        runningCount: 0,
        askingCount: 0,
      })
    }
    const g = wsMap.get(t.workspaceKey)
    if (!g.path && t.workspacePath) g.path = t.workspacePath
    if (!t.branch && g.branch) t.branch = g.branch
    t.gitDirty = g.gitDirty
    t.changedFiles = g.changedFiles
    g.count++
    if (t.state === 'running') g.runningCount++
    else if (t.state === 'asking' && !t.staleAsking) g.askingCount++
  }

  const activeProjects = [...new Set(finalPool.filter((t) => t.state === 'running').map((t) => t.workspace).filter(Boolean))]
  const askingProjects = [...new Set(finalPool.filter((t) => t.state === 'asking' && !t.staleAsking).map((t) => t.workspace).filter(Boolean))]

  const collisions = detectWorkspaceCollisions(finalPool)
  const collisionTaskIds = new Set(collisions.flatMap((c) => c.sessionIds))

  // 全量真实有效待决队列 vs 超过 24h 的历史待核验收件箱（正交分离）
  const decisions = finalPool
    .filter((t) => t.state === 'asking' && !t.staleAsking)
    .map((t) => ({
      decisionId: t.decisionId || `dec_${t.id.slice(0, 10)}_${t.mtime}`,
      generation: Number(t.leaseGeneration || 1),
      status: 'pending',
      expiresAt: Number(t.mtime || nowMs) + DEFAULT_FOCUS_WINDOW_MS,
      taskId: t.id,
      agent: t.agent,
      agentLabel: t.agentLabel,
      title: t.title,
      workspace: t.workspace,
      workspacePath: t.workspacePath,
      stateNote: t.stateNote || '等待决策',
      question: t.attentionQuestion || t.stateNote || t.title,
      mtime: t.mtime,
    }))

  const staleDecisions = archivedRows
    .filter((t) => t.staleAsking)
    .map((t) => ({
      decisionId: t.decisionId || `dec_${t.id.slice(0, 10)}_${t.mtime}`,
      generation: Number(t.leaseGeneration || 1),
      status: 'stale_unverified',
      expiresAt: Number(t.mtime || nowMs) + DEFAULT_FOCUS_WINDOW_MS,
      taskId: t.id,
      agent: t.agent,
      agentLabel: t.agentLabel,
      title: t.title,
      workspace: t.workspace,
      workspacePath: t.workspacePath,
      stateNote: '超过24小时 · 待核验',
      question: t.attentionQuestion || t.stateNote || t.title,
      mtime: t.mtime,
    }))

  summary.collisions = collisions.length
  summary.decisions = decisions.length
  summary.staleDecisions = staleDecisions.length

  // Stage 5 — 分页切片（严禁影响上面的任何聚合值）
  const safeLimit = Math.max(1, Number(limit || 40))
  const tasks = finalPool.slice(offset, offset + safeLimit)
  for (const t of tasks) {
    t.hasCollision = collisionTaskIds.has(t.id)
  }
  const workspaces = [...wsMap.values()]
  const nextCursor = (offset + tasks.length < finalPool.length) ? String(offset + tasks.length) : null

  return {
    revision: globalRevision,
    scanMs: Math.max(0, Date.now() - t0),
    tasks,
    workspaces,
    projects: workspaces,
    activeProjects,
    askingProjects,
    facets,
    collisions,
    decisions,
    staleDecisions,
    summary,
    page: { offset, limit: safeLimit, totalMatched: finalPool.length, nextCursor },
  }
}

/**
 * 后台增量雷达协调器：监听四大引擎会话目录变动并防抖推送 radar_delta
 */
export function createRadarController({ stateDir, onDelta, codexSessionsDir, minimaxSessionsDir, dshSessionsDir, brainDir, convDir }) {
  const watchers = []
  let debounceTimer = null
  let lastSig = ''
  let lastSnapshot = null

  const refreshAndNotify = (force = false) => {
    try {
      const snap = scanTasks(stateDir, 40, { brainDir, convDir, codexSessionsDir, minimaxSessionsDir, dshSessionsDir })
      const sig = JSON.stringify([
        snap.summary.running,
        snap.summary.asking,
        snap.summary.total,
        snap.summary.collisions,
        snap.tasks.slice(0, 12).map((t) => `${t.id}:${t.state}:${t.mtime}:${t.gitDirty}`),
      ])
      lastSnapshot = snap
      if (force || sig !== lastSig) {
        lastSig = sig
        globalRevision++
        snap.revision = globalRevision
        onDelta?.(snap)
      }
      return snap
    } catch {
      return lastSnapshot
    }
  }

  const scheduleRefresh = () => {
    if (debounceTimer) return
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      refreshAndNotify(false)
    }, 350)
    debounceTimer.unref?.()
  }

  setGitQueueListener(() => scheduleRefresh())

  const watchDirs = [
    brainDir || DEFAULT_BRAIN_DIR,
    codexSessionsDir !== undefined ? codexSessionsDir : DEFAULT_CODEX_SESSIONS_DIR,
    minimaxSessionsDir !== undefined ? minimaxSessionsDir : DEFAULT_MINIMAX_SESSIONS_DIR,
    dshSessionsDir !== undefined ? dshSessionsDir : DEFAULT_DSH_SESSIONS_DIR,
  ].filter((d) => d && existsSync(d))

  for (const dir of watchDirs) {
    try {
      const w = watch(dir, { persistent: false }, () => scheduleRefresh())
      w.on('error', () => {})
      watchers.push(w)
    } catch {}
  }

  return {
    getSnapshot(opts = {}) {
      if (opts.includeArchived || opts.includeSubagents || opts.agent || opts.state || opts.offset || opts.limit) {
        return scanTasks(stateDir, Number(opts.limit || 40), {
          brainDir, convDir, codexSessionsDir, minimaxSessionsDir, dshSessionsDir, ...opts,
        })
      }
      return refreshAndNotify(false)
    },
    getMeta() {
      const snap = lastSnapshot || refreshAndNotify(false)
      if (!snap) return { summary: { running: 0, asking: 0, done: 0, total: 0, collisions: 0 }, activeProjects: [], askingProjects: [] }
      return {
        revision: snap.revision,
        summary: snap.summary,
        // Use full-pool pre-pagination project lists (never derived from truncated snap.tasks!).
        activeProjects: Array.isArray(snap.activeProjects) ? snap.activeProjects : [],
        askingProjects: Array.isArray(snap.askingProjects) ? snap.askingProjects : [],
      }
    },
    resolveThreadSource(id) {
      let src = resolveThreadSource(id)
      if (!src) {
        refreshAndNotify(false)
        src = resolveThreadSource(id)
      }
      return src
    },
    listThreadSources() {
      if (threadSources.size === 0) refreshAndNotify(false)
      return listThreadSources()
    },
    close() {
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
      setGitQueueListener(null)
      for (const w of watchers) { try { w.close() } catch {} }
      watchers.length = 0
    },
  }
}
