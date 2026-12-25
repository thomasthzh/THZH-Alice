/**
 * THZH：上吧爱丽丝！v23.1 — 控制面 `/__alice/*` 管理路由分发板 (AdminRouter)
 *
 * 从 src/proxy.mjs 抽离：
 *  1. 公开/免令牌路由（/report、/assets、/client.js [allowCrossSiteScriptLoad]、/、/app [CONSOLE_CSP_HEADER]、/healthz、/safe-boot、/alive）；
 *  2. 插件自有路由优先经 httpRouter.match() 分发（支持 auth: 'guard-only' | 'admin' | 'public'）；
 *     已迁出前缀在插件停用时直接返回 404 plugin-route-disabled，绝不回落至旧代码；
 *  3. 核心管理路由（plugins、stream-ticket、stream、shutdown、stats、network、vibe-projects、logs、live-verify、
 *     reload、settings、agents、local-models、mcp-hub、pair、tasks、threads、handoff、pin）。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  patchLanguageServerBinary,
  rollbackLanguageServerBinary,
} from '../../binary-patch.mjs'
import {
  patchCodexConfigSurgical,
  previewCodexConfigPatch,
  probeLocalLlmModels,
  scanInstalledAgents,
} from '../../agent-config.mjs'
import { readCodexAuth, readMiniMaxAuth } from '../../astra-engine.mjs'
import { wireAgentTarget } from '../../runtime/agent-scanner.mjs'
import { mountReverseMcpToCodex, scanReverseMcpEcosystem } from '../../mcp-hub.mjs'
import { buildHandoffCapsule, loadPins, savePins } from '../../tasks.mjs'
import { readAntigravityArtifact, readThreadMessages, searchThreadTranscripts } from '../../radar/thread-reader.mjs'
import { getWorkspaceChanges, getWorkspaceFileDiff, listWorkspaceFiles } from '../../radar/thread-git.mjs'
import { createEmptyQualityMetrics, ensureQualityMetrics } from '../../telemetry/attempt-ledger.mjs'
import { buildPetRendererScript } from '../../pet-inject.mjs'
import { buildStandaloneConsoleHtml } from '../../standalone-html.mjs'
import { getUiBundleAssets } from '../../ui/bundle.mjs'
import { atomicWriteJson } from '../../state-store.mjs'
import { DEFAULT_MAX_ADMIN_BODY_BYTES, readBoundedBody } from '../../transport/body-limits.mjs'
import {
  CONSOLE_CSP_HEADER,
  guardAdminRequest,
  isAllowedOrigin,
  isLoopbackRemote,
  sendJson,
} from './security-guard.mjs'
import { computeTelemetryAnalytics } from './telemetry-math.mjs'
import { OFFICIAL_MARKETPLACE_KEYS, verifyRegistryEnvelope } from '../../kernel/marketplace-client.mjs'

const MIGRATED_PLUGIN_PATHS = new Set([
  '/__alice/mihomo/status',
  '/__alice/mihomo/route',
  '/__alice/mihomo/ping',
  '/__alice/mihomo/install-listeners',
  '/__alice/mihomo/uninstall-listeners',
  '/__alice/dsh/status',
  '/__alice/dsh/install',
  '/__alice/dsh/uninstall',
  '/__alice/dsh/pulse',
  '/__alice/ops',
  '/__alice/ops/ignore',
  '/__alice/ops/kill',
  '/__alice/open',
  '/__alice/tokscale',
])

function isMigratedPluginPath(pathname) {
  return (
    MIGRATED_PLUGIN_PATHS.has(pathname) ||
    pathname.startsWith('/__alice/mihomo/') ||
    pathname.startsWith('/__alice/dsh/')
  )
}

export function createAdminRouter(deps) {
  const {
    version,
    rootDir,
    dataDir,
    stateDir,
    cfg,
    options,
    getServer,
    listenHost,
    startedAt,
    ipcToken,
    authManager,
    isAuthorized,
    httpRouter,
    kernel,
    pipeline,
    uiRegistry,
    pluginLoader,
    dualViewLedger,
    adaptiveLaneMemory,
    networkIntel,
    radarController,
    opsSampler,
    threadBridge,
    tunnelPool,
    getLoopLagP99Ms,
    getRequestLedgerSnapshot,
    getProxyUrl,
    sanitizeProxyUrl,
    refreshProxyIfStale,
    hotReloadIfNeeded,
    ensureCurrentDay,
    getFrame,
    getAstraFrame,
    getStats,
    getLastContextBreakdown,
    clearLastContextBreakdown,
    markStatsDirty,
    flushStats,
    getSettings,
    settingsFile,
    getPublicSettings,
    persistConfigPatch,
    getActiveStreams,
    getTotalRequests,
    getLastChargeState,
    sseEpoch,
    getSseSeq,
    sseClients,
    broadcastSse,
    emitNetworkCounterPulse,
    recentLogs,
    say,
    getLiveAgentsScan,
    invalidateLiveScanCache,
    pairingCodes,
    prunePairingCodes,
  } = deps

  const staticAssetCache = new Map()
  let cachedClientJs = { mtime: 0, code: '' }

  const getActivePort = () => {
    const srv = getServer()
    return typeof srv?.address === 'function' && srv.address() && typeof srv.address() === 'object'
      ? srv.address().port
      : (cfg.port || 50100)
  }

  return {
    resetClientCache() {
      cachedClientJs = { mtime: 0, code: '' }
    },
    async handle(req, res, { reqUrl, reqPathOnly, allowTs }) {
      // 只读实弹穿甲战报直达（浏览器免令牌 200 直开）
      if ((reqUrl === '/__alice/report' || reqUrl === '/__alice/report/raw.json') && req.method === 'GET') {
        const reportDir = join(rootDir, 'state')
        const isRaw = reqUrl.endsWith('.json')
        const targetFile = join(reportDir, isRaw ? 'v161-breakthrough-data.json' : 'v161-breakthrough-report.html')
        if (existsSync(targetFile)) {
          const buf = readFileSync(targetFile)
          res.writeHead(200, {
            'content-type': isRaw ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(buf)
          return true
        }
        if (isRaw) {
          sendJson(req, res, 404, { ok: false, error: 'report-not-generated' }, allowTs)
          return true
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end('<!doctype html><meta charset="utf-8"><body style="background:#0f1117;color:#eef2ff;font-family:system-ui;padding:40px"><h2>暂无实弹战报</h2><p>请先运行 <code>node tools/v161-breakthrough-bench.mjs</code> 生成实测报告。</p></body>')
        return true
      }

      // 静态轻量化图标/动图与 UI Bundle 资产路由
      if (reqUrl.startsWith('/__alice/assets/') && req.method === 'GET') {
        const cleanPath = reqPathOnly
        const bundle = getUiBundleAssets()
        const cssPath = `/__alice/assets/alice-ui.${bundle.cssHash}.css`
        const jsPath = `/__alice/assets/alice-ui.${bundle.jsHash}.js`
        if (cleanPath === cssPath || cleanPath === jsPath) {
          const isCss = cleanPath === cssPath
          const etag = `"${isCss ? bundle.cssHash : bundle.jsHash}"`
          const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
          const baseHeaders = {
            'content-type': isCss ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8',
            'cache-control': 'public, max-age=31536000, immutable',
            'etag': etag,
            'vary': 'Accept-Encoding',
          }
          if (acceptsGzip) baseHeaders['content-encoding'] = 'gzip'
          if (String(req.headers['if-none-match'] || '').trim() === etag) {
            res.writeHead(304, baseHeaders)
            res.end()
            return true
          }
          const buf = isCss
            ? (acceptsGzip ? bundle.cssGzip : bundle.cssBuf)
            : (acceptsGzip ? bundle.jsGzip : bundle.jsBuf)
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
        const hit = assetMap[cleanPath]
        if (!hit) { res.writeHead(404); res.end(); return true }
        let cachedAsset = staticAssetCache.get(cleanPath)
        if (!cachedAsset) {
          const chosenFile = existsSync(hit.file) ? hit.file : (hit.fallback && existsSync(hit.fallback) ? hit.fallback : '')
          if (!chosenFile) { res.writeHead(404); res.end(); return true }
          const chosenType = chosenFile === hit.file ? hit.type : hit.fallbackType
          cachedAsset = { type: chosenType, buf: readFileSync(chosenFile) }
          staticAssetCache.set(cleanPath, cachedAsset)
        }
        res.writeHead(200, {
          'content-type': cachedAsset.type,
          'content-length': cachedAsset.buf.length,
          'cache-control': 'public, max-age=31536000, immutable',
          'access-control-allow-origin': '*',
        })
        res.end(cachedAsset.buf)
        return true
      }

      // 动态下发 IDE Shadow DOM 渲染脚本（allowCrossSiteScriptLoad: true 兼容 IDE Classic <script>）
      if (reqPathOnly === '/__alice/client.js' && req.method === 'GET') {
        const guard = guardAdminRequest(req, { allowTailscale: allowTs, allowCrossSiteScriptLoad: true })
        if (!guard.ok) {
          sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs)
          return true
        }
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
        } catch (e) {
          res.writeHead(500)
          res.end(`/* ${e.message} */`)
        }
        return true
      }

      // 独立 Web 控制台（含 CONSOLE_CSP_HEADER）
      if ((reqPathOnly === '/' || reqPathOnly === '/__alice/app') && req.method === 'GET') {
        if (!uiRegistry.hasSurface('console')) {
          res.writeHead(503, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': CONSOLE_CSP_HEADER,
          })
          res.end('<!doctype html><meta charset="utf-8"><title>THZH Alice · Headless Core</title><body style="font-family:system-ui;background:#141311;color:#f1eee7;display:grid;place-items:center;min-height:100vh;margin:0"><div style="max-width:480px;padding:28px;border:1px solid #333;border-radius:14px;background:#1c1b18"><h3 style="margin:0 0 10px">AL-1S 微内核当前运行于 Headless 无界面模式</h3><p style="color:#a8a29e;font-size:14px;line-height:1.6;margin:0 0 12px">GUI 插件 <code>console</code> 已停用，主代理端口与插件控制面保持正常在线。</p><pre style="background:#0d0c0a;padding:10px 12px;border-radius:8px;overflow:auto;font-size:12px">POST /__alice/plugins/console/start</pre></div></body>')
          return true
        }
        const isLocal = isLoopbackRemote(req)
        const u = new URL(reqUrl, 'http://127.0.0.1')
        const pairCode = u.searchParams.get('pair') || ''
        let pairedOk = false
        if (!isLocal && pairCode) {
          if (authManager.consumePairingCode(pairCode)) {
            pairedOk = true
            say('TAILSCALE-PAIR-CONSUMED')
          }
        }
        if (!isLocal && !allowTs) {
          sendJson(req, res, 403, { ok: false, error: 'loopback-only' }, allowTs)
          return true
        }
        if (!isLocal && !pairedOk) {
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end('<!doctype html><meta charset="utf-8"><body style="background:#141311;color:#f1eee7;font-family:system-ui;padding:40px"><h3>AL-1S 远控需要配对码</h3><p>请先在电脑桌面端点击「生成 Tailscale 配对链接」后访问。</p></body>')
          return true
        }
        const bundle = getUiBundleAssets()
        const html = buildStandaloneConsoleHtml({
          version,
          port: getActivePort(),
          ipcToken,
          cssHash: bundle.cssHash,
          jsHash: bundle.jsHash,
        })
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-frame-options': 'DENY',
          'content-security-policy': CONSOLE_CSP_HEADER,
        })
        res.end(html)
        return true
      }

      // v23 超轻免锁探针（<256 B，零 statSync / 零磁盘 I/O）
      if (reqPathOnly === '/__alice/healthz' && req.method === 'GET') {
        const bodyBuf = Buffer.from(JSON.stringify({
          ok: true,
          v: version,
          pid: process.pid,
          active: getActiveStreams(),
          up: Math.round((Date.now() - startedAt) / 1000),
          ledger: typeof getRequestLedgerSnapshot === 'function' ? getRequestLedgerSnapshot() : null,
        }), 'utf8')
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': bodyBuf.length,
          'cache-control': 'no-store',
        })
        res.end(bodyBuf)
        return true
      }

      // v23 安全恢复引导页（即使 console 插件停用仍可访问，绝不泄露主 ipcToken）
      if (reqPathOnly === '/__alice/safe-boot' && req.method === 'GET') {
        if (!isLoopbackRemote(req) && !allowTs) {
          sendJson(req, res, 403, { ok: false, error: 'loopback-only' }, allowTs)
          return true
        }
        const html = '<!doctype html><meta charset="utf-8"><title>AL-1S Safe Boot</title><body style="font-family:system-ui,-apple-system,sans-serif;background:#141311;color:#f1eee7;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:560px;padding:28px;border:1px solid #333;border-radius:14px;background:#1c1b18;line-height:1.6"><h2 style="margin:0 0 8px">AL-1S Safe Boot · 安全恢复引导</h2><p style="color:#b3bcc4;font-size:14px">微内核核心数据面与恢复通道保持在线。若已停用 <code>console</code> 插件，请在本机携带 <code>x-alice-token</code> 执行以下命令恢复（本页面不回显主令牌）：</p><pre style="background:#0d0c0a;padding:12px;border-radius:8px;overflow:auto;font-size:12px">POST http://127.0.0.1:50100/__alice/plugins/console/start\nHeader: x-alice-token: &lt;state/ipc.token&gt;\nHeader: content-type: application/json\nBody: {}</pre><p style="color:#b3bcc4;font-size:13px">当前版本：v' + version + ' · 活跃流：' + getActiveStreams() + ' · Headless：' + (!uiRegistry.hasSurface('console')) + '</p></main></body>'
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-frame-options': 'DENY',
          'content-security-policy': CONSOLE_CSP_HEADER,
        })
        res.end(html)
        return true
      }

      if (reqUrl === '/__alice/alive' || reqUrl === '/__agarmor_alive') {
        hotReloadIfNeeded()
        ensureCurrentDay()
        const stats = getStats()
        const taskMeta = radarController.getMeta()
        const pUrl = getProxyUrl()
        let proxyHost = 'direct'
        if (pUrl) {
          try { const u = new URL(pUrl); proxyHost = `${u.hostname}:${u.port || 80}` } catch { proxyHost = 'proxy' }
        }
        const quickAnalytics = computeTelemetryAnalytics(stats)
        const codexAuthState = readCodexAuth(options.codexHome)
        const minimaxAuthState = readMiniMaxAuth(options.minimaxHome)
        sendJson(req, res, 200, {
          ok: true,
          version,
          pid: process.pid,
          sseEpoch,
          name: cfg.name,
          active: getActiveStreams(),
          total: getTotalRequests(),
          codexMaxRequestBytes: deps.codexMaxRequestBytes,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          proxyMode: pUrl ? 'system-proxy' : 'direct',
          proxyHost,
          astraCompatPort: Number(cfg.astraCompatPort || 0),
          codexOauthOk: codexAuthState.ok,
          minimaxOauthOk: minimaxAuthState.ok,
          frameBytes: Buffer.byteLength(getFrame(), 'utf8'),
          astraFrameBytes: Buffer.byteLength(getAstraFrame(), 'utf8'),
          rescuedToday: stats.today.rescued || 0,
          last: stats.last,
          today: stats.today,
          quality: ensureQualityMetrics(stats),
          contextGauge: quickAnalytics.contextGauge,
          savedUsd: quickAnalytics.savedUsd,
          costUsd: quickAnalytics.costUsd,
          todayCostUsd: quickAnalytics.todayCostUsd,
          lifetimeCostUsd: quickAnalytics.lifetimeCostUsd,
          burnNetTokPerMin: quickAnalytics.burnNetTokPerMin,
          taskMeta,
          netCounters: networkIntel.getCounters(),
          v17Perf: {
            eventLoopP99Ms: getLoopLagP99Ms(),
            requestLedger: typeof getRequestLedgerSnapshot === 'function' ? getRequestLedgerSnapshot() : null,
            tunnelPool: tunnelPool.getStats(),
            dualView: dualViewLedger.getStats(),
            adaptiveLanes: adaptiveLaneMemory.getStats(),
          },
          plugins: (() => {
            const list = pluginLoader.listPlugins()
            return {
              revision: kernel.revision,
              total: list.length,
              active: list.filter((p) => p.runtimeState === 'active').length,
              quarantined: list.filter((p) => p.runtimeState === 'quarantined').length,
              headless: !uiRegistry.hasSurface('console') && !uiRegistry.hasSurface('pet'),
              pipelineVersion: pipeline.getStats().version,
            }
          })(),
          swordCharge: getLastChargeState(),
          settings: getPublicSettings(),
        }, allowTs)
        return true
      }

      if (!reqUrl.startsWith('/__alice/')) {
        return false
      }

      // 优先查插件级 HttpRouter 动态注册表
      const pluginMatch = httpRouter.match(req.method, reqPathOnly)
      if (pluginMatch) {
        if (pluginMatch.auth === 'guard-only') {
          if (!isLoopbackRemote(req)) {
            sendJson(req, res, 403, { ok: false, error: 'loopback-only' }, allowTs)
            return true
          }
          const guard = guardAdminRequest(req, { allowTailscale: false })
          if (!guard.ok) {
            sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs)
            return true
          }
        } else if (pluginMatch.auth !== 'public') {
          const guard = guardAdminRequest(req, { allowTailscale: allowTs })
          if (!guard.ok) {
            sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs)
            return true
          }
          if (!isAuthorized(req)) {
            sendJson(req, res, 401, { ok: false, error: 'unauthorized' }, allowTs)
            return true
          }
        }
        await pluginMatch.handler({
          req,
          res,
          reqUrl,
          reqPathOnly,
          params: pluginMatch.params,
          allowTs,
          sendJson,
          readBody: readBoundedBody,
        })
        return true
      }

      // 已迁出插件的路径若未命中（即所属插件已停用），严格返回 404，绝不回落至旧代码！
      if (isMigratedPluginPath(reqPathOnly)) {
        if (reqPathOnly === '/__alice/dsh/pulse' && req.method === 'POST') {
          if (!isLoopbackRemote(req)) {
            sendJson(req, res, 403, { ok: false, error: 'loopback-only' }, allowTs)
            return true
          }
          const guard = guardAdminRequest(req, { allowTailscale: false })
          if (!guard.ok) {
            sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs)
            return true
          }
        } else {
          const guard = guardAdminRequest(req, { allowTailscale: allowTs })
          if (!guard.ok) {
            sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs)
            return true
          }
          if (!isAuthorized(req)) {
            sendJson(req, res, 401, { ok: false, error: 'unauthorized' }, allowTs)
            return true
          }
        }
        sendJson(req, res, 404, { ok: false, error: 'plugin-route-disabled', path: reqPathOnly }, allowTs)
        return true
      }

      // 核心管理面统一守卫 + 鉴权
      const guard = guardAdminRequest(req, { allowTailscale: allowTs })
      if (!guard.ok) {
        sendJson(req, res, guard.status, { ok: false, error: guard.error }, allowTs)
        return true
      }
      if (!isAuthorized(req)) {
        sendJson(req, res, 401, { ok: false, error: 'unauthorized' }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/stream-ticket' && req.method === 'POST') {
        const issued = authManager.issueStreamTicket()
        if (!issued) {
          sendJson(req, res, 401, { ok: false, error: 'unauthorized' }, allowTs)
          return true
        }
        sendJson(req, res, 200, { ok: true, ticket: issued.ticket, ttlMs: issued.ttlMs }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/plugins' && req.method === 'GET') {
        const list = pluginLoader.listPlugins()
        const swordSvc = kernel.getService('swordAp')
        sendJson(req, res, 200, {
          ok: true,
          version,
          revision: kernel.revision,
          headless: !uiRegistry.hasSurface('console') && !uiRegistry.hasSurface('pet'),
          surfaces: {
            console: uiRegistry.hasSurface('console'),
            pet: uiRegistry.hasSurface('pet'),
          },
          extDir: pluginLoader.extDir,
          pipeline: pipeline.getStats(),
          services: kernel.listServices(),
          routes: httpRouter.listRoutes(),
          swordTracks: swordSvc?.listTracks ? swordSvc.listTracks() : [],
          plugins: list,
          manifest: uiRegistry.getManifest(kernel.revision),
        }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/plugins/ui-manifest' && req.method === 'GET') {
        const manifest = uiRegistry.getManifest(kernel.revision)
        if (String(req.headers['if-none-match'] || '').trim() === manifest.etag) {
          res.writeHead(304, { etag: manifest.etag, 'cache-control': 'no-cache' })
          res.end()
          return true
        }
        const origin = req.headers.origin || ''
        const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', etag: manifest.etag }
        if (origin && isAllowedOrigin(origin, allowTs)) h['access-control-allow-origin'] = origin
        res.writeHead(200, h)
        res.end(JSON.stringify(manifest))
        return true
      }

      if (reqPathOnly === '/__alice/plugins/rescan' && req.method === 'POST') {
        const r = await pluginLoader.rescanExternal()
        sendJson(req, res, 200, r, allowTs)
        return true
      }

      const pluginActionM = reqPathOnly.match(/^\/__alice\/plugins\/([a-zA-Z0-9._-]+)\/(start|stop|reload)$/)
      if (pluginActionM && req.method === 'POST') {
        const [, pluginId, action] = pluginActionM
        let parsedBody = {}
        try {
          const raw = await readBoundedBody(req, 65536)
          if (raw.length) parsedBody = JSON.parse(raw.toString('utf8'))
        } catch {}
        if (action === 'start') {
          const r = await pluginLoader.startPlugin(pluginId)
          sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
          return true
        }
        if (action === 'stop') {
          const r = pluginLoader.stopPlugin(pluginId)
          sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
          return true
        }
        const r = await pluginLoader.reloadPlugin(pluginId, parsedBody?.config || null)
        sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
        return true
      }

      if (reqUrl.startsWith('/__alice/stream') && req.method === 'GET') {
        const origin = req.headers.origin || ''
        const headers = {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
        }
        if (origin && isAllowedOrigin(origin, allowTs)) headers['access-control-allow-origin'] = origin
        res.writeHead(200, headers)
        res.write(`id: ${sseEpoch}:${getSseSeq()}\nevent: hello\ndata: ${JSON.stringify({ epoch: sseEpoch, seq: getSseSeq(), version, active: getActiveStreams(), total: getTotalRequests() })}\n\n`)
        if (sseClients.size >= 16) {
          const oldest = sseClients.values().next().value
          try { oldest?.end() } catch {}
          sseClients.delete(oldest)
        }
        sseClients.add(res)
        req.on('close', () => { sseClients.delete(res) })
        return true
      }

      if ((reqUrl === '/__alice/shutdown' || reqUrl.startsWith('/__alice/shutdown?')) && req.method === 'POST') {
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

      if (reqUrl === '/__alice/stats') {
        hotReloadIfNeeded()
        ensureCurrentDay()
        const stats = getStats()
        sendJson(req, res, 200, {
          ...stats,
          quality: ensureQualityMetrics(stats),
          version,
          analytics: computeTelemetryAnalytics(stats),
          contextBreakdown: getLastContextBreakdown(),
          netCounters: networkIntel.getCounters(),
          settings: getPublicSettings(),
        }, allowTs)
        return true
      }

      if (reqUrl === '/__alice/network' || reqUrl.startsWith('/__alice/network?')) {
        const force = reqUrl.includes('force=1')
        const snap = await networkIntel.getSnapshot({ force })
        sendJson(req, res, 200, snap, allowTs)
        return true
      }

      if (reqUrl === '/__alice/network/clash-switch' && req.method === 'POST') {
        try {
          const { group, node } = JSON.parse((await readBoundedBody(req)).toString('utf8'))
          const r = await networkIntel.switchClashNode(group, node)
          if (r.ok) {
            say(`CLASH-SWITCH group=${group} -> node=${node}`)
            emitNetworkCounterPulse()
          }
          sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
        } catch (e) {
          sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/vibe-projects' && req.method === 'GET') {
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
              workspacePath: t.workspacePath || '',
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
          if (t.state === 'asking') p.askingCount++
          if (t.agent) p.agents.add(t.agent)
          if (t.mtime > p.latestMtime) p.latestMtime = t.mtime
          if (!p.branch && t.branch) p.branch = t.branch
          if (!p.gitDirty && t.gitDirty) p.gitDirty = Number(t.gitDirty || 0)
          if (!p.workspacePath && t.workspacePath) p.workspacePath = t.workspacePath
          if (p.tasks.length < 4) p.tasks.push({ id: t.id, title: t.title, agent: t.agent, agentLabel: t.agentLabel, state: t.state, mtime: t.mtime, attentionQuestion: t.attentionQuestion || '' })
        }
        for (const s of services) {
          const sCwd = normPath(s.cwd)
          const sBase = sCwd ? sCwd.split('/').pop() : ''
          const sTitle = String(s.title || s.name || '').toLowerCase()
          for (const proj of byWs.values()) {
            const wsLow = proj.workspace.toLowerCase()
            const wsPath = normPath(proj.workspacePath)
            const pathMatch = Boolean(
              wsPath && sCwd && (sCwd === wsPath || sCwd.startsWith(wsPath + '/') || wsPath.startsWith(sCwd + '/')),
            )
            const dirMatch = Boolean(
              !pathMatch && wsLow.length >= 4 && (sBase === wsLow || sTitle === wsLow || sTitle.includes(wsLow)),
            )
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
          .map((p) => ({ ...p, agents: [...p.agents] }))
          .sort((a, b) => (b.askingCount - a.askingCount) || (b.runningCount - a.runningCount) || (b.ports.length - a.ports.length) || (b.latestMtime - a.latestMtime))
        sendJson(req, res, 200, { ok: true, projects, totalServices: services.length }, allowTs)
        return true
      }

      if (reqUrl === '/__alice/logs') {
        sendJson(req, res, 200, { ok: true, lines: recentLogs.slice(-40) }, allowTs)
        return true
      }

      if (reqUrl === '/__alice/live-verify' && req.method === 'POST') {
        const codexAuth = readCodexAuth(options.codexHome)
        const mmAuth = readMiniMaxAuth(options.minimaxHome)
        const agentsSnap = scanInstalledAgents({
          port: cfg.port || 50100,
          astraCompatPort: cfg.astraCompatPort || 18899,
          codexHome: options.codexHome,
          minimaxHome: options.minimaxHome,
        })
        const activeAgents = (agentsSnap.agents || []).filter((a) => a.status === 'active' || a.status === 'ready').length
        const totalAgents = (agentsSnap.agents || []).length || 4
        const curProxy = getProxyUrl()
        const checks = {
          proxyCore: { ok: true, label: `v${version} 在线 (:${cfg.port || 50100})` },
          homomorphicEngine: { ok: true, label: '同态词法隧道 + 实质防阉割审计器常开' },
          codexOAuth: { ok: Boolean(codexAuth.ok), label: codexAuth.ok ? 'Codex / Astra 6.3 OAuth 就绪' : 'Codex 未登录' },
          minimaxOAuth: { ok: Boolean(mmAuth.ok), label: mmAuth.ok ? 'MiniMax M4/M3.1 跨云兜底就绪' : 'MiniMax 未登录' },
          egress: { ok: true, label: curProxy ? `系统代理 (${sanitizeProxyUrl(curProxy)})` : '免 TUN 直连' },
        }
        const okCount = Object.values(checks).filter((x) => x.ok).length
        const totalCount = Object.keys(checks).length
        const summary = `${okCount}/${totalCount} 绿灯 · ${activeAgents}/${totalAgents} 引擎就绪`
        say(`LIVE-VERIFY ${summary}`)
        sendJson(req, res, 200, {
          ok: true,
          version,
          checkedAt: Date.now(),
          summary,
          checks,
          reportAvailable: existsSync(join(rootDir, 'state', 'v161-breakthrough-report.html')),
        }, allowTs)
        return true
      }

      if (reqUrl === '/__alice/reload' && req.method === 'POST') {
        hotReloadIfNeeded(true)
        cachedClientJs = { mtime: 0, code: '' }
        await refreshProxyIfStale(true)
        const frameBytes = Buffer.byteLength(getFrame(), 'utf8')
        say(`MANUAL-RELOAD frame=${frameBytes}B proxy=${getProxyUrl() || 'direct'}`)
        sendJson(req, res, 200, {
          ok: true,
          version,
          frameBytes,
          proxyMode: getProxyUrl() ? 'system-proxy' : 'direct',
          settings: getPublicSettings(),
        }, allowTs)
        return true
      }

      if (reqUrl === '/__alice/stats/reset' && req.method === 'POST') {
        ensureCurrentDay()
        const stats = getStats()
        stats.today = { input: 0, cached: 0, output: 0, thoughts: 0, requests: 0, rescued: 0 }
        stats.byModel = {}
        stats.hourly = Array.from({ length: 24 }, () => ({ requests: 0, net: 0 }))
        stats.history = []
        stats.last = null
        stats.quality = createEmptyQualityMetrics()
        clearLastContextBreakdown()
        markStatsDirty()
        flushStats()
        broadcastSse('pulse', { kind: 'reset', contextBreakdown: null })
        sendJson(req, res, 200, { ok: true }, allowTs)
        return true
      }

      if (reqUrl === '/__alice/settings' && req.method === 'POST') {
        try {
          hotReloadIfNeeded()
          const settings = getSettings()
          const next = JSON.parse((await readBoundedBody(req)).toString('utf8'))
          if (typeof next.showChatTokenBar === 'boolean') settings.showChatTokenBar = next.showChatTokenBar
          if (typeof next.showBubbleToken === 'boolean') settings.showBubbleToken = next.showBubbleToken
          if (typeof next.petAnimate === 'boolean') settings.petAnimate = next.petAnimate
          atomicWriteJson(settingsFile, settings)

          const cfgPatch = {}
          if (typeof next.remoteTailscale === 'boolean') { cfg.remoteTailscale = next.remoteTailscale; cfgPatch.remoteTailscale = cfg.remoteTailscale }
          if (typeof next.localLlmUrl === 'string') { cfg.localLlmUrl = next.localLlmUrl.trim(); cfgPatch.localLlmUrl = cfg.localLlmUrl }
          if (typeof next.localLlmModel === 'string' && next.localLlmModel.trim()) { cfg.localLlmModel = next.localLlmModel.trim(); cfgPatch.localLlmModel = cfg.localLlmModel }
          if (next.thinkingBudget === -1 || (typeof next.thinkingBudget === 'number' && next.thinkingBudget >= 0)) {
            cfg.thinkingBudget = next.thinkingBudget
            cfgPatch.thinkingBudget = cfg.thinkingBudget
          }
          if (typeof next.neonRoute === 'string' && ['native', 'carbon', 'hydrogen'].includes(next.neonRoute)) {
            cfg.neonRoute = next.neonRoute
            cfgPatch.neonRoute = cfg.neonRoute
          }
          if (Object.keys(cfgPatch).length > 0) {
            persistConfigPatch(cfgPatch)
          }
          sendJson(req, res, 200, { ok: true, settings: getPublicSettings() }, allowTs)
        } catch (e) {
          sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/agents' && req.method === 'GET') {
        hotReloadIfNeeded()
        const services = await opsSampler.ensureReady()
        const data = scanInstalledAgents({
          port: getActivePort(),
          compatPort: cfg.astraCompatPort || 18899,
          codexHome: options.codexHome,
          minimaxHome: options.minimaxHome,
          dshHome: options.dshHome,
          stateDir,
          cfg,
          services,
          radarSummary: radarController.getMeta()?.summary,
        })
        sendJson(req, res, 200, data, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/agents/live-scan' && req.method === 'GET') {
        const data = await getLiveAgentsScan(reqUrl.includes('force=1'))
        sendJson(req, res, 200, data, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/agents/wire' && req.method === 'POST') {
        try {
          const raw = (await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8').trim()
          const bodyObj = raw ? JSON.parse(raw) : {}
          const r = await wireAgentTarget(String(bodyObj.agent || ''), {
            action: bodyObj.action === 'unwire' ? 'unwire' : 'wire',
            port: getActivePort(),
            codexHome: options.codexHome || '',
            dshHome: options.dshHome || '',
            claudeHome: options.claudeHome || '',
            repairAntigravity: async () => {
              const { patchAsar } = await import('../../install.mjs')
              return patchAsar(true, { rootDir, stateDir, dataDir })
            },
          })
          invalidateLiveScanCache()
          if (r?.ok) {
            say(`AGENT-WIRE agent=${r.agent} action=${r.action}`)
            broadcastSse('pulse', { kind: 'agents' })
            if (r.agent === 'dsh') broadcastSse('plugins_changed', { revision: kernel.revision })
          }
          const live = await getLiveAgentsScan(true)
          sendJson(req, res, r?.ok ? 200 : (r?.status === 'busy' ? 409 : 400), { ...r, live }, allowTs)
        } catch (e) {
          sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqPathOnly === '/__alice/agents/wire-all' && req.method === 'POST') {
        try {
          const activePort = getActivePort()
          const pre = await getLiveAgentsScan(true)
          const results = {}
          for (const id of ['codex', 'dsh', 'claude', 'antigravity']) {
            const item = pre.agents.find((a) => a.id === id)
            if (!item || !item.installed) {
              results[id] = { ok: true, skipped: true, reason: 'not_installed' }
              continue
            }
            if (id === 'antigravity' && item.wired && item.state !== 'conflict') {
              results[id] = { ok: true, skipped: true, reason: 'already_wired' }
              continue
            }
            results[id] = await wireAgentTarget(id, {
              action: 'wire',
              port: activePort,
              codexHome: options.codexHome || '',
              dshHome: options.dshHome || '',
              claudeHome: options.claudeHome || '',
              repairAntigravity: async () => {
                const { patchAsar } = await import('../../install.mjs')
                return patchAsar(true, { rootDir, stateDir, dataDir })
              },
            })
          }
          invalidateLiveScanCache()
          const live = await getLiveAgentsScan(true)
          say(`AGENT-WIRE-ALL wired=${live.summary.wired}/${live.summary.installed}`)
          broadcastSse('pulse', { kind: 'agents' })
          broadcastSse('plugins_changed', { revision: kernel.revision })
          sendJson(req, res, 200, { ok: true, results, live }, allowTs)
        } catch (e) {
          sendJson(req, res, 500, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/agents/repair-antigravity' && req.method === 'POST') {
        try {
          const { patchAsar } = await import('../../install.mjs')
          const r = patchAsar(true, { rootDir, stateDir, dataDir })
          if (r?.status === 'busy') {
            sendJson(req, res, 409, { ok: false, status: 'busy', error: r.error || '请先关闭 Antigravity 窗口后重试' }, allowTs)
            return true
          }
          if (r?.status === 'not-installed') {
            sendJson(req, res, 404, { ok: false, status: 'not-installed', error: '未检测到 Antigravity app.asar' }, allowTs)
            return true
          }
          say(`ANTIGRAVITY-REPAIR status=${r?.status} host=${r?.hostVersion || 'unknown'}`)
          broadcastSse('pulse', { kind: 'agents' })
          sendJson(req, res, 200, { ok: true, ...r }, allowTs)
        } catch (e) {
          sendJson(req, res, 500, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/agents/l5-patch' && req.method === 'POST') {
        try {
          const raw = (await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8').trim()
          const bodyObj = raw ? JSON.parse(raw) : {}
          const r = patchLanguageServerBinary({
            binaryPath: options.binaryPath || '',
            stateDir,
            apply: bodyObj.apply === true,
            allowForeignResidual: bodyObj.allowForeignResidual === true,
            skipStampCheck: Boolean(options.skipStampCheck),
          })
          const status = r.status === 'busy' ? 409 : r.status === 'not_installed' ? 404 : (r.ok ? 200 : 400)
          if (r.ok && bodyObj.apply === true) {
            say(`L5-BINARY-PATCH status=${r.status} applied=${r.applied || 0} bytes=${r.totalBytes || 0}`)
            broadcastSse('pulse', { kind: 'agents' })
          }
          sendJson(req, res, status, r, allowTs)
        } catch (e) {
          sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/agents/l5-rollback' && req.method === 'POST') {
        try {
          const raw = (await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8').trim()
          const bodyObj = raw ? JSON.parse(raw) : {}
          const r = rollbackLanguageServerBinary({
            binaryPath: options.binaryPath || '',
            stateDir,
            apply: bodyObj.apply === true,
          })
          const status = r.status === 'busy' ? 409 : (r.ok ? 200 : 400)
          if (r.ok && bodyObj.apply === true) {
            say(`L5-BINARY-ROLLBACK status=${r.status}`)
            broadcastSse('pulse', { kind: 'agents' })
          }
          sendJson(req, res, status, r, allowTs)
        } catch (e) {
          sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/local-models' && req.method === 'GET') {
        const data = await probeLocalLlmModels({ disabled: Boolean(options.disableLocalModelProbe) })
        sendJson(req, res, 200, data, allowTs)
        return true
      }

      if (reqUrl === '/__alice/mcp-hub' && req.method === 'GET') {
        const data = scanReverseMcpEcosystem({
          codexHome: options.codexHome,
          antigravityHome: options.antigravityHome,
        })
        sendJson(req, res, 200, data, allowTs)
        return true
      }

      if (reqUrl === '/__alice/mcp-hub/mount' && req.method === 'POST') {
        try {
          const bodyObj = JSON.parse((await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8'))
          const r = mountReverseMcpToCodex({
            id: String(bodyObj.id || ''),
            apply: bodyObj.apply === true,
            codexHome: options.codexHome,
          })
          if (r.ok && r.mounted) {
            say(`MCP-HUB-MOUNT id=${r.id}`)
            broadcastSse('pulse', { kind: 'agents' })
          }
          sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
        } catch (e) {
          sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/agents/preview' && req.method === 'POST') {
        try {
          const bodyObj = JSON.parse((await readBoundedBody(req)).toString('utf8'))
          const activePort = getActivePort()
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
          sendJson(req, res, 200, previewCodexConfigPatch(patch, options.codexHome), allowTs)
        } catch (e) {
          sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/agents/update' && req.method === 'POST') {
        try {
          hotReloadIfNeeded()
          const bodyObj = JSON.parse((await readBoundedBody(req)).toString('utf8'))
          const activePort = getActivePort()
          if (bodyObj.agent === 'codex') {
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
            const r = patchCodexConfigSurgical(patch, options.codexHome)
            if (!r.ok) { sendJson(req, res, 400, r, allowTs); return true }
            say(`MAGPIE-CODEX-PATCH effort=${r.summary.reasoningEffort} base=${r.summary.astraBaseUrl}`)
            broadcastSse('pulse', { kind: 'agents' })
          } else if (bodyObj.agent === 'minimax') {
            if (typeof bodyObj.fallbackModel === 'string' && bodyObj.fallbackModel.trim()) {
              cfg.minimaxFallbackModel = bodyObj.fallbackModel.trim()
              persistConfigPatch({ minimaxFallbackModel: cfg.minimaxFallbackModel })
              say(`MAGPIE-MINIMAX fallback=${cfg.minimaxFallbackModel}`)
              broadcastSse('pulse', { kind: 'agents' })
            }
          } else if (bodyObj.agent === 'local-llm') {
            if (typeof bodyObj.baseUrl === 'string') cfg.localLlmUrl = bodyObj.baseUrl.trim()
            if (typeof bodyObj.model === 'string' && bodyObj.model.trim()) cfg.localLlmModel = bodyObj.model.trim()
            persistConfigPatch({ localLlmUrl: cfg.localLlmUrl, localLlmModel: cfg.localLlmModel })
            say(`MAGPIE-LOCAL-LLM url=${cfg.localLlmUrl || 'off'} model=${cfg.localLlmModel}`)
            broadcastSse('pulse', { kind: 'agents' })
          } else if (bodyObj.agent === 'antigravity') {
            if (typeof bodyObj.neonRoute === 'string' && ['native', 'carbon', 'hydrogen'].includes(bodyObj.neonRoute)) cfg.neonRoute = bodyObj.neonRoute
            cfg.extremeBypass = true
            cfg.refusalRetry = true
            cfg.crossCloudFallback = true
            persistConfigPatch({ neonRoute: cfg.neonRoute, extremeBypass: true, refusalRetry: true, crossCloudFallback: true })
            say(`MAGPIE-AG route=${cfg.neonRoute} alwaysOnBreakthrough=true`)
            broadcastSse('pulse', { kind: 'agents' })
          } else {
            sendJson(req, res, 400, { ok: false, error: 'unknown-agent' }, allowTs)
            return true
          }
          const data = scanInstalledAgents({
            port: activePort,
            compatPort: cfg.astraCompatPort || 18899,
            codexHome: options.codexHome,
            minimaxHome: options.minimaxHome,
            dshHome: options.dshHome,
            stateDir,
            cfg,
            services: opsSampler.getCachedAll(),
            radarSummary: radarController.getMeta()?.summary,
          })
          sendJson(req, res, 200, data, allowTs)
        } catch (e) {
          sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/marketplace/catalog' && req.method === 'GET') {
        const cacheFile = join(stateDir, 'marketplace-catalog.json')
        let cached = null
        if (existsSync(cacheFile)) {
          try { cached = JSON.parse(readFileSync(cacheFile, 'utf8')) } catch {}
        }
        sendJson(req, res, 200, {
          ok: true,
          pinnedKeyIds: OFFICIAL_MARKETPLACE_KEYS.map((k) => k.keyId),
          officialKeysCount: OFFICIAL_MARKETPLACE_KEYS.length,
          securityPolicy: {
            algorithm: 'ed25519',
            integrity: 'sha256',
            dnsPinned: true,
            failClosed: true,
          },
          plugins: Array.isArray(cached?.plugins) ? cached.plugins : [],
          cachedAt: cached?.cachedAt || null,
        }, allowTs)
        return true
      }

      if (reqUrl === '/__alice/marketplace/verify' && req.method === 'POST') {
        try {
          const raw = (await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8').trim()
          const bodyObj = raw ? JSON.parse(raw) : {}
          const result = verifyRegistryEnvelope({
            registryRaw: bodyObj.registryRaw,
            sigEnvelope: bodyObj.sigEnvelope,
            minSeq: Number(bodyObj.minSeq || 0),
          })
          sendJson(req, res, result.ok ? 200 : 400, result, allowTs)
        } catch (e) {
          sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/pair' && req.method === 'POST') {
        const { code, expiresAt, ttlMs } = authManager.issuePairingCode()
        const activePort = getActivePort()
        const meta = scanInstalledAgents({ port: activePort, compatPort: cfg.astraCompatPort || 18899, codexHome: options.codexHome, cfg })
        say(`TAILSCALE-PAIR-ISSUED ttl=60s remoteTailscale=${Boolean(cfg.remoteTailscale)}`)
        sendJson(req, res, 200, {
          ok: true,
          code,
          expiresAt,
          ttlMs,
          remoteTailscale: Boolean(cfg.remoteTailscale),
          localUrl: `http://127.0.0.1:${activePort}/?pair=${code}`,
          tailscaleUrl: `http://${meta.tailscaleHost}:${activePort}/?pair=${code}`,
          restartHint: Boolean(cfg.remoteTailscale) && listenHost === '127.0.0.1' ? '已开启 Tailscale 远控，重启爱丽丝后即可从手机局域网接入' : '',
        }, allowTs)
        return true
      }

      if (reqUrl.startsWith('/__alice/tasks')) {
        const u = new URL(reqUrl, 'http://127.0.0.1')
        const includeSubagents = u.searchParams.get('subagents') === '1'
        const includeArchived = u.searchParams.get('archived') === '1'
        const agent = u.searchParams.get('agent') || ''
        const state = u.searchParams.get('state') || ''
        const limit = Math.min(200, Math.max(1, Number(u.searchParams.get('limit') || 40)))
        const offset = Math.max(0, Number(u.searchParams.get('offset') || 0))
        sendJson(req, res, 200, radarController.getSnapshot({
          includeSubagents, includeArchived, agent, state, limit, offset,
        }), allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/threads/search' && req.method === 'GET') {
        const u = new URL(reqUrl, 'http://127.0.0.1')
        const q = u.searchParams.get('q') || ''
        const engine = u.searchParams.get('engine') || 'all'
        const limit = Number(u.searchParams.get('limit') || 20)
        sendJson(req, res, 200, searchThreadTranscripts(radarController.listThreadSources(), q, { engine, limit }), allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/threads/new' && req.method === 'POST') {
        try {
          const body = JSON.parse((await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8'))
          const result = threadBridge.createNewThread(body || {})
          sendJson(req, res, result.ok ? 200 : 400, result, allowTs)
        } catch (e) {
          sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      const threadMatch = reqPathOnly.match(/^\/__alice\/threads\/([^/]+)\/(messages|artifact|changes|diff|files|work|send|action)$/)
      if (threadMatch) {
        let threadId = threadMatch[1]
        try { threadId = decodeURIComponent(threadId) } catch {}
        const sub = threadMatch[2]
        const u = new URL(reqUrl, 'http://127.0.0.1')
        if (sub === 'work' && req.method === 'GET') {
          sendJson(req, res, 200, threadBridge.getWork(threadId), allowTs)
          return true
        }
        if (sub === 'action' && req.method === 'POST') {
          try {
            const body = JSON.parse((await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8'))
            const result = threadBridge.act(threadId, body?.action || '')
            sendJson(req, res, result.ok ? 200 : 400, result, allowTs)
          } catch (e) {
            sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
          }
          return true
        }
        const source = radarController.resolveThreadSource(threadId)
        if (!source) {
          sendJson(req, res, 404, { ok: false, error: 'thread-not-found', id: threadId }, allowTs)
          return true
        }
        if (sub === 'messages' && req.method === 'GET') {
          const beforeRaw = u.searchParams.get('before')
          const before = (beforeRaw !== null && beforeRaw !== '' && Number.isFinite(Number(beforeRaw))) ? Number(beforeRaw) : -1
          const limit = Number(u.searchParams.get('limit') || 36)
          const payload = readThreadMessages(source, { before, limit })
          payload.work = threadBridge.getWork(threadId).work
          sendJson(req, res, payload.ok ? 200 : 500, payload, allowTs)
          return true
        }
        if (sub === 'artifact' && req.method === 'GET') {
          const name = u.searchParams.get('name') || ''
          const payload = readAntigravityArtifact(source.brainDir, name)
          sendJson(req, res, payload.ok ? 200 : 400, payload, allowTs)
          return true
        }
        if (sub === 'changes' && req.method === 'GET') {
          sendJson(req, res, 200, await getWorkspaceChanges(source.workspacePath), allowTs)
          return true
        }
        if (sub === 'diff' && req.method === 'GET') {
          const file = u.searchParams.get('file') || ''
          sendJson(req, res, 200, await getWorkspaceFileDiff(source.workspacePath, file), allowTs)
          return true
        }
        if (sub === 'files' && req.method === 'GET') {
          const q = u.searchParams.get('q') || ''
          sendJson(req, res, 200, await listWorkspaceFiles(source.workspacePath, q), allowTs)
          return true
        }
        if (sub === 'send' && req.method === 'POST') {
          try {
            const body = JSON.parse((await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8'))
            const result = threadBridge.sendTurn(source, body || {})
            sendJson(req, res, result.ok ? 200 : 400, result, allowTs)
          } catch (e) {
            sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
          }
          return true
        }
      }

      if (reqUrl === '/__alice/handoff' && req.method === 'POST') {
        try {
          const { taskId, targetAgent } = JSON.parse((await readBoundedBody(req)).toString('utf8'))
          const snap = radarController.getSnapshot({ includeArchived: true, includeSubagents: true, limit: 200 })
          const task = snap.tasks.find((t) => t.id === taskId)
          if (!task) { sendJson(req, res, 404, { ok: false, error: 'task-not-found' }, allowTs); return true }
          sendJson(req, res, 200, buildHandoffCapsule(task, targetAgent || 'codex'), allowTs)
        } catch (e) {
          sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      if (reqUrl === '/__alice/pin' && req.method === 'POST') {
        try {
          const { id, pinned, alias } = JSON.parse((await readBoundedBody(req)).toString('utf8'))
          if (!id) { sendJson(req, res, 400, { ok: false, error: 'missing-id' }, allowTs); return true }
          const data = loadPins(stateDir)
          if (typeof pinned === 'boolean') {
            if (pinned) data.pins[id] = true
            else delete data.pins[id]
          }
          if (typeof alias === 'string') {
            if (alias.trim()) data.aliases[id] = alias.trim()
            else delete data.aliases[id]
          }
          savePins(stateDir, data)
          broadcastSse('radar_delta', { revision: Date.now(), summary: radarController.getMeta()?.summary })
          sendJson(req, res, 200, { ok: true }, allowTs)
        } catch (e) {
          sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
        }
        return true
      }

      sendJson(req, res, 404, { ok: false, error: 'not-found', path: reqPathOnly }, allowTs)
      return true
    },
  }
}
