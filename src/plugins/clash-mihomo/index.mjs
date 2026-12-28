/**
 * THZH：上吧爱丽丝！v21.0 — 官方 9 号插件「Clash Verge / Mihomo 轻量化节点路由 (`clash-mihomo`)」
 *
 * 核心能力：
 *  1. 免配置直连 Clash Verge Rev 的 Windows Named Pipe / Unix Socket（即使关闭 TCP 9097 也秒连！）；
 *  2. 实时同步全部策略组、节点列表与 4 并发延迟测速；
 *  3. 为每个主力 Agent（Antigravity / Codex / DSH / Claude / MiniMax）维护原子不可变路由表：
 *     - 支持 `direct`（直连）、`clash-default`（走 Clash Verge 混合端口）、`node`（指定具体节点）；
 *     - 当 Clash Verge 5 端独立监听器 (`AL-Antigravity` :17891 ~ `AL-MiniMax` :17895) 就绪时，多 Agent 100% 真并发走不同节点互不干扰！
 *     - 未装多端口脚本时，指定节点自动经 Named Pipe 切换首选 AI/主力策略组并路由至 Clash 混合端口，开箱即用。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, safeLoadJson } from '../../state-store.mjs'
import { connectMihomoController, mihomoRequest, pingMihomoNodes, probeLocalPort } from './controller.mjs'
import {
  ALICE_AGENT_LISTENERS,
  inspectVergeListenersScript,
  installVergeListenersScript,
  uninstallVergeListenersScript,
} from './merge-script.mjs'

const META_GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance'])
const SKIP_NODE_NAMES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'])

function pickPreferredSelectorGroup(groups = []) {
  const selectors = groups.filter((g) => g.type === 'Selector' && g.name !== 'GLOBAL')
  const ai = selectors.find((g) => /AI|OpenAI|GPT|Gemini|Claude|纯净/i.test(g.name))
  if (ai) return ai.name
  const main = selectors.find((g) => /节点选择|Proxy|Select|主力/i.test(g.name))
  return main?.name || selectors[0]?.name || groups[0]?.name || ''
}

export function createClashMihomoPlugin(runtimeDeps = {}) {
  const stateDir = runtimeDeps.stateDir || ''
  const routeFile = stateDir ? join(stateDir, 'agent-proxy-routes.json') : ''
  const clashDir = runtimeDeps.clashDir || ''
  const disabledProbe = Boolean(runtimeDeps.disableMihomoProbe)
  const tcpOverride = runtimeDeps.mihomoTcpOverride || ''

  let routesMap = new Map() // agentId -> { mode: 'clash-default'|'direct'|'node', group: string, node: string, port?: number }
  let lastSnapshot = null
  let lastFetchAt = 0
  let inflightRefresh = null
  let activeEndpoint = null
  let activeMeta = null
  let delayCache = new Map() // nodeName -> ms
  const probePortFn = typeof runtimeDeps.probePortFn === 'function' ? runtimeDeps.probePortFn : probeLocalPort
  const dedicatedHealth = new Map() // agentId -> { state: 'healthy'|'open', failures, openedAt, cooldownMs, lastProbeOk, lastProbeAt }
  const routeQueues = new Map() // per-agent Promise serialization queue
  let lastFailReprobeAt = 0

  const getHealth = (agentId) => {
    let h = dedicatedHealth.get(agentId)
    if (!h) {
      h = { state: 'healthy', failures: 0, openedAt: 0, cooldownMs: 0, lastProbeOk: null, lastProbeAt: 0 }
      dedicatedHealth.set(agentId, h)
    }
    return h
  }
  const isAgentCircuitOpen = (agentId) => dedicatedHealth.get(agentId)?.state === 'open'

  const loadPersistedRoutes = () => {
    if (!routeFile || !existsSync(routeFile)) return
    const saved = safeLoadJson(routeFile, () => ({}))
    const next = new Map()
    if (saved && typeof saved === 'object') {
      for (const spec of ALICE_AGENT_LISTENERS) {
        const entry = saved[spec.agent]
        if (entry && typeof entry === 'object') {
          next.set(spec.agent, {
            mode: ['direct', 'clash-default', 'node'].includes(entry.mode) ? entry.mode : 'clash-default',
            group: String(entry.group || ''),
            node: String(entry.node || ''),
          })
        }
      }
    }
    routesMap = next
  }

  const persistRoutes = () => {
    if (!routeFile) return
    const obj = {}
    for (const [k, v] of routesMap.entries()) obj[k] = v
    try { atomicWriteJson(routeFile, obj) } catch {}
  }

  loadPersistedRoutes()

  const refreshTopology = async (force = false) => {
    if (!force && lastSnapshot && (Date.now() - lastFetchAt) < 15000) return lastSnapshot
    if (inflightRefresh) return inflightRefresh
    inflightRefresh = (async () => {
      try {
        const conn = await connectMihomoController({ clashDir, disabled: disabledProbe, tcpOverride })
        activeMeta = conn.meta
        const scriptInfo = inspectVergeListenersScript(conn.meta?.scriptPath || '')
        if (!conn.ok) {
          lastSnapshot = {
            ...(lastSnapshot || {}),
            ok: true,
            connected: false,
            stale: true,
            transport: conn.transport,
            version: lastSnapshot?.version || '',
            error: conn.error || 'Mihomo 未在线',
            mixedPort: conn.meta?.mixedPort || lastSnapshot?.mixedPort || 7897,
            clashDir: '',
            tunEnabled: Boolean(conn.meta?.tunEnabled),
            sysProxyEnabled: Boolean(conn.meta?.sysProxyEnabled),
            dedicatedListenersReady: false,
            scriptInstalled: scriptInfo.installed,
            defaultGroup: lastSnapshot?.defaultGroup || '',
            groups: Array.isArray(lastSnapshot?.groups) ? lastSnapshot.groups : [],
            nodes: Array.isArray(lastSnapshot?.nodes) ? lastSnapshot.nodes : [],
            agentRoutes: buildAgentRoutesSummary(false, conn.meta?.mixedPort || lastSnapshot?.mixedPort || 7897, Array.isArray(lastSnapshot?.groups) ? lastSnapshot.groups : []),
            updatedAt: Date.now(),
          }
          activeEndpoint = null
          lastFetchAt = Date.now()
          return lastSnapshot
        }

        activeEndpoint = conn.endpoint
        const pr = await mihomoRequest(conn.endpoint, { path: '/proxies', timeoutMs: 2500 })
        const rawProxies = (pr.ok && pr.json?.proxies && typeof pr.json.proxies === 'object') ? pr.json.proxies : {}

        const groups = []
        const nodes = []
        for (const [name, p] of Object.entries(rawProxies)) {
          if (!p || typeof p !== 'object') continue
          const hist = Array.isArray(p.history) ? p.history : []
          const lastHistDelay = hist.length ? Number(hist[hist.length - 1]?.delay || 0) : 0
          const cachedDelay = delayCache.has(name) ? delayCache.get(name) : (lastHistDelay > 0 ? lastHistDelay : null)
          if (META_GROUP_TYPES.has(p.type)) {
            groups.push({
              name,
              type: p.type,
              now: String(p.now || ''),
              all: Array.isArray(p.all) ? p.all : [],
              isAliceDedicated: ALICE_AGENT_LISTENERS.some((s) => s.group === name),
            })
          } else if (!SKIP_NODE_NAMES.has(name) && p.type !== 'Direct' && p.type !== 'Reject' && p.type !== 'RejectDrop' && p.type !== 'Compatible' && p.type !== 'Pass') {
            nodes.push({
              name,
              type: String(p.type || ''),
              udp: Boolean(p.udp),
              delay: cachedDelay,
            })
          }
        }

        groups.sort((a, b) => (b.isAliceDedicated - a.isAliceDedicated) || (a.name === 'GLOBAL' ? 1 : b.name === 'GLOBAL' ? -1 : 0))
        const dedicatedReady = ALICE_AGENT_LISTENERS.every((s) => groups.some((g) => g.name === s.group))
        // Phase 5B-3: 彻底移除 5s 无条件 deadDedicatedAgents.clear() 假复活！仅对已熔断 Agent 做真实 TCP 探活恢复
        if (dedicatedReady) {
          const nowTs = Date.now()
          await Promise.all(ALICE_AGENT_LISTENERS.map(async (s) => {
            const h = dedicatedHealth.get(s.agent)
            if (!h || h.state !== 'open') return
            if (!force && (nowTs - h.openedAt) < h.cooldownMs) return
            let alive = false
            try { alive = Boolean(await probePortFn(s.port)) } catch { alive = false }
            h.lastProbeOk = alive
            h.lastProbeAt = Date.now()
            if (alive) {
              h.state = 'healthy'
              h.failures = 0
              h.openedAt = 0
              h.cooldownMs = 0
            }
          }))
        }
        const defaultGroup = pickPreferredSelectorGroup(groups)

        lastSnapshot = {
          ok: true,
          connected: true,
          stale: false,
          transport: conn.transport,
          version: conn.version || '',
          mixedPort: conn.meta?.mixedPort || 7897,
          clashDir: '',
          tunEnabled: Boolean(conn.meta?.tunEnabled),
          sysProxyEnabled: Boolean(conn.meta?.sysProxyEnabled),
          dedicatedListenersReady: dedicatedReady,
          scriptInstalled: scriptInfo.installed,
          defaultGroup,
          groups,
          nodes,
          agentRoutes: buildAgentRoutesSummary(dedicatedReady, conn.meta?.mixedPort || 7897, groups),
          updatedAt: Date.now(),
        }
        lastFetchAt = Date.now()
        return lastSnapshot
      } finally {
        inflightRefresh = null
      }
    })()
    return inflightRefresh
  }

  function buildAgentRoutesSummary(dedicatedReady, mixedPort, groups) {
    const groupByName = new Map((groups || []).map((g) => [g.name, g]))
    return ALICE_AGENT_LISTENERS.map((spec) => {
      const saved = routesMap.get(spec.agent) || { mode: 'clash-default', group: '', node: '' }
      const dedicatedGrp = groupByName.get(spec.group)
      const effectiveNode = saved.mode === 'direct'
        ? 'DIRECT'
        : saved.mode === 'node'
          ? (dedicatedReady && dedicatedGrp?.now ? dedicatedGrp.now : saved.node)
          : (dedicatedReady && dedicatedGrp?.now ? dedicatedGrp.now : '跟随 Clash Verge')
      const effectiveProxyUrl = saved.mode === 'direct'
        ? ''
        : (dedicatedReady && saved.mode === 'node')
          ? `http://127.0.0.1:${spec.port}`
          : `http://127.0.0.1:${mixedPort}`
      const h = dedicatedHealth.get(spec.agent)
      return {
        agent: spec.agent,
        label: spec.label,
        dedicatedGroup: spec.group,
        dedicatedPort: spec.port,
        dedicatedActive: Boolean(dedicatedReady && dedicatedGrp && h?.state !== 'open'),
        circuitState: h?.state || 'healthy',
        failures: h?.failures || 0,
        mode: saved.mode,
        group: saved.group || (dedicatedReady ? spec.group : ''),
        node: saved.node || effectiveNode,
        effectiveNode,
        effectiveProxyUrl,
      }
    })
  }

  /** 热路径 O(1) 同步查询：零阻塞、零 I/O，供 src/proxy.mjs 为不同 Agent 选择独立出站代理 */
  function resolveProxyForAgent(agentId, fallbackProxyUrl = '') {
    const id = String(agentId || '').toLowerCase()
    const spec = ALICE_AGENT_LISTENERS.find((s) => s.agent === id)
    if (!spec) return { proxyUrl: fallbackProxyUrl, mode: 'fallback', node: '' }
    const saved = routesMap.get(id)
    if (!saved || saved.mode === 'clash-default') {
      return { proxyUrl: fallbackProxyUrl, mode: 'clash-default', node: '' }
    }
    if (saved.mode === 'direct') {
      return { proxyUrl: '', mode: 'direct', node: 'DIRECT' }
    }
    const mixedPort = lastSnapshot?.mixedPort || activeMeta?.mixedPort || 7897
    const circuitOpen = isAgentCircuitOpen(id)
    if (lastSnapshot?.dedicatedListenersReady && !circuitOpen) {
      return { proxyUrl: `http://127.0.0.1:${spec.port}`, mode: 'dedicated-listener', node: saved.node, group: spec.group }
    }
    return { proxyUrl: `http://127.0.0.1:${mixedPort}`, mode: circuitOpen ? 'fallback-mixed' : 'shared-selector', node: saved.node, group: saved.group }
  }

  /** 专用监听器遇 ECONNREFUSED 等故障时按单 Agent 指数退避熔断，立即回退 mixedPort，严禁波及其他 Agent */
  function reportProxyFailure(agentId) {
    const id = String(agentId || '').toLowerCase()
    if (!id) return false
    const h = getHealth(id)
    const wasOpen = h.state === 'open'
    h.failures++
    h.state = 'open'
    h.openedAt = Date.now()
    h.cooldownMs = Math.min(60_000, 5_000 * Math.pow(2, Math.min(4, h.failures - 1)))
    const now = Date.now()
    if (now - lastFailReprobeAt >= 5000) {
      lastFailReprobeAt = now
      refreshTopology(true).catch(() => {})
    }
    return !wasOpen
  }

  async function setAgentRouteImpl({ agent, mode = 'clash-default', group = '', node = '' } = {}) {
    const id = String(agent || '').toLowerCase()
    const spec = ALICE_AGENT_LISTENERS.find((s) => s.agent === id)
    if (!spec) return { ok: false, error: `未知 Agent: ${agent}` }
    const normMode = ['direct', 'clash-default', 'node'].includes(mode) ? mode : 'clash-default'

    const snap = await refreshTopology(false)
    let switchedGroup = ''
    let switchedOk = true
    let switchErr = ''

    if (normMode === 'node' && node && activeEndpoint) {
      const targetGroup = snap.dedicatedListenersReady
        ? spec.group
        : (group || snap.defaultGroup || 'GLOBAL')
      if (targetGroup) {
        switchedGroup = targetGroup
        const r = await mihomoRequest(activeEndpoint, {
          method: 'PUT',
          path: `/proxies/${encodeURIComponent(targetGroup)}`,
          body: { name: node },
          timeoutMs: 2500,
        })
        if (!r.ok) {
          switchedOk = false
          switchErr = r.error || `HTTP ${r.status}`
        }
      }
    } else if (normMode === 'direct' && snap.dedicatedListenersReady && activeEndpoint) {
      await mihomoRequest(activeEndpoint, {
        method: 'PUT',
        path: `/proxies/${encodeURIComponent(spec.group)}`,
        body: { name: 'DIRECT' },
        timeoutMs: 2000,
      })
    }

    if (!switchedOk) {
      return { ok: false, error: `Mihomo 切换节点失败 (${switchedGroup} -> ${node}): ${switchErr}` }
    }

    const nextMap = new Map(routesMap)
    nextMap.set(id, { mode: normMode, group: switchedGroup || group, node: normMode === 'node' ? node : '' })
    routesMap = nextMap
    persistRoutes()

    const mixedPort = snap.mixedPort || activeMeta?.mixedPort || 7897
    const effectiveProxyUrl = normMode === 'direct'
      ? ''
      : (snap.dedicatedListenersReady && normMode === 'node')
        ? `http://127.0.0.1:${spec.port}`
        : `http://127.0.0.1:${mixedPort}`

    // 仅通知外部清空该 Agent 所属代理端口的旧空闲隧道池与租约世代，绝不波及其他 Agent！
    runtimeDeps.onRouteChanged?.({ agent: id, mode: normMode, group: switchedGroup, node, proxyUrl: effectiveProxyUrl })
    const updated = await refreshTopology(true)
    return { ok: true, agent: id, mode: normMode, group: switchedGroup, node, proxyUrl: effectiveProxyUrl, status: updated }
  }

  function setAgentRoute(params = {}) {
    const id = String(params.agent || '').toLowerCase()
    if (!id) return setAgentRouteImpl(params)
    const prev = routeQueues.get(id) || Promise.resolve()
    const next = prev.catch(() => {}).then(() => setAgentRouteImpl(params))
    routeQueues.set(id, next)
    next.finally(() => {
      if (routeQueues.get(id) === next) routeQueues.delete(id)
    })
    return next
  }

  async function pingNodes({ nodes = [], group = '' } = {}) {
    const snap = await refreshTopology(false)
    if (!snap.connected || !activeEndpoint) {
      return { ok: false, error: 'Mihomo 控制器未在线', delays: {} }
    }
    let targets = Array.isArray(nodes) && nodes.length ? nodes : []
    if (!targets.length && group) {
      const g = snap.groups.find((x) => x.name === group)
      if (g) targets = g.all.filter((n) => !SKIP_NODE_NAMES.has(n))
    }
    if (!targets.length) targets = snap.nodes.map((n) => n.name)
    const delays = await pingMihomoNodes(activeEndpoint, targets)
    for (const [k, v] of Object.entries(delays)) {
      if (typeof v === 'number') delayCache.set(k, v)
    }
    const updated = await refreshTopology(true)
    return { ok: true, delays, status: updated }
  }

  return {
    name: 'clash-mihomo',
    displayName: 'Clash Verge / Mihomo 路由',
    description: '免配置直连 Clash Verge Named Pipe 控制器 · 支持为 Antigravity / Codex / DSH / Claude / MiniMax 分别指定独立代理节点与一键测速',
    category: 'core',
    version: '21.0.0',
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></svg>',
    inject: { required: ['ui'], optional: ['http'] },
    provides: ['mihomo'],
    reportProxyFailure,
    getMetrics() {
      return {
        connected: Boolean(lastSnapshot?.connected),
        nodes: lastSnapshot?.nodes?.length || 0,
        dedicated: Boolean(lastSnapshot?.dedicatedListenersReady),
      }
    },
    apply(ctx) {
      const api = Object.freeze({
        getStatus: (force = false) => refreshTopology(force),
        resolveProxyForAgent,
        reportProxyFailure,
        setAgentRoute,
        pingNodes,
        installListeners: () => {
          const meta = activeMeta || { scriptPath: '' }
          const r = installVergeListenersScript(meta.scriptPath)
          lastFetchAt = 0
          return r
        },
        uninstallListeners: () => {
          const meta = activeMeta || { scriptPath: '' }
          const r = uninstallVergeListenersScript(meta.scriptPath)
          lastFetchAt = 0
          return r
        },
      })
      ctx.provide('mihomo', api)

      const http = (() => { try { return ctx.http } catch { return null } })()
      const log = typeof runtimeDeps.log === 'function' ? runtimeDeps.log : () => {}
      const maxAdminBodyBytes = Number(runtimeDeps.maxAdminBodyBytes || 2 * 1024 * 1024)
      if (http?.route) {
        ctx.effect(() => http.route('GET', '/__alice/mihomo/status', async ({ req, res, reqUrl, allowTs, sendJson }) => {
          const data = await api.getStatus(reqUrl.includes('force=1'))
          return sendJson(req, res, 200, data, allowTs)
        }, { owner: 'clash-mihomo', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/mihomo/route', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const raw = (await readBody(req, maxAdminBodyBytes)).toString('utf8').trim()
            const bodyObj = raw ? JSON.parse(raw) : {}
            const r = await api.setAgentRoute(bodyObj)
            if (r.ok) log(`MIHOMO-ROUTE agent=${r.agent} mode=${r.mode} group=${r.group || '-'} node=${r.node || 'auto'}`)
            return sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
          } catch (e) {
            return sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
          }
        }, { owner: 'clash-mihomo', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/mihomo/ping', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const raw = (await readBody(req, maxAdminBodyBytes)).toString('utf8').trim()
            const bodyObj = raw ? JSON.parse(raw) : {}
            const r = await api.pingNodes(bodyObj)
            return sendJson(req, res, r.ok ? 200 : 502, r, allowTs)
          } catch (e) {
            return sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
          }
        }, { owner: 'clash-mihomo', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/mihomo/install-listeners', async ({ req, res, allowTs, sendJson }) => {
          const r = api.installListeners()
          const status = await api.getStatus(true)
          if (r.ok) log('MIHOMO-LISTENERS-INSTALL ok=true')
          return sendJson(req, res, r.ok ? 200 : 400, { ...r, status }, allowTs)
        }, { owner: 'clash-mihomo', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/mihomo/uninstall-listeners', async ({ req, res, allowTs, sendJson }) => {
          const r = api.uninstallListeners()
          const status = await api.getStatus(true)
          if (r.ok) log('MIHOMO-LISTENERS-UNINSTALL ok=true')
          return sendJson(req, res, r.ok ? 200 : 400, { ...r, status }, allowTs)
        }, { owner: 'clash-mihomo', auth: 'admin' }))
      }

      // 异步预热一次拓扑快照，不阻塞微内核启动
      refreshTopology(false).catch(() => {})

      ctx.effect(() => ctx.ui.registerStatusPill({
        id: 'clash-mihomo.status',
        owner: 'clash-mihomo',
        label: 'Mihomo 节点路由',
        value: '按 Agent 分流就绪',
        tone: 'ok',
        order: 18,
      }))

      ctx.effect(() => ctx.ui.registerCommand({
        id: 'clash-mihomo.open',
        owner: 'clash-mihomo',
        title: '配置单 Agent 专属 Clash / Mihomo 节点',
        subtitle: 'Antigravity / Codex / DSH / Claude 独立节点分流与延迟测速',
        tab: 'network',
      }))

      ctx.effect(() => ctx.ui.registerCard({
        id: 'clash-mihomo.card',
        owner: 'clash-mihomo',
        title: 'Clash Verge Rev / Mihomo 轻量化节点插件',
        subtitle: '原生 Named Pipe 直连 verge-mihomo · 支持 5 端独立 Listener 并发分流与 4 并发延迟测速',
        badge: 'MIHOMO',
        badgeTone: 'accent',
        order: 3,
        fields: [
          { label: '控制通道', value: 'Named Pipe / Unix Socket / TCP 自动回退', tone: 'ok' },
          { label: '单 Agent 分流', value: 'Anti :17891 · Codex :17892 · DSH :17893 · Claude :17894', tone: 'accent' },
          { label: '零外部依赖', value: '纯 Node.js node:http 管道直连', tone: 'ok' },
        ],
        actions: [
          { id: 'mihomo-enable-multi', label: '启用 5 端并发分流脚本', endpoint: '/__alice/mihomo/install-listeners', method: 'POST' },
          { id: 'mihomo-ping', label: '⚡ 节点批量测速', endpoint: '/__alice/mihomo/ping', method: 'POST' },
        ],
      }, 'clash-mihomo'))
    },
  }
}
