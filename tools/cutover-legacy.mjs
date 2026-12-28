#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — 旧代实例安全首迁工具（Lite 0 B）
 *
 * 铁律：
 *  - 若旧代 active !== 0（含 busy / null / undefined / 不可达 / 非 Alice），100% 拒绝切换，
 *    原子写入 pending_legacy_maintenance 回执，绝不强杀在途流。
 *  - 默认禁止触碰生产 :50100，除非 CLI 显式携带 --allow-live-50100。
 */
import http from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWriteJson } from '../src/state-store.mjs'
import { recordPendingLegacyUpgrade } from '../src/runtime/supervisor.mjs'

function httpJson(port, path, { method = 'GET', token = '', timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const headers = {}
    if (token) headers['x-alice-token'] = token
    if (method === 'POST') {
      headers['content-type'] = 'application/json'
      headers['content-length'] = '2'
    }
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, timeout: timeoutMs }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          resolve({ ok: res.statusCode === 200, status: res.statusCode, data: JSON.parse(text) })
        } catch {
          resolve({ ok: false, status: res.statusCode, error: 'invalid-json' })
        }
      })
    })
    req.on('error', (err) => resolve({ ok: false, status: 0, error: err?.code || err?.message || 'net-error' }))
    req.on('timeout', () => { try { req.destroy() } catch {}; resolve({ ok: false, status: 0, error: 'timeout' }) })
    if (method === 'POST') req.write('{}')
    req.end()
  })
}

function isAlicePayload(d) {
  if (!d || d.ok !== true) return false
  const svc = String(d.service || '').toLowerCase()
  const name = String(d.name || '')
  return svc.includes('alice') || name.includes('爱丽丝')
}

export async function probeLegacyInstance(port) {
  let r = await httpJson(port, '/__alice/healthz')
  if (!r.ok || !isAlicePayload(r.data)) {
    r = await httpJson(port, '/__alice/alive')
  }
  if (!r.ok || !isAlicePayload(r.data)) {
    return { reachable: false, error: r.error || `http_${r.status}`, info: null }
  }
  return {
    reachable: true,
    info: {
      version: String(r.data.version || r.data.v || 'unknown'),
      pid: Number(r.data.pid || 0),
      active: Object.prototype.hasOwnProperty.call(r.data, 'active') && r.data.active !== null && r.data.active !== undefined
        ? Number(r.data.active)
        : null,
      commitSha: String(r.data.commitSha || ''),
      bundleSha256: String(r.data.bundleSha256 || ''),
    },
  }
}

export async function checkLegacyIdleAndCutover({
  legacyPort,
  legacyToken = '',
  startNewSupervisor = null,
  stateDir = '',
  dryRun = false,
  drainPollMs = 50,
  drainTimeoutMs = 5000,
} = {}) {
  const probe = await probeLegacyInstance(Number(legacyPort))
  if (!probe.reachable || !probe.info) {
    if (stateDir) {
      recordPendingLegacyUpgrade(stateDir, { version: 'unknown', pid: 0, active: null })
    }
    return { ok: false, aborted: true, reason: 'legacy-unreachable-or-foreign', active: null }
  }

  const { active, version, pid } = probe.info
  if (typeof active !== 'number' || !Number.isFinite(active) || active !== 0) {
    if (stateDir) {
      recordPendingLegacyUpgrade(stateDir, { version, pid, active: active === undefined ? null : active })
    }
    return {
      ok: false,
      aborted: true,
      reason: 'legacy-busy-or-unknown',
      legacyVersion: version,
      legacyPid: pid,
      active: Number.isFinite(active) ? active : null,
    }
  }

  if (dryRun) {
    return { ok: true, dryRun: true, legacyVersion: version, legacyPid: pid, active: 0 }
  }

  if (!legacyToken) {
    return { ok: false, aborted: true, reason: 'missing-legacy-token', active: 0 }
  }

  const t0 = Date.now()
  const shut = await httpJson(Number(legacyPort), '/__alice/shutdown', { method: 'POST', token: legacyToken })
  if (!shut.ok) {
    return { ok: false, aborted: true, reason: `shutdown-rejected:${shut.status || shut.error}`, active: 0 }
  }

  const deadline = Date.now() + drainTimeoutMs
  let closed = false
  while (Date.now() < deadline) {
    const check = await probeLegacyInstance(Number(legacyPort))
    if (!check.reachable) {
      closed = true
      break
    }
    await new Promise((r) => setTimeout(r, drainPollMs))
  }
  if (!closed) {
    return { ok: false, aborted: true, reason: 'legacy-port-did-not-close', active: null }
  }

  if (typeof startNewSupervisor !== 'function') {
    const gap = Date.now() - t0
    return { ok: true, cutoverGapMs: gap, legacyVersion: version, started: false }
  }

  await startNewSupervisor(Number(legacyPort))
  let nextProbe = null
  const startDeadline = Date.now() + drainTimeoutMs
  while (Date.now() < startDeadline) {
    const p = await probeLegacyInstance(Number(legacyPort))
    if (p.reachable && (p.info?.version === '24.1.0' || p.info?.version === '24.0.0')) {
      nextProbe = p.info
      break
    }
    await new Promise((r) => setTimeout(r, drainPollMs))
  }
  const cutoverGapMs = Date.now() - t0
  if (!nextProbe) {
    return { ok: false, aborted: false, reason: 'new-supervisor-health-timeout', cutoverGapMs }
  }

  const receipt = {
    schemaVersion: '2.0.0',
    mode: 'legacy_cutover_complete',
    version: nextProbe.version,
    commitSha: nextProbe.commitSha,
    bundleSha256: nextProbe.bundleSha256,
    legacyVersion: version,
    legacyPid: pid,
    cutoverGapMs,
    completedAt: new Date().toISOString(),
  }
  if (stateDir) {
    atomicWriteJson(join(stateDir, 'upgrade-receipt.json'), receipt)
  }
  return { ok: true, cutoverGapMs, receipt }
}

async function main() {
  const args = process.argv.slice(2)
  const getArg = (flag, fallback = '') => {
    const i = args.indexOf(flag)
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback
  }
  const port = Number(getArg('--port', '0'))
  const stateDir = getArg('--state-dir', '')
  const dryRun = args.includes('--dry-run')
  const allowLive = args.includes('--allow-live-50100')

  if (!port || port <= 0) {
    console.error('Usage: node tools/cutover-legacy.mjs --port <PORT> [--dry-run] [--state-dir <DIR>] [--allow-live-50100]')
    process.exit(1)
  }
  if (port === 50100 && !allowLive) {
    console.error('[ABORT] Refusing to touch live :50100 without explicit --allow-live-50100')
    process.exit(2)
  }
  const token = process.env.ALICE_LEGACY_TOKEN || ''
  const res = await checkLegacyIdleAndCutover({ legacyPort: port, legacyToken: token, stateDir, dryRun })
  console.log(JSON.stringify(res, null, 2))
  process.exit(res.ok ? 0 : 1)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error(err); process.exit(1) })
}
