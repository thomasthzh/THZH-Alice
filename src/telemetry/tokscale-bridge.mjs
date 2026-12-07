/**
 * THZH：上吧爱丽丝！v14.2 — Rust Tokscale 全机跨引擎 Token 监控桥接器
 *
 * 特点：
 *  1. 自动发现本机 Rust 版 tokscale CLI（PATH / ~/.bun/bin / %LOCALAPPDATA%\Programs\Bun\bin / ~/.cargo/bin）。
 *  2. 异步后台调用 `tokscale models --<range> --json --offline --no-spinner`，带 60s 内存 + 磁盘缓存与 singleflight：
 *     - 有历史缓存时 <2ms 立即秒返，并在后台静默增量刷新，绝不阻塞 HTTP/UI！
 *  3. 自动将 60+ 客户端归并映射到统一 Agent 图标标识（antigravity / codex / dsh / minimax / kimi / claude / cursor / ...），
 *     输出按客户端汇总 (byClient) 与按模型明细 (entries)。
 *  4. 若未安装 tokscale，优雅回退至爱丽丝本地代理统计，绝不报错。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { atomicWriteJson, safeLoadJson } from '../state-store.mjs'

const CACHE_TTL_MS = 60 * 1000
const VALID_RANGES = new Set(['today', 'week', 'month', 'all'])

const CLIENT_META = {
  codex: { agent: 'codex', label: 'Codex · Astra' },
  'antigravity-extension': { agent: 'antigravity', label: 'Antigravity' },
  antigravity: { agent: 'antigravity', label: 'Antigravity' },
  'antigravity-cli': { agent: 'antigravity', label: 'Antigravity' },
  dsh: { agent: 'dsh', label: 'DeepSeek Harness' },
  mcode: { agent: 'minimax', label: 'MiniMax · M4' },
  kimi: { agent: 'kimi', label: 'Kimi CLI' },
  claude: { agent: 'claude', label: 'Claude Code' },
  cursor: { agent: 'cursor', label: 'Cursor' },
  gemini: { agent: 'antigravity', label: 'Gemini CLI' },
  workbuddy: { agent: 'other', label: 'WorkBuddy' },
  'devin-cli': { agent: 'other', label: 'Devin CLI' },
  qoder: { agent: 'other', label: 'Qoder' },
  trae: { agent: 'other', label: 'Trae IDE' },
}

export function findTokscaleBinary() {
  const home = homedir()
  const isWin = process.platform === 'win32'
  const exeName = isWin ? 'tokscale.exe' : 'tokscale'
  const candidates = [
    process.env.TOKSCALE_BIN || '',
    isWin ? join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'Bun', 'bin', exeName) : '',
    join(home, '.bun', 'bin', exeName),
    join(home, '.cargo', 'bin', exeName),
    '/opt/homebrew/bin/tokscale',
    '/usr/local/bin/tokscale',
  ].filter(Boolean)

  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return exeName // 回退到 PATH
}

function mapClientMeta(rawClient) {
  const key = String(rawClient || 'unknown').toLowerCase()
  return CLIENT_META[key] || { agent: 'other', label: rawClient || 'Other' }
}

/** 规范化 Rust tokscale models --json 输出 */
export function normalizeTokscaleReport(raw, range = 'today') {
  const entriesRaw = Array.isArray(raw?.entries) ? raw.entries : []
  const byClientMap = new Map()
  const entries = []

  for (const e of entriesRaw) {
    const meta = mapClientMeta(e.client)
    const input = Number(e.input || 0)
    const output = Number(e.output || 0)
    const cacheRead = Number(e.cacheRead || 0)
    const cacheWrite = Number(e.cacheWrite || 0)
    const reasoning = Number(e.reasoning || 0)
    const messages = Number(e.messageCount || 0)
    const cost = Number(e.cost || 0)
    const msPer1K = typeof e.performance?.msPer1KTokens === 'number' ? Math.round(e.performance.msPer1KTokens) : null

    entries.push({
      agent: meta.agent,
      client: e.client || meta.agent,
      clientLabel: meta.label,
      model: String(e.model || 'unknown'),
      provider: String(e.provider || ''),
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      messages,
      cost: Number(cost.toFixed(4)),
      msPer1K,
    })

    if (!byClientMap.has(meta.agent)) {
      byClientMap.set(meta.agent, {
        agent: meta.agent,
        label: meta.label,
        input: 0,
        output: 0,
        cacheRead: 0,
        reasoning: 0,
        messages: 0,
        cost: 0,
        models: 0,
      })
    }
    const agg = byClientMap.get(meta.agent)
    agg.input += input
    agg.output += output
    agg.cacheRead += cacheRead
    agg.reasoning += reasoning
    agg.messages += messages
    agg.cost += cost
    agg.models += 1
  }

  entries.sort((a, b) => (b.cost - a.cost) || ((b.input + b.output + b.cacheRead) - (a.input + a.output + a.cacheRead)))
  const byClient = [...byClientMap.values()]
    .map((c) => ({ ...c, cost: Number(c.cost.toFixed(2)) }))
    .sort((a, b) => (b.cost - a.cost) || (b.messages - a.messages))

  return {
    ok: true,
    source: 'tokscale-rust',
    range,
    updatedAt: Date.now(),
    processingTimeMs: Number(raw?.processingTimeMs || 0),
    totals: {
      input: Number(raw?.totalInput || 0),
      output: Number(raw?.totalOutput || 0),
      cacheRead: Number(raw?.totalCacheRead || 0),
      cacheWrite: Number(raw?.totalCacheWrite || 0),
      messages: Number(raw?.totalMessages || 0),
      cost: Number(Number(raw?.totalCost || 0).toFixed(2)),
    },
    byClient,
    entries: entries.slice(0, 24),
  }
}

/** 提取 stdout 中的 JSON 对象（忽略 tokscale 前置 warning 文本行） */
export function parseTokscaleStdout(stdout) {
  const s = String(stdout || '')
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(s.slice(start, end + 1))
  } catch {
    return null
  }
}

export function createTokscaleBridge({ stateDir, onUpdated, disabled = false } = {}) {
  const memCache = new Map() // range -> report
  const inflight = new Map() // range -> Promise
  const binPath = findTokscaleBinary()

  const cacheFile = (range) => (stateDir ? join(stateDir, `tokscale-cache-${range}.json`) : '')

  const loadDiskCache = (range) => {
    const f = cacheFile(range)
    if (!f || !existsSync(f)) return null
    const d = safeLoadJson(f, () => null)
    if (d && d.ok && d.totals) {
      memCache.set(range, d)
      return d
    }
    return null
  }

  const runScan = (range) => {
    if (disabled) return Promise.resolve({ ok: false, source: 'disabled', range, error: 'disabled' })
    if (inflight.has(range)) return inflight.get(range)
    const args = ['models', '--json', '--offline', '--no-spinner']
    if (range === 'today') args.push('--today')
    else if (range === 'week') args.push('--week')
    else if (range === 'month') args.push('--month')

    const p = new Promise((resolve) => {
      execFile(binPath, args, {
        encoding: 'utf8',
        timeout: 25000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }, (err, stdout) => {
        const parsed = parseTokscaleStdout(stdout)
        if (parsed && Array.isArray(parsed.entries)) {
          const report = normalizeTokscaleReport(parsed, range)
          memCache.set(range, report)
          const f = cacheFile(range)
          if (f) { try { atomicWriteJson(f, report) } catch {} }
          onUpdated?.(report)
          resolve(report)
          return
        }
        resolve({
          ok: false,
          source: 'unavailable',
          range,
          updatedAt: Date.now(),
          error: err?.code === 'ENOENT' ? 'tokscale-not-installed' : String(err?.message || 'tokscale-parse-error'),
        })
      })
    }).finally(() => inflight.delete(range))

    inflight.set(range, p)
    return p
  }

  return {
    async getReport(rawRange = 'today', { force = false } = {}) {
      const range = VALID_RANGES.has(rawRange) ? rawRange : 'today'
      const cached = memCache.get(range) || loadDiskCache(range)
      const isFresh = cached && (Date.now() - Number(cached.updatedAt || 0) < CACHE_TTL_MS)

      if (!force && isFresh) {
        return { ...cached, cached: true, refreshing: false }
      }
      if (!force && cached) {
        // 先 0ms 返回磁盘/内存快照，后台静默触发 Rust 重扫，绝不拖慢首屏！
        runScan(range)
        return { ...cached, cached: true, stale: true, refreshing: true }
      }
      if (disabled) {
        return { ok: false, source: 'disabled', range, totals: { input: 0, output: 0, cacheRead: 0, messages: 0, cost: 0 }, byClient: [], entries: [] }
      }
      return runScan(range)
    },
    isRefreshing(range = 'today') {
      return inflight.has(range)
    },
  }
}
