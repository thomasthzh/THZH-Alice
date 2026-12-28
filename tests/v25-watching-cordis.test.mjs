/**
 * THZH：上吧爱丽丝！v25.0 — AliceIsWatching v2.0 Cordis Plugin #10 & Marketplace Integration Tests
 *
 * STRICT SAFETY:
 *  - Uses ephemeral loopback mock HTTP servers (port 0) and mkdtempSync temp directories ONLY.
 *  - NEVER touches live 127.0.0.1:50100, live ~/.dsh, or live ~/.alice-watching.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createAliceKernel } from '../src/kernel/cordis.mjs'
import { createPluginLoader } from '../src/kernel/plugin-loader.mjs'
import { createHttpRouter } from '../src/core/control-plane/http-router.mjs'
import { createUiRegistry } from '../src/kernel/ui-registry.mjs'
import { mountOfficialPlugins } from '../src/plugins/index.mjs'
import { createWatchingPlugin } from '../src/plugins/watching/index.mjs'
import { createHostSupervisor } from '../src/plugins/watching/host-supervisor.mjs'
import {
  assertLoopbackHost,
  buildCanonicalPathAndQuery,
  buildCanonicalSigningString,
  createWatchingIpcClient,
  readLocalAdminAuth,
  sanitizeDeviceList,
  signRequestHeaders,
} from '../src/plugins/watching/ipc-client.mjs'
import { buildQrMatrix, renderQrSvg } from '../src/plugins/watching/qr-svg.mjs'
import {
  ART_ASSETS_VERSION,
  ICONS,
  MARKS,
  SCENES,
} from '../src/plugins/watching/art-assets.mjs'
import {
  isSafeSvgDescriptor,
  projectControlAxis,
  projectReceiptAxis,
  projectTransportAxis,
} from '../src/plugins/watching/ui-meta.mjs'
import {
  buildServeCommandHint,
  inspectTailscale,
  parseTailscaleServeStatusJson,
  parseTailscaleStatusJson,
} from '../src/plugins/watching/tailscale.mjs'
import {
  comparePackageVersions,
  parseWindowsAppsRegistryOutput,
  resolveCodexCommand,
} from '../src/plugins/watching/codex-resolver.mjs'
import {
  inspectWatchingDshBridge,
  installWatchingDshBridge,
  uninstallWatchingDshBridge,
} from '../src/plugins/watching/dsh-live-bridge.mjs'
import {
  inspectAgHooks,
  installAgHooks,
  uninstallAgHooks,
} from '../src/plugins/watching/ag-hook-installer.mjs'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const ALICE_ROOT = resolve(TEST_DIR, '..')
const MARKETPLACE_PLUGIN_DIR = resolve(ALICE_ROOT, '..', 'THZH-Alice-Marketplace', 'plugins', 'alice-watching')
const PROTOCOL_SCHEMA_PATH = 'H:\\THZH-Profile-Hub\\projects\\alice-is-watching\\repo\\protocol\\v2\\schema.json'

function startMockGoHost({ expectedAdminToken = '' } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  const machineId = createHash('sha256').update(rawPub).digest('hex')
  const pkB64 = rawPub.toString('base64url')
  let revoked = []
  let requestHits = 0
  let lastPairBody = null

  const server = createServer((req, res) => {
    requestHits++
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    res.setHeader('x-aw-server-time-ms', String(Date.now()))
    if (req.method === 'GET' && url.pathname === '/v2/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ protocol: 'v2', ok: true }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/v2/devices') {
      if (expectedAdminToken && req.headers['x-aw-local-admin'] !== expectedAdminToken) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'unauthorized', message: 'missing local admin token' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        devices: [
          {
            deviceId: 'dev_pixel9_001',
            deviceName: 'Pixel 9 Pro',
            platform: 'android',
            keyAlg: 'ecdsa-p256',
            pubKey: 'SENSITIVE_PUBKEY_SHOULD_NOT_LEAK_INTO_UI',
            acl: { agents: ['codex', 'dsh', 'antigravity'], sessionAllowlist: ['*'], allowWrite: true, allowApprove: true, allowDeviceAdmin: false },
            pairedAtMs: 1766700000000,
            revokedAtMs: null,
          },
        ],
      }))
      return
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/v2/devices/')) {
      const id = decodeURIComponent(url.pathname.slice('/v2/devices/'.length))
      revoked.push(id)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, revoked: id }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/v2/admin/pair-uri') {
      if (expectedAdminToken && req.headers['x-aw-local-admin'] !== expectedAdminToken) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'unauthorized', message: 'missing X-AW-Local-Admin' }))
        return
      }
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try { lastPairBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { lastPairBody = {} }
        const nonce = 'testNonce1234567890abcd'
        const ttl = Math.min(60, Math.max(1, Number(lastPairBody?.ttlSeconds || 60)))
        const exp = Math.floor(Date.now() / 1000) + ttl
        const canonicalUrl = String(lastPairBody?.baseUrl || 'https://thzh-270kp.tailb8f499.ts.net')
        const alias = 'thzh-270kp'
        const os = 'win'
        const payloadStr = `alicewatch-pair-v2\n${canonicalUrl}\n${machineId}\n${nonce}\n${exp}\n${alias}\n${os}`
        const sig = cryptoSign(null, Buffer.from(payloadStr, 'utf8'), privateKey).toString('base64url')
        const uri = `alicewatch://pair?v=2&u=${encodeURIComponent(canonicalUrl)}&fp=${machineId}&pk=${pkB64}&n=${nonce}&exp=${exp}&a=${encodeURIComponent(alias)}&os=${os}&sig=${sig}`
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ uri, expiresAtMs: exp * 1000 }))
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 'not_found', message: 'not found' }))
  })

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolvePromise({
        server,
        port: addr.port,
        machineId,
        getHits: () => requestHits,
        getRevoked: () => revoked,
        getLastPairBody: () => lastPairBody,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

// ============================================================
// 1. 100-Round Builtin Reload LIFO Teardown + Zero Leaks + Domain Isolation
// ============================================================
test('v25 watching Cordis #10: 100 rounds start/stop/reload LIFO teardown with 0 leaked routes/timers/UI handles', async () => {
  const mockHost = await startMockGoHost()
  const tmpState = mkdtempSync(join(tmpdir(), 'alice-v25-reload-'))
  try {
    const kernel = createAliceKernel({ log: () => {} })
    const httpRouter = createHttpRouter({ log: () => {} })
    const uiRegistry = createUiRegistry()
    kernel.root.provide('http', httpRouter, { sealed: true })
    kernel.root.provide('ui', uiRegistry, { sealed: true })
    kernel.root.provide('radar', { name: 'mock-radar' })

    const loader = createPluginLoader({
      kernel,
      stateDir: tmpState,
      pluginsDir: join(tmpState, 'ext'),
      log: () => {},
    })

    const plugin = createWatchingPlugin({
      watchingHostPort: mockHost.port,
      watchingPollIntervalMs: 5000,
      disableWatchingProbe: false,
      tailscaleExecFile: (_cmd, _args, _opts, cb) => cb(new Error('disabled-in-test')),
      log: () => {},
    })

    loader.registerBuiltin(plugin, { defaultEnabled: true })
    kernel.flush()

    // Verify mounted resources across all isolated domains (Core + UI + HTTP + Radar)
    assert.ok(httpRouter.listRoutes().some((r) => r.owner === 'watching' && r.pathPattern === '/__alice/watching/status'))
    const watchingSvc = kernel.root.get('watching')
    assert.ok(watchingSvc, 'watching kernel service should be provided')
    assert.equal(watchingSvc.version, '2.1.0')
    assert.equal(plugin.getMetrics().radarLeaseAttached, true)

    // Domain isolation: disposing radar service does NOT tear down watching HTTP routes or supervisor
    const radarDisposer = kernel.root.provide('radar', { name: 'mock-radar-2' })
    kernel.flush()
    radarDisposer()
    kernel.flush()
    assert.ok(httpRouter.listRoutes().some((r) => r.owner === 'watching' && r.pathPattern === '/__alice/watching/status'))
    assert.ok(kernel.root.get('watching'), 'watching core service must survive radar churn')

    // 100 rounds stop -> start reload
    for (let i = 0; i < 100; i++) {
      const stopRes = loader.stopPlugin('watching')
      assert.equal(stopRes.ok, true, `round ${i} stop failed`)
      await watchingSvc.whenClosed()

      // Every route owned by watching MUST be gone immediately after stop!
      const leakedRoutes = httpRouter.listRoutes().filter((r) => r.owner === 'watching')
      assert.equal(leakedRoutes.length, 0, `round ${i} leaked routes: ${leakedRoutes.length}`)

      const metricsStopped = plugin.getMetrics()
      assert.equal(metricsStopped.activeTimers, 0, `round ${i} leaked timers`)
      assert.equal(metricsStopped.inflightRequests, 0, `round ${i} leaked inflight requests`)

      const startRes = loader.startPlugin('watching')
      assert.equal(startRes.ok, true, `round ${i} start failed`)
      kernel.flush()
    }

    // Final stop and verify external mock Go Host is STILL alive (Attach mode NEVER kills external Host!)
    loader.stopPlugin('watching')
    await watchingSvc.whenClosed()
    assert.equal(httpRouter.listRoutes().filter((r) => r.owner === 'watching').length, 0)
    assert.equal(mockHost.server.listening, true, 'External Go Host MUST still be listening after plugin stop!')

    const ipcCheck = createWatchingIpcClient({ port: mockHost.port })
    const h = await ipcCheck.probeHealth()
    ipcCheck.close()
    assert.equal(h.ok, true, 'External Go Host must remain healthy after Attach plugin dispose')
  } finally {
    await mockHost.close()
    rmSync(tmpState, { recursive: true, force: true })
  }
})

// ============================================================
// 2. Attach Mode vs Supervise Mode + P0-07 Fault Quarantine & Explicit Recovery
// ============================================================
test('v25 host-supervisor: Attach never kills external host; Supervise kills own child & quarantines after 3 crashes', async () => {
  const mockHost = await startMockGoHost()
  const tmpBinDir = mkdtempSync(join(tmpdir(), 'alice-v25-sup-'))
  const fakeBin = join(tmpBinDir, 'AliceIsWatchingHost.exe')
  writeFileSync(fakeBin, 'stub', 'utf8')

  try {
    // A. Attach mode
    const attachSup = createHostSupervisor({
      port: mockHost.port,
      hostBinary: fakeBin,
      autoSpawn: true,
      pollIntervalMs: 0,
    })
    const st1 = await attachSup.start()
    assert.equal(st1.mode, 'attach')
    assert.equal(st1.transportState, 'live-connected')
    assert.equal(st1.hasOwnedChild, false)
    await attachSup.stop()
    assert.equal(mockHost.server.listening, true)

    // B. Supervise mode on unused port with controllable mock child
    const spawnedChildren = []
    const fakeSpawn = () => {
      const child = new EventEmitter()
      child.pid = 42000 + spawnedChildren.length
      child.exitCode = null
      child.killed = false
      child.kill = () => {
        child.killed = true
        child.exitCode = 0
        setImmediate(() => child.emit('exit', 0))
      }
      spawnedChildren.push(child)
      return child
    }

    // Bind and immediately close to get an unreachable loopback port
    const deadPort = await new Promise((r) => {
      const s = createServer()
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port
        s.close(() => r(p))
      })
    })

    const sup = createHostSupervisor({
      port: deadPort,
      hostBinary: fakeBin,
      autoSpawn: true,
      pollIntervalMs: 0,
      probeTimeoutMs: 300,
      spawnImpl: fakeSpawn,
    })

    const stSpawn = await sup.start()
    assert.equal(stSpawn.mode, 'supervise')
    assert.equal(stSpawn.hasOwnedChild, true)
    assert.equal(spawnedChildren.length, 1)

    // Stop kills own child cleanly and awaits exit
    await sup.stop()
    assert.equal(spawnedChildren[0].killed, true)
    assert.equal(sup.getState().hasOwnedChild, false)

    // C. Fault quarantine after 3 crashes within 60s -> explicit recover() required
    const supQ = createHostSupervisor({
      port: deadPort,
      hostBinary: fakeBin,
      autoSpawn: true,
      pollIntervalMs: 0,
      probeTimeoutMs: 300,
      spawnImpl: fakeSpawn,
    })
    await supQ.start()
    for (let i = 0; i < 3; i++) {
      const c = spawnedChildren[spawnedChildren.length - 1]
      c.exitCode = 1
      c.emit('exit', 1)
      if (i < 2) {
        // Trigger next restart attempt via stop+start
        await supQ.stop()
        await supQ.start()
      }
    }
    assert.equal(supQ.getState().quarantined, true, '3 rapid crashes must quarantine supervisor')
    assert.equal(supQ.getState().mode, 'quarantined')

    // Silent restart MUST NOT clear quarantine!
    await supQ.stop()
    await supQ.start()
    assert.equal(supQ.getState().quarantined, true, 'Quarantine must persist until explicit recover()')

    // Explicit recover clears quarantine
    await supQ.recover()
    assert.equal(supQ.getState().quarantined, false)
    await supQ.stop()
  } finally {
    await mockHost.close()
    rmSync(tmpBinDir, { recursive: true, force: true })
  }
})

// ============================================================
// 3. Codex HKCU WindowsApps Resolver Precedence & Parsing
// ============================================================
test('v25 codex-resolver: explicit > env > PATH (.exe > .cmd) > HKCU WindowsApps highest version', () => {
  const sampleReg = [
    'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1001.1000.0_x64__2p2nqsd0c76g0',
    '    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1001.1000.0_x64__2p2nqsd0c76g0',
    '',
    'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0',
    '    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0',
    '',
    'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\Microsoft.WindowsTerminal_1.21.0.0_x64__8wekyb3d8bbwe',
    '    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.21.0.0_x64__8wekyb3d8bbwe',
  ].join('\r\n')

  assert.ok(comparePackageVersions('26.1218.6710.0', '26.1001.1000.0') > 0)
  const parsed = parseWindowsAppsRegistryOutput(sampleReg)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].version, '26.1218.6710.0')
  assert.ok(parsed[0].codexExe.endsWith('codex.exe'))

  // 1. Explicit wins
  const r1 = resolveCodexCommand({ explicitBin: 'D:\\custom\\codex.exe', env: { CODEX_PATH: 'E:\\env\\codex.exe' }, platform: 'win32' })
  assert.equal(r1.source, 'explicit')
  assert.equal(r1.cmd, 'D:\\custom\\codex.exe')

  // 2. Env wins over PATH & HKCU
  const r2 = resolveCodexCommand({ env: { CODEX_PATH: 'E:\\env\\codex.exe', PATH: 'C:\\bin' }, platform: 'win32', pathExists: () => true })
  assert.equal(r2.source, 'env')
  assert.equal(r2.cmd, 'E:\\env\\codex.exe')

  // 3. PATH .exe preferred over .cmd
  const r3 = resolveCodexCommand({
    env: { PATH: 'C:\\bin1;C:\\bin2' },
    platform: 'win32',
    pathExists: (p) => p.endsWith('bin2\\codex.exe') || p.endsWith('bin1\\codex.cmd'),
  })
  assert.equal(r3.source, 'path-exe')
  assert.ok(r3.cmd.endsWith('bin2\\codex.exe'))

  // 4. HKCU AppModel fallback when not on PATH
  const r4 = resolveCodexCommand({
    env: { PATH: 'C:\\empty' },
    platform: 'win32',
    pathExists: (p) => p.includes('26.1218.6710.0') && p.endsWith('codex.exe'),
    execFileSyncFn: () => sampleReg,
  })
  assert.equal(r4.source, 'windowsapps-hkcu')
  assert.equal(r4.version, '26.1218.6710.0')
  assert.ok(r4.cmd.includes('OpenAI.Codex_26.1218.6710.0'))
})

// ============================================================
// 4. DSH Bridge & AG Hooks TempDir Atomic Install/Uninstall (Zero Live Mutation)
// ============================================================
test('v25 dsh-live-bridge & ag-hook-installer: dry-run guard, atomic merge, lossless uninstall in temp dirs', () => {
  const tmpDsh = mkdtempSync(join(tmpdir(), 'alice-v25-dsh-'))
  const tmpWs = mkdtempSync(join(tmpdir(), 'alice-v25-ag-'))
  try {
    // Prepare mock DSH profile
    const profileDir = join(tmpDsh, 'profiles', 'desktop')
    mkdirSync(profileDir, { recursive: true })
    const origYaml = '- id: webserver\n  config:\n    port: 19387\n'
    writeFileSync(join(profileDir, 'cordis.patch.yml'), origYaml, 'utf8')
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-desktop', dependencies: {} }, null, 2), 'utf8')

    // Dry-run without confirm does NOT mutate
    const dry = installWatchingDshBridge({ dshHome: tmpDsh, hostPort: 47821, apply: true, confirm: false })
    assert.equal(dry.dryRun, true)
    assert.equal(existsSync(join(tmpDsh, 'plugins', 'alice-watching-dsh')), false)

    // Confirmed install writes atomically
    const inst = installWatchingDshBridge({ dshHome: tmpDsh, hostPort: 47821, apply: true, confirm: true })
    assert.equal(inst.ok, true)
    assert.equal(inst.inspection.tier, 'tier1-bridge-wired')
    assert.equal(existsSync(join(tmpDsh, 'plugins', 'alice-watching-dsh', 'index.mjs')), true)
    assert.ok(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8').includes('port: 19387'))

    // Uninstall restores cleanly
    const uninst = uninstallWatchingDshBridge({ dshHome: tmpDsh, hostPort: 47821, apply: true, confirm: true })
    assert.equal(uninst.ok, true)
    assert.equal(uninst.inspection.pluginInstalled, false)
    assert.equal(uninst.inspection.hasBlock, false)
    assert.ok(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8').includes('port: 19387'))

    // AG Hooks: preserve existing user hooks
    mkdirSync(join(tmpWs, '.agents'), { recursive: true })
    writeFileSync(join(tmpWs, '.agents', 'hooks.json'), JSON.stringify({
      version: 1,
      hooks: [{ id: 'user-lint', event: 'PostEdit', command: 'npm', args: ['run', 'lint'] }],
    }, null, 2), 'utf8')

    assert.equal(inspectAgHooks(tmpWs).hookInstalled, false)
    const agDry = installAgHooks(tmpWs, { hostPort: 47821, apply: true, confirm: false })
    assert.equal(agDry.dryRun, true)

    const agInst = installAgHooks(tmpWs, { hostPort: 47821, apply: true, confirm: true })
    assert.equal(agInst.ok, true)
    assert.equal(agInst.inspection.hookInstalled, true)
    assert.equal(agInst.inspection.totalHooks, 2)

    // Idempotent second install does not duplicate
    const agInst2 = installAgHooks(tmpWs, { hostPort: 47821, apply: true, confirm: true })
    assert.equal(agInst2.inspection.totalHooks, 2)

    // Uninstall preserves user hook
    const agUn = uninstallAgHooks(tmpWs, { apply: true, confirm: true })
    assert.equal(agUn.ok, true)
    assert.equal(agUn.inspection.hookInstalled, false)
    assert.equal(agUn.inspection.totalHooks, 1)
    const afterDoc = JSON.parse(readFileSync(join(tmpWs, '.agents', 'hooks.json'), 'utf8'))
    assert.equal(afterDoc.hooks[0].id, 'user-lint')
  } finally {
    rmSync(tmpDsh, { recursive: true, force: true })
    rmSync(tmpWs, { recursive: true, force: true })
  }
})

// ============================================================
// 5. Tailscale Inspect-Only Parser & Funnel Rejection
// ============================================================
test('v25 tailscale: parses CertDomains + stripped Self.DNSName, detects Serve & blocks Funnel', async () => {
  const statusJson = JSON.stringify({
    BackendState: 'Running',
    CertDomains: ['thzh-270kp.tailb8f499.ts.net'],
    Self: {
      HostName: 'thzh-270kp',
      DNSName: 'thzh-270kp.tailb8f499.ts.net.',
      TailscaleIPs: ['100.69.96.99'],
      Online: true,
    },
    Peer: {
      p1: { Online: true },
      p2: { Online: false },
    },
  })

  const st = parseTailscaleStatusJson(statusJson)
  assert.equal(st.tailscaleRunning, true)
  assert.equal(st.dnsName, 'thzh-270kp.tailb8f499.ts.net')
  assert.equal(st.onlinePeers, 1)
  assert.equal(st.peerCount, 2)

  // Normal Serve config
  const serveOk = parseTailscaleServeStatusJson(JSON.stringify({
    Web: {
      'thzh-270kp.tailb8f499.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:47821' } },
      },
    },
  }), 47821, st.dnsName)
  assert.equal(serveOk.serveActive, true)
  assert.equal(serveOk.funnelActive, false)
  assert.equal(serveOk.httpsUrl, 'https://thzh-270kp.tailb8f499.ts.net')

  // Funnel enabled -> flagged & rejected!
  const serveFunnel = parseTailscaleServeStatusJson(JSON.stringify({
    AllowFunnel: { 'thzh-270kp.tailb8f499.ts.net:443': true },
    Web: {
      'thzh-270kp.tailb8f499.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:47821' } },
      },
    },
  }), 47821, st.dnsName)
  assert.equal(serveFunnel.funnelActive, true)
  assert.equal(serveFunnel.reason, 'funnel_forbidden')

  const fullInspect = await inspectTailscale({
    targetPort: 47821,
    execFileFn: (_cmd, args, _opts, cb) => {
      if (args[0] === 'status') cb(null, statusJson)
      else cb(null, JSON.stringify({ AllowFunnel: { 'thzh-270kp.tailb8f499.ts.net:443': true }, Web: { 'thzh-270kp.tailb8f499.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:47821' } } } } }))
    },
  })
  assert.equal(fullInspect.funnelActive, true)
  assert.equal(fullInspect.serveActive, false, 'Funnel active must NEVER report serveActive=true')
  assert.ok(buildServeCommandHint(47821).includes('127.0.0.1:47821'))
})

// ============================================================
// 6. Zero-Dep Deterministic QR SVG Matrix & CSP / Zero-Token-Leak
// ============================================================
test('v25 qr-svg: EC Level M matrix validity (3 finders, timing, dark module), CSP safety & no-secret-leak', async () => {
  const sampleUri = 'alicewatch://pair?v=2&u=https%3A%2F%2Fthzh-270kp.tailb8f499.ts.net&fp=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef&pk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&n=bbbbbbbbbbbbbbbbbbbbbb&exp=1766700060&a=thzh-270kp&os=win&sig=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'

  const qr1 = renderQrSvg(sampleUri, { targetWidthPx: 320, quietZone: 4 })
  const qr2 = renderQrSvg(sampleUri, { targetWidthPx: 320, quietZone: 4 })
  assert.equal(qr1.ok, true)
  assert.equal(qr1.ecLevel, 'M')
  assert.equal(qr1.quietZone, 4)
  assert.equal(qr1.svg, qr2.svg, 'QR SVG must be 100% deterministic')

  // Verify 3 finder patterns (7x7 outer ring + 3x3 center) and dark module
  const { size, modules } = buildQrMatrix(sampleUri)
  const assertFinder = (top, left) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const expected = (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)) ? 1 : 0
        assert.equal(modules[top + r][left + c], expected, `Finder mismatch at (${top + r},${left + c})`)
      }
    }
  }
  assertFinder(0, 0)
  assertFinder(0, size - 7)
  assertFinder(size - 7, 0)
  assert.equal(modules[size - 8][8], 1, 'ISO dark module at (4v+9, 8) must be dark')

  // Verify ISO/IEC 18004 Fig. 25 Copy 1 == Copy 2 format info bits (bit 14..0)
  const copy1Bits = [
    modules[8][0], modules[8][1], modules[8][2], modules[8][3], modules[8][4], modules[8][5],
    modules[8][7], modules[8][8], modules[7][8],
    modules[5][8], modules[4][8], modules[3][8], modules[2][8], modules[1][8], modules[0][8],
  ]
  const copy2Bits = [
    modules[size - 1][8], modules[size - 2][8], modules[size - 3][8], modules[size - 4][8],
    modules[size - 5][8], modules[size - 6][8], modules[size - 7][8],
    modules[8][size - 8], modules[8][size - 7], modules[8][size - 6], modules[8][size - 5],
    modules[8][size - 4], modules[8][size - 3], modules[8][size - 2], modules[8][size - 1],
  ]
  assert.deepEqual(copy2Bits, copy1Bits, 'QR format info Copy 2 must match Copy 1 bit-for-bit per ISO/IEC 18004 Fig. 25')

  // Enlarge modal flag when targetWidthPx is too narrow (modulePx < 4)
  const narrow = renderQrSvg(sampleUri, { targetWidthPx: 140, quietZone: 4 })
  assert.equal(narrow.needsEnlargeModal, true)

  // CSP safety: pure SVG black/white only, zero scripts/event handlers/raw URI leak
  assert.ok(qr1.svg.includes('fill="#FFFFFF"'))
  assert.ok(qr1.svg.includes('fill="#000000"'))
  assert.equal(/<script|onload=|onerror=|javascript:|innerHTML/i.test(qr1.svg), false)

  // Verify watching service requestPairingQr calls POST /v2/admin/pair-uri with X-AW-Local-Admin from dataDir/admin.token & Tailscale fallback baseUrl, and NEVER leaks secrets
  const tmpWatchHome = mkdtempSync(join(tmpdir(), 'alice-v25-admin-tok-'))
  const secretAdminTok = 'local_admin_secret_token_do_not_log_98765'
  writeFileSync(join(tmpWatchHome, 'admin.token'), secretAdminTok + '\n', 'utf8')
  const tokAuth = readLocalAdminAuth({ dataDir: tmpWatchHome })
  assert.equal(tokAuth?.ipcHeaderName, 'X-AW-Local-Admin')
  assert.equal(tokAuth?.ipcHeaderValue, secretAdminTok)

  const mockHost = await startMockGoHost({ expectedAdminToken: secretAdminTok })
  const logs = []
  try {
    const kernel = createAliceKernel({ log: () => {} })
    const plugin = createWatchingPlugin({
      watchingHostPort: mockHost.port,
      watchingDataDir: tmpWatchHome,
      watchingPollIntervalMs: 0,
      disableWatchingProbe: true,
      tailscaleExecFile: (_cmd, args, _opts, cb) => {
        if (args[0] === 'status') {
          cb(null, JSON.stringify({ BackendState: 'Running', CertDomains: ['thzh-270kp.tailb8f499.ts.net'], Self: { DNSName: 'thzh-270kp.tailb8f499.ts.net.' } }))
        } else {
          cb(null, JSON.stringify({ Web: { 'thzh-270kp.tailb8f499.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${mockHost.port}` } } } } }))
        }
      },
      log: (m) => logs.push(String(m)),
    })
    const fork = kernel.root.plugin(plugin, {}, { id: 'watching', autoStart: true })
    kernel.flush()
    // Give supervisor one tick to start
    await new Promise((r) => setTimeout(r, 30))
    const watchingSvc = kernel.root.get('watching')
    const qrRes = await watchingSvc.requestPairingQr({ targetWidthPx: 320, ttlSeconds: 45 })
    assert.equal(qrRes.ok, true)
    assert.ok(qrRes.svg.startsWith('<svg '))
    assert.equal(mockHost.getLastPairBody()?.baseUrl, 'https://thzh-270kp.tailb8f499.ts.net')
    assert.equal(mockHost.getLastPairBody()?.ttlSeconds, 45)
    assert.equal(qrRes.uri, undefined, 'Pairing QR API must not echo raw nonce/sig URI')
    assert.equal(JSON.stringify(qrRes).includes('testNonce1234567890abcd'), false)
    assert.equal(JSON.stringify(qrRes).includes(secretAdminTok), false)
    assert.equal(logs.join('\n').includes('testNonce1234567890abcd'), false)
    assert.equal(logs.join('\n').includes(secretAdminTok), false)

    // Verify devices sanitization strips raw pubKey
    const devRes = await watchingSvc.getDevices()
    assert.equal(devRes.ok, true)
    assert.equal(devRes.data.devices.length, 1)
    assert.equal(JSON.stringify(devRes).includes('SENSITIVE_PUBKEY'), false)

    fork.stop()
    await watchingSvc.whenClosed()
  } finally {
    await mockHost.close()
    rmSync(tmpWatchHome, { recursive: true, force: true })
  }
})

// ============================================================
// 7. Protocol v2 Request Signing, Loopback Guard & Canonical Schema Validation
// ============================================================
test('v25 protocol v2: canonical request signature verification, loopback-only enforcement & schema parity', () => {
  assert.equal(assertLoopbackHost('127.0.0.1'), '127.0.0.1')
  assert.throws(() => assertLoopbackHost('100.69.96.99'), /non_loopback_forbidden/)
  assert.throws(() => assertLoopbackHost('0.0.0.0'), /non_loopback_forbidden/)

  assert.equal(
    buildCanonicalPathAndQuery('/v2/stream?sessionId=s1&agent=codex&scope=focus'),
    '/v2/stream?agent=codex&scope=focus&sessionId=s1',
  )
  // ASCII codepoint ordering (B < a, matching Go/Protocol v2 §3, NOT localeCompare!)
  assert.equal(
    buildCanonicalPathAndQuery('/v2/stream?b=1&B=2&a=3&A=4&k=b&k=A'),
    '/v2/stream?A=4&B=2&a=3&b=1&k=A&k=b',
  )

  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const bodyBuf = Buffer.from(JSON.stringify({ action: 'send', text: 'hi' }), 'utf8')
  const headers = signRequestHeaders({
    method: 'POST',
    pathAndQuery: '/v2/commands?b=2&a=1',
    bodyBuf,
    deviceId: 'dev_desktop_01',
    privateKey,
    nowSec: 1766700000,
  })

  const canonical = buildCanonicalSigningString({
    method: 'POST',
    pathAndQuery: '/v2/commands?b=2&a=1',
    timestampSec: headers['X-AW-Timestamp'],
    nonce: headers['X-AW-Nonce'],
    bodySha256: headers['X-AW-Body-SHA256'],
  })
  const okSig = cryptoVerify(
    null,
    Buffer.from(canonical, 'utf8'),
    publicKey,
    Buffer.from(headers['X-AW-Signature'], 'base64url'),
  )
  assert.equal(okSig, true, 'Ed25519 canonical request signature must verify cleanly')

  assert.equal(sanitizeDeviceList([{ deviceId: 'd1', pubKey: 'SECRET' }])[0].pubKey, undefined)

  // Verify canonical Protocol v2 JSON Schema exists and includes core locked $defs
  if (existsSync(PROTOCOL_SCHEMA_PATH)) {
    const schema = JSON.parse(readFileSync(PROTOCOL_SCHEMA_PATH, 'utf8'))
    assert.equal(schema.$id, 'https://alice-is-watching.local/protocol/v2/schema.json')
    for (const defName of ['MachineId', 'HealthResponse', 'PairUriPayload', 'PairRequest', 'PairResponse', 'ServeStatus', 'StreamEvent', 'Receipt', 'ApprovalItem']) {
      assert.ok(schema.$defs?.[defName], `schema.json missing $defs.${defName}`)
    }
  }
})

// ============================================================
// 8. Official #10 Registration, Marketplace Extension Yield & 65th External Reload Cap
// ============================================================
test('v25 official #10 wiring + Marketplace alice-watching graceful yield + 65th external ESM reload cap', async () => {
  const tmpState = mkdtempSync(join(tmpdir(), 'alice-v25-ext-'))
  const extDir = join(tmpState, 'plugins')
  const extPluginDir = join(extDir, 'alice-watching')
  mkdirSync(extPluginDir, { recursive: true })

  try {
    // Copy real Marketplace plugin files (including art-assets.mjs!) into isolated temp plugins dir
    for (const fname of ['alice-plugin.json', 'index.mjs', 'icon.svg', 'README.md', 'art-assets.mjs']) {
      writeFileSync(join(extPluginDir, fname), readFileSync(join(MARKETPLACE_PLUGIN_DIR, fname), 'utf8'), 'utf8')
    }

    const kernel = createAliceKernel({ log: () => {} })
    const httpRouter = createHttpRouter({ log: () => {} })
    const uiRegistry = createUiRegistry()
    kernel.root.provide('http', httpRouter, { sealed: true })
    kernel.root.provide('ui', uiRegistry, { sealed: true })

    const loader = createPluginLoader({
      kernel,
      stateDir: tmpState,
      pluginsDir: extDir,
      log: () => {},
    })

    // Official mount includes watching (#10)
    mountOfficialPlugins(loader, {
      headless: true,
      stateDir: tmpState,
      disableMihomoProbe: true,
      disableWatchingProbe: true,
      log: () => {},
    })
    kernel.flush()
    assert.ok(loader.listPlugins().some((p) => p.id === 'watching' && p.source === 'builtin'))

    // Rescan external -> default desiredEnabled=false (zero execution until enabled)
    await loader.rescanExternal()
    const extMeta = loader.listPlugins().find((p) => p.id === 'alice-watching')
    assert.ok(extMeta, 'alice-watching external plugin should be discovered')
    assert.equal(extMeta.desiredEnabled, false, 'External plugins must default to disabled')

    // Enable external -> yields cleanly because builtin `watching` is active
    const enableRes = await loader.startPlugin('alice-watching')
    kernel.flush()
    assert.equal(enableRes.ok, true)
    assert.equal(kernel.root.get('aliceWatchingExt').isYielded(), true, 'Marketplace extension must yield when builtin watching is active')
    assert.ok(httpRouter.listRoutes().some((r) => r.pathPattern === '/__alice/ext/alice-watching/status'))

    // Verify P0-07 external ESM reload cap (64 max loads -> 65th rejected, NEVER relaxed!)
    const baseSrc = readFileSync(join(extPluginDir, 'index.mjs'), 'utf8')
    let capHit = false
    let capAtRound = -1
    for (let i = 1; i <= 70; i++) {
      writeFileSync(join(extPluginDir, 'index.mjs'), `${baseSrc}\n// rev ${i}\n`, 'utf8')
      const r = await loader.reloadPlugin('alice-watching')
      if (!r.ok && /64|上限|limit|cap/i.test(String(r.error || ''))) {
        capHit = true
        capAtRound = i
        break
      }
    }
    assert.equal(capHit, true, 'External plugin ESM reload MUST hit the 64-load cap and reject the 65th load')
    assert.equal(capAtRound, 64, `Expected 65th total ESM load (reload #64 after initial load #1) to be rejected, got round ${capAtRound}`)

    // Clean stop of builtin watching
    const wSvc = kernel.root.get('watching')
    loader.stopPlugin('watching')
    await wSvc?.whenClosed?.()
  } finally {
    rmSync(tmpState, { recursive: true, force: true })
  }
})

// ============================================================
// 9. v2.1 Native Art: TextEncoder QR Physical Pixel Sizing, 3-Mirror Parity, Whitelist SVG & Honest 3-Axis UI
// ============================================================
test('v25.1 native art P0-04/P0-07: TextEncoder QR physical pixel alignment, 3-mirror SHA-256 parity, SVG whitelist & zero fake green', async () => {
  // 1. qr-svg.mjs MUST NOT use Node Buffer (pure TextEncoder)
  const qrSrc = readFileSync(resolve(ALICE_ROOT, 'src', 'plugins', 'watching', 'qr-svg.mjs'), 'utf8')
  assert.equal(/\bBuffer\b/.test(qrSrc), false, 'qr-svg.mjs must use TextEncoder, zero Buffer references')

  // 2. Physical pixel alignment: p = floor(min(W, H) / N), p < 4 -> needsEnlargeModal & revoke when enlarged
  const uri = 'alicewatch://pair?v=2&u=https%3A%2F%2Fthzh-270kp.tailb8f499.ts.net&fp=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef&pk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&n=bbbbbbbbbbbbbbbbbbbbbb&exp=1766700060&a=thzh-270kp&os=win&sig=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'
  const okQr = renderQrSvg(uri, { targetWidthPx: 400, targetHeightPx: 360, dpr: 1, quietZone: 4 })
  const expectedP = Math.floor(360 / okQr.totalModules)
  assert.equal(okQr.modulePx, expectedP)
  assert.equal(okQr.canRenderQr, true)
  assert.equal(okQr.needsEnlargeModal, false)
  assert.equal(okQr.svgSizePx, okQr.totalModules * expectedP)
  assert.equal(okQr.cssSizePx, okQr.totalModules * expectedP)

  // HiDPI DPR scaling
  const hidpiQr = renderQrSvg(uri, { targetWidthPx: 220, targetHeightPx: 220, dpr: 2, quietZone: 4 })
  const hidpiP = Math.floor((220 * 2) / hidpiQr.totalModules)
  assert.equal(hidpiQr.modulePx, hidpiP)
  assert.equal(hidpiQr.canRenderQr, hidpiP >= 4)
  assert.equal(hidpiQr.cssSizePx, Number(((hidpiQr.totalModules * hidpiP) / 2).toFixed(4)))

  // Too small -> needsEnlargeModal=true, canRenderQr=false; when enlarged=true and still p<4 -> REVOKED (svg='')
  const smallQr = renderQrSvg(uri, { targetWidthPx: 180, targetHeightPx: 180, dpr: 1, quietZone: 4, enlarged: false })
  assert.equal(smallQr.modulePx < 4, true)
  assert.equal(smallQr.needsEnlargeModal, true)
  assert.equal(smallQr.canRenderQr, false)
  assert.equal(smallQr.revoked, false)

  const revokedQr = renderQrSvg(uri, { targetWidthPx: 180, targetHeightPx: 180, dpr: 1, quietZone: 4, enlarged: true })
  assert.equal(revokedQr.revoked, true)
  assert.equal(revokedQr.revokedReason, 'viewport_too_small')
  assert.equal(revokedQr.svg, '', 'Enlarged modal with p < 4 must revoke QR instead of rendering blurry code')

  // 3. 3-Mirror art-assets.mjs byte-identical SHA-256 parity
  const mirror1 = resolve(ALICE_ROOT, 'src', 'plugins', 'watching', 'art-assets.mjs')
  const mirror2 = resolve(MARKETPLACE_PLUGIN_DIR, 'art-assets.mjs')
  const mirror3 = 'H:\\THZH-Profile-Hub\\projects\\alice-is-watching\\repo\\cordis-plugin\\art-assets.mjs'
  const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
  const h1 = sha(mirror1)
  const h2 = sha(mirror2)
  const h3 = sha(mirror3)
  assert.equal(h1, h2, 'Builtin and Marketplace art-assets.mjs SHA-256 must match')
  assert.equal(h1, h3, 'Builtin and Hub repo/cordis-plugin art-assets.mjs SHA-256 must match')
  assert.equal(ART_ASSETS_VERSION, '2.2.0')

  // 4. Every SVG descriptor in ICONS (70), MARKS (10), SCENES (2) passes whitelist check; malicious nodes rejected
  assert.ok(Object.keys(ICONS).length >= 60)
  for (const [k, d] of Object.entries(ICONS)) assert.equal(isSafeSvgDescriptor(d), true, `unsafe icon ${k}`)
  for (const [k, d] of Object.entries(MARKS)) assert.equal(isSafeSvgDescriptor(d), true, `unsafe mark ${k}`)
  for (const [k, d] of Object.entries(SCENES)) assert.equal(isSafeSvgDescriptor(d), true, `unsafe scene ${k}`)
  assert.equal(isSafeSvgDescriptor({ tag: 'script', attrs: {}, children: [] }), false)
  assert.equal(isSafeSvgDescriptor({ tag: 'foreignObject', attrs: {}, children: [] }), false)
  assert.equal(isSafeSvgDescriptor({ tag: 'svg', attrs: { onload: 'alert(1)' }, children: [] }), false)
  assert.equal(isSafeSvgDescriptor({ tag: 'path', attrs: { href: 'javascript:alert(1)' } }), false)

  // 5. P0-07 Zero hardcoded tone:'ok' in watching/index.mjs and Marketplace alice-watching/index.mjs
  const watchingIdxSrc = readFileSync(resolve(ALICE_ROOT, 'src', 'plugins', 'watching', 'index.mjs'), 'utf8')
  const mpIdxSrc = readFileSync(resolve(MARKETPLACE_PLUGIN_DIR, 'index.mjs'), 'utf8')
  assert.equal(/tone\s*:\s*['"]ok['"]|badgeTone\s*:\s*['"]ok['"]/.test(watchingIdxSrc), false, 'watching/index.mjs must not hardcode tone:ok')
  assert.equal(/tone\s*:\s*['"]ok['"]|badgeTone\s*:\s*['"]ok['"]/.test(mpIdxSrc), false, 'Marketplace alice-watching/index.mjs must not hardcode tone:ok')

  // 6. Orthogonal 3-axis projection: transport NEVER emits tone:'ok'; receipt requires full correlated evidence
  assert.equal(projectTransportAxis({ transportState: 'offline' }).tone, 'muted')
  assert.equal(projectTransportAxis({ transportState: 'live-connected', mode: 'attach' }).tone, 'accent')
  assert.equal(projectTransportAxis({ quarantined: true }).tone, 'warn')
  assert.equal(projectControlAxis({ agent: 'unknown', agentState: 'history-only' }).iconId, 'eye_readonly')
  assert.equal(projectControlAxis({ agent: 'antigravity', agentState: 'hook-pending' }).iconId, 'hook')
  assert.equal(projectReceiptAxis({ state: 'accepted', evidenceType: 'approval_recorded' }).tone, 'accent')
  assert.equal(projectReceiptAxis({ state: 'executed', evidenceType: 'turn_completed' }).state, 'unknown', 'Missing machineId/commandId/turnId/sourceEventId must downgrade executed -> unknown')
  assert.equal(
    projectReceiptAxis({
      state: 'executed',
      machineId: 'm1',
      commandId: 'cmd_12345678',
      turnId: 'turn_1',
      sourceEventId: 'ev_1',
      evidenceType: 'turn_completed',
    }).tone,
    'ok',
  )

  // 7. Dynamic UI snapshot updates when supervisor connects (NOT frozen at mount-time offline!)
  const mockHost = await startMockGoHost()
  try {
    const kernel = createAliceKernel({ log: () => {} })
    const uiRegistry = createUiRegistry()
    kernel.root.provide('ui', uiRegistry, { sealed: true })
    const plugin = createWatchingPlugin({
      watchingHostPort: mockHost.port,
      watchingPollIntervalMs: 0,
      disableWatchingProbe: false,
      tailscaleExecFile: (_cmd, _args, _opts, cb) => cb(new Error('disabled-in-test')),
    })
    const fork = kernel.root.plugin(plugin, {}, { id: 'watching', autoStart: true })
    kernel.flush()

    // Wait briefly for supervisor async probe against live mockHost to transition offline -> attach (live-connected)
    await new Promise((r) => setTimeout(r, 80))
    const manifest = uiRegistry.getManifest(kernel.revision)
    const pill = manifest.statusPills.find((p) => p.id === 'watching.status')
    const card = manifest.cards.find((c) => c.id === 'watching.card')
    assert.ok(pill && card, 'watching pill and card must be registered')
    assert.equal(pill.tone, 'accent', 'Connected transport pill uses accent (NEVER fake green ok)')
    assert.equal(card.badge, 'LIVE', 'Dynamic UI card must update from OFFLINE to LIVE on supervisor transition')
    assert.equal(card.badgeTone, 'accent')

    const status = await kernel.root.get('watching').getStatus()
    assert.equal(status.artMeta.version, ART_ASSETS_VERSION)
    assert.equal(isSafeSvgDescriptor(status.artMeta.iconDescriptor), true)
    assert.equal(isSafeSvgDescriptor(status.artMeta.brandMarks.alice), true)

    fork.stop()
    await kernel.root.get('watching')?.whenClosed?.()
    // After stop, UI pill and card must be cleanly disposed (0 leaks!)
    const afterManifest = uiRegistry.getManifest(kernel.revision)
    assert.equal(afterManifest.statusPills.some((p) => p.owner === 'watching'), false)
    assert.equal(afterManifest.cards.some((c) => c.owner === 'watching'), false)
  } finally {
    await mockHost.close()
  }
})
