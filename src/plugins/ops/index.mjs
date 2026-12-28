/**
 * THZH：上吧爱丽丝！v23.1 — 功能插件「端口观测·本地服务 (alice-plugin-ops)」
 * 自主接管 GET /__alice/ops、POST /__alice/ops/ignore、POST /__alice/ops/kill、POST /__alice/open
 */
export function createOpsPlugin(runtimeDeps = {}) {
  return {
    name: 'ops',
    displayName: '端口观测·本地服务',
    description: 'Vibe 开发端口可视化地图、PID 聚合多端口树、0.0.0.0 LAN 暴露预警与安全两步终止',
    category: 'feature',
    version: '24.0.0',
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r="1" fill="#fbbf24"/><circle cx="7" cy="17" r="1" fill="#fbbf24"/></svg>',
    inject: { required: ['ui'], optional: ['http'] },
    provides: ['ops'],
    apply(ctx) {
      const ui = ctx.ui
      ctx.provide('ops', runtimeDeps.opsService || {})

      const http = (() => { try { return ctx.http } catch { return null } })()
      const opsSvc = runtimeDeps.opsService || null
      if (http?.route && opsSvc) {
        ctx.effect(() => http.route('GET', '/__alice/ops', async ({ req, res, reqUrl, allowTs, sendJson }) => {
          const force = reqUrl.includes('force=1')
          const includeInternal = reqUrl.includes('internal=1')
          try {
            const snap = await opsSvc.getSnapshot({ force, includeInternal })
            return sendJson(req, res, 200, {
              ...snap,
              ignoredPorts: opsSvc.getIgnoredPorts(),
            }, allowTs)
          } catch (e) {
            return sendJson(req, res, 200, { ok: false, services: [], processGroups: [], internalHidden: 0, ignoredPorts: opsSvc.getIgnoredPorts(), error: e.message }, allowTs)
          }
        }, { owner: 'ops', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/ops/ignore', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const { port: pRaw, ignore } = JSON.parse((await readBody(req)).toString('utf8'))
            const r = opsSvc.setIgnoredPort(pRaw, ignore)
            return sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
          } catch (e) {
            return sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
          }
        }, { owner: 'ops', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/ops/kill', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const { pid, startTime } = JSON.parse((await readBody(req)).toString('utf8'))
            const snap = await opsSvc.getSnapshot({ includeInternal: true })
            const inSnap = (snap?.services || []).find((s) => Number(s.pid) === Number(pid))
            if (!inSnap) {
              return sendJson(req, res, 404, { ok: false, error: 'unknown-pid-not-in-snapshot' }, allowTs)
            }
            if (startTime === undefined || startTime === null || String(startTime).trim() === '') {
              return sendJson(req, res, 400, { ok: false, error: 'missing-start-time' }, allowTs)
            }
            if (inSnap.startTime && String(inSnap.startTime) !== String(startTime)) {
              return sendJson(req, res, 409, { ok: false, error: 'pid-start-time-mismatch' }, allowTs)
            }
            const r = await opsSvc.killProcess(pid, startTime)
            return sendJson(req, res, r.status || (r.ok ? 200 : 400), r.body || r, allowTs)
          } catch (e) {
            return sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
          }
        }, { owner: 'ops', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/open', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const payload = JSON.parse((await readBody(req)).toString('utf8'))
            opsSvc.openTarget(payload)
            return sendJson(req, res, 200, { ok: true }, allowTs)
          } catch (e) {
            return sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
          }
        }, { owner: 'ops', auth: 'admin' }))
      }

      ctx.effect(() => ui.registerTab({
        id: 'ops',
        owner: 'ops',
        no: '02',
        label: '端口与服务',
        shortLabel: '端口',
        title: 'Vibe 端口与服务栈',
        subtitle: 'Vibe 开发端口可视化地图 · PID 聚合多端口树 · 0.0.0.0 LAN 预警与安全两步终止',
        order: 20,
        builtin: true,
      }))
    },
  }
}
