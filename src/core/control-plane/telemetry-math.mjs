/**
 * THZH：上吧爱丽丝！v23.1 — 控制面遥测定价与聚合数学模块 (TelemetryMath)
 *
 * 从 src/proxy.mjs 原样抽离，确保与既有导出 100% 等价、零行为漂移。
 */
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { localDateKey } from '../../state-store.mjs'

/**
 * v24 5A-1 原始精度事件循环延迟探针（默认 resolution: 1ms，严禁降精度美化 P99）
 */
export function createEventLoopProbe({ resolution = 1, windowMs = 60_000 } = {}) {
  const monitor = monitorEventLoopDelay({ resolution: Math.max(1, Number(resolution) || 1) })
  monitor.enable()
  let lastP99Ms = 0
  const timer = setInterval(() => {
    const snap = Number((monitor.percentile(99) / 1e6).toFixed(2))
    if (Number.isFinite(snap)) lastP99Ms = snap
    monitor.reset()
  }, Math.max(5000, Number(windowMs) || 60_000))
  timer.unref?.()

  const getP99Ms = () => {
    const cur = Number((monitor.percentile(99) / 1e6).toFixed(2))
    return Number.isFinite(cur) && cur > 0 ? cur : lastP99Ms
  }
  const getStats = () => ({
    resolutionMs: Math.max(1, Number(resolution) || 1),
    p50Ms: Number((monitor.percentile(50) / 1e6).toFixed(2)),
    p95Ms: Number((monitor.percentile(95) / 1e6).toFixed(2)),
    p99Ms: getP99Ms(),
    maxMs: Number((monitor.max / 1e6).toFixed(2)),
  })
  const close = () => {
    clearInterval(timer)
    try { monitor.disable() } catch {}
  }
  return { getP99Ms, getStats, reset: () => monitor.reset(), close }
}

/** 语义版本比较：a > b 返回 1，相等返回 0，a < b 返回 -1 */
export function compareSemver(a = '0.0.0', b = '0.0.0') {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0
    const db = pb[i] || 0
    if (da > db) return 1
    if (da < db) return -1
  }
  return 0
}

/**
 * 模型参考公开定价（USD / 1M tokens）与上下文窗口上限，用于对标 ccusage / CodexBar / Tokscale
 * 精准估算等价 API 费用、KV-Cache 省流金额与上下文窗口压力。
 */
export const MODEL_PRICING_TABLE = [
  { re: /opus|claude.*(?:5|4)/i, inPerM: 15.0, cachePerM: 1.5, outPerM: 75.0, ctxLimit: 200000 },
  { re: /sonnet/i, inPerM: 3.0, cachePerM: 0.3, outPerM: 15.0, ctxLimit: 200000 },
  { re: /gpt-6\.[12]-sol/i, inPerM: 2.5, cachePerM: 0.25, outPerM: 10.0, ctxLimit: 500000 },
  { re: /gpt-6\.3-astra|astra|codex/i, inPerM: 2.5, cachePerM: 0.25, outPerM: 10.0, ctxLimit: 272000 },
  { re: /\bo3-pro\b|\bo3\b|\bo4\b|gpt-[56]/i, inPerM: 2.5, cachePerM: 0.25, outPerM: 10.0, ctxLimit: 272000 },
  { re: /minimax-m[34]/i, inPerM: 0.8, cachePerM: 0.08, outPerM: 3.2, ctxLimit: 204800 },
  { re: /gemini-helium(?:-high)?/i, inPerM: 2.0, cachePerM: 0.2, outPerM: 12.0, ctxLimit: 1000000 },
  { re: /gemini-4-neon/i, inPerM: 2.0, cachePerM: 0.2, outPerM: 12.0, ctxLimit: 1000000 },
  { re: /carbon|hydrogen|flash/i, inPerM: 0.5, cachePerM: 0.05, outPerM: 3.0, ctxLimit: 1000000 },
  { re: /\b(?:neon|pro|ultra)\b/i, inPerM: 2.0, cachePerM: 0.2, outPerM: 12.0, ctxLimit: 1000000 },
]

export const DEFAULT_PRICING = { inPerM: 1.25, cachePerM: 0.125, outPerM: 10.0, ctxLimit: 1000000 }

export function getModelPricing(modelName = '') {
  const m = String(modelName || '')
  return MODEL_PRICING_TABLE.find((p) => p.re.test(m)) || DEFAULT_PRICING
}

export function fmtDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '即将刷新'
  const totalMin = Math.ceil(ms / 60000)
  const d = Math.floor(totalMin / 1440)
  const h = Math.floor((totalMin % 1440) / 60)
  const m = totalMin % 60
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

/**
 * 计算对标 ccusage + CodexBar + Tokscale + VibeTrace 的全套实时遥测分析：
 * - 等价 API 费用 & KV-Cache 狂省金额
 * - 近 60 分钟净燃料燃烧率（net tok/min, req/h, $/h）
 * - 当前上下文窗口水位与预警等级
 * - 上游配额重置倒计时 + 步调 Pacing (ahead / on_pace / fast / critical)
 * - 24 小时活跃热力桶
 */
export function computeTelemetryAnalytics(stats, nowMs = Date.now()) {
  let costUsd = 0
  let noCacheCostUsd = 0
  for (const [model, m] of Object.entries(stats?.byModel || {})) {
    const p = getModelPricing(model)
    const inp = Number(m?.input || 0)
    const cached = Math.min(inp, Number(m?.cached || 0))
    const uncached = Math.max(0, inp - cached)
    const gen = Number(m?.output || 0) + Number(m?.thoughts || 0)
    costUsd += (uncached * p.inPerM + cached * p.cachePerM + gen * p.outPerM) / 1e6
    noCacheCostUsd += (inp * p.inPerM + gen * p.outPerM) / 1e6
  }
  const savedUsd = Math.max(0, noCacheCostUsd - costUsd)
  const savedPct = noCacheCostUsd > 0.0001 ? Math.round((savedUsd / noCacheCostUsd) * 100) : 0

  // 滑动 60 分钟燃烧率（只算真正消耗配额的“净燃料”：uncached input + output + thoughts）
  const hist = Array.isArray(stats?.history) ? stats.history : []
  const winMs = 60 * 60 * 1000
  const recent = hist.filter((h) => h && typeof h.at === 'number' && (nowMs - h.at) <= winMs)
  let recentNet = 0
  let recentCost = 0
  for (const h of recent) {
    const p = getModelPricing(h.model)
    const inp = Number(h.input || 0)
    const cached = Math.min(inp, Number(h.cached || 0))
    const uncached = Math.max(0, inp - cached)
    const gen = Number(h.output || 0) + Number(h.thoughts || 0)
    recentNet += uncached + gen
    recentCost += (uncached * p.inPerM + cached * p.cachePerM + gen * p.outPerM) / 1e6
  }
  const spanMin = recent.length >= 2
    ? Math.max(5, Math.min(60, (nowMs - recent[0].at) / 60000))
    : (recent.length === 1 ? 10 : 60)
  const burnNetTokPerMin = recent.length ? Math.round(recentNet / spanMin) : 0
  const burnReqsPerHour = recent.length ? Math.round((recent.length / spanMin) * 60) : 0
  const burnCostPerHour = recent.length ? Number(((recentCost / spanMin) * 60).toFixed(2)) : 0

  // 当前最新一轮上下文窗口填充压力
  let contextGauge = null
  if (stats?.last && Number(stats.last.input || 0) > 0) {
    const lp = getModelPricing(stats.last.model)
    const used = Number(stats.last.input || 0)
    const limit = lp.ctxLimit
    const pct = Math.min(100, Math.round((used / limit) * 100))
    const level = pct >= 80 ? 'critical' : pct >= 55 ? 'warm' : 'healthy'
    contextGauge = { model: stats.last.model || '', used, limit, pct, level }
  }

  // CodexBar 级真实配额卡片：重置倒计时 + 窗口消耗步调 Pacing
  const quotaCards = []
  const quota = stats?.quota
  if (quota && typeof quota === 'object') {
    const pushCard = (groupName, b) => {
      if (!b || typeof b !== 'object') return
      const remFrac = typeof b.remainingFraction === 'number' ? b.remainingFraction
        : (typeof b.remaining === 'number' && typeof b.limit === 'number' && b.limit > 0) ? (b.remaining / b.limit)
        : null
      if (remFrac === null) return
      const pct = Math.max(0, Math.min(100, Math.round(remFrac * 100)))
      const rawWin = String(b.window || b.displayName || b.bucketId || '')
      const is5h = /5\s*h|five|short/i.test(rawWin)
      const isWeek = /week|7\s*d|周/i.test(rawWin)
      const winDurMs = is5h ? 5 * 3600 * 1000 : isWeek ? 7 * 24 * 3600 * 1000 : 0
      const resetMs = b.resetTime ? Date.parse(b.resetTime) : NaN
      const resetInMs = Number.isFinite(resetMs) ? Math.max(0, resetMs - nowMs) : null
      const resetLabel = resetInMs !== null ? fmtDurationShort(resetInMs) : ''
      let pace = 'on_pace'
      let paceLabel = '平稳'
      if (pct <= 12) {
        pace = 'critical'; paceLabel = '告急'
      } else if (winDurMs > 0 && resetInMs !== null && resetInMs <= winDurMs) {
        const elapsedRatio = Math.max(0.02, Math.min(1, 1 - resetInMs / winDurMs))
        const usedRatio = 1 - Math.max(0, Math.min(1, remFrac))
        const delta = usedRatio - elapsedRatio
        if (delta > 0.18 || pct <= 25) { pace = 'fast'; paceLabel = '偏快' }
        else if (delta < -0.1) { pace = 'ahead'; paceLabel = '从容' }
      } else if (pct >= 75) {
        pace = 'ahead'; paceLabel = '充裕'
      }
      const shortWin = is5h ? '5h' : isWeek ? '周额度' : rawWin.slice(0, 12)
      quotaCards.push({
        name: shortWin ? `${groupName} · ${shortWin}` : groupName,
        pct,
        resetInMs,
        resetLabel,
        pace,
        paceLabel,
      })
    }
    if (Array.isArray(quota.groups) && quota.groups.length) {
      for (const g of quota.groups) {
        const gName = String(g?.displayName || g?.groupId || '模型组').replace(/\s*Models$/i, '').replace(/Claude and GPT/i, 'Claude & GPT')
        // 优先 5h 在前、周额度在后，最符合开发者巡检习惯
        const bs = [...(Array.isArray(g?.buckets) ? g.buckets : [])].sort((a, b) => {
          const a5 = /5h|five/i.test(String(a?.window || a?.bucketId || '')) ? 0 : 1
          const b5 = /5h|five/i.test(String(b?.window || b?.bucketId || '')) ? 0 : 1
          return a5 - b5
        })
        for (const b of bs) {
          pushCard(gName, b)
          if (quotaCards.length >= 6) break
        }
      }
    } else {
      const buckets = quota.buckets || quota.models || quota.quotas || (Array.isArray(quota) ? quota : [])
      for (const b of buckets.slice(0, 4)) {
        pushCard(String(b.displayName || b.modelId || b.model || b.name || '配额').replace(/^models\//, ''), b)
      }
    }
  }

  // 24 小时活跃热力桶（优先使用持久化的 stats.hourly，无数据时自动从 history 回填）
  const hourly = Array.from({ length: 24 }, (_, h) => {
    const src = Array.isArray(stats?.hourly) ? stats.hourly[h] : null
    return {
      hour: h,
      requests: Number(src?.requests || 0),
      net: Number(src?.net || 0),
    }
  })
  const hasPersistedHourly = hourly.some((x) => x.requests > 0)
  if (!hasPersistedHourly && hist.length) {
    const todayKey = stats?.date || localDateKey(new Date(nowMs))
    for (const h of hist) {
      if (!h?.at) continue
      const dt = new Date(h.at)
      if (localDateKey(dt) !== todayKey) continue
      const hr = dt.getHours()
      hourly[hr].requests += 1
      hourly[hr].net += Math.max(0, Number(h.input || 0) - Number(h.cached || 0)) + Number(h.output || 0) + Number(h.thoughts || 0)
    }
  }

  const todayCostUsd = Number(costUsd.toFixed(2))
  const lifetimeCostRaw = Number(stats?.total?.costUsd || 0)
  const lifetimeCostUsd = Number((lifetimeCostRaw > 0 ? lifetimeCostRaw : costUsd).toFixed(2))
  return {
    costUsd: todayCostUsd,
    todayCostUsd,
    lifetimeCostUsd,
    noCacheCostUsd: Number(noCacheCostUsd.toFixed(2)),
    savedUsd: Number(savedUsd.toFixed(2)),
    savedPct,
    burnNetTokPerMin,
    burnReqsPerHour,
    burnCostPerHour,
    contextGauge,
    quotaCards,
    hourly,
  }
}
