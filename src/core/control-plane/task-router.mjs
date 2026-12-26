/**
 * THZH：上吧爱丽丝！v24.0 — 任务与决策控制面子路由 (TaskRouter, <= 250L)
 *
 * 契约：
 *  1. 严格使用 reqPathOnly；/vibe-projects 与 /tasks 全程脱敏本机路径（仅吐逻辑 ~/workspace/<name>）；
 *  2. /decisions/:id/resolve 与 /pin 强制 revisionStore.commit('tasks', expectedRevision) -> 428/400/409；
 *  3. /decisions/:id/resolve 叠加 { decisionId, generation } 原子裁决锁，杜绝双窗串投。
 */
import { basename } from 'node:path'
import { buildHandoffCapsule, loadPins, savePins } from '../../tasks.mjs'
import { readAntigravityArtifact, readThreadMessages, searchThreadTranscripts } from '../../radar/thread-reader.mjs'
import { getWorkspaceChanges, getWorkspaceFileDiff, listWorkspaceFiles } from '../../radar/thread-git.mjs'
import { extractExpectedRevision, extractIdempotencyKey } from '../../state-store.mjs'
import { DEFAULT_MAX_ADMIN_BODY_BYTES, readBoundedBody } from '../../transport/body-limits.mjs'

function sanitizeWorkspaceLogicalPath(workspacePath, workspaceName = '') {
  const name = String(workspaceName || (workspacePath ? basename(String(workspacePath)) : '') || 'workspace').replace(/[\\/:*?"<>|]/g, '_')
  return `~/workspace/${name}`
}

function sanitizeTaskPublic(t) {
  if (!t || typeof t !== 'object') return t
  return {
    ...t,
    workspacePath: t.workspacePath ? sanitizeWorkspaceLogicalPath(t.workspacePath, t.workspace) : '',
  }
}

async function parseJsonBody(req, maxBytes = DEFAULT_MAX_ADMIN_BODY_BYTES) {
  const raw = (await readBoundedBody(req, maxBytes)).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

export function createTaskRouter(deps) {
  const { stateDir, radarController, opsSampler, threadBridge, getSettings, revisionStore, decisionTracker, broadcastSse, sendJson } = deps

  return {
    async handle(req, res, { reqUrl, reqPathOnly, allowTs }) {
      if (reqPathOnly === '/__alice/vibe-projects' && req.method === 'GET') {
        const snap = radarController.getSnapshot({ includeArchived: false, includeSubagents: false, limit: 120 })
        const rawServices = await opsSampler.ensureReady()
        const settings = getSettings()
        const ignoredSet = new Set(Array.isArray(settings.ignoredPorts) ? settings.ignoredPorts : [])
        const services = rawServices.filter((s) => s.category !== 'internal' && !ignoredSet.has(s.port))
        const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        const byWs = new Map()
        for (const t of (snap.tasks || [])) {
          const ws = t.workspace || '通用会话'
          if (!byWs.has(ws)) {
            byWs.set(ws, {
              workspace: ws,
              _rawPath: t.workspacePath || '',
              workspacePath: sanitizeWorkspaceLogicalPath(t.workspacePath, ws),
              color: t.color || '#a78bfa',
              branch: t.branch || '',
              gitDirty: Number(t.gitDirty || 0),
              runningCount: 0,
              askingCount: 0,
              totalCount: 0,
              agents: new Set(),
              ports: [],
              latestMtime: 0,
              tasks: [],
            })
          }
          const p = byWs.get(ws)
          p.totalCount++
          if (t.state === 'running') p.runningCount++
          if (t.state === 'asking' && !t.staleAsking) p.askingCount++
          if (t.agent) p.agents.add(t.agent)
          if (t.mtime > p.latestMtime) p.latestMtime = t.mtime
          if (!p.branch && t.branch) p.branch = t.branch
          if (!p.gitDirty && t.gitDirty) p.gitDirty = Number(t.gitDirty || 0)
          if (!p._rawPath && t.workspacePath) {
            p._rawPath = t.workspacePath
            p.workspacePath = sanitizeWorkspaceLogicalPath(t.workspacePath, ws)
          }
          if (p.tasks.length < 4) p.tasks.push({ id: t.id, title: t.title, agent: t.agent, agentLabel: t.agentLabel, state: t.state, mtime: t.mtime, attentionQuestion: t.attentionQuestion || '' })
        }
        for (const s of services) {
          const sCwd = normPath(s.cwd)
          const sBase = sCwd ? sCwd.split('/').pop() : ''
          const sTitle = String(s.title || s.name || '').toLowerCase()
          for (const proj of byWs.values()) {
            const wsLow = proj.workspace.toLowerCase()
            const wsPath = normPath(proj._rawPath)
            const pathMatch = Boolean(wsPath && sCwd && (sCwd === wsPath || sCwd.startsWith(wsPath + '/') || wsPath.startsWith(sCwd + '/')))
            const dirMatch = Boolean(!pathMatch && wsLow.length >= 4 && (sBase === wsLow || sTitle === wsLow || sTitle.includes(wsLow)))
            if ((pathMatch || dirMatch) && !proj.ports.some((x) => x.port === s.port)) {
              proj.ports.push({
                port: s.port,
                pid: s.pid,
                name: s.title || s.name,
                stack: s.stack || s.categoryLabel || '',
                url: s.url || `http://127.0.0.1:${s.port}`,
                lanExposed: Boolean(s.lanExposed),
              })
            }
          }
        }
        const projects = [...byWs.values()]
          .map(({ _rawPath, ...p }) => ({ ...p, agents: [...p.agents] }))
          .sort((a, b) => (b.askingCount - a.askingCount) || (b.runningCount - a.runningCount) || (b.ports.length - a.ports.length) || (b.latestMtime - a.latestMtime))
        sendJson(req, res, 200, { ok: true, revision: revisionStore.getRevision('tasks'), projects, totalServices: services.length }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/tasks' && req.method === 'GET') {
        const u = new URL(reqUrl, 'http://127.0.0.1')
        const snap = radarController.getSnapshot({
          includeSubagents: u.searchParams.get('subagents') === '1',
          includeArchived: u.searchParams.get('archived') === '1',
          agent: u.searchParams.get('agent') || '',
          state: u.searchParams.get('state') || '',
          limit: Math.min(200, Math.max(1, Number(u.searchParams.get('limit') || 40))),
          offset: Math.max(0, Number(u.searchParams.get('offset') || 0)),
        })
        decisionTracker?.registerSnapshot(snap.decisions || [])
        sendJson(req, res, 200, {
          ...snap,
          revision: revisionStore.getRevision('tasks'),
          tasks: (snap.tasks || []).map(sanitizeTaskPublic),
          decisions: (snap.decisions || []).map((d) => ({ ...d, workspacePath: d.workspacePath ? sanitizeWorkspaceLogicalPath(d.workspacePath, d.workspace) : '' })),
          staleDecisions: (snap.staleDecisions || []).map((d) => ({ ...d, workspacePath: d.workspacePath ? sanitizeWorkspaceLogicalPath(d.workspacePath, d.workspace) : '' })),
          workspaces: (snap.workspaces || []).map((w) => ({ ...w, path: w.path ? sanitizeWorkspaceLogicalPath(w.path, w.name) : '' })),
          projects: (snap.projects || []).map((w) => ({ ...w, path: w.path ? sanitizeWorkspaceLogicalPath(w.path, w.name) : '' })),
        }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/decisions' && req.method === 'GET') {
        const snap = radarController.getSnapshot({ includeArchived: true, includeSubagents: false, limit: 200 })
        decisionTracker?.registerSnapshot(snap.decisions || [])
        sendJson(req, res, 200, {
          ok: true,
          revision: revisionStore.getRevision('tasks'),
          decisions: (snap.decisions || []).map((d) => ({ ...d, workspacePath: d.workspacePath ? sanitizeWorkspaceLogicalPath(d.workspacePath, d.workspace) : '' })),
          staleDecisions: (snap.staleDecisions || []).map((d) => ({ ...d, workspacePath: d.workspacePath ? sanitizeWorkspaceLogicalPath(d.workspacePath, d.workspace) : '' })),
        }, allowTs)
        return true
      }

      const decMatch = reqPathOnly.match(/^\/__alice\/decisions\/([a-zA-Z0-9._-]+)\/resolve$/)
      if (decMatch && req.method === 'POST') {
        let bodyObj
        try { bodyObj = await parseJsonBody(req) } catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs); return true }
        const expectedRevision = extractExpectedRevision(req, bodyObj)
        const idempotencyKey = extractIdempotencyKey(req, bodyObj)
        const cas = await revisionStore.commit('tasks', expectedRevision, async () => {
          return decisionTracker.resolve({
            decisionId: decMatch[1],
            generation: bodyObj.generation,
            action: bodyObj.action || 'approve',
            resolvedBy: bodyObj.resolvedBy || 'console',
          })
        }, { idempotencyKey })
        if (!cas.ok) { sendJson(req, res, cas.status, cas, allowTs); return true }
        const resDec = cas.data || { ok: false, status: 400, error: 'decision-resolve-failed' }
        if (resDec.ok) broadcastSse?.('radar_delta', { revision: cas.revision, decisionResolved: decMatch[1] })
        sendJson(req, res, resDec.ok ? 200 : (resDec.status || 409), { ...resDec, revision: cas.revision, replayed: Boolean(cas.replayed) }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/threads/search' && req.method === 'GET') {
        const u = new URL(reqUrl, 'http://127.0.0.1')
        sendJson(req, res, 200, searchThreadTranscripts(radarController.listThreadSources(), u.searchParams.get('q') || '', { engine: u.searchParams.get('engine') || 'all', limit: Number(u.searchParams.get('limit') || 20) }), allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/threads/new' && req.method === 'POST') {
        try {
          const body = await parseJsonBody(req)
          const result = threadBridge.createNewThread(body || {})
          sendJson(req, res, result.ok ? 200 : 400, result, allowTs)
        } catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs) }
        return true
      }

      const threadMatch = reqPathOnly.match(/^\/__alice\/threads\/([^/]+)\/(messages|artifact|changes|diff|files|work|send|action)$/)
      if (threadMatch) {
        let threadId = threadMatch[1]
        try { threadId = decodeURIComponent(threadId) } catch {}
        const sub = threadMatch[2]
        const u = new URL(reqUrl, 'http://127.0.0.1')
        if (sub === 'work' && req.method === 'GET') { sendJson(req, res, 200, threadBridge.getWork(threadId), allowTs); return true }
        if (sub === 'action' && req.method === 'POST') {
          try { const body = await parseJsonBody(req); const r = threadBridge.act(threadId, body?.action || ''); sendJson(req, res, r.ok ? 200 : 400, r, allowTs) }
          catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs) }
          return true
        }
        const source = radarController.resolveThreadSource(threadId)
        if (!source) { sendJson(req, res, 404, { ok: false, error: 'thread-not-found', id: threadId }, allowTs); return true }
        if (sub === 'messages' && req.method === 'GET') {
          const br = u.searchParams.get('before')
          const payload = readThreadMessages(source, { before: (br !== null && br !== '' && Number.isFinite(Number(br))) ? Number(br) : -1, limit: Number(u.searchParams.get('limit') || 36) })
          payload.work = threadBridge.getWork(threadId).work
          sendJson(req, res, payload.ok ? 200 : 500, payload, allowTs); return true
        }
        if (sub === 'artifact' && req.method === 'GET') { const p = readAntigravityArtifact(source.brainDir, u.searchParams.get('name') || ''); sendJson(req, res, p.ok ? 200 : 400, p, allowTs); return true }
        if (sub === 'changes' && req.method === 'GET') { sendJson(req, res, 200, await getWorkspaceChanges(source.workspacePath), allowTs); return true }
        if (sub === 'diff' && req.method === 'GET') { sendJson(req, res, 200, await getWorkspaceFileDiff(source.workspacePath, u.searchParams.get('file') || ''), allowTs); return true }
        if (sub === 'files' && req.method === 'GET') { sendJson(req, res, 200, await listWorkspaceFiles(source.workspacePath, u.searchParams.get('q') || ''), allowTs); return true }
        if (sub === 'send' && req.method === 'POST') {
          try { const body = await parseJsonBody(req); const r = threadBridge.sendTurn(source, body || {}); sendJson(req, res, r.ok ? 200 : 400, r, allowTs) }
          catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs) }
          return true
        }
      }

      if (reqPathOnly === '/__alice/handoff' && req.method === 'POST') {
        try {
          const { taskId, targetAgent } = await parseJsonBody(req)
          const snap = radarController.getSnapshot({ includeArchived: true, includeSubagents: true, limit: 200 })
          const task = snap.tasks.find((t) => t.id === taskId)
          if (!task) { sendJson(req, res, 404, { ok: false, error: 'task-not-found' }, allowTs); return true }
          sendJson(req, res, 200, buildHandoffCapsule(task, targetAgent || 'codex'), allowTs)
        } catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs) }
        return true
      }

      if (reqPathOnly === '/__alice/pin' && req.method === 'POST') {
        let bodyObj
        try { bodyObj = await parseJsonBody(req) } catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs); return true }
        if (!bodyObj.id) { sendJson(req, res, 400, { ok: false, error: 'missing-id' }, allowTs); return true }
        const cas = await revisionStore.commit('tasks', extractExpectedRevision(req, bodyObj), async () => {
          const data = loadPins(stateDir)
          if (typeof bodyObj.pinned === 'boolean') { if (bodyObj.pinned) data.pins[bodyObj.id] = true; else delete data.pins[bodyObj.id] }
          if (typeof bodyObj.alias === 'string') { if (bodyObj.alias.trim()) data.aliases[bodyObj.id] = bodyObj.alias.trim(); else delete data.aliases[bodyObj.id] }
          savePins(stateDir, data)
          return { ok: true }
        }, { idempotencyKey: extractIdempotencyKey(req, bodyObj) })
        if (!cas.ok) { sendJson(req, res, cas.status, cas, allowTs); return true }
        broadcastSse?.('radar_delta', { revision: cas.revision, summary: radarController.getMeta()?.summary })
        sendJson(req, res, 200, { ok: true, revision: cas.revision }, allowTs)
        return true
      }

      return false
    },
  }
}
