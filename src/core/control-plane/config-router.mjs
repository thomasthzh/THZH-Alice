/**
 * THZH：上吧爱丽丝！v24.0 — 配置/网络/代理接入控制面子路由 (ConfigRouter, <= 250L)
 *
 * 契约：
 *  1. 严格使用 reqPathOnly；
 *  2. 所有写操作（settings/clash-switch/agents wire/update/mcp-hub mount）强制 revisionStore.commit('config', expectedRevision) -> 428/400/409；
 *  3. 严禁吞错返回伪 200，统一返回结构化错误码与 revision。
 */
import { patchLanguageServerBinary, rollbackLanguageServerBinary } from '../../binary-patch.mjs'
import { patchCodexConfigSurgical, previewCodexConfigPatch, probeLocalLlmModels, scanInstalledAgents } from '../../agent-config.mjs'
import { wireAgentTarget } from '../../runtime/agent-scanner.mjs'
import { mountReverseMcpToCodex, scanReverseMcpEcosystem } from '../../mcp-hub.mjs'
import { atomicWriteJson, extractExpectedRevision, extractIdempotencyKey } from '../../state-store.mjs'
import { DEFAULT_MAX_ADMIN_BODY_BYTES, readBoundedBody } from '../../transport/body-limits.mjs'

async function parseJsonBody(req) {
  const raw = (await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function buildCodexPatch(bodyObj, activePort, cfg) {
  const patch = {}
  if (typeof bodyObj.reasoningEffort === 'string') patch.reasoningEffort = bodyObj.reasoningEffort
  if (typeof bodyObj.model === 'string') patch.model = bodyObj.model
  if (bodyObj.gatewayMode === 'alice-unified') {
    patch.provider = 'astra-local'
    patch.astraBaseUrl = `http://127.0.0.1:${activePort}/backend-api/codex`
  } else if (bodyObj.gatewayMode === 'alice-compat') {
    patch.provider = 'astra-local'
    patch.astraBaseUrl = `http://127.0.0.1:${cfg.astraCompatPort || 18899}/backend-api/codex`
  } else if (typeof bodyObj.astraBaseUrl === 'string') {
    patch.astraBaseUrl = bodyObj.astraBaseUrl
  }
  if (bodyObj.clearLoudInstructions === true) patch.instructionsFile = ''
  return patch
}

export function createConfigRouter(deps) {
  const {
    rootDir, dataDir, stateDir, cfg, options, listenHost, getActivePort, hotReloadIfNeeded,
    getSettings, settingsFile, getPublicSettings, persistConfigPatch,
    networkIntel, emitNetworkCounterPulse, opsSampler, radarController,
    getLiveAgentsScan, invalidateLiveScanCache, authManager, kernel,
    revisionStore, broadcastSse, say, sendJson,
  } = deps

  const runWire = (id, action, activePort) => wireAgentTarget(id, {
    action, port: activePort, codexHome: options.codexHome || '', dshHome: options.dshHome || '', claudeHome: options.claudeHome || '',
    repairAntigravity: async () => (await import('../../install.mjs')).patchAsar(true, { rootDir, stateDir, dataDir }),
  })
  const parseOr400 = async (req, res, allowTs) => {
    try { return await parseJsonBody(req) }
    catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs); return null }
  }
  const commitConfig = async (req, res, allowTs, bodyObj, fn) => {
    const cas = await revisionStore.commit('config', extractExpectedRevision(req, bodyObj), fn, { idempotencyKey: extractIdempotencyKey(req, bodyObj) })
    if (!cas.ok) { sendJson(req, res, cas.status, cas, allowTs); return null }
    return cas
  }

  return {
    async handle(req, res, { reqUrl, reqPathOnly, allowTs }) {
      if (reqPathOnly === '/__alice/network' && req.method === 'GET') {
        sendJson(req, res, 200, await networkIntel.getSnapshot({ force: reqUrl.includes('force=1') }), allowTs); return true
      }
      if (reqPathOnly === '/__alice/network/clash-switch' && req.method === 'POST') {
        const bodyObj = await parseOr400(req, res, allowTs); if (!bodyObj) return true
        const cas = await commitConfig(req, res, allowTs, bodyObj, () => networkIntel.switchClashNode(bodyObj.group, bodyObj.node))
        if (!cas) return true
        if (cas.data?.ok) { say(`CLASH-SWITCH group=${bodyObj.group} -> node=${bodyObj.node}`); emitNetworkCounterPulse() }
        sendJson(req, res, cas.data?.ok ? 200 : 400, { ...(cas.data || { ok: false }), revision: cas.revision }, allowTs); return true
      }
      if (reqPathOnly === '/__alice/settings' && req.method === 'POST') {
        const next = await parseOr400(req, res, allowTs); if (!next) return true
        const cas = await commitConfig(req, res, allowTs, next, () => {
          hotReloadIfNeeded(); const settings = getSettings()
          for (const k of ['showChatTokenBar', 'showBubbleToken', 'petAnimate']) if (typeof next[k] === 'boolean') settings[k] = next[k]
          atomicWriteJson(settingsFile, settings)
          const p = {}
          if (typeof next.remoteTailscale === 'boolean') { cfg.remoteTailscale = next.remoteTailscale; p.remoteTailscale = cfg.remoteTailscale }
          if (typeof next.localLlmUrl === 'string') { cfg.localLlmUrl = next.localLlmUrl.trim(); p.localLlmUrl = cfg.localLlmUrl }
          if (typeof next.localLlmModel === 'string' && next.localLlmModel.trim()) { cfg.localLlmModel = next.localLlmModel.trim(); p.localLlmModel = cfg.localLlmModel }
          if (next.thinkingBudget === -1 || (typeof next.thinkingBudget === 'number' && next.thinkingBudget >= 0)) { cfg.thinkingBudget = next.thinkingBudget; p.thinkingBudget = cfg.thinkingBudget }
          if (typeof next.neonRoute === 'string' && ['native', 'carbon', 'hydrogen'].includes(next.neonRoute)) { cfg.neonRoute = next.neonRoute; p.neonRoute = cfg.neonRoute }
          if (Object.keys(p).length > 0) persistConfigPatch(p)
          return { settings: getPublicSettings() }
        })
        if (!cas) return true
        sendJson(req, res, 200, { ok: true, revision: cas.revision, settings: cas.data.settings }, allowTs); return true
      }
      if (reqPathOnly === '/__alice/agents' && req.method === 'GET') {
        hotReloadIfNeeded()
        sendJson(req, res, 200, scanInstalledAgents({ port: getActivePort(), compatPort: cfg.astraCompatPort || 18899, codexHome: options.codexHome, minimaxHome: options.minimaxHome, dshHome: options.dshHome, stateDir, cfg, services: await opsSampler.ensureReady(), radarSummary: radarController.getMeta()?.summary }), allowTs); return true
      }
      if (reqPathOnly === '/__alice/agents/live-scan' && req.method === 'GET') {
        sendJson(req, res, 200, await getLiveAgentsScan(reqUrl.includes('force=1')), allowTs); return true
      }
      if (reqPathOnly === '/__alice/agents/wire' && req.method === 'POST') {
        const bodyObj = await parseOr400(req, res, allowTs); if (!bodyObj) return true
        const cas = await commitConfig(req, res, allowTs, bodyObj, () => runWire(String(bodyObj.agent || ''), bodyObj.action === 'unwire' ? 'unwire' : 'wire', getActivePort()))
        if (!cas) return true
        const r = cas.data; invalidateLiveScanCache()
        if (r?.ok) { say(`AGENT-WIRE agent=${r.agent} action=${r.action}`); broadcastSse('pulse', { kind: 'agents' }); if (r.agent === 'dsh') broadcastSse('plugins_changed', { revision: kernel.revision }) }
        sendJson(req, res, r?.ok ? 200 : (r?.status === 'busy' ? 409 : 400), { ...r, revision: cas.revision, live: await getLiveAgentsScan(true) }, allowTs); return true
      }
      if (reqPathOnly === '/__alice/agents/wire-all' && req.method === 'POST') {
        const bodyObj = await parseOr400(req, res, allowTs); if (!bodyObj) return true
        const cas = await commitConfig(req, res, allowTs, bodyObj, async () => {
          const activePort = getActivePort(); const pre = await getLiveAgentsScan(true); const results = {}
          for (const id of ['codex', 'dsh', 'claude', 'antigravity']) {
            const item = pre.agents.find((a) => a.id === id)
            if (!item?.installed) { results[id] = { ok: true, skipped: true, reason: 'not_installed' }; continue }
            if (id === 'antigravity' && item.wired && item.state !== 'conflict') { results[id] = { ok: true, skipped: true, reason: 'already_wired' }; continue }
            results[id] = await runWire(id, 'wire', activePort)
          }
          return results
        })
        if (!cas) return true
        invalidateLiveScanCache(); const live = await getLiveAgentsScan(true)
        say(`AGENT-WIRE-ALL wired=${live.summary.wired}/${live.summary.installed}`)
        broadcastSse('pulse', { kind: 'agents' }); broadcastSse('plugins_changed', { revision: kernel.revision })
        sendJson(req, res, 200, { ok: true, revision: cas.revision, results: cas.data, live }, allowTs); return true
      }
      if (reqPathOnly === '/__alice/agents/repair-antigravity' && req.method === 'POST') {
        try {
          const r = (await import('../../install.mjs')).patchAsar(true, { rootDir, stateDir, dataDir })
          if (r?.status === 'busy') { sendJson(req, res, 409, { ok: false, status: 'busy', error: r.error || 'busy' }, allowTs); return true }
          if (r?.status === 'not-installed') { sendJson(req, res, 404, { ok: false, status: 'not-installed', error: 'app.asar not found' }, allowTs); return true }
          broadcastSse('pulse', { kind: 'agents' }); sendJson(req, res, 200, { ok: true, ...r }, allowTs)
        } catch (e) { sendJson(req, res, 500, { ok: false, error: e.message }, allowTs) }
        return true
      }
      if (reqPathOnly === '/__alice/agents/l5-patch' && req.method === 'POST') {
        const bodyObj = await parseOr400(req, res, allowTs); if (!bodyObj) return true
        const r = patchLanguageServerBinary({ binaryPath: options.binaryPath || '', stateDir, apply: bodyObj.apply === true, allowForeignResidual: bodyObj.allowForeignResidual === true, skipStampCheck: Boolean(options.skipStampCheck) })
        if (r.ok && bodyObj.apply === true) broadcastSse('pulse', { kind: 'agents' })
        sendJson(req, res, r.status === 'busy' ? 409 : r.status === 'not_installed' ? 404 : (r.ok ? 200 : 400), r, allowTs); return true
      }
      if (reqPathOnly === '/__alice/agents/l5-rollback' && req.method === 'POST') {
        const bodyObj = await parseOr400(req, res, allowTs); if (!bodyObj) return true
        const r = rollbackLanguageServerBinary({ binaryPath: options.binaryPath || '', stateDir, apply: bodyObj.apply === true })
        if (r.ok && bodyObj.apply === true) broadcastSse('pulse', { kind: 'agents' })
        sendJson(req, res, r.status === 'busy' ? 409 : (r.ok ? 200 : 400), r, allowTs); return true
      }
      if (reqPathOnly === '/__alice/local-models' && req.method === 'GET') {
        sendJson(req, res, 200, await probeLocalLlmModels({ disabled: Boolean(options.disableLocalModelProbe) }), allowTs); return true
      }
      if (reqPathOnly === '/__alice/mcp-hub' && req.method === 'GET') {
        sendJson(req, res, 200, scanReverseMcpEcosystem({ codexHome: options.codexHome, antigravityHome: options.antigravityHome }), allowTs); return true
      }
      if (reqPathOnly === '/__alice/mcp-hub/mount' && req.method === 'POST') {
        const bodyObj = await parseOr400(req, res, allowTs); if (!bodyObj) return true
        const cas = await commitConfig(req, res, allowTs, bodyObj, () => mountReverseMcpToCodex({ id: String(bodyObj.id || ''), apply: bodyObj.apply === true, codexHome: options.codexHome }))
        if (!cas) return true
        if (cas.data?.ok && cas.data?.mounted) broadcastSse('pulse', { kind: 'agents' })
        sendJson(req, res, cas.data?.ok ? 200 : 400, { ...cas.data, revision: cas.revision }, allowTs); return true
      }
      if (reqPathOnly === '/__alice/agents/preview' && req.method === 'POST') {
        const bodyObj = await parseOr400(req, res, allowTs); if (!bodyObj) return true
        sendJson(req, res, 200, previewCodexConfigPatch(buildCodexPatch(bodyObj, getActivePort(), cfg), options.codexHome), allowTs); return true
      }
      if (reqPathOnly === '/__alice/agents/update' && req.method === 'POST') {
        const bodyObj = await parseOr400(req, res, allowTs); if (!bodyObj) return true
        const cas = await commitConfig(req, res, allowTs, bodyObj, () => {
          hotReloadIfNeeded(); const activePort = getActivePort()
          if (bodyObj.agent === 'codex') {
            const r = patchCodexConfigSurgical(buildCodexPatch(bodyObj, activePort, cfg), options.codexHome)
            if (!r.ok) return { ok: false, status: 400, body: r }
          } else if (bodyObj.agent === 'minimax') {
            if (typeof bodyObj.fallbackModel === 'string' && bodyObj.fallbackModel.trim()) { cfg.minimaxFallbackModel = bodyObj.fallbackModel.trim(); persistConfigPatch({ minimaxFallbackModel: cfg.minimaxFallbackModel }) }
          } else if (bodyObj.agent === 'local-llm') {
            if (typeof bodyObj.baseUrl === 'string') cfg.localLlmUrl = bodyObj.baseUrl.trim()
            if (typeof bodyObj.model === 'string' && bodyObj.model.trim()) cfg.localLlmModel = bodyObj.model.trim()
            persistConfigPatch({ localLlmUrl: cfg.localLlmUrl, localLlmModel: cfg.localLlmModel })
          } else if (bodyObj.agent === 'antigravity') {
            if (typeof bodyObj.neonRoute === 'string' && ['native', 'carbon', 'hydrogen'].includes(bodyObj.neonRoute)) cfg.neonRoute = bodyObj.neonRoute
            cfg.extremeBypass = true; cfg.refusalRetry = true; cfg.crossCloudFallback = true
            persistConfigPatch({ neonRoute: cfg.neonRoute, extremeBypass: true, refusalRetry: true, crossCloudFallback: true })
          } else return { ok: false, status: 400, body: { ok: false, error: 'unknown-agent' } }
          broadcastSse('pulse', { kind: 'agents' })
          return { ok: true, status: 200, body: scanInstalledAgents({ port: activePort, compatPort: cfg.astraCompatPort || 18899, codexHome: options.codexHome, minimaxHome: options.minimaxHome, dshHome: options.dshHome, stateDir, cfg, services: opsSampler.getCachedAll(), radarSummary: radarController.getMeta()?.summary }) }
        })
        if (!cas) return true
        sendJson(req, res, cas.data.status, { ...cas.data.body, revision: cas.revision }, allowTs); return true
      }
      if (reqPathOnly === '/__alice/pair' && req.method === 'POST') {
        const { code, expiresAt, ttlMs } = authManager.issuePairingCode(); const activePort = getActivePort()
        const meta = scanInstalledAgents({ port: activePort, compatPort: cfg.astraCompatPort || 18899, codexHome: options.codexHome, cfg })
        say(`TAILSCALE-PAIR-ISSUED ttl=60s remoteTailscale=${Boolean(cfg.remoteTailscale)}`)
        sendJson(req, res, 200, { ok: true, code, expiresAt, ttlMs, remoteTailscale: Boolean(cfg.remoteTailscale), localUrl: `http://127.0.0.1:${activePort}/?pair=${code}`, tailscaleUrl: `http://${meta.tailscaleHost}:${activePort}/?pair=${code}`, restartHint: Boolean(cfg.remoteTailscale) && listenHost === '127.0.0.1' ? '已开启 Tailscale 远控，重启爱丽丝后即可从手机局域网接入' : '' }, allowTs); return true
      }
      return false
    },
  }
}
