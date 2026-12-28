/**
 * THZH：上吧爱丽丝！v24.0 — 控制面 `/__alice/*` 鉴权与域分发主路由 (AdminRouter, <= 600L)
 *
 * 严格按 S2 单一权威职责收口：
 *  1. 公开/免令牌路由（/report、/assets、/client.js、/、/app、/healthz、/safe-boot、/alive）；
 *  2. 插件自有路由优先经 httpRouter.match() 分发（停用返回 404 plugin-route-disabled）；
 *  3. 仅留 plugins / stream / shutdown / stats / logs / live-verify / reload；
 *     其余域全部委托 market-router / task-router / config-router（各自 <= 250L）。
 *  4. 所有 POST 变更强制 revisionStore.commit() -> 428/400/409；零吞错、零 PII 路径泄露。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

function resolveCommitSha(rootDir) {
  const envSha = String(process.env.ALICE_COMMIT_SHA || '').trim()
  if (/^[0-9a-f]{40}$/i.test(envSha)) return envSha.toLowerCase()
  if (!rootDir) return ''
  try {
    const headPath = join(rootDir, '.git', 'HEAD')
    if (!existsSync(headPath)) return ''
    const head = readFileSync(headPath, 'utf8').trim()
    if (/^[0-9a-f]{40}$/i.test(head)) return head.toLowerCase()
    if (head.startsWith('ref:')) {
      const refName = head.slice(4).trim()
      const refPath = join(rootDir, '.git', refName)
      if (existsSync(refPath)) {
        const refSha = readFileSync(refPath, 'utf8').trim()
        if (/^[0-9a-f]{40}$/i.test(refSha)) return refSha.toLowerCase()
      }
      const packedPath = join(rootDir, '.git', 'packed-refs')
      if (existsSync(packedPath)) {
        const lines = readFileSync(packedPath, 'utf8').split(/\r?\n/)
        for (const ln of lines) {
          if (!ln || ln.startsWith('#') || ln.startsWith('^')) continue
          const [sha, name] = ln.trim().split(/\s+/)
          if (name === refName && /^[0-9a-f]{40}$/i.test(sha || '')) return sha.toLowerCase()
        }
      }
    }
  } catch {}
  return ''
}
import { readCodexAuth, readMiniMaxAuth } from '../../astra-engine.mjs'
import { scanInstalledAgents } from '../../agent-config.mjs'
import { createDecisionTracker } from '../../tasks.mjs'
import { createEmptyQualityMetrics, ensureQualityMetrics } from '../../telemetry/attempt-ledger.mjs'
import { buildPetRendererScript } from '../../pet-inject.mjs'
import { buildStandaloneConsoleHtml } from '../../standalone-html.mjs'
import { getUiBundleAssets } from '../../ui/bundle.mjs'
import { createRevisionStore, extractExpectedRevision, extractIdempotencyKey } from '../../state-store.mjs'
import { DEFAULT_MAX_ADMIN_BODY_BYTES, readBoundedBody } from '../../transport/body-limits.mjs'
import { CONSOLE_CSP_HEADER, guardAdminRequest, isAllowedAdminHost, isAllowedOrigin, isLoopbackRemote, sendJson } from './security-guard.mjs'
import { computeTelemetryAnalytics } from './telemetry-math.mjs'
import { createMarketRouter } from './market-router.mjs'
import { createTaskRouter } from './task-router.mjs'
import { createConfigRouter } from './config-router.mjs'
import { createMarketInstaller } from '../../kernel/market-installer.mjs'

const MIGRATED_PLUGIN_PATHS = new Set([
  '/__alice/mihomo/status', '/__alice/mihomo/route', '/__alice/mihomo/ping',
  '/__alice/mihomo/install-listeners', '/__alice/mihomo/uninstall-listeners',
  '/__alice/dsh/status', '/__alice/dsh/install', '/__alice/dsh/uninstall', '/__alice/dsh/pulse',
  '/__alice/ops', '/__alice/ops/ignore', '/__alice/ops/kill', '/__alice/open', '/__alice/tokscale',
])

function isMigratedPluginPath(pathname) {
  return MIGRATED_PLUGIN_PATHS.has(pathname) || pathname.startsWith('/__alice/mihomo/') || pathname.startsWith('/__alice/dsh/')
}

async function parseJsonBody(req, maxBytes = DEFAULT_MAX_ADMIN_BODY_BYTES) {
  const raw = (await readBoundedBody(req, maxBytes)).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

export function createAdminRouter(deps) {
  const {
    version, rootDir, dataDir, stateDir, cfg, options, getServer, listenHost, startedAt, ipcToken,
    authManager, isAuthorized, httpRouter, kernel, pipeline, uiRegistry, pluginLoader,
    dualViewLedger, adaptiveLaneMemory, networkIntel, radarController, opsSampler, threadBridge,
    tunnelPool, getLoopLagP99Ms, getRequestLedgerSnapshot, getProxyUrl, sanitizeProxyUrl,
    refreshProxyIfStale, hotReloadIfNeeded, ensureCurrentDay, getFrame, getAstraFrame, getStats,
    getLastContextBreakdown, clearLastContextBreakdown, markStatsDirty, flushStats, getSettings,
    settingsFile, getPublicSettings, persistConfigPatch, getActiveStreams, getTotalRequests,
    getLastChargeState, sseEpoch, getSseSeq, sseClients, broadcastSse, emitNetworkCounterPulse,
    recentLogs, say, getLiveAgentsScan, invalidateLiveScanCache,
  } = deps

  const staticAssetCache = new Map()
  let cachedClientJs = { mtime: 0, code: '' }
  const cachedCommitSha = resolveCommitSha(rootDir)
  let cachedBundleSha256 = ''
  const getBundleSha256 = () => {
    if (cachedBundleSha256) return cachedBundleSha256
    try {
      const b = getUiBundleAssets()
      if (b?.jsBuf) cachedBundleSha256 = createHash('sha256').update(b.jsBuf).digest('hex')
    } catch {}
    return cachedBundleSha256
  }
  getBundleSha256()
  const revisionStore = deps.revisionStore || createRevisionStore(stateDir)
  const decisionTracker = deps.decisionTracker || createDecisionTracker()
  let marketInstallerRef = deps.marketInstaller || createMarketInstaller({
    stateDir,
    pluginsDir: pluginLoader?.extDir || join(stateDir || '.', 'plugins'),
    pluginLoader,
    log: say,
  })

  const getActivePort = () => {
    const srv = getServer()
    return typeof srv?.address === 'function' && srv.address() && typeof srv.address() === 'object'
      ? srv.address().port
      : (cfg.port || 50100)
  }

  const marketRouter = createMarketRouter({
    stateDir, revisionStore, getMarketInstaller: () => marketInstallerRef, sendJson, broadcastSse, say,
  })
  const taskRouter = createTaskRouter({
    stateDir, radarController, opsSampler, threadBridge, getSettings, revisionStore, decisionTracker, broadcastSse, sendJson,
  })
  const configRouter = createConfigRouter({
    rootDir, dataDir, stateDir, cfg, options, listenHost, getActivePort, hotReloadIfNeeded,
    getSettings, settingsFile, getPublicSettings, persistConfigPatch, networkIntel, emitNetworkCounterPulse,
    opsSampler, radarController, getLiveAgentsScan, invalidateLiveScanCache, authManager, kernel,
    revisionStore, broadcastSse, say, sendJson,
  })

  return {
    revisionStore,
    decisionTracker,
    setMarketInstaller(inst) { marketInstallerRef = inst },
    resetClientCache() { cachedClientJs = { mtime: 0, code: '' } },
    async handle(req, res, { reqUrl, reqPathOnly, allowTs }) {
      if ((reqPathOnly === '/__alice/report' || reqPathOnly === '/__alice/report/raw.json') && req.method === 'GET') {
        const isRaw = reqPathOnly.endsWith('.json')
        const targetFile = join(rootDir, 'state', isRaw ? 'v161-breakthrough-data.json' : 'v161-breakthrough-report.html')
        if (existsSync(targetFile)) {
          const buf = readFileSync(targetFile)
          res.writeHead(200, { 'content-type': isRaw ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(buf)
          return true
        }
        if (isRaw) { sendJson(req, res, 404, { ok: false, error: 'report-not-generated' }, allowTs); return true }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end('<!doctype html><meta charset="utf-8"><body style="background:#0f1117;color:#eef2ff;font-family:system-ui;padding:40px"><h2>暂无运行报告</h2><p>请先运行验证工具生成报告。</p></body>')
        return true
      }

      if (reqPathOnly.startsWith('/__alice/assets/') && req.method === 'GET') {
        const bundle = getUiBundleAssets()
        const cssPath = `/__alice/assets/alice-ui.${bundle.cssHash}.css`
        const jsPath = `/__alice/assets/alice-ui.${bundle.jsHash}.js`
        if (reqPathOnly === cssPath || reqPathOnly === jsPath) {
          const isCss = reqPathOnly === cssPath
          const etag = `"${isCss ? bundle.cssHash : bundle.jsHash}"`
          const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
          const baseHeaders = {
            'content-type': isCss ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8',
            'cache-control': 'public, max-age=31536000, immutable',
            etag, vary: 'Accept-Encoding',
          }
          if (acceptsGzip) baseHeaders['content-encoding'] = 'gzip'
          if (String(req.headers['if-none-match'] || '').trim() === etag) { res.writeHead(304, baseHeaders); res.end(); return true }
          const buf = isCss ? (acceptsGzip ? bundle.cssGzip : bundle.cssBuf) : (acceptsGzip ? bundle.jsGzip : bundle.jsBuf)
          baseHeaders['content-length'] = buf.length
          res.writeHead(200, baseHeaders)
          res.end(buf)
          return true
        }
        const assetMap = {
          '/__alice/assets/alice.gif': { file: join(rootDir, 'assets', 'alice.gif'), fallback: join(rootDir, 'assets', 'icon.svg'), type: 'image/gif', fallbackType: 'image/svg+xml' },
          '/__alice/assets/icon.svg': { file: join(rootDir, 'assets', 'icon.svg'), type: 'image/svg+xml' },
          '/__alice/assets/icon.png': { file: join(rootDir, 'assets', 'icon-256.png'), type: 'image/png' },
        }
        const hit = assetMap[reqPathOnly]
        if (!hit) { res.writeHead(404); res.end(); return true }
        let cachedAsset = staticAssetCache.get(reqPathOnly)
        if (!cachedAsset) {
          const chosenFile = existsSync(hit.file) ? hit.file : (hit.fallback && existsSync(hit.fallback) ? hit.fallback : '')
          if (!chosenFile) { res.writeHead(404); res.end(); return true }
          cachedAsset = { type: chosenFile === hit.file ? hit.type : hit.fallbackType, buf: readFileSync(chosenFile) }
          staticAssetCache.set(reqPathOnly, cachedAsset)
        }
        res.writeHead(200, { 'content-type': cachedAsset.type, 'content-length': cachedAsset.buf.length, 'cache-control': 'public, max-age=31536000, immutable', 'access-control-allow-origin': '*' })
        res.end(cachedAsset.buf)
        return true
      }

      const marketIconM = reqPathOnly.match(/^\/__alice\/marketplace\/icon\/([a-z0-9][a-z0-9._-]{0,63})$/)
      if (marketIconM && req.method === 'GET') {
        if (!isAllowedAdminHost(req?.headers?.host, allowTs) || req?.headers?.['sec-fetch-site'] === 'cross-site') { sendJson(req, res, 403, { ok: false, error: 'forbidden-host' }, allowTs); return true }
        const icon = marketInstallerRef?.getCatalogIcon?.(marketIconM[1])
        if (!icon || !icon.buf) { res.writeHead(404, { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin' }); res.end(); return true }
        const etag = `"${icon.sha256 ? icon.sha256.slice(0, 16) : 'v1'}"`
        const baseHeaders = {
          'content-type': icon.mime,
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
          'cross-origin-resource-policy': 'same-origin',
          'cache-control': 'private, max-age=3600',
          etag,
        }
        if (String(req.headers['if-none-match'] || '').trim() === etag) { res.writeHead(304, baseHeaders); res.end(); return true }
        baseHeaders['content-length'] = icon.buf.length
        res.writeHead(200, baseHeaders)
        res.end(icon.buf)
        return true
      }

      const pluginIconM = reqPathOnly.match(/^\/__alice\/plugins\/([a-z0-9][a-z0-9._-]{0,63})\/icon$/)
      if (pluginIconM && req.method === 'GET') {
        if (!isAllowedAdminHost(req?.headers?.host, allowTs) || req?.headers?.['sec-fetch-site'] === 'cross-site') { sendJson(req, res, 403, { ok: false, error: 'forbidden-host' }, allowTs); return true }
        const icon = pluginLoader?.getPluginIcon?.(pluginIconM[1])
        if (!icon || !icon.buf) { res.writeHead(404, { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin' }); res.end(); return true }
        const etag = `"${icon.hash || 'v1'}"`
        const baseHeaders = {
          'content-type': icon.mime,
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
          'cross-origin-resource-policy': 'same-origin',
          'cache-control': 'private, max-age=3600',
          etag,
        }
        if (String(req.headers['if-none-match'] || '').trim() === etag) { res.writeHead(304, baseHeaders); res.end(); return true }
        baseHeaders['content-length'] = icon.buf.length
        res.writeHead(200, baseHeaders)
        res.end(icon.buf)
        return true
      }

      if (reqPathOnly === '/__alice/client.js' && req.method === 'GET') {
        const guard = guardAdminRequest(req, { allowTailscale: allowTs, allowCrossSiteScriptLoad: true })
        if (!guard.ok) { sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs); return true }
        const origin = req.headers.origin || ''
        const headers = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }
        if (origin && isAllowedOrigin(origin, allowTs)) headers['access-control-allow-origin'] = origin
        if (!uiRegistry.hasSurface('pet')) {
          res.writeHead(200, headers)
          res.end('/* alice-plugin-pet disabled */\n;(function(){ try { window.__THZH_ALICE__ && window.__THZH_ALICE__.dispose && window.__THZH_ALICE__.dispose(); } catch {} })();\n')
          return true
        }
        try {
          const bundle = getUiBundleAssets()
          if (!cachedClientJs.code || cachedClientJs.mtime !== bundle.mtimeSig) {
            cachedClientJs = { mtime: bundle.mtimeSig, code: buildPetRendererScript(getActivePort(), authManager.uiSessionToken, version) }
          }
          res.writeHead(200, headers)
          res.end(cachedClientJs.code)
        } catch { res.writeHead(500); res.end('/* ui-bundle-unavailable */') }
        return true
      }

      if ((reqPathOnly === '/' || reqPathOnly === '/__alice/app') && req.method === 'GET') {
        if (!uiRegistry.hasSurface('console')) {
          res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CONSOLE_CSP_HEADER })
          res.end('<!doctype html><meta charset="utf-8"><title>THZH Alice · Headless</title><body style="font-family:system-ui;background:#141311;color:#f1eee7;display:grid;place-items:center;min-height:100vh;margin:0"><div style="max-width:480px;padding:28px;border:1px solid #333;border-radius:14px;background:#1c1b18"><h3>AL-1S 微内核当前运行于 Headless 模式</h3><p style="color:#a8a29e;font-size:14px">console 插件已停用，代理端口与控制面保持在线。</p><pre style="background:#0d0c0a;padding:10px;border-radius:8px;font-size:12px">POST /__alice/plugins/console/start</pre></div></body>')
          return true
        }
        const isLocal = isLoopbackRemote(req)
        const pairCode = new URL(reqUrl, 'http://127.0.0.1').searchParams.get('pair') || ''
        const pairedOk = Boolean(!isLocal && pairCode && authManager.consumePairingCode(pairCode))
        if (pairedOk) say('TAILSCALE-PAIR-CONSUMED')
        if (!isLocal && !allowTs) { sendJson(req, res, 403, { ok: false, error: 'loopback-only' }, allowTs); return true }
        if (!isLocal && !pairedOk) {
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end('<!doctype html><meta charset="utf-8"><body style="background:#141311;color:#f1eee7;font-family:system-ui;padding:40px"><h3>AL-1S 远控需要配对码</h3><p>请在桌面端生成配对链接后访问。</p></body>')
          return true
        }
        const bundle = getUiBundleAssets()
        const html = buildStandaloneConsoleHtml({ version, port: getActivePort(), ipcToken, cssHash: bundle.cssHash, jsHash: bundle.jsHash })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': CONSOLE_CSP_HEADER })
        res.end(html)
        return true
      }

      if (reqPathOnly === '/__alice/healthz' && req.method === 'GET') {
        const bodyBuf = Buffer.from(JSON.stringify({
          ok: true,
          service: 'thzh-alice',
          version,
          commitSha: cachedCommitSha,
          bundleSha256: getBundleSha256(),
          pid: process.pid,
          active: getActiveStreams(),
          up: Math.round((Date.now() - startedAt) / 1000),
        }), 'utf8')
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': bodyBuf.length, 'cache-control': 'no-store' })
        res.end(bodyBuf)
        return true
      }

      if (reqPathOnly === '/__alice/safe-boot' && req.method === 'GET') {
        if (!isLoopbackRemote(req) && !allowTs) { sendJson(req, res, 403, { ok: false, error: 'loopback-only' }, allowTs); return true }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': CONSOLE_CSP_HEADER })
        res.end(`<!doctype html><meta charset="utf-8"><title>AL-1S Safe Boot</title><body style="font-family:system-ui;background:#141311;color:#f1eee7;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:560px;padding:28px;border:1px solid #333;border-radius:14px;background:#1c1b18"><h2>AL-1S Safe Boot · 安全恢复</h2><p style="color:#b3bcc4;font-size:14px">当前版本 v${version} · 活跃流 ${getActiveStreams()} · Headless ${!uiRegistry.hasSurface('console')}</p><pre style="background:#0d0c0a;padding:12px;border-radius:8px;font-size:12px">POST /__alice/plugins/console/start (携带 x-alice-token 与 expectedRevision)</pre></main></body>`)
        return true
      }

      if (reqPathOnly === '/__alice/alive' || reqPathOnly === '/__agarmor_alive') {
        hotReloadIfNeeded()
        ensureCurrentDay()
        const stats = getStats()
        const pUrl = getProxyUrl()
        let proxyHost = 'direct'
        if (pUrl) { try { const u = new URL(pUrl); proxyHost = `${u.hostname}:${u.port || 80}` } catch { proxyHost = 'proxy' } }
        const quickAnalytics = computeTelemetryAnalytics(stats)
        const list = pluginLoader.listPlugins()
        sendJson(req, res, 200, {
          ok: true, version, pid: process.pid, sseEpoch, name: cfg.name,
          active: getActiveStreams(), total: getTotalRequests(), codexMaxRequestBytes: deps.codexMaxRequestBytes,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          proxyMode: pUrl ? 'system-proxy' : 'direct', proxyHost,
          astraCompatPort: Number(cfg.astraCompatPort || 0),
          codexOauthOk: readCodexAuth(options.codexHome).ok,
          minimaxOauthOk: readMiniMaxAuth(options.minimaxHome).ok,
          frameBytes: Buffer.byteLength(getFrame(), 'utf8'),
          astraFrameBytes: Buffer.byteLength(getAstraFrame(), 'utf8'),
          rescuedToday: stats.today.rescued || 0, last: stats.last, today: stats.today,
          quality: ensureQualityMetrics(stats),
          contextGauge: quickAnalytics.contextGauge, savedUsd: quickAnalytics.savedUsd,
          costUsd: quickAnalytics.costUsd, todayCostUsd: quickAnalytics.todayCostUsd,
          lifetimeCostUsd: quickAnalytics.lifetimeCostUsd, burnNetTokPerMin: quickAnalytics.burnNetTokPerMin,
          taskMeta: radarController.getMeta(),
          netCounters: networkIntel.getCounters(),
          revisions: revisionStore.getAllRevisions(),
          v17Perf: {
            eventLoopP99Ms: getLoopLagP99Ms(),
            requestLedger: typeof getRequestLedgerSnapshot === 'function' ? getRequestLedgerSnapshot() : null,
            tunnelPool: tunnelPool.getStats(),
            dualView: dualViewLedger.getStats(),
            adaptiveLanes: adaptiveLaneMemory.getStats(),
          },
          plugins: {
            revision: kernel.revision, total: list.length,
            active: list.filter((p) => p.runtimeState === 'active').length,
            quarantined: list.filter((p) => p.runtimeState === 'quarantined').length,
            headless: !uiRegistry.hasSurface('console') && !uiRegistry.hasSurface('pet'),
            pipelineVersion: pipeline.getStats().version,
          },
          swordCharge: getLastChargeState(),
          settings: getPublicSettings(),
        }, allowTs)
        return true
      }

      if (!reqPathOnly.startsWith('/__alice/')) return false

      const pluginMatch = httpRouter.match(req.method, reqPathOnly)
      if (pluginMatch) {
        if (pluginMatch.auth === 'guard-only') {
          if (!isLoopbackRemote(req)) { sendJson(req, res, 403, { ok: false, error: 'loopback-only' }, allowTs); return true }
          const guard = guardAdminRequest(req, { allowTailscale: false })
          if (!guard.ok) { sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs); return true }
        } else if (pluginMatch.auth !== 'public') {
          const guard = guardAdminRequest(req, { allowTailscale: allowTs })
          if (!guard.ok) { sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs); return true }
          if (!isAuthorized(req)) { sendJson(req, res, 401, { ok: false, error: 'unauthorized' }, allowTs); return true }
        }
        await pluginMatch.handler({ req, res, reqUrl, reqPathOnly, params: pluginMatch.params, allowTs, sendJson, readBody: readBoundedBody })
        return true
      }

      if (isMigratedPluginPath(reqPathOnly)) {
        const isDshPulse = reqPathOnly === '/__alice/dsh/pulse' && req.method === 'POST'
        if (isDshPulse && !isLoopbackRemote(req)) { sendJson(req, res, 403, { ok: false, error: 'loopback-only' }, allowTs); return true }
        const guard = guardAdminRequest(req, { allowTailscale: isDshPulse ? false : allowTs })
        if (!guard.ok) { sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs); return true }
        if (!isDshPulse && !isAuthorized(req)) { sendJson(req, res, 401, { ok: false, error: 'unauthorized' }, allowTs); return true }
        sendJson(req, res, 404, { ok: false, error: 'plugin-route-disabled', path: reqPathOnly }, allowTs)
        return true
      }

      const guard = guardAdminRequest(req, { allowTailscale: allowTs })
      if (!guard.ok) { sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs); return true }
      if (!isAuthorized(req)) { sendJson(req, res, 401, { ok: false, error: 'unauthorized' }, allowTs); return true }

      if (reqPathOnly === '/__alice/stream-ticket' && req.method === 'POST') {
        const issued = authManager.issueStreamTicket()
        if (!issued) { sendJson(req, res, 401, { ok: false, error: 'unauthorized' }, allowTs); return true }
        sendJson(req, res, 200, { ok: true, ticket: issued.ticket, ttlMs: issued.ttlMs }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/plugins' && req.method === 'GET') {
        const swordSvc = kernel.getService('swordAp')
        sendJson(req, res, 200, {
          ok: true, version, revision: kernel.revision,
          domainRevision: revisionStore.getRevision('plugins'),
          revisions: revisionStore.getAllRevisions(),
          headless: !uiRegistry.hasSurface('console') && !uiRegistry.hasSurface('pet'),
          surfaces: { console: uiRegistry.hasSurface('console'), pet: uiRegistry.hasSurface('pet') },
          extDir: '~/plugins',
          pipeline: pipeline.getStats(),
          services: kernel.listServices(),
          routes: httpRouter.listRoutes(),
          swordTracks: swordSvc?.listTracks ? swordSvc.listTracks() : [],
          plugins: pluginLoader.listPlugins(),
          manifest: uiRegistry.getManifest(kernel.revision),
        }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/plugins/ui-manifest' && req.method === 'GET') {
        const manifest = uiRegistry.getManifest(kernel.revision)
        const origin = req.headers.origin || ''
        const h = { 'cache-control': 'no-cache', etag: manifest.etag, vary: 'Origin' }
        if (origin && isAllowedOrigin(origin, allowTs)) h['access-control-allow-origin'] = origin
        if (String(req.headers['if-none-match'] || '').trim() === manifest.etag) {
          res.writeHead(304, h); res.end(); return true
        }
        res.writeHead(200, { ...h, 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(manifest)); return true
      }

      if (reqPathOnly === '/__alice/plugins/rescan' && req.method === 'POST') {
        let bodyObj = {}
        try { bodyObj = await parseJsonBody(req, 65536) } catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs); return true }
        const cas = await revisionStore.commit('plugins', extractExpectedRevision(req, bodyObj), () => pluginLoader.rescanExternal(), { idempotencyKey: extractIdempotencyKey(req, bodyObj) })
        if (!cas.ok) { sendJson(req, res, cas.status, cas, allowTs); return true }
        sendJson(req, res, 200, { ...cas.data, domainRevision: cas.revision }, allowTs)
        return true
      }

      const pluginActionM = reqPathOnly.match(/^\/__alice\/plugins\/([a-zA-Z0-9._-]+)\/(start|stop|reload)$/)
      if (pluginActionM && req.method === 'POST') {
        const [, pluginId, action] = pluginActionM
        let parsedBody = {}
        try { parsedBody = await parseJsonBody(req, 65536) } catch (e) { sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs); return true }
        const cas = await revisionStore.commit('plugins', extractExpectedRevision(req, parsedBody), async () => {
          if (action === 'start') return pluginLoader.startPlugin(pluginId)
          if (action === 'stop') return pluginLoader.stopPlugin(pluginId)
          return pluginLoader.reloadPlugin(pluginId, parsedBody?.config || null)
        }, { idempotencyKey: extractIdempotencyKey(req, parsedBody) })
        if (!cas.ok) { sendJson(req, res, cas.status, cas, allowTs); return true }
        const r = cas.data || { ok: false, error: 'plugin-action-failed' }
        sendJson(req, res, r.ok ? 200 : 400, { ...r, domainRevision: cas.revision, replayed: Boolean(cas.replayed) }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/stream' && req.method === 'GET') {
        const origin = req.headers.origin || ''
        const headers = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' }
        if (origin && isAllowedOrigin(origin, allowTs)) headers['access-control-allow-origin'] = origin
        res.writeHead(200, headers)
        res.write(`id: ${sseEpoch}:${getSseSeq()}\nevent: hello\ndata: ${JSON.stringify({ epoch: sseEpoch, seq: getSseSeq(), version, revisions: revisionStore.getAllRevisions(), active: getActiveStreams(), total: getTotalRequests() })}\n\n`)
        if (sseClients.size >= 16) {
          const oldest = sseClients.values().next().value
          try { oldest?.end() } catch {}
          sseClients.delete(oldest)
        }
        sseClients.add(res)
        req.on('close', () => { sseClients.delete(res) })
        return true
      }

      if (reqPathOnly === '/__alice/shutdown' && req.method === 'POST') {
        const force = reqUrl.includes('force=1')
        const activeStreams = getActiveStreams()
        if (!force && activeStreams > 0) {
          say(`SHUTDOWN deferred (activeStreams=${activeStreams})`)
          sendJson(req, res, 409, { ok: false, error: 'active-streams', active: activeStreams })
          return true
        }
        say(`SHUTDOWN requested via IPC${force ? ' (force)' : ''}`)
        flushStats()
        sendJson(req, res, 200, { ok: true, pid: process.pid })
        const srv = getServer()
        setTimeout(() => {
          try { srv?.close(() => process.exit(0)) } catch {}
          try { srv?.closeAllConnections?.() } catch {}
          setTimeout(() => process.exit(0), 250).unref?.()
        }, 60)
        return true
      }

      if (reqPathOnly === '/__alice/stats' && req.method === 'GET') {
        hotReloadIfNeeded(); ensureCurrentDay()
        const stats = getStats()
        sendJson(req, res, 200, { ...stats, quality: ensureQualityMetrics(stats), version, analytics: computeTelemetryAnalytics(stats), contextBreakdown: getLastContextBreakdown(), netCounters: networkIntel.getCounters(), settings: getPublicSettings() }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/stats/reset' && req.method === 'POST') {
        ensureCurrentDay()
        const stats = getStats()
        stats.today = { input: 0, cached: 0, output: 0, thoughts: 0, requests: 0, rescued: 0 }
        stats.byModel = {}; stats.hourly = Array.from({ length: 24 }, () => ({ requests: 0, net: 0 }))
        stats.history = []; stats.last = null; stats.quality = createEmptyQualityMetrics()
        clearLastContextBreakdown(); markStatsDirty(); flushStats()
        broadcastSse('pulse', { kind: 'reset', contextBreakdown: null })
        sendJson(req, res, 200, { ok: true }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/logs' && req.method === 'GET') {
        sendJson(req, res, 200, { ok: true, lines: recentLogs.slice(-40) }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/live-verify' && req.method === 'POST') {
        const codexAuth = readCodexAuth(options.codexHome)
        const mmAuth = readMiniMaxAuth(options.minimaxHome)
        const agentsSnap = scanInstalledAgents({ port: cfg.port || 50100, astraCompatPort: cfg.astraCompatPort || 18899, codexHome: options.codexHome, minimaxHome: options.minimaxHome })
        const activeAgents = (agentsSnap.agents || []).filter((a) => a.status === 'active' || a.status === 'ready').length
        const totalAgents = (agentsSnap.agents || []).length || 4
        const pStats = pipeline.getStats()
        const hasRealPipeline = Number(pStats.trackCount || 0) > 0
        const curProxy = getProxyUrl()
        const checks = {
          proxyCore: { ok: true, label: `v${version} 在线 (:${getActivePort()})` },
          homomorphicEngine: { ok: hasRealPipeline, label: hasRealPipeline ? `FST 管线在线 (${pStats.trackCount} 轨 / v${pStats.version})` : 'FST 管线未挂载' },
          codexOAuth: { ok: Boolean(codexAuth.ok), label: codexAuth.ok ? 'Codex / Astra OAuth 就绪' : 'Codex 未登录' },
          minimaxOAuth: { ok: Boolean(mmAuth.ok), label: mmAuth.ok ? 'MiniMax 跨云兜底就绪' : 'MiniMax 未登录' },
          egress: { ok: true, label: curProxy ? `系统代理 (${sanitizeProxyUrl(curProxy)})` : '免 TUN 直连' },
        }
        const okCount = Object.values(checks).filter((x) => x.ok).length
        const summary = `${okCount}/${Object.keys(checks).length} 绿灯 · ${activeAgents}/${totalAgents} 引擎就绪`
        say(`LIVE-VERIFY ${summary}`)
        sendJson(req, res, 200, { ok: hasRealPipeline, version, checkedAt: Date.now(), summary, checks, reportAvailable: existsSync(join(rootDir, 'state', 'v161-breakthrough-report.html')) }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/reload' && req.method === 'POST') {
        hotReloadIfNeeded(true); cachedClientJs = { mtime: 0, code: '' }
        await refreshProxyIfStale(true)
        const frameBytes = Buffer.byteLength(getFrame(), 'utf8')
        say(`MANUAL-RELOAD frame=${frameBytes}B proxy=${getProxyUrl() || 'direct'}`)
        sendJson(req, res, 200, { ok: true, version, frameBytes, proxyMode: getProxyUrl() ? 'system-proxy' : 'direct', settings: getPublicSettings() }, allowTs)
        return true
      }

      if (await marketRouter.handle(req, res, { reqUrl, reqPathOnly, allowTs })) return true
      if (await taskRouter.handle(req, res, { reqUrl, reqPathOnly, allowTs })) return true
      if (await configRouter.handle(req, res, { reqUrl, reqPathOnly, allowTs })) return true

      sendJson(req, res, 404, { ok: false, error: 'not-found', path: reqPathOnly }, allowTs)
      return true
    },
  }
}
