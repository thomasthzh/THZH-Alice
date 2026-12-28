/**
 * THZH：上吧爱丽丝！v25.1 — 官方 10 号插件「AliceIsWatching 多端守护 (`watching`)」
 *
 * 严格遵循 MASTER_BLUEPRINT_V2.md (P0-01 ~ P0-07) 与 MASTER_BLUEPRINT_V21_NATIVE_ART.md (P0-04 / P0-07)：
 *  1. 单网关双模式：Attach 已运行的外部 Go Host v2.0 (`127.0.0.1:47821`) 或 Supervise 本地 Go Host 子进程；
 *     严禁充当第二 JS 网关或写入 `~/.alice-watching/` 身份/设备库；停载绝不杀死外部 Go Host！
 *  2. 严格 P0-07 生命周期：全部资源（路由、UI、监控定时器、子进程）同步登记至 `ctx.effect()`；
 *     每次 `await` 后校验递增 `generation`；停载先封代再 LIFO 逆序释放并等待 `closed` 后才允许重挂。
 *  3. 动态三轴诚实投影：严禁硬编码伪绿灯与挂载期静态快照，随 Supervisor 实时状态更新 UI。
 *  4. 原生矢量资产：消费同源 `art-assets.mjs` 白名单描述符（`createElementNS` 安全，零 `.innerHTML`）；
 *     QR 码执行 `TextEncoder` + `p=floor(min(W,H)/N)` 物理像素整数对齐，别名/短指纹/倒计时严格置于码外。
 */
import { inspectCodexResolution } from './codex-resolver.mjs'
import { inspectAgHooks, installAgHooks, uninstallAgHooks } from './ag-hook-installer.mjs'
import { inspectWatchingDshBridge, installWatchingDshBridge, uninstallWatchingDshBridge } from './dsh-live-bridge.mjs'
import { createHostSupervisor } from './host-supervisor.mjs'
import { renderQrSvg } from './qr-svg.mjs'
import { buildServeCommandHint, inspectTailscale } from './tailscale.mjs'
import {
  ART_ASSETS_VERSION,
  QR_FRAME_META,
  getIconDescriptor,
  getMarkDescriptor,
} from './art-assets.mjs'
import {
  buildWatchingArtMeta,
  buildWatchingUiDescriptors,
  projectControlAxis,
  projectReceiptAxis,
  projectTransportAxis,
} from './ui-meta.mjs'

export const WATCHING_PLUGIN_VERSION = '2.1.0'
const DEFAULT_HOST_PORT = 47821

function formatShortFingerprint(fp = '') {
  const s = String(fp || '').trim().toLowerCase()
  return s.length >= 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s
}

function parsePairingUriMeta(uri = '') {
  try {
    const u = new URL(String(uri || ''))
    if (u.protocol !== 'alicewatch:' || u.hostname !== 'pair') return null
    const v = u.searchParams.get('v')
    const fp = u.searchParams.get('fp') || ''
    const exp = Number(u.searchParams.get('exp') || 0)
    const alias = u.searchParams.get('a') || ''
    const os = u.searchParams.get('os') || ''
    if (v !== '2' || !/^[0-9a-f]{64}$/.test(fp) || !exp) return null
    return {
      version: v,
      fingerprintShort: formatShortFingerprint(fp),
      machineIdPrefix: fp.slice(0, 12),
      expiresAtSec: exp,
      alias: alias.slice(0, 64),
      os,
    }
  } catch {
    return null
  }
}

export function createWatchingPlugin(runtimeDeps = {}) {
  const log = typeof runtimeDeps.log === 'function' ? runtimeDeps.log : () => {}
  const maxAdminBodyBytes = Number(runtimeDeps.maxAdminBodyBytes || 64 * 1024)
  const hostPort = Number(runtimeDeps.watchingHostPort || DEFAULT_HOST_PORT) || DEFAULT_HOST_PORT
  const hostBinary = String(runtimeDeps.watchingHostBinary || '').trim()
  const hostArgs = Array.isArray(runtimeDeps.watchingHostArgs) ? runtimeDeps.watchingHostArgs : []
  const autoSpawn = Boolean(runtimeDeps.watchingAutoSpawn)
  const pollIntervalMs = runtimeDeps.watchingPollIntervalMs !== undefined
    ? Number(runtimeDeps.watchingPollIntervalMs)
    : 5000
  const disableAutoProbe = Boolean(runtimeDeps.disableWatchingProbe || runtimeDeps.disableNetworkProbe)
  const execFileFn = runtimeDeps.tailscaleExecFile
  const codexOpts = runtimeDeps.codexResolveOpts || {}
  const dshHome = runtimeDeps.dshHome || ''

  let activeSupervisor = null
  let activeGeneration = 0
  let radarLeaseAttached = false
  let lastTailscaleSnap = null
  let lastClosedPromise = Promise.resolve()

  const buildPublicStatus = async ({ refreshTailscale = false, lightSurface = false } = {}) => {
    const supState = activeSupervisor
      ? activeSupervisor.getState()
      : {
          mode: 'standby',
          transportState: 'offline',
          running: false,
          generation: activeGeneration,
          port: hostPort,
          ownedPid: 0,
          quarantined: false,
          lastHealthAt: 0,
          lastErrorCode: 'plugin_stopped',
          activeTimers: 0,
          inflightRequests: 0,
          hasOwnedChild: false,
        }

    if (refreshTailscale || (!lastTailscaleSnap && !disableAutoProbe)) {
      lastTailscaleSnap = disableAutoProbe && !execFileFn
        ? {
            tailscaleRunning: false,
            serveActive: false,
            funnelActive: false,
            dnsName: '',
            httpsUrl: '',
            reason: 'probe_disabled',
            suggestedServeCommand: buildServeCommandHint(hostPort),
          }
        : await inspectTailscale({ execFileFn, targetPort: hostPort })
    }

    const codexInfo = inspectCodexResolution(codexOpts)
    const dshInfo = inspectWatchingDshBridge({ dshHome, hostPort })

    const transportAxis = projectTransportAxis(supState)
    const codexState = codexInfo.found ? 'discovered' : 'history-only'
    const dshState = dshInfo.tier === 'tier1-bridge-wired'
      ? 'discovered'
      : (dshInfo.installed ? 'history-only' : 'discovered')
    const agState = 'discovered'

    return {
      ok: true,
      protocol: 'v2',
      pluginVersion: WATCHING_PLUGIN_VERSION,
      supervisor: supState,
      radarLeaseAttached,
      axes: {
        transport: transportAxis,
        control: {
          codex: projectControlAxis({ agent: 'codex', agentState: codexState, capabilities: ['read'] }),
          dsh: projectControlAxis({ agent: 'dsh', agentState: dshState, capabilities: ['read'] }),
          antigravity: projectControlAxis({ agent: 'antigravity', agentState: agState, capabilities: ['read'] }),
        },
      },
      artMeta: buildWatchingArtMeta({
        transportIconId: transportAxis.iconId,
        lightSurface: Boolean(lightSurface),
      }),
      tailscale: lastTailscaleSnap || {
        tailscaleRunning: false,
        serveActive: false,
        funnelActive: false,
        dnsName: '',
        httpsUrl: '',
        reason: 'not_inspected',
        suggestedServeCommand: buildServeCommandHint(hostPort),
      },
      agents: {
        codex: {
          agentState: codexState,
          capabilities: ['read'],
          resolverSource: codexInfo.source,
          version: codexInfo.version,
        },
        dsh: {
          agentState: dshState,
          capabilities: ['read'],
          tier: dshInfo.tier,
          pluginInstalled: dshInfo.pluginInstalled,
        },
        antigravity: {
          agentState: agState,
          capabilities: ['read'],
        },
      },
    }
  }

  return {
    name: 'watching',
    displayName: 'AliceIsWatching 多端守护',
    description: 'Attach/Supervise 唯一 Go Host v2.0 网关、Tailscale Serve 只读体检、M 级物理像素对齐 SVG 配对码与三轴诚实原生状态面',
    category: 'feature',
    version: WATCHING_PLUGIN_VERSION,
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#a78bfa" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    inject: { required: [], optional: ['ui', 'http', 'radar'] },
    provides: ['watching'],

    getMetrics() {
      const s = activeSupervisor ? activeSupervisor.getState() : null
      const transportAxis = projectTransportAxis(s || { mode: 'standby', transportState: 'offline' })
      return {
        version: WATCHING_PLUGIN_VERSION,
        artAssetsVersion: ART_ASSETS_VERSION,
        mode: s?.mode || 'standby',
        transportState: s?.transportState || 'offline',
        transportTone: transportAxis.tone,
        quarantined: Boolean(s?.quarantined),
        radarLeaseAttached,
        activeTimers: Number(s?.activeTimers || 0),
        inflightRequests: Number(s?.inflightRequests || 0),
      }
    },

    apply(ctx, config = {}) {
      const mountGen = ++activeGeneration
      const effPort = Number(config.hostPort || hostPort) || hostPort
      const effPollMs = disableAutoProbe ? 0 : (config.pollIntervalMs ?? pollIntervalMs)

      // Live UI refresh hook (registered when UI domain is active; cleared synchronously on dispose)
      let refreshUiFromState = null

      const supervisor = createHostSupervisor({
        host: '127.0.0.1',
        port: effPort,
        hostBinary: config.hostBinary || hostBinary,
        hostArgs: config.hostArgs || hostArgs,
        autoSpawn: config.autoSpawn !== undefined ? Boolean(config.autoSpawn) : autoSpawn,
        pollIntervalMs: effPollMs,
        probeTimeoutMs: Number(runtimeDeps.watchingProbeTimeoutMs || 1500),
        spawnImpl: runtimeDeps.watchingSpawnImpl,
        requestImpl: runtimeDeps.watchingRequestImpl,
        getAuth: runtimeDeps.getWatchingIpcAuth || null,
        watchingDataDir: config.watchingDataDir || runtimeDeps.watchingDataDir || '',
        onStateChange: (nextState) => {
          if (activeGeneration !== mountGen) return
          try { refreshUiFromState?.(nextState) } catch {}
        },
        log,
      })
      activeSupervisor = supervisor

      // 1. Synchronous effect registration for supervisor lifecycle (P0-07)
      ctx.effect(() => {
        const startChain = lastClosedPromise.then(() => {
          if (activeGeneration !== mountGen) return
          return supervisor.start()
        })
        startChain.catch(() => {})

        return () => {
          // Seal generation synchronously BEFORE triggering async child drain
          if (activeGeneration === mountGen) activeGeneration++
          refreshUiFromState = null
          if (activeSupervisor === supervisor) activeSupervisor = null
          lastClosedPromise = supervisor.stop().catch(() => {})
        }
      })

      // 2. Expose frozen `watching` kernel service (consumable by Marketplace extension & peers)
      const serviceApi = Object.freeze({
        version: WATCHING_PLUGIN_VERSION,
        artAssetsVersion: ART_ASSETS_VERSION,
        getState: () => supervisor.getState(),
        getStatus: (opts) => buildPublicStatus(opts),
        projectTransportAxis,
        projectControlAxis,
        projectReceiptAxis,
        getArtMeta: (opts) => {
          const t = projectTransportAxis(supervisor.getState())
          return buildWatchingArtMeta({ transportIconId: t.iconId, lightSurface: Boolean(opts?.lightSurface) })
        },
        inspectTailscale: () => inspectTailscale({ execFileFn, targetPort: effPort }),
        inspectCodex: () => inspectCodexResolution(codexOpts),
        inspectDshBridge: (opts = {}) => inspectWatchingDshBridge({ dshHome, hostPort: effPort, ...opts }),
        installDshBridge: (opts = {}) => installWatchingDshBridge({ dshHome, hostPort: effPort, ...opts }),
        uninstallDshBridge: (opts = {}) => uninstallWatchingDshBridge({ dshHome, hostPort: effPort, ...opts }),
        inspectAgHooks: (ws) => inspectAgHooks(ws),
        installAgHooks: (ws, opts = {}) => installAgHooks(ws, { hostPort: effPort, ...opts }),
        uninstallAgHooks: (ws, opts = {}) => uninstallAgHooks(ws, opts),
        renderQrSvg: (uri, opts) => renderQrSvg(uri, opts),
        getDevices: async () => {
          const ipc = supervisor.getIpc()
          if (!ipc) return { ok: false, status: 503, error: 'host_offline', data: { devices: [] } }
          return ipc.getDevices()
        },
        revokeDevice: async (deviceId) => {
          const ipc = supervisor.getIpc()
          if (!ipc) return { ok: false, status: 503, error: 'host_offline', data: null }
          return ipc.revokeDevice(deviceId)
        },
        requestPairingQr: async ({
          baseUrl = '',
          ttlSeconds = 60,
          targetWidthPx = 280,
          targetHeightPx = undefined,
          dpr = 1,
          enlarged = false,
          lightSurface = false,
        } = {}) => {
          const ipc = supervisor.getIpc()
          if (!ipc) return { ok: false, status: 503, error: 'host_offline' }
          let resolvedBaseUrl = String(baseUrl || '').trim().replace(/\/+$/, '')
          if (!resolvedBaseUrl) {
            const ts = await inspectTailscale({ execFileFn, targetPort: effPort })
            if (ts.tailscaleRunning && !ts.funnelActive && ts.httpsUrl && ts.httpsUrl.startsWith('https://')) {
              resolvedBaseUrl = ts.httpsUrl
            }
          }
          const r = await ipc.requestPairingUri({ baseUrl: resolvedBaseUrl, ttlSeconds })
          if (!r.ok || !r.data?.uri) {
            return { ok: false, status: r.status || 503, error: r.error || 'pairing_unavailable' }
          }
          const meta = parsePairingUriMeta(r.data.uri)
          if (!meta) {
            return { ok: false, status: 502, error: 'invalid_pairing_uri' }
          }
          const qr = renderQrSvg(r.data.uri, {
            targetWidthPx,
            targetHeightPx,
            dpr,
            quietZone: QR_FRAME_META.quietZoneModules,
            enlarged: Boolean(enlarged),
          })
          const serverRemainingMs = Math.max(0, meta.expiresAtSec * 1000 - Date.now())
          // SECURITY P0-01/P0-02/P0-04: return pure QR SVG + outside-QR metadata ONLY; never echo raw nonce/sig URI!
          return {
            ok: true,
            status: 200,
            svg: qr.svg,
            version: qr.version,
            ecLevel: qr.ecLevel,
            size: qr.size,
            quietZone: qr.quietZone,
            totalModules: qr.totalModules,
            dpr: qr.dpr,
            modulePx: qr.modulePx,
            svgSizePx: qr.svgSizePx,
            cssSizePx: qr.cssSizePx,
            needsEnlargeModal: qr.needsEnlargeModal,
            canRenderQr: qr.canRenderQr,
            revoked: qr.revoked,
            revokedReason: qr.revokedReason,
            fingerprintShort: meta.fingerprintShort,
            expiresAtSec: meta.expiresAtSec,
            alias: meta.alias,
            os: meta.os,
            outsideQr: {
              alias: meta.alias,
              os: meta.os,
              fingerprintShort: meta.fingerprintShort,
              expiresAtSec: meta.expiresAtSec,
              serverRemainingMs,
              deleteDomOnExpire: true,
            },
            artMeta: {
              version: ART_ASSETS_VERSION,
              qrFrameMeta: QR_FRAME_META,
              iconDescriptor: getIconDescriptor('qr'),
              brandMark: getMarkDescriptor('alice', { lightSurface: Boolean(lightSurface) }),
            },
          }
        },
        recover: () => supervisor.recover(),
        whenClosed: () => lastClosedPromise,
      })

      ctx.effect(() => ctx.provide('watching', serviceApi))

      // 3. Domain-isolated Radar lease coordination (optional; radar teardown never kills UI or Host supervision)
      const attachRadarDomain = (rCtx) => {
        rCtx.effect(() => {
          radarLeaseAttached = true
          return () => {
            radarLeaseAttached = false
          }
        })
      }
      if (typeof ctx.inject === 'function') {
        try {
          ctx.inject(['radar'], attachRadarDomain)
        } catch {}
      }

      // 4. Domain-isolated dynamic UI surfaces (declarative pure-text only, zero .innerHTML, zero static snapshot)
      const attachUiDomain = (uiCtx) => {
        const ui = (() => { try { return uiCtx.ui } catch { return null } })()
        if (!ui) return

        if (typeof ui.registerTab === 'function') {
          uiCtx.effect(() => ui.registerTab({
            id: 'watching',
            owner: 'watching',
            no: '10',
            label: '多端守护',
            shortLabel: '守护',
            title: 'AliceIsWatching v2.1 多端守护',
            subtitle: 'Attach/Supervise 唯一 Go Host 网关 · Tailscale Serve 体检 · 物理像素对齐 SVG 配对码与三轴状态面',
            order: 95,
            builtin: false,
          }))
        }

        let disposePill = null
        let disposeCard = null
        let uiMounted = true

        const syncDynamicUi = (curState) => {
          if (!uiMounted || activeGeneration !== mountGen) return
          const desc = buildWatchingUiDescriptors({
            supState: curState || supervisor.getState(),
            port: effPort,
            tailscale: lastTailscaleSnap,
          })
          if (typeof ui.registerStatusPill === 'function') {
            disposePill = ui.registerStatusPill(desc.pill)
          }
          if (typeof ui.registerCard === 'function') {
            disposeCard = ui.registerCard(desc.card, 'watching')
          }
        }

        uiCtx.effect(() => {
          syncDynamicUi(supervisor.getState())
          refreshUiFromState = syncDynamicUi
          return () => {
            uiMounted = false
            if (refreshUiFromState === syncDynamicUi) refreshUiFromState = null
            try { disposeCard?.() } catch {}
            try { disposePill?.() } catch {}
            disposeCard = null
            disposePill = null
          }
        })

        if (typeof ui.registerCommand === 'function') {
          uiCtx.effect(() => ui.registerCommand({
            id: 'watching.pair',
            owner: 'watching',
            title: '打开 AliceIsWatching 配对二维码',
            subtitle: 'POST /__alice/watching/pair/qr (60s 强时效 M 级物理像素对齐 SVG)',
            tab: 'watching',
            action: 'refresh',
          }))
        }
      }

      if (typeof ctx.inject === 'function') {
        try {
          ctx.inject(['ui'], attachUiDomain)
        } catch {}
      } else {
        attachUiDomain(ctx)
      }

      // 5. Domain-isolated HTTP control-plane routes (all registered synchronously via ctx.effect for LIFO teardown)
      const attachHttpDomain = (hCtx) => {
        const http = (() => { try { return hCtx.http } catch { return null } })()
        if (!http?.route) return

        hCtx.effect(() => http.route('GET', '/__alice/watching/status', async ({ req, res, allowTs, sendJson }) => {
          const snap = await buildPublicStatus({ refreshTailscale: false })
          return sendJson(req, res, 200, snap, allowTs)
        }, { owner: 'watching', auth: 'admin' }))

        hCtx.effect(() => http.route('GET', '/__alice/watching/tailscale', async ({ req, res, allowTs, sendJson }) => {
          const ts = await inspectTailscale({ execFileFn, targetPort: effPort })
          lastTailscaleSnap = ts
          try { refreshUiFromState?.(supervisor.getState()) } catch {}
          return sendJson(req, res, 200, { ok: true, tailscale: ts }, allowTs)
        }, { owner: 'watching', auth: 'admin' }))

        hCtx.effect(() => http.route('GET', '/__alice/watching/devices', async ({ req, res, allowTs, sendJson }) => {
          const r = await serviceApi.getDevices()
          return sendJson(req, res, r.ok ? 200 : (r.status || 503), r.ok ? { ok: true, devices: r.data.devices } : { ok: false, error: r.error }, allowTs)
        }, { owner: 'watching', auth: 'admin' }))

        hCtx.effect(() => http.route('POST', '/__alice/watching/devices/:deviceId/revoke', async ({ req, res, params, allowTs, sendJson }) => {
          const r = await serviceApi.revokeDevice(params?.deviceId || '')
          if (r.ok) log(`WATCHING-DEVICE-REVOKED deviceId=${String(params?.deviceId || '').slice(0, 16)}`)
          return sendJson(req, res, r.ok ? 200 : (r.status || 400), r.ok ? { ok: true } : { ok: false, error: r.error }, allowTs)
        }, { owner: 'watching', auth: 'admin' }))

        hCtx.effect(() => http.route('POST', '/__alice/watching/pair/qr', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const raw = readBody ? (await readBody(req, Math.min(maxAdminBodyBytes, 16 * 1024))).toString('utf8').trim() : ''
            const body = raw ? JSON.parse(raw) : {}
            const r = await serviceApi.requestPairingQr({
              baseUrl: body.baseUrl || '',
              ttlSeconds: Number(body.ttlSeconds || 60),
              targetWidthPx: Number(body.width || 280),
              targetHeightPx: body.height !== undefined ? Number(body.height) : undefined,
              dpr: body.dpr !== undefined ? Number(body.dpr) : 1,
              enlarged: Boolean(body.enlarged),
              lightSurface: Boolean(body.lightSurface),
            })
            return sendJson(req, res, r.ok ? 200 : (r.status || 503), r, allowTs)
          } catch {
            return sendJson(req, res, 400, { ok: false, error: 'invalid_request' }, allowTs)
          }
        }, { owner: 'watching', auth: 'admin' }))

        hCtx.effect(() => http.route('POST', '/__alice/watching/dsh-bridge/inspect', ({ req, res, allowTs, sendJson }) => {
          return sendJson(req, res, 200, serviceApi.inspectDshBridge(), allowTs)
        }, { owner: 'watching', auth: 'admin' }))

        hCtx.effect(() => http.route('POST', '/__alice/watching/ag-hooks/inspect', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const raw = readBody ? (await readBody(req, Math.min(maxAdminBodyBytes, 16 * 1024))).toString('utf8').trim() : ''
            const body = raw ? JSON.parse(raw) : {}
            return sendJson(req, res, 200, serviceApi.inspectAgHooks(body.workspaceDir || ''), allowTs)
          } catch {
            return sendJson(req, res, 400, { ok: false, error: 'invalid_request' }, allowTs)
          }
        }, { owner: 'watching', auth: 'admin' }))

        hCtx.effect(() => http.route('POST', '/__alice/watching/supervisor/recover', async ({ req, res, allowTs, sendJson }) => {
          const st = await serviceApi.recover()
          return sendJson(req, res, 200, { ok: true, supervisor: st }, allowTs)
        }, { owner: 'watching', auth: 'admin' }))
      }

      if (typeof ctx.inject === 'function') {
        try {
          ctx.inject(['http'], attachHttpDomain)
        } catch {}
      } else {
        attachHttpDomain(ctx)
      }
    },
  }
}
