/**
 * THZH：上吧爱丽丝！v24.0 — 市场控制面子路由 (MarketRouter, <= 250L)
 *
 * 契约：
 *  1. 严格使用 reqPathOnly，绝不以 reqUrl=== 误匹配带查询串路径；
 *  2. 所有 POST 变更路由强制 revisionStore.commit('market', expectedRevision) -> 428/400/409；
 *  3. 响应严禁吐出任何本机绝对路径 PII；禁用/回滚/卸载均经由 marketInstaller 事务回执。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { OFFICIAL_MARKETPLACE_KEYS, verifyRegistryEnvelope } from '../../kernel/marketplace-client.mjs'
import { extractExpectedRevision, extractIdempotencyKey } from '../../state-store.mjs'
import { DEFAULT_MAX_ADMIN_BODY_BYTES, readBoundedBody } from '../../transport/body-limits.mjs'

async function parseJsonBody(req) {
  const raw = (await readBoundedBody(req, DEFAULT_MAX_ADMIN_BODY_BYTES)).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

export function createMarketRouter(deps) {
  const { stateDir, revisionStore, getMarketInstaller, sendJson, broadcastSse, say } = deps

  return {
    async handle(req, res, { reqPathOnly, allowTs }) {
      if (!reqPathOnly.startsWith('/__alice/marketplace/')) return false

      if (reqPathOnly === '/__alice/marketplace/catalog' && req.method === 'GET') {
        const installer = getMarketInstaller?.()
        let plugins = []
        let cachedAt = null
        if (installer?.listCatalog) {
          const cat = await installer.listCatalog()
          plugins = Array.isArray(cat?.plugins) ? cat.plugins : []
          cachedAt = cat?.cachedAt || null
        } else {
          const cacheFile = join(stateDir, 'marketplace-catalog.json')
          if (existsSync(cacheFile)) {
            try {
              const cached = JSON.parse(readFileSync(cacheFile, 'utf8'))
              plugins = Array.isArray(cached?.plugins) ? cached.plugins : []
              cachedAt = cached?.cachedAt || null
            } catch {}
          }
        }
        const sanitizedPlugins = plugins.map((p) => {
          if (!p || typeof p !== 'object') return p
          const { iconDataUri, ...rest } = p
          let sha12 = ''
          if (typeof iconDataUri === 'string' && iconDataUri.length > 0) {
            sha12 = createHash('sha256').update(iconDataUri).digest('hex').slice(0, 12)
          } else if (typeof p.integrity?.digest === 'string' && /^[0-9a-f]{1,64}$/i.test(p.integrity.digest)) {
            sha12 = p.integrity.digest.slice(0, 12)
          }
          const hasIcon = Boolean(typeof iconDataUri === 'string' && /^data:image\/(?:svg\+xml|png);base64,/i.test(iconDataUri))
          return {
            ...rest,
            hasIcon,
            iconUrl: hasIcon ? `/__alice/marketplace/icon/${encodeURIComponent(p.id)}${sha12 ? `?v=${sha12}` : ''}` : '',
          }
        })
        sendJson(req, res, 200, {
          ok: true,
          revision: revisionStore.getRevision('market'),
          pinnedKeyIds: OFFICIAL_MARKETPLACE_KEYS.map((k) => k.keyId),
          officialKeysCount: OFFICIAL_MARKETPLACE_KEYS.length,
          securityPolicy: {
            algorithm: 'ed25519',
            integrity: 'sha256',
            dnsPinned: true,
            redirectsAllowed: 0,
            failClosed: true,
          },
          plugins: sanitizedPlugins,
          cachedAt,
        }, allowTs)
        return true
      }

      if (reqPathOnly === '/__alice/marketplace/verify' && req.method === 'POST') {
        let bodyObj
        try {
          bodyObj = await parseJsonBody(req)
        } catch (e) {
          sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs)
          return true
        }
        const result = verifyRegistryEnvelope({
          registryRaw: bodyObj.registryRaw,
          sigEnvelope: bodyObj.sigEnvelope,
          minSeq: Number(bodyObj.minSeq || 0),
          cachedSha256: String(bodyObj.cachedSha256 || ''),
        })
        sendJson(req, res, result.ok ? 200 : 400, result, allowTs)
        return true
      }

      const jobMatch = reqPathOnly.match(/^\/__alice\/marketplace\/jobs\/([a-zA-Z0-9._-]+)$/)
      if (jobMatch && req.method === 'GET') {
        const installer = getMarketInstaller?.()
        if (!installer?.getJob) {
          sendJson(req, res, 503, { ok: false, error: 'installer-unavailable' }, allowTs)
          return true
        }
        const job = installer.getJob(jobMatch[1])
        sendJson(req, res, job ? 200 : 404, job ? { ok: true, job } : { ok: false, error: 'job-not-found' }, allowTs)
        return true
      }

      const actionMap = {
        '/__alice/marketplace/install': 'install',
        '/__alice/marketplace/enable': 'enable',
        '/__alice/marketplace/disable': 'disable',
        '/__alice/marketplace/uninstall': 'uninstall',
        '/__alice/marketplace/rollback': 'rollback',
      }
      const action = actionMap[reqPathOnly]
      if (action && req.method === 'POST') {
        let bodyObj
        try {
          bodyObj = await parseJsonBody(req)
        } catch (e) {
          sendJson(req, res, e.statusCode || 400, { ok: false, error: 'invalid-json' }, allowTs)
          return true
        }
        const installer = getMarketInstaller?.()
        if (!installer) {
          sendJson(req, res, 503, { ok: false, error: 'installer-unavailable' }, allowTs)
          return true
        }
        const expectedRevision = extractExpectedRevision(req, bodyObj)
        const idempotencyKey = extractIdempotencyKey(req, bodyObj)
        const pluginId = String(bodyObj.id || '').trim()
        const cas = await revisionStore.commit('market', expectedRevision, async () => {
          if (action === 'install') return installer.installById ? installer.installById(pluginId, bodyObj.version || '', {}) : installer.installPlugin(bodyObj)
          if (action === 'enable') return installer.enablePlugin(pluginId)
          if (action === 'disable') return installer.disablePlugin(pluginId)
          if (action === 'uninstall') return installer.uninstallPlugin(pluginId)
          return installer.rollbackPlugin(pluginId, bodyObj.targetDigest || '')
        }, { idempotencyKey })
        if (!cas.ok) {
          sendJson(req, res, cas.status, cas, allowTs)
          return true
        }
        const result = cas.data || { ok: false, error: 'empty-installer-result' }
        if (result.ok) {
          say?.(`MARKET-${action.toUpperCase()} id=${pluginId} rev=${cas.revision}`)
          broadcastSse?.('plugins_changed', { kind: 'market', revision: cas.revision, action, id: pluginId })
        }
        sendJson(req, res, result.ok ? 200 : (result.status || 400), {
          ...result,
          revision: cas.revision,
          replayed: Boolean(cas.replayed),
        }, allowTs)
        return true
      }

      sendJson(req, res, 404, { ok: false, error: 'not-found', path: reqPathOnly }, allowTs)
      return true
    },
  }
}
