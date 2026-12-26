#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — 市场供应链与钉扎 HTTPS 离线安全取证脚本（Lite 0 B）
 *  1. 执行 THZH-Alice-Marketplace 全部 7 道安全门禁与 validate-registry --release。
 *  2. 验证 pinnedHttpsGet 拒绝明文 HTTP、私有/回环 IP 与 3xx 重定向（Fail-Closed）。
 */
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pinnedHttpsGet } from '../src/net/pinned-https.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const MP_ROOT = join(ROOT, '..', 'THZH-Alice-Marketplace')

let mpGatesOk = false
let releaseValidOk = false
let mpDetail = ''

if (existsSync(MP_ROOT)) {
  try {
    const out = execFileSync(process.execPath, [join(MP_ROOT, 'scripts', 'verify-all.mjs')], { cwd: MP_ROOT, encoding: 'utf8' })
    mpGatesOk = /ALL\s+7|PASS/i.test(out)
    const out2 = execFileSync(process.execPath, [join(MP_ROOT, 'scripts', 'validate-registry.mjs'), '--release'], { cwd: MP_ROOT, encoding: 'utf8' })
    releaseValidOk = /PASS/i.test(out2)
    mpDetail = '7/7 + --release PASS'
  } catch (e) {
    mpDetail = String(e.stderr || e.stdout || e.message).slice(0, 200)
  }
} else {
  mpDetail = 'marketplace-repo-absent'
}

const rPlain = await pinnedHttpsGet('http://example.com/test', {
  lookupFn: (_h, _o, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]),
})
const blockedPlainHttp = !rPlain.ok && /disallowed-protocol/.test(rPlain.error || '')

const rPriv = await pinnedHttpsGet('https://127.0.0.1/registry.json', {
  lookupFn: (_h, _o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
})
const blockedPrivatePin = !rPriv.ok && /loopback|private|blocked|disallowed/i.test(rPriv.error || '')

// Real 302 redirect rejection check against an ephemeral local server (allowHttpForTest only for local unit probe)
const srv = http.createServer((req, res) => {
  res.writeHead(302, { location: 'https://evil.example/payload' })
  res.end()
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
let blockedRedirect = false
try {
  const rRedir = await pinnedHttpsGet(`http://127.0.0.1:${srv.address().port}/registry.json`, {
    allowHttpForTest: true,
    lookupFn: (_h, _o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
  })
  blockedRedirect = !rRedir.ok && rRedir.error === 'redirect-blocked' && rRedir.status === 302
} finally {
  srv.closeAllConnections?.()
  await new Promise((r) => srv.close(r))
}

const mpClientSrc = readFileSync(join(ROOT, 'src', 'kernel', 'marketplace-client.mjs'), 'utf8')
const zeroBareFetch = !/globalThis\.fetch/.test(mpClientSrc)

const ok = mpGatesOk && releaseValidOk && blockedPlainHttp && blockedPrivatePin && blockedRedirect && zeroBareFetch
console.log('MARKET_EGRESS_JSON=' + JSON.stringify({
  ok,
  mpGatesOk,
  releaseValidOk,
  mpDetail,
  blockedPlainHttp,
  blockedPrivatePin,
  blockedRedirect,
  zeroBareFetch,
}))
if (!ok) process.exit(1)
