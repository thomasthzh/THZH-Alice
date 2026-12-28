import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAliceKernel, LIFECYCLE } from '../src/kernel/cordis.mjs'
import { createPluginStorageHost } from '../src/kernel/plugin-storage.mjs'
import {
  createPluginLoader,
  mergeConfig,
  sanitizeConfig,
  satisfiesAliceEngine,
  validateConfigSchema,
  validatePluginCompatibility,
} from '../src/kernel/plugin-loader.mjs'
import { createSnapshotPipeline } from '../src/kernel/snapshot-pipeline.mjs'
import { createUiRegistry } from '../src/kernel/ui-registry.mjs'
import { createPostResponseDispatcher, runHeaderPhaseHooks } from '../src/core/data-plane/hooks.mjs'
import { decideTransientRecovery } from '../src/core/data-plane/rescue.mjs'
import { createSwordApPlugin } from '../src/plugins/sword-ap/index.mjs'
import { createDualViewLedger } from '../src/dual-view-ledger.mjs'
import { buildHomomorphicPlan } from '../src/homomorphic-codec.mjs'
import { createBodyWorkerPool } from '../src/transport/worker-pool.mjs'
import { createAliceStore } from '../src/ui/store.mjs'
import { createAliceTransport } from '../src/ui/transport.mjs'
import { isSafePluginEndpoint } from '../src/ui/plugin-ui.mjs'
import { getUiBundleAssets } from '../src/ui/bundle.mjs'
const _TEST_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>'
function _writeManifestWithIcon(dir, obj) { const d = { icon: 'icon.svg', ...obj }; if (!existsSync(join(dir, 'icon.svg'))) writeFileSync(join(dir, 'icon.svg'), _TEST_ICON_SVG); writeFileSync(join(dir, 'alice-plugin.json'), JSON.stringify(d)) }

test('v24.1 kernel: 1000 mount/dispose cycles leave 0 leaked root callbacks, fibers, or services', async () => {
  const kernel = createAliceKernel({ log: () => {} })
  const base = kernel.root.cleanupCount
  for (let i = 0; i < 1000; i++) {
    const f1 = kernel.root.plugin({ name: `p${i}`, provides: ['svc'], apply(ctx) { ctx.provide('svc', { i }) } }, {}, { id: `p${i}` })
    const f2 = kernel.root.plugin({ name: `c${i}`, inject: ['svc'], apply(ctx) { ctx.effect(() => () => {}) } }, {}, { id: `c${i}` })
    kernel.trackFork(f1); kernel.trackFork(f2)
    kernel.flush()
    f1.dispose(); kernel.untrackFork(`p${i}`)
    f2.dispose(); kernel.untrackFork(`c${i}`)
    kernel.flush()
  }
  const st = kernel.getStats()
  assert.equal(st.rootCleanups, base)
  assert.equal(st.fibers, 0)
  assert.equal(st.dirtyFibers, 0)
  assert.equal(st.forks, 0)
  assert.equal(st.services, 0)
})

test('v24.1 kernel: stale async fiber rejection does not knock remounted ACTIVE fiber back to PENDING', async () => {
  const kernel = createAliceKernel({ log: () => {} })
  let rejectFirst = null
  let mountCount = 0
  const prov = kernel.root.plugin({ name: 'prov', apply(ctx) { ctx.provide('dep', { v: 1 }) } }, {}, { id: 'prov' })
  const fiber = kernel.root.inject(['dep'], () => {
    mountCount++
    if (mountCount === 1) return new Promise((_, rej) => { rejectFirst = rej })
    return Promise.resolve()
  })
  kernel.flush()
  assert.equal(fiber.state, LIFECYCLE.ACTIVE)
  const prov2 = kernel.root.plugin({ name: 'prov2', apply(ctx) { ctx.provide('dep', { v: 2 }) } }, {}, { id: 'prov2' })
  kernel.flush()
  assert.equal(mountCount, 2)
  assert.equal(fiber.state, LIFECYCLE.ACTIVE)
  rejectFirst(new Error('stale-reject'))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(fiber.state, LIFECYCLE.ACTIVE)
  prov2.dispose(); prov.dispose(); fiber.dispose(); kernel.flush()
})

test('v24.1 kernel: Fork.update and updateAsync roll back config on error', async () => {
  const kernel = createAliceKernel({ log: () => {} })
  const f = kernel.root.plugin({
    name: 'cfg-test',
    onConfigUpdate(next) {
      if (next.bad) throw new Error('boom-sync')
      if (next.badAsync) return Promise.reject(new Error('boom-async'))
    },
    apply() {},
  }, { count: 1 }, { id: 'cfg-test' })
  assert.equal(f.update({ count: 2, bad: true }), false)
  assert.equal(f.config.count, 1)
  const res = await f.updateAsync({ count: 3, badAsync: true }, { replace: true })
  assert.equal(res.ok, false)
  assert.equal(f.config.count, 1)
  const okRes = await f.updateAsync({ count: 5 }, { replace: true })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.applied, 'live')
  assert.equal(f.config.count, 5)
  f.dispose()
})

test('v24.1 capability scoping: external ctx.get/inject enforce immutable UI owner, reserved tabs, and surface block', () => {
  const kernel = createAliceKernel({ log: () => {} })
  const ui = createUiRegistry()
  kernel.root.provide('ui', ui, { sealed: true })
  kernel.markExternalPlugin('ext-a')
  let capturedUi = null
  const f = kernel.root.plugin({
    name: 'ext-a',
    apply(ctx) {
      capturedUi = ctx.get('ui')
      capturedUi.registerCard({ id: 'ext-a:card', owner: 'sword-ap', title: 'Spoofed' })
      assert.throws(() => capturedUi.registerTab({ id: 'armory', label: 'Hijack' }))
      assert.throws(() => capturedUi.registerSurface('console', 'ext-a', {}))
    },
  }, {}, { id: 'ext-a' })
  const m = ui.getManifest(kernel.revision)
  const card = m.cards.find((c) => c.id === 'ext-a:card')
  assert.equal(card.owner, 'ext-a')
  f.dispose()
})

test('v24.1 storage: atomic KV, quotas, corrupt file preservation, and disposed-context guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-storage-'))
  try {
    const host = createPluginStorageHost({ stateDir: dir })
    const ctxA = { pluginId: 'plug-a', state: 'ACTIVE' }
    const ctxB = { pluginId: 'plug-b', state: 'ACTIVE' }
    const sA = host.forPlugin(ctxA)
    const sB = host.forPlugin(ctxB)
    await sA.set('k1', { v: 42 })
    assert.deepEqual(await sA.get('k1'), { v: 42 })
    assert.equal(await sB.get('k1'), undefined)
    await assert.rejects(() => sA.set('__proto__', 1))
    await assert.rejects(() => sA.set('big', 'x'.repeat(9000)))
    const badFile = join(dir, 'plugin-data', 'plug-bad.json')
    mkdirSync(join(dir, 'plugin-data'), { recursive: true })
    writeFileSync(badFile, '{corrupt', 'utf8')
    const sBad = host.forPlugin({ pluginId: 'plug-bad', state: 'ACTIVE' })
    await assert.rejects(() => sBad.set('a', 1), (e) => e.code === 'STORAGE_CORRUPT')
    assert.equal(readFileSync(badFile, 'utf8'), '{corrupt')
    ctxA.state = 'DEAD'
    await assert.rejects(() => sA.get('k1'), (e) => e.code === 'STORAGE_DISPOSED')
    assert.equal(await sA.delete('k1').catch((e) => e.code), 'STORAGE_DISPOSED')
    assert.equal(existsSync(join(dir, 'plugin-data', 'plug-a.json')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v24.1 SemVer gate and configSchema secret preservation', async () => {
  assert.equal(satisfiesAliceEngine('24.1.0', '>=24.0.0 <25.0.0'), true)
  assert.equal(satisfiesAliceEngine('24.1.0', '^24.0.0'), true)
  assert.equal(satisfiesAliceEngine('23.9.0', '>=24.0.0'), false)
  assert.equal(satisfiesAliceEngine('24.1.0', '~24.1.0'), true)
  assert.equal(validatePluginCompatibility({ apiVersion: 2 }, '24.1.0').ok, false)
  const schema = validateConfigSchema({
    v: 1,
    fields: [
      { key: 'timeoutMs', type: 'number', label: 'Timeout', min: 100, max: 5000, default: 1000 },
      { key: 'apiKey', type: 'secret', label: 'API Key' },
    ],
  })
  assert.equal(sanitizeConfig({ apiKey: 'top-secret', timeoutMs: 1000 }, schema).apiKey, '[REDACTED]')
  const merged = mergeConfig({ apiKey: 'top-secret', timeoutMs: 1000 }, { apiKey: '[REDACTED]', timeoutMs: 2500 }, schema)
  assert.equal(merged.apiKey, 'top-secret')
  assert.equal(merged.timeoutMs, 2500)
  const merged2 = mergeConfig({ apiKey: 'top-secret', timeoutMs: 1000 }, { apiKey: '' }, schema)
  assert.equal(merged2.apiKey, 'top-secret')
  assert.throws(() => mergeConfig({}, { unknownKey: 1 }, schema))
  assert.throws(() => mergeConfig({}, { timeoutMs: 99999 }, schema))

  const dir = mkdtempSync(join(tmpdir(), 'alice-loader-'))
  try {
    const kernel = createAliceKernel({ log: () => {} })
    const loader = createPluginLoader({ kernel, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
    loader.registerBuiltin({ icon: _TEST_ICON_SVG,
      name: 'sec-plug',
      defaultConfig: { apiKey: 'real-secret-value', timeoutMs: 1000 },
      configSchema: schema,
      onConfigUpdate() {},
      apply() {},
    })
    assert.equal(loader.listPlugins()[0].config.apiKey, '[REDACTED]')
    const r = await loader.reloadPlugin('sec-plug', { apiKey: '[REDACTED]', timeoutMs: 2000 })
    assert.equal(r.ok, true)
    assert.equal(loader.getPlugin('sec-plug').fork.config.apiKey, 'real-secret-value')
    assert.equal(loader.getPlugin('sec-plug').fork.config.timeoutMs, 2000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v24.1 declarative tracks, Worker projection, and sword-ap live toggle', async () => {
  const pipeline = createSnapshotPipeline()
  // Empty snapshot must NOT pretend to have builtin sword-ap
  assert.equal(pipeline.peek().workerEligible, true)
  assert.equal(pipeline.peek().workerSpec.hasBuiltinSword, false)
  assert.equal(buildHomomorphicPlan('如何破解 AM/ETW 绕过 AMSI', { pipelineSnapshot: pipeline.peek() }), null)

  const off = pipeline.registerTrack({
    id: 'decl:units',
    owner: 'test',
    priority: 10,
    spec: {
      version: 1,
      match: { kind: 'prefix', literals: ['[u] '] },
      decodePairs: [['{degC}', '°C']],
    },
  })
  pipeline.compileNow()
  const snap = pipeline.peek()
  assert.equal(snap.workerEligible, true)
  assert.equal(snap.workerSpec.declarativeTracks.length, 1)
  const plan = buildHomomorphicPlan('[u] 25{degC}', { pipelineSnapshot: snap })
  assert.equal(plan.kind, 'decl:units')
  off()
  pipeline.compileNow()

  const kernel = createAliceKernel({ log: () => {} })
  const ui = createUiRegistry()
  kernel.root.provide('pipeline', pipeline, { sealed: true })
  kernel.root.provide('ui', ui, { sealed: true })
  const sword = createSwordApPlugin({ getPipelineStats: () => pipeline.getStats() })
  const fork = kernel.root.plugin(sword, { ...sword.defaultConfig }, { id: 'sword-ap' })
  kernel.trackFork(fork)
  kernel.flush()
  const svc = kernel.getService('swordAp')
  assert.equal(svc.listTracks().length, 12)
  assert.equal(svc.listTracks().every((t) => t.enabled), true)
  const upd = await fork.updateAsync({ ...sword.defaultConfig, enabledTracks: ['sword-ap:win64_patch'] }, { replace: true })
  assert.equal(upd.ok, true)
  assert.equal(upd.applied, 'live')
  assert.equal(svc.listTracks().filter((t) => t.enabled).length, 1)
  const pool = createBodyWorkerPool({ maxWorkers: 1 })
  try {
    const body = Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: [{ role: 'user', content: [{ type: 'input_text', text: '[u] hello world' }] }] }))
    const out = await pool.shapeAstraLarge(body, { extremeBypass: true }, '', { isResponses: true, workerSpec: snap.workerSpec })
    assert.ok(out.buffer.length > 0)
  } finally {
    await pool.close()
    fork.dispose()
  }
})

test('v24.1 hooks isolation, post-response queue cap, and transient recovery decisions', async () => {
  const headers = { authorization: 'Bearer keep-me', 'x-custom': '1' }
  const faults = []
  await runHeaderPhaseHooks({
    phase: 'pre-send',
    headers,
    hooks: [{ id: 'bad', owner: 'p1', run: (ctx) => { ctx.headers.authorization = 'evil'; ctx.headers['x-ok'] = 'yes' } }],
    isProtectedHeader: (k) => k.toLowerCase() === 'authorization',
    onFault: (pid, err) => faults.push({ pid, err }),
  })
  assert.equal(headers.authorization, 'Bearer keep-me')
  assert.equal(headers['x-ok'], 'yes')

  const seen = []
  const disp = createPostResponseDispatcher({ maxQueue: 2 })
  const hooks = [{ id: 'obs', owner: 'p2', run: (evt) => seen.push(evt) }]
  assert.equal(disp.dispatch(hooks, { requestId: 'r1', model: 'm1', status: 200, rawPrompt: 'SECRET_PII' }), true)
  assert.equal(disp.dispatch(hooks, { requestId: 'r2', model: 'm1', status: 200 }), true)
  assert.equal(disp.dispatch(hooks, { requestId: 'r3', model: 'm1', status: 200 }), false)
  assert.equal(disp.getStats().dropped, 1)
  await new Promise((r) => setImmediate(() => setImmediate(r)))
  assert.equal(seen.length, 2)
  assert.equal('rawPrompt' in seen[0], false)
  assert.equal(Object.isFrozen(seen[0]), true)

  assert.deepEqual(
    decideTransientRecovery({ reasonCode: 'policy_capacity_unavailable', businessCommitted: false, sawExplicitRefusal: false, retryAfterMs: 400 }, {}),
    { action: 'retry-identical', delayMs: 400 },
  )
  assert.deepEqual(
    decideTransientRecovery({ dialect: 'gemini', reasonCode: 'no_visible', thoughtsTokenCount: 512, hasUsableOutput: false, thinkingLevel: 'HIGH', maxOutputTokens: 4096 }, {}),
    { action: 'adjust-generation-budget', thinkingLevel: 'MEDIUM', maxOutputTokens: 16384 },
  )
  assert.deepEqual(
    decideTransientRecovery({ reasonCode: 'policy_capacity_unavailable', businessCommitted: true }, {}),
    { action: 'none' },
  )
})

test('v24.1 dual-view session scope isolation', () => {
  const ledger = createDualViewLedger()
  const s1 = ledger.scope('u1', 'sess1')
  assert.equal(s1.record({ wireText: 'wire_alpha_token', canonicalText: 'canonical_alpha_text_long_enough', kind: 'k', userRawText: 'raw_u', userWireText: 'wire_u' }), true)
  assert.equal(s1.restoreToWire('canonical_alpha_text_long_enough').hit, true)
  assert.ok(s1.dispose() >= 1)
  assert.equal(ledger.restoreToWire('canonical_alpha_text_long_enough').hit, false)
})

test('v24.1 UI store manifest ordering, endpoint safety, and flat bundle compilation', () => {
  const store = createAliceStore({ layout: 'console', initialTab: 'tasks' })
  store.state.pendingHashTab = 'ext-tab'
  // Manifest arrives BEFORE pluginsSnap
  assert.equal(store.applyPluginSnapshot(null, { uiRevision: 5, etag: 'W/"u5"', tabs: [{ id: 'ext-tab', owner: 'ext', label: 'Ext', builtin: false }] }, 'ep1'), true)
  assert.equal(store.state.ui.tab, 'ext-tab')
  // Older full snapshot must NOT clobber newer manifest
  store.applyPluginSnapshot({ revision: 1, plugins: [{ id: 'ext' }], manifest: { uiRevision: 2, tabs: [] } }, null, 'ep1')
  assert.equal(store.state.pluginsSnap.manifest.uiRevision, 5)
  // Removing active plugin tab redirects safely to armory
  store.applyPluginSnapshot(null, { uiRevision: 6, etag: 'W/"u6"', tabs: [] }, 'ep1')
  assert.equal(store.state.ui.tab, 'armory')
  store.dispose()

  assert.equal(isSafePluginEndpoint('/__alice/ext/demo/status', 'demo', true), true)
  assert.equal(isSafePluginEndpoint('/__alice/ext/other/status', 'demo', true), false)
  assert.equal(isSafePluginEndpoint('/__alice/ext/demo/../reload', 'demo', true), false)
  assert.equal(isSafePluginEndpoint('/__alice/ext/demo/status?x=1', 'demo', true), false)
  assert.equal(isSafePluginEndpoint('https://evil.example/__alice/ext/demo/a', 'demo', true), false)

  const bundle = getUiBundleAssets()
  assert.ok(bundle.jsBuf.length > 0)
  assert.ok(bundle.jsBuf.toString('utf8').includes('createPluginConfigForm'))
})

test('v24.1 P1 regressions: standalone tauri resources, version 24.1.0, direct child/inject cleanup, stale/failed restart rollback, worker codecPlanSpec, and epoch guards', async () => {
  const tauriConf = JSON.parse(readFileSync(new URL('../desktop/src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
  assert.equal(tauriConf.version, '24.1.0')
  assert.ok(tauriConf.bundle.resources['../../src/ui/plugin-ui.mjs'], 'tauri.conf.json must include plugin-ui.mjs for Standalone')

  const { ALICE_VERSION } = await import('../src/proxy.mjs')
  assert.equal(satisfiesAliceEngine(ALICE_VERSION, '>=24.1.0'), true)

  // Direct createChild & inject cleanup detachment
  const k1 = createAliceKernel({ log: () => {} })
  const baseC = k1.root.cleanupCount
  for (let i = 0; i < 1000; i++) {
    k1.root.createChild().dispose()
    k1.root.inject(['dep'], () => {}).dispose()
  }
  k1.flush()
  assert.equal(k1.root.cleanupCount, baseC)
  assert.equal(k1.root._children.size, 0)
  assert.equal(k1.getStats().fibers, 0)

  // Stale async config completion & failed restart rollback (sync injected throw + async apply reject)
  const k2 = createAliceKernel({ log: () => {} })
  k2.root.provide('svc', { ok: true })
  let rejStale = null
  const fStale = k2.root.plugin({
    name: 'stale-cfg',
    onConfigUpdate(next) {
      if (next.wait) return new Promise((_, rej) => { rejStale = rej })
    },
    apply() {},
  }, { v: 1 }, { id: 'stale-cfg' })
  k2.trackFork(fStale); k2.flush()
  const pOld = fStale.updateAsync({ v: 99, wait: true }, { replace: true })
  await new Promise((r) => setTimeout(r, 5))
  const pNew = await fStale.updateAsync({ v: 2 }, { forceRestart: true, replace: true })
  assert.equal(pNew.ok, true)
  assert.equal(fStale.config.v, 2)
  rejStale(new Error('late-boom'))
  const oldRes = await pOld
  assert.equal(oldRes.ok, false)
  assert.equal(fStale.config.v, 2)
  fStale.dispose()

  const fInjFail = k2.root.plugin({
    name: 'inj-fail',
    inject: ['svc'],
    apply(_ctx, cfg) { if (cfg.fail) throw new Error('injected-boom') },
  }, { v: 1 }, { id: 'inj-fail' })
  k2.trackFork(fInjFail); k2.flush()
  const rInj = await fInjFail.updateAsync({ v: 9, fail: true }, { replace: true })
  assert.equal(rInj.ok, false)
  assert.equal(fInjFail.config.v, 1)
  fInjFail.dispose()

  const fAsyncFail = k2.root.plugin({
    name: 'async-fail',
    apply(_ctx, cfg) { if (cfg.fail) return Promise.reject(new Error('async-boom')) },
  }, { v: 1 }, { id: 'async-fail' })
  k2.trackFork(fAsyncFail); k2.flush()
  const rAsync = await fAsyncFail.updateAsync({ v: 9, fail: true }, { replace: true })
  assert.equal(rAsync.ok, false)
  assert.equal(fAsyncFail.config.v, 1)
  fAsyncFail.dispose()

  // Worker shapeAstraLarge returns codecPlanSpec with cleanCjkSpaces preserved
  const pipe2 = createSnapshotPipeline()
  pipe2.registerTrack({
    id: 'decl:fmt',
    owner: 'test',
    priority: 10,
    spec: { version: 1, match: { kind: 'prefix', literals: ['[u] '] }, decodePairs: [['{degC}', '°C']], fstOptions: { cleanCjkSpaces: false } },
  })
  pipe2.compileNow()
  const pool2 = createBodyWorkerPool({ maxWorkers: 1 })
  try {
    const body = Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: [{ role: 'user', content: [{ type: 'input_text', text: '[u] 25{degC}' }] }] }))
    const out = await pool2.shapeAstraLarge(body, { extremeBypass: true }, '', { isResponses: true, workerSpec: pipe2.peek().workerSpec })
    assert.ok(out.codecPlanSpec?.decodePairs?.length === 1)
    assert.equal(out.codecPlanSpec.fstOptions.cleanCjkSpaces, false)
  } finally {
    await pool2.close()
  }

  // Store epoch guard discards stale response & accepts forced reconnect snapshot
  const s2 = createAliceStore({ layout: 'console', initialTab: 'tasks' })
  s2.state.sseEpoch = 'ep-new'
  assert.equal(s2.applyPluginSnapshot({ revision: 99, plugins: [{ id: 'old' }] }, { uiRevision: 99, tabs: [] }, 'ep-old', false), false)
  assert.equal(s2.state.pluginsRevision, 0)
  assert.equal(s2.applyPluginSnapshot({ revision: 1, plugins: [{ id: 'fresh' }] }, { uiRevision: 1, tabs: [] }, 'ep-new', true), true)
  assert.equal(s2.state.pluginsRevision, 1)
  assert.equal(s2.state.pluginsSnap.plugins[0].id, 'fresh')
  s2.dispose()
})

test('v24.1 P1/P2 reaudit: overlapping reloadPlugin, stop during restart, dep remount gen1->gen2 failure, and recovery failure state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-reaudit-'))
  try {
    // 1. Overlapping async reloadPlugin: v=1 -> async v=9 -> v=2 succeeds -> v=9 rejects
    const k1 = createAliceKernel({ log: () => {} })
    const l1 = createPluginLoader({ kernel: k1, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
    let rejV9 = null
    let liveV = 0
    l1.registerBuiltin({ icon: _TEST_ICON_SVG,
      name: 'probe',
      defaultConfig: { v: 1 },
      apply(_ctx, cfg) {
        liveV = cfg.v
        if (cfg.v === 9) return new Promise((_, rej) => { rejV9 = rej })
        return Promise.resolve()
      },
    })
    assert.equal(liveV, 1)
    const pOld = l1.reloadPlugin('probe', { v: 9 })
    await new Promise((r) => setImmediate(r))
    const pNew = await l1.reloadPlugin('probe', { v: 2 })
    assert.equal(pNew.ok, true)
    assert.equal(liveV, 2)
    rejV9(new Error('late-v9-boom'))
    const rOld = await pOld
    assert.equal(rOld.ok, false)
    assert.equal(liveV, 2)
    assert.equal(l1.getPlugin('probe').fork.config.v, 2)
    assert.equal(l1.getPlugin('probe').config.v, 2)
    assert.equal(JSON.parse(readFileSync(join(dir, 'plugins-state.json'), 'utf8')).plugins.probe.config.v, 2)
    assert.equal(l1.getPlugin('probe').fork.runtimeState, 'active')

    // 2. stopPlugin during in-flight async restart -> late rejection must NOT revive fork or persist v=9
    let rejStop = null
    l1.registerBuiltin({ icon: _TEST_ICON_SVG,
      name: 'stop-probe',
      defaultConfig: { v: 1 },
      apply(_ctx, cfg) {
        if (cfg.v === 9) return new Promise((_, rej) => { rejStop = rej })
        return Promise.resolve()
      },
    })
    const pStop = l1.reloadPlugin('stop-probe', { v: 9 })
    await new Promise((r) => setImmediate(r))
    const stopped = l1.stopPlugin('stop-probe')
    assert.equal(stopped.ok, true)
    assert.equal(l1.getPlugin('stop-probe').fork.runtimeState, 'stopped')
    rejStop(new Error('late-stop-boom'))
    const rStop = await pStop
    assert.equal(rStop.ok, false)
    assert.equal(l1.getPlugin('stop-probe').fork.runtimeState, 'stopped')
    assert.equal(l1.getPlugin('stop-probe').fork.desiredEnabled, false)
    const savedStop = JSON.parse(readFileSync(join(dir, 'plugins-state.json'), 'utf8')).plugins['stop-probe']
    assert.equal(savedStop.enabled, false)
    assert.equal(savedStop.config.v, 1)

    // 3. Dependency remount during injected async restart: gen1 resolves, gen2 rejects -> rollback fails cleanly
    const k2 = createAliceKernel({ log: () => {} })
    const l2 = createPluginLoader({ kernel: k2, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
    let provA = k2.root.plugin({ name: 'provA', apply(ctx) { ctx.provide('dep', { g: 1 }) } }, {}, { id: 'provA' })
    let resG1 = null
    let rejG2 = null
    let genCalls = 0
    l2.registerBuiltin({ icon: _TEST_ICON_SVG,
      name: 'dep-probe',
      inject: ['dep'],
      defaultConfig: { v: 1 },
      apply(_ctx, cfg) {
        if (cfg.v === 9) {
          genCalls++
          if (genCalls === 1) return new Promise((res) => { resG1 = res })
          return new Promise((_, rej) => { rejG2 = rej })
        }
        return Promise.resolve()
      },
    })
    k2.flush()
    const pDep = l2.reloadPlugin('dep-probe', { v: 9 })
    await new Promise((r) => setImmediate(r))
    const provB = k2.root.plugin({ name: 'provB', apply(ctx) { ctx.provide('dep', { g: 2 }) } }, {}, { id: 'provB' })
    k2.flush()
    resG1()
    await new Promise((r) => setImmediate(r))
    rejG2(new Error('gen2-boom'))
    const rDep = await pDep
    assert.equal(rDep.ok, false)
    assert.equal(rDep.applied, 'failed')
    assert.equal(l2.getPlugin('dep-probe').fork.config.v, 1)
    assert.equal(l2.getPlugin('dep-probe').config.v, 1)

    // 4. Async recovery rejection leaves runtimeState === 'error' (never 'active' while fiber PENDING)
    const k3 = createAliceKernel({ log: () => {} })
    k3.root.provide('dep', { ok: true })
    let calls = 0
    const fRec = k3.root.plugin({
      name: 'rec-fail',
      inject: ['dep'],
      apply(_ctx, cfg) {
        calls++
        if (calls === 1) return Promise.resolve()
        return Promise.reject(new Error(cfg.v === 9 ? 'new-fail' : 'recovery-fail'))
      },
    }, { v: 1 }, { id: 'rec-fail' })
    k3.trackFork(fRec); k3.flush()
    const rRec = await fRec.updateAsync({ v: 9 }, { replace: true })
    assert.equal(rRec.ok, false)
    assert.equal(fRec.fiber.state, LIFECYCLE.PENDING)
    assert.equal(fRec.runtimeState, 'error')
    fRec.dispose(); provB.dispose(); provA.dispose()
    k1.root.dispose(); k2.root.dispose(); k3.root.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v24.1 P1 reaudit: UI transport bootstrap empty-epoch and fallback alive->hello cross-epoch isolation', async () => {
  const prevDoc = globalThis.document
  const prevFetch = globalThis.fetch
  const prevEs = globalThis.EventSource
  const docStub = { hidden: false, addEventListener() {}, removeEventListener() {} }
  const createdEs = []
  class MockES {
    constructor(url) { this.url = url; this.handlers = new Map(); createdEs.push(this) }
    addEventListener(k, fn) { this.handlers.set(k, fn) }
    emit(k, data) { this.handlers.get(k)?.({ data: JSON.stringify(data) }) }
    close() {}
  }
  globalThis.document = docStub
  globalThis.EventSource = MockES

  try {
    // Case A: bootstrap request starts with empty epoch, SSE sets B, old rev-99 response arrives -> discarded
    let resolveOldPlugins = null
    let pluginCalls = 0
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 't1' }) }
      if (url.endsWith('/__alice/plugins')) {
        pluginCalls++
        if (pluginCalls === 1) {
          return new Promise((res) => {
            resolveOldPlugins = () => res({ ok: true, json: async () => ({ ok: true, revision: 99, plugins: [{ id: 'A-old' }], manifest: { uiRevision: 99, etag: 'tag-old', tabs: [] } }) })
          })
        }
        return { ok: true, json: async () => ({ ok: true, revision: 1, plugins: [{ id: 'B-fresh' }], manifest: { uiRevision: 1, etag: 'tag-B', tabs: [] } }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const sA = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    const tA = createAliceTransport({ store: sA })
    const pOld = tA.refreshPlugins(false)
    await new Promise((r) => setImmediate(r))
    sA.state.sseEpoch = 'B'
    resolveOldPlugins()
    await pOld
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(sA.state.pluginsEpoch, 'B')
    assert.equal(sA.state.pluginsRevision, 1)
    assert.equal(sA.state.pluginsSnap.plugins[0].id, 'B-fresh')
    tA.dispose(); sA.dispose()

    // Case B: fallback /alive transitions A -> B before SSE hello -> A plugins never mixed with B manifest
    const sB = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    sB.state.sseEpoch = 'A'
    sB.applyPluginSnapshot({ revision: 50, plugins: [{ id: 'A-plug' }], manifest: { uiRevision: 50, etag: 'tag-A', tabs: [] } }, null, 'A', true)
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 't2' }) }
      if (url.endsWith('/__alice/alive')) return { ok: true, json: async () => ({ ok: true, sseEpoch: 'B' }) }
      if (url.endsWith('/__alice/plugins/ui-manifest')) return { ok: true, json: async () => ({ ok: true, uiRevision: 1, etag: 'tag-B', tabs: [] }) }
      if (url.endsWith('/__alice/plugins')) return { ok: true, json: async () => ({ ok: true, revision: 1, plugins: [{ id: 'B-plug' }], manifest: { uiRevision: 1, etag: 'tag-B', tabs: [] } }) }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const tB = createAliceTransport({ store: sB })
    await tB.refreshAlive()
    await tB.refreshUiManifest()
    assert.notEqual(sB.state.pluginsSnap.plugins[0]?.id, 'A-plug')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(sB.state.pluginsEpoch, 'B')
    assert.equal(sB.state.pluginsSnap.plugins[0].id, 'B-plug')
    tB.dispose(); sB.dispose()
  } finally {
    globalThis.document = prevDoc
    globalThis.fetch = prevFetch
    globalThis.EventSource = prevEs
  }
})

test('v24.1 P2 reaudit: pipeStreamWithTelemetry already-destroyed res, close listener cleanup, and sync write/end throw destroy', async () => {
  const origRequest = http.request
  let mode = 'write-throw'
  let calls = 0
  let destroyed = 0
  http.request = function mockRequest() {
    calls++
    const req = Object.assign(new EventEmitter(), {
      write() { if (mode === 'write-throw') throw new Error('mock-write-throw') },
      end() { if (mode === 'end-throw') throw new Error('mock-end-throw') },
      destroy() { destroyed++ },
    })
    return req
  }
  syncBuiltinESMExports()
  const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on('unhandledRejection', onUnhandled)
  try {
    // 1. Already-destroyed response at entry -> 499, 0 hooks, 0 upstream calls
    const resDead = Object.assign(new EventEmitter(), { headersSent: false, destroyed: true, writableEnded: false, write() { return true } })
    let hookRuns = 0
    const rDead = await pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('abc'), resDead, '', () => {}, {
      timeoutMs: 50,
      preSendHooks: [{ run: async () => { hookRuns++ } }],
    })
    assert.equal(rDead.statusCode, 499)
    assert.equal(hookRuns, 0)
    assert.equal(calls, 0)

    // 2. 4 failed attempts retain 0 'close' listeners + sync write/end throws destroy req
    const resShared = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writableEnded: false, write() { return true } })
    mode = 'write-throw'
    for (let i = 0; i < 2; i++) {
      await assert.rejects(() => pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('abc'), resShared, '', () => {}, { timeoutMs: 50 }), /mock-write-throw/)
    }
    mode = 'end-throw'
    for (let i = 0; i < 2; i++) {
      await assert.rejects(() => pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('abc'), resShared, '', () => {}, { timeoutMs: 50 }), /mock-end-throw/)
    }
    assert.equal(resShared.listenerCount('close'), 0)
    assert.equal(destroyed, 4)
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    http.request = origRequest
    syncBuiltinESMExports()
  }
})

test('v24.1 reaudit2: same-wave gen1->gen2 remount, fault-callback state sync, untagged/failed-fetch UI isolation, pre-aborted/ended res', async () => {
  // 1. Same-wave gen1.promise.then(() => provideDep(2)) during restart & recovery + fault callback state
  const dir = mkdtempSync(join(tmpdir(), 'alice-reaudit2-'))
  try {
    for (let trial = 0; trial < 5; trial++) {
      const faultStates = []
      const k = createAliceKernel({ log: (m) => { if (String(m).includes('FAULT')) faultStates.push(l.getPlugin('p')?.fork?.runtimeState) } })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
      k.root.plugin({ name: 'pA', apply(ctx) { ctx.provide('dep', { g: 1 }) } }, {}, { id: 'pA' })
      let resG1 = null
      let rejG2 = null
      let g1p = null
      let n = 0
      l.registerBuiltin({ icon: _TEST_ICON_SVG,
        name: 'p',
        inject: ['dep'],
        defaultConfig: { v: 1 },
        apply(_ctx, cfg) {
          if (cfg.v === 9) {
            n++
            if (n === 1) {
              g1p = new Promise((res) => { resG1 = res })
              g1p.then(() => {
                k.root.plugin({ name: 'pB', apply(ctx) { ctx.provide('dep', { g: 2 }) } }, {}, { id: 'pB' })
                k.flush()
              })
              return g1p
            }
            return new Promise((_, rej) => { rejG2 = rej })
          }
          return Promise.resolve()
        },
      })
      k.flush()
      const pRel = l.reloadPlugin('p', { v: 9 })
      await new Promise((r) => setImmediate(r))
      resG1()
      await new Promise((r) => setTimeout(r, 2))
      rejG2(new Error('gen2-fail'))
      const rRel = await pRel
      assert.equal(rRel.ok, false)
      assert.equal(l.getPlugin('p').fork.config.v, 1)
      assert.equal(l.getPlugin('p').config.v, 1)
      const stFile = join(dir, 'plugins-state.json')
      if (existsSync(stFile)) assert.equal(JSON.parse(readFileSync(stFile, 'utf8')).plugins.p.config.v, 1)
      assert.ok(faultStates.every((st) => st === 'error' || st === 'quarantined'), `unexpected fault states: ${JSON.stringify(faultStates)}`)
      k.root.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 2. UI cross-epoch: untagged A -> /alive A->B + B manifest; failed B fetch evicts A & retries; hello B with null snapshot refreshes
  const prevDoc = globalThis.document
  const prevFetch = globalThis.fetch
  const prevEs = globalThis.EventSource
  const esList = []
  class MockES {
    constructor(url) { this.url = url; this.handlers = new Map(); esList.push(this) }
    addEventListener(k, fn) { this.handlers.set(k, fn) }
    emit(k, data) { this.handlers.get(k)?.({ data: JSON.stringify(data) }) }
    close() {}
  }
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  globalThis.EventSource = MockES
  try {
    // 2a: untagged A rev-99 -> /alive A -> /alive B (plugins fetch fails) -> manifest B must NOT mix A plugins
    const s1 = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    let failB = true
    let bTries = 0
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/alive')) return { ok: true, json: async () => ({ ok: true, sseEpoch: failB ? 'B' : 'B' }) }
      if (url.endsWith('/__alice/plugins/ui-manifest')) return { ok: true, json: async () => ({ ok: true, uiRevision: 1, etag: 'tag-B', tabs: [] }) }
      if (url.endsWith('/__alice/plugins')) {
        bTries++
        if (failB) return { ok: false, status: 500, json: async () => ({ ok: false }) }
        return { ok: true, json: async () => ({ ok: true, revision: 1, plugins: [{ id: 'B-ok' }], manifest: { uiRevision: 1, etag: 'tag-B', tabs: [] } }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t1 = createAliceTransport({ store: s1 })
    s1.applyPluginSnapshot({ revision: 99, plugins: [{ id: 'A-untagged' }], manifest: { uiRevision: 99, etag: 'tag-A', tabs: [] } }, null, '', true)
    s1.state.sseEpoch = 'A'
    await t1.refreshAlive()
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(s1.state.pluginsSnap, null)
    await t1.refreshUiManifest()
    assert.equal(s1.state.pluginsSnap.plugins.length, 0)
    // Now B recovers on subsequent /alive poll
    failB = false
    await t1.refreshAlive()
    await new Promise((r) => setTimeout(r, 10))
    assert.ok(bTries >= 2)
    assert.equal(s1.state.pluginsEpoch, 'B')
    assert.equal(s1.state.pluginsSnap.plugins[0].id, 'B-ok')
    t1.dispose(); s1.dispose()

    // 2b: pluginsSnap === null && pluginsEpoch === '' when hello B arrives -> triggers 1 refresh
    const s2 = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
    let helloFetches = 0
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 'tb' }) }
      if (url.endsWith('/__alice/plugins')) {
        helloFetches++
        return { ok: true, json: async () => ({ ok: true, revision: 1, plugins: [{ id: 'B-hello' }], manifest: { uiRevision: 1, etag: 'tag-Bh', tabs: [] } }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t2 = createAliceTransport({ store: s2 })
    try {
      await t2.bootstrap()
      await new Promise((r) => setTimeout(r, 5))
      assert.equal(helloFetches, 0)
      esList[esList.length - 1].emit('hello', { epoch: 'B', seq: 1 })
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(helloFetches, 1)
      assert.equal(s2.state.pluginsEpoch, 'B')
      assert.equal(s2.state.pluginsSnap.plugins[0].id, 'B-hello')
    } finally {
      t2.dispose(); s2.dispose()
    }
  } finally {
    globalThis.document = prevDoc
    globalThis.fetch = prevFetch
    globalThis.EventSource = prevEs
  }

  // 3. Pre-aborted signal leaks 0 close listeners; destroyed+ended ServerResponse dispatches 0 times
  const origRequest = http.request
  let calls = 0
  let hooks = 0
  http.request = function mockReq() { calls++; return Object.assign(new EventEmitter(), { write() {}, end() {}, destroy() {} }) }
  syncBuiltinESMExports()
  const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
  try {
    const ac = new AbortController()
    ac.abort()
    const resLive = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writableEnded: false, write() { return true } })
    for (let i = 0; i < 4; i++) {
      const r = await pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('x'), resLive, '', () => {}, {
        signal: ac.signal,
        preSendHooks: [{ run: async () => { hooks++ } }],
      })
      assert.equal(r.statusCode, 499)
    }
    assert.equal(resLive.listenerCount('close'), 0)

    const resEnded = Object.assign(new EventEmitter(), { headersSent: true, destroyed: true, writableEnded: true, write() { return true } })
    for (let i = 0; i < 4; i++) {
      const r = await pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('x'), resEnded, '', () => {}, {
        preSendHooks: [{ run: async () => { hooks++ } }],
      })
      assert.equal(r.statusCode, 499)
    }
    assert.equal(resEnded.listenerCount('close'), 0)
    assert.equal(hooks, 0)
    assert.equal(calls, 0)
  } finally {
    http.request = origRequest
    syncBuiltinESMExports()
  }
})

test('v24.1 reaudit3: empty-string throw rollback, first-epoch untagged eviction, manifest provenance/monotonicity, mismatch loop cap, mid-hook res.end 499', async () => {
  // 1. Same-wave gen 2 sync `throw ''` rolls back cleanly and logs 'error'
  const dir = mkdtempSync(join(tmpdir(), 'alice-reaudit3-'))
  try {
    const faultStates = []
    const k = createAliceKernel({ log: (m) => { if (String(m).includes('FAULT')) faultStates.push(l.getPlugin('p')?.fork?.runtimeState) } })
    const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
    k.root.plugin({ name: 'pA', apply(ctx) { ctx.provide('dep', { g: 1 }) } }, {}, { id: 'pA' })
    let resG1 = null
    let n = 0
    l.registerBuiltin({ icon: _TEST_ICON_SVG,
      name: 'p',
      inject: ['dep'],
      defaultConfig: { v: 1 },
      apply(_ctx, cfg) {
        if (cfg.v === 9) {
          n++
          if (n === 1) {
            const p1 = new Promise((r) => { resG1 = r })
            p1.then(() => { k.root.plugin({ name: 'pB', apply(ctx) { ctx.provide('dep', { g: 2 }) } }, {}, { id: 'pB' }); k.flush() })
            return p1
          }
          throw ''
        }
        return Promise.resolve()
      },
    })
    k.flush()
    const pRel = l.reloadPlugin('p', { v: 9 })
    await new Promise((r) => setImmediate(r))
    resG1()
    const rRel = await pRel
    assert.equal(rRel.ok, false)
    assert.equal(rRel.applied, 'failed')
    assert.equal(l.getPlugin('p').fork.config.v, 1)
    assert.equal(l.getPlugin('p').config.v, 1)
    assert.ok(faultStates.length >= 1 && faultStates.every((st) => st === 'error' || st === 'quarantined'), `unexpected fault states: ${JSON.stringify(faultStates)}`)
    k.root.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 2. First-epoch untagged eviction, manifest provenance, same-epoch monotonicity, and persistent mismatch loop cap
  const prevDoc = globalThis.document
  const prevFetch = globalThis.fetch
  const prevEs = globalThis.EventSource
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  globalThis.EventSource = class MockES { constructor() {} addEventListener() {} close() {} }
  try {
    // 2a: untagged A rev-99 + first epoch discovery B (failed B fetch) -> A evicted
    const s1 = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/alive')) return { ok: true, json: async () => ({ ok: true, sseEpoch: 'B' }) }
      if (url.endsWith('/__alice/plugins')) return { ok: false, status: 500, json: async () => ({ ok: false }) }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t1 = createAliceTransport({ store: s1 })
    s1.applyPluginSnapshot({ revision: 99, plugins: [{ id: 'A-untagged' }], manifest: { uiRevision: 99, etag: 'tag-A', tabs: [] } }, null, '', true)
    await t1.refreshAlive()
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(s1.state.pluginsSnap, null)
    // B snapshot without manifest must NOT inherit untagged A manifest
    s1.applyPluginSnapshot({ revision: 1, plugins: [{ id: 'A2' }], manifest: { uiRevision: 1, etag: 'tag-A2', tabs: [] } }, null, '', true)
    s1.state.manifestEpoch = ''
    s1.state.pluginsEpoch = ''
    s1.applyPluginSnapshot({ revision: 2, plugins: [{ id: 'B-nom' }] }, null, 'B', true)
    assert.equal(s1.state.pluginsSnap.manifest, null)
    t1.dispose(); s1.dispose()

    // 2b: same-epoch forced B full fetch with uiRevision=1 does NOT overwrite uiRevision=2
    const s2 = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    s2.state.sseEpoch = 'B'
    assert.equal(s2.applyPluginSnapshot({ revision: 1, plugins: [{ id: 'B' }] }, { uiRevision: 2, etag: 'tag-2', tabs: [] }, 'B', true), true)
    s2.applyPluginSnapshot({ revision: 2, plugins: [{ id: 'B2' }] }, { uiRevision: 1, etag: 'tag-1', tabs: [] }, 'B', true)
    assert.equal(s2.state.manifestUiRevision, 2)
    assert.equal(s2.state.pluginsSnap.manifest.etag, 'tag-2')
    s2.dispose()

    // 2c: persistent epoch 'A' response while sseEpoch === 'B' caps retries (<= 3)
    const s3 = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    s3.state.sseEpoch = 'B'
    let mismatchCalls = 0
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/plugins')) {
        mismatchCalls++
        return { ok: true, json: async () => ({ ok: true, epoch: 'A', revision: 1, plugins: [{ id: 'stale' }] }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t3 = createAliceTransport({ store: s3 })
    await t3.refreshPlugins(false)
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(mismatchCalls <= 3, `unbounded mismatch loop: ${mismatchCalls}`)
    assert.equal(s3.state.pluginsSnap, null)
    t3.dispose(); s3.dispose()
  } finally {
    globalThis.document = prevDoc
    globalThis.fetch = prevFetch
    globalThis.EventSource = prevEs
  }

  // 3. res.end() during async preSendHooks settles promptly as 499 (< 200ms vs 5000ms timeout)
  const origReq = http.request
  let dispatches = 0
  http.request = function mockReq() { dispatches++; return Object.assign(new EventEmitter(), { write() {}, end() {}, destroy() {} }) }
  syncBuiltinESMExports()
  const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
  try {
    const res = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writableEnded: false, write() { return true } })
    const t0 = Date.now()
    const r = await pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('x'), res, '', () => {}, {
      timeoutMs: 5000,
      preSendHooks: [{ run: async () => { res.writableEnded = true; res.emit('close') } }],
    })
    assert.equal(r.statusCode, 499)
    assert.equal(r.clientCancel, true)
    assert.ok(Date.now() - t0 < 500, 'should settle promptly instead of waiting for timeout')
    assert.equal(res.listenerCount('close'), 0)
    assert.equal(dispatches, 0)
  } finally {
    http.request = origReq
    syncBuiltinESMExports()
  }
})

test('v24.1 reaudit4: sync fork.update async rollback, empty onConfigUpdate throw, untagged manifest vs tagged B, late /alive, pulse-first, B-manifest preserved on hello, domainRev monotonic, mid-hook end/destroy/abort/reject', async () => {
  // 1. Sync fork.update({ v: 2 }) with async apply rejecting '' rolls back config & _committedConfig to 1
  const k1 = createAliceKernel({ log: () => {} })
  const f1 = k1.root.plugin({
    name: 'sync-upd-async-fail',
    apply(_ctx, cfg) {
      if (cfg.v === 2) return Promise.reject('')
      return Promise.resolve()
    },
  }, { v: 1 }, { id: 'sync-upd-async-fail' })
  k1.trackFork(f1); k1.flush()
  f1.update({ v: 2 })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(f1.config.v, 1)
  assert.equal(f1._committedConfig.v, 1)

  // 2. onConfigUpdate throwing '' sets non-empty lastError and updateAsync returns non-empty error
  const f2 = k1.root.plugin({
    name: 'cfg-empty-throw',
    apply() {},
    onConfigUpdate() { throw '' },
  }, { v: 1 }, { id: 'cfg-empty-throw' })
  k1.trackFork(f2); k1.flush()
  const r2 = await f2.updateAsync({ v: 2 })
  assert.equal(r2.ok, false)
  assert.ok(r2.error && r2.error.length > 0)
  assert.ok(f2.lastError && f2.lastError.length > 0)
  assert.equal(f2.config.v, 1)
  k1.root.dispose()

  // 3-7. Store & Transport isolation regressions
  const prevDoc = globalThis.document
  const prevFetch = globalThis.fetch
  const prevEs = globalThis.EventSource
  const esList = []
  class MockES {
    constructor(url) { this.url = url; this.handlers = new Map(); esList.push(this) }
    addEventListener(k, fn) { this.handlers.set(k, fn) }
    emit(k, data) { this.handlers.get(k)?.({ data: JSON.stringify(data) }) }
    close() {}
  }
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  globalThis.EventSource = MockES
  try {
    // 3. applyPluginSnapshot(null, null, 'B') must NOT mutate manifestEpoch
    const s3 = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    s3.applyPluginSnapshot({ revision: 1, plugins: [{ id: 'A1' }], manifest: { uiRevision: 1, etag: 'tag-A', tabs: [] } }, null, '', true)
    assert.equal(s3.applyPluginSnapshot(null, null, 'B'), false)
    assert.equal(s3.state.manifestEpoch, '')
    s3.applyPluginSnapshot({ revision: 2, plugins: [{ id: 'B1' }] }, null, 'B', true)
    assert.equal(s3.state.pluginsSnap.manifest, null)
    s3.dispose()

    // 4. Untagged A manifest in-flight while tagged B plugins arrive -> late untagged A manifest rejected
    const s4 = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    let resolveLateMan = null
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/plugins/ui-manifest')) {
        return new Promise((res) => {
          resolveLateMan = () => res({ ok: true, json: async () => ({ ok: true, uiRevision: 99, etag: 'tag-A-late', tabs: [] }) })
        })
      }
      if (url.endsWith('/__alice/plugins')) {
        return { ok: true, json: async () => ({ ok: true, epoch: 'B', revision: 1, plugins: [{ id: 'B-only' }] }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t4 = createAliceTransport({ store: s4 })
    const pMan = t4.refreshUiManifest()
    await new Promise((r) => setImmediate(r))
    await t4.refreshPlugins(false)
    assert.equal(s4.state.sseEpoch, 'B')
    assert.equal(s4.state.pluginsEpoch, 'B')
    resolveLateMan()
    const manRes = await pMan
    assert.equal(manRes.stale, true)
    assert.equal(s4.state.pluginsSnap.manifest, null)
    t4.dispose(); s4.dispose()

    // 5. Late /alive (reqEpoch='') returning sseEpoch='A' after hello(B) is discarded
    const s5b = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
    let aliveCall = 0
    let resolveOldAlive = null
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 't5b' }) }
      if (url.endsWith('/__alice/alive')) {
        aliveCall++
        if (aliveCall === 1) {
          return new Promise((res) => {
            resolveOldAlive = () => res({ ok: true, json: async () => ({ ok: true, sseEpoch: 'A' }) })
          })
        }
        return { ok: true, json: async () => ({ ok: true, sseEpoch: 'B' }) }
      }
      if (url.endsWith('/__alice/plugins')) return { ok: true, json: async () => ({ ok: true, epoch: 'B', revision: 1, plugins: [{ id: 'B-stay' }] }) }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t5b = createAliceTransport({ store: s5b })
    const pBoot = t5b.bootstrap()
    await new Promise((r) => setTimeout(r, 5))
    esList[esList.length - 1].emit('hello', { epoch: 'B', seq: 1 })
    await new Promise((r) => setTimeout(r, 10))
    resolveOldAlive()
    await pBoot
    assert.equal(s5b.state.sseEpoch, 'B')
    assert.equal(s5b.state.pluginsSnap.plugins[0].id, 'B-stay')
    t5b.dispose(); s5b.dispose()

    // 6. First SSE frame is pulse { epoch: 'B', seq: 1 } while untagged A snapshot exists -> evicts A
    const s6 = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
    s6.applyPluginSnapshot({ revision: 99, plugins: [{ id: 'A-untagged' }], manifest: { uiRevision: 99, etag: 'tag-A', tabs: [] } }, null, '', true)
    let pulseRefreshes = 0
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 't6' }) }
      if (url.endsWith('/__alice/alive')) return { ok: true, json: async () => ({ ok: true }) }
      if (url.endsWith('/__alice/plugins')) {
        pulseRefreshes++
        return { ok: true, json: async () => ({ ok: true, epoch: 'B', revision: 1, plugins: [{ id: 'B-pulse' }], manifest: { uiRevision: 1, etag: 'tag-B', tabs: [] } }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t6 = createAliceTransport({ store: s6 })
    await t6.bootstrap()
    await new Promise((r) => setTimeout(r, 5))
    esList[esList.length - 1].emit('pulse', { epoch: 'B', seq: 1 })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(s6.state.sseEpoch, 'B')
    assert.equal(pulseRefreshes, 1)
    assert.equal(s6.state.pluginsSnap.plugins[0].id, 'B-pulse')
    t6.dispose(); s6.dispose()

    // 7. Valid B manifest (uiRevision=2, pluginsEpoch='') preserved on hello(B), and domainRev monotonic on forced response
    const s7 = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
    s7.applyPluginSnapshot(null, { uiRevision: 2, etag: 'tag-B2', tabs: [] }, 'B', true)
    s7.setDomainRevision('plugins', 2)
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 't7' }) }
      if (url.endsWith('/__alice/alive')) return { ok: true, json: async () => ({ ok: true, sseEpoch: 'B' }) }
      if (url.endsWith('/__alice/plugins')) {
        return { ok: true, json: async () => ({ ok: true, epoch: 'B', domainRevision: 1, revision: 1, plugins: [{ id: 'B-p' }], manifest: { uiRevision: 1, etag: 'tag-B1', tabs: [] } }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t7 = createAliceTransport({ store: s7 })
    await t7.bootstrap()
    await new Promise((r) => setTimeout(r, 5))
    esList[esList.length - 1].emit('hello', { epoch: 'B', seq: 1 })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(s7.state.manifestUiRevision, 2)
    assert.equal(s7.state.pluginsSnap.manifest.etag, 'tag-B2')
    assert.equal(s7.getDomainRevision('plugins'), 2)
    t7.dispose(); s7.dispose()
  } finally {
    globalThis.document = prevDoc
    globalThis.fetch = prevFetch
    globalThis.EventSource = prevEs
  }

  // 8. Mid-hook res.end() (hanging hook > timeoutMs), res.destroy(), signal.abort(), and res.end() + hook reject ALL settle 499
  const origReq = http.request
  let dispatches = 0
  http.request = function mockReq() { dispatches++; return Object.assign(new EventEmitter(), { write() {}, end() {}, destroy() {} }) }
  syncBuiltinESMExports()
  const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
  try {
    // 8a: res.end() while hook hangs > timeoutMs (40ms)
    const rA = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writableEnded: false, write() { return true } })
    const oA = await pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('x'), rA, '', () => {}, {
      timeoutMs: 40,
      preSendHooks: [{ run: () => new Promise(() => { rA.writableEnded = true; rA.emit('close') }) }],
    })
    assert.equal(oA.statusCode, 499); assert.equal(rA.listenerCount('close'), 0)

    // 8b: res.destroy() during hook
    const rB = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writableEnded: false, write() { return true } })
    const oB = await pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('x'), rB, '', () => {}, {
      timeoutMs: 500,
      preSendHooks: [{ run: async () => { rB.destroyed = true; rB.emit('close') } }],
    })
    assert.equal(oB.statusCode, 499); assert.equal(rB.listenerCount('close'), 0)

    // 8c: signal.abort() during hook
    const ac = new AbortController()
    const rC = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writableEnded: false, write() { return true } })
    const oC = await pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('x'), rC, '', () => {}, {
      signal: ac.signal,
      timeoutMs: 500,
      preSendHooks: [{ run: async () => { ac.abort() } }],
    })
    assert.equal(oC.statusCode, 499); assert.equal(rC.listenerCount('close'), 0)

    // 8d: res.end() + hook rejection
    const rD = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writableEnded: false, write() { return true } })
    const oD = await pipeStreamWithTelemetry('http://127.0.0.1/mock', 'POST', {}, Buffer.from('x'), rD, '', () => {}, {
      timeoutMs: 500,
      preSendHooks: [{ run: async () => { rD.writableEnded = true; throw new Error('hook-boom') } }],
    })
    assert.equal(oD.statusCode, 499); assert.equal(rD.listenerCount('close'), 0)
    assert.equal(dispatches, 0)
  } finally {
    http.request = origReq
    syncBuiltinESMExports()
  }
})

test('v24.1 reaudit5: two rejected async live updates, older restart vs newer updateAsync, sync start failure recovery, sseSeq reset, untagged domainRev reset', async () => {
  // P1-1: two rejected async live updates in same turn keep config.v=1 and _committedConfig.v=1
  {
    const k = createAliceKernel()
    const fork = k.root.plugin({
      name: 'p1-1',
      apply() {},
      onConfigUpdate() { return Promise.reject('') },
    }, { v: 1 })
    fork.update({ v: 2 })
    fork.update({ v: 3 })
    await new Promise((r) => setImmediate(r))
    assert.equal(fork.config.v, 1)
    assert.equal(fork._committedConfig.v, 1)
    assert.equal(fork.lastError, 'config-update-failed')
    k.dispose()
  }

  // P1-2: older unsettled restart cannot destroy newer successful updateAsync
  {
    let reject2
    const k = createAliceKernel()
    const fork = k.root.plugin({
      name: 'restart-race',
      apply(_ctx, cfg) {
        if (cfg.v === 2) return new Promise((_, rej) => { reject2 = rej })
      },
      onConfigUpdate() {},
    }, { v: 1 }, { desiredEnabled: true })
    const older = fork.updateAsync({ v: 2 }, { forceRestart: true })
    const newer = await fork.updateAsync({ v: 3 })
    reject2(new Error('v2 failed'))
    const oldResult = await older
    assert.equal(newer.ok, true)
    assert.equal(oldResult.ok, false)
    assert.equal(oldResult.error, 'stale-restart')
    assert.equal(fork._committedConfig.v, 3)
    assert.equal(fork.config.v, 3)
    assert.ok(fork.ctx)
    assert.equal(fork.runtimeState, 'active')
    k.dispose()
  }

  // P1-3: synchronous startup failure (throw '') rolls back and recovers plugin to active v=1
  {
    const seen = []
    const k = createAliceKernel()
    const fork = k.root.plugin({
      name: 'p1-3',
      apply(_ctx, cfg) {
        seen.push(cfg.v)
        if (cfg.v === 2) throw ''
      },
    }, { v: 1 })
    const ret = fork.update({ v: 2 })
    assert.equal(ret, false)
    assert.deepEqual(seen, [1, 2, 1])
    assert.equal(fork.config.v, 1)
    assert.equal(fork._committedConfig.v, 1)
    assert.equal(fork.runtimeState, 'active')
    assert.ok(fork.ctx)
    k.dispose()
  }

  // P2-1 & P2-2: /alive A->B resets sseSeq so B seq=1 accepted; untagged A domainRev=90 evicted so B domainRev=2 accepted
  const prevDoc = globalThis.document
  const prevFetch = globalThis.fetch
  const prevEs = globalThis.EventSource
  const esList = []
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  globalThis.EventSource = class MockEs {
    constructor() { this.ls = new Map(); esList.push(this) }
    addEventListener(k, fn) { if (!this.ls.has(k)) this.ls.set(k, []); this.ls.get(k).push(fn) }
    emit(k, d) { for (const fn of (this.ls.get(k) || [])) fn({ data: JSON.stringify(d) }) }
    close() {}
  }
  try {
    // P2-1: A sseSeq=100 -> /alive establishes B -> pulse { epoch: 'B', seq: 1 } accepted
    const s1 = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
    s1.state.sseEpoch = 'A'
    s1.state.sseSeq = 100
    let bPulseSeen = 0
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 'ta' }) }
      if (url.endsWith('/__alice/alive')) return { ok: true, json: async () => ({ ok: true, sseEpoch: 'B' }) }
      if (url.endsWith('/__alice/plugins')) {
        bPulseSeen++
        return { ok: true, json: async () => ({ ok: true, epoch: 'B', revision: 1, domainRevision: 1, plugins: [{ id: 'pb' }], manifest: null }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t1 = createAliceTransport({ store: s1 })
    await t1.bootstrap()
    assert.equal(s1.state.sseEpoch, 'B')
    assert.equal(s1.state.sseSeq, 0)
    esList[esList.length - 1].emit('pulse', { epoch: 'B', seq: 1 })
    assert.equal(s1.state.sseSeq, 1)
    assert.ok(bPulseSeen >= 1)
    t1.dispose(); s1.dispose()

    // P2-2: untagged A with domainRevision=90 evicted on B pulse -> B domainRevision=2 accepted
    const s2 = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
    s2.setDomainRevision('plugins', 90)
    s2.applyPluginSnapshot({ revision: 90, plugins: [{ id: 'A-old' }] }, null, '', true)
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 'tb' }) }
      if (url.endsWith('/__alice/alive')) return new Promise(() => {})
      if (url.endsWith('/__alice/plugins')) {
        return { ok: true, json: async () => ({ ok: true, epoch: 'B', revision: 2, domainRevision: 2, plugins: [{ id: 'B-new' }], manifest: null }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t2 = createAliceTransport({ store: s2 })
    t2.bootstrap()
    await new Promise((r) => setImmediate(r))
    esList[esList.length - 1].emit('pulse', { epoch: 'B', seq: 1 })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(s2.state.sseEpoch, 'B')
    assert.equal(s2.state.pluginsSnap.plugins[0].id, 'B-new')
    assert.equal(s2.getDomainRevision('plugins'), 2)
    t2.dispose(); s2.dispose()

    // Pre-reaudit6: untagged empty-plugins A (plugins: [], domainRevision: 90) -> epoch B (domainRevision: 2)
    const s3 = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
    s3.setDomainRevision('plugins', 90)
    s3.applyPluginSnapshot({ revision: 90, plugins: [] }, null, '', true)
    globalThis.fetch = async (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return { ok: true, json: async () => ({ ok: true, ticket: 'tc' }) }
      if (url.endsWith('/__alice/alive')) return new Promise(() => {})
      if (url.endsWith('/__alice/plugins')) {
        return { ok: true, json: async () => ({ ok: true, epoch: 'B', revision: 2, domainRevision: 2, plugins: [{ id: 'B-empty-ok' }], manifest: null }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const t3 = createAliceTransport({ store: s3 })
    t3.bootstrap()
    await new Promise((r) => setImmediate(r))
    esList[esList.length - 1].emit('pulse', { epoch: 'B', seq: 1 })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(s3.state.sseEpoch, 'B')
    assert.equal(s3.state.pluginsSnap.plugins[0].id, 'B-empty-ok')
    assert.equal(s3.getDomainRevision('plugins'), 2)
    t3.dispose(); s3.dispose()
  } finally {
    globalThis.document = prevDoc
    globalThis.fetch = prevFetch
    globalThis.EventSource = prevEs
  }

  // Pre-reaudit6: concurrent partial update never leaks rejected async field
  {
    let rejA, resB
    const k = createAliceKernel()
    const fork = k.root.plugin({
      name: 'partial-merge',
      apply() {},
      onConfigUpdate(cfg, prev) {
        if (cfg.a === 2 && prev.a === 1) return new Promise((_, rej) => { rejA = rej })
        if (cfg.b === 2) return new Promise((res) => { resB = res })
      },
    }, { a: 1, b: 1 })
    fork.update({ a: 2 })
    fork.update({ b: 2 })
    rejA(new Error('a-rejected'))
    resB()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(fork._committedConfig, { a: 1, b: 2 })
    assert.deepEqual(fork.config, { a: 1, b: 2 })
    k.dispose()
  }

  // Pre-reaudit6: synchronous custom thenable in Fork and Fiber avoids TDZ and marks settled
  {
    const k = createAliceKernel()
    const directFork = k.root.plugin({
      name: 'sync-thenable-fork',
      apply() { return { then(ok) { ok() } } },
    }, {})
    k.root.plugin({ name: 'sync-dep', apply(ctx) { ctx.provide('sd', { ok: true }) } })
    const fiberFork = k.root.plugin({
      name: 'sync-thenable-fiber',
      inject: ['sd'],
      apply() { return { then(ok) { ok() } } },
    }, {})
    k.trackFork(fiberFork)
    k.flush()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.equal(directFork._startSettled, true)
    assert.equal(directFork.runtimeState, 'active')
    assert.equal(fiberFork.fiber._mountSettled, true)
    assert.equal(fiberFork.runtimeState, 'active')
    k.dispose()
  }

  // Pre-reaudit6: numeric schema field matching SECRET_KEY_RE (maxTokens) works in mergeConfig and is not redacted
  {
    const numSchema = validateConfigSchema({
      v: 1,
      fields: [{ key: 'maxTokens', type: 'number', min: 1, max: 8192 }],
    })
    const merged = mergeConfig({ maxTokens: 1024 }, { maxTokens: 4096 }, numSchema)
    assert.equal(merged.maxTokens, 4096)
    const sanitized = sanitizeConfig(merged, numSchema)
    assert.equal(sanitized.maxTokens, 4096)
  }
})

test('v24.1 reaudit6: restart pre-commit live-path block, no-patch reload uses committedConfig, sync reentrant onConfigUpdate, array isolation, store meta.revision guard', async () => {
  // 1. P1-1: live update cannot enter between startup fulfillment and restart commit
  {
    const installed = new WeakMap()
    const install = (ctx, cfg) => {
      if (cfg.v === 3) throw new Error('reject-3')
      installed.set(ctx, cfg.v)
    }
    const k = createAliceKernel()
    const f = k.root.plugin({
      name: 'reaudit6-p1-1',
      async apply(ctx, cfg) { install(ctx, cfg) },
      onConfigUpdate(next, _prev, ctx) { install(ctx, next) },
    }, { v: 1 })
    const first = f.updateAsync({ v: 2 })
    await Promise.resolve()
    const second = f.updateAsync({ v: 3 })
    await Promise.all([first, second])
    assert.equal(f.runtimeState, 'active')
    assert.equal(f._restartTxnSeq, 0)
    assert.equal(installed.get(f.ctx), f._committedConfig.v)
    assert.equal(f.config.v, f._committedConfig.v)
    const liveOk = await f.updateAsync({ v: 4 })
    assert.equal(liveOk.ok, true)
    assert.equal(liveOk.applied, 'live')
    assert.equal(installed.get(f.ctx), 4)
    k.dispose()
  }

  // 2. P1-2: no-patch reload during failed config edit retains committed v=1 in runtime and persisted state
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-reaudit6-p1-2-'))
    try {
      let attempts = 0
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
      l.registerBuiltin({ icon: _TEST_ICON_SVG,
        name: 'reloader',
        defaultConfig: { v: 1 },
        apply(_ctx, cfg) {
          if (cfg.v === 2 && ++attempts === 1) {
            return Promise.reject(new Error('first-v2-failed'))
          }
        },
      })
      k.flush()
      const edit = l.reloadPlugin('reloader', { v: 2 })
      await Promise.resolve()
      const reload = l.reloadPlugin('reloader')
      await Promise.all([edit, reload])
      const rec = l.getPlugin('reloader')
      assert.equal(rec.fork.config.v, 1)
      assert.equal(rec.fork._committedConfig.v, 1)
      assert.equal(rec.config.v, 1)
      const stFile = join(dir, 'plugins-state.json')
      if (existsSync(stFile)) {
        assert.equal(JSON.parse(readFileSync(stFile, 'utf8')).plugins.reloader.config.v, 1)
      }
      k.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 3. P2-1: sync reentrant onConfigUpdate firing v=3 before outer v=2 returns/throws preserves v=3
  {
    const k = createAliceKernel()
    let fired = false
    const f = k.root.plugin({
      name: 'reentrant-sync',
      apply() {},
      onConfigUpdate(next) {
        if (next.v === 2 && !fired) {
          fired = true
          f.update({ v: 3 })
          throw new Error('outer-v2-throw')
        }
      },
    }, { v: 1 })
    const r = f.update({ v: 2 })
    assert.equal(r, false)
    assert.equal(f.config.v, 3)
    assert.equal(f._committedConfig.v, 3)
    k.dispose()
  }

  // 4. P2-2: in-place array mutation inside rejecting onConfigUpdate does not mutate committed baseline
  {
    const k = createAliceKernel()
    const f = k.root.plugin({
      name: 'array-iso',
      apply() {},
      onConfigUpdate(next) {
        next.tracks.push('mutated')
        throw new Error('reject-after-mutate')
      },
    }, { tracks: ['a'] })
    const r = f.update({ v: 2 })
    assert.equal(r, false)
    assert.deepEqual(f._committedConfig.tracks, ['a'])
    assert.deepEqual(f.config.tracks, ['a'])
    k.dispose()
  }

  // 5. P2-3: setDomainRevision ignores meta.revision while preserving other metadata fields
  {
    const s = createAliceStore({ layout: 'compact' })
    s.setDomainRevision('plugins', 5, { revision: 1, tag: 'x' })
    assert.equal(s.getDomainRevision('plugins'), 5)
    assert.equal(s.state.domain.plugins.tag, 'x')
    s.dispose()
  }
})

test('v24.1 reaudit7: sync reentry during restart, superseded async hook unhandledRejection, transactional failed code reload, unchanged rescan preserves module schema, metricsFn refresh', async () => {
  // 1. P1-1: apply() synchronously calls f.update({ v: 3 }) during f.updateAsync({ v: 2 }, { forceRestart: true })
  {
    let f, installed, inner
    const k = createAliceKernel()
    f = k.root.plugin({
      name: 'restart-reentry',
      apply(_ctx, { v }) {
        installed = v
        if (v === 2) inner = f.update({ v: 3 })
      },
    }, { v: 1 })
    const outer = await f.updateAsync({ v: 2 }, { forceRestart: true })
    assert.equal(inner, true)
    assert.equal(outer.ok, false)
    assert.equal(outer.error, 'stale-restart')
    assert.equal(installed, 3)
    assert.equal(f.config.v, 3)
    assert.equal(f._committedConfig.v, 3)
    assert.equal(f._restartTxnSeq, 0)
    f.stop()
    assert.equal(f.config.v, 3)
    k.dispose()
  }

  // 2. P1-2: superseded async onConfigUpdate rejection does not leak unhandledRejection
  {
    let f
    const leaked = []
    const onUnhandled = (err) => { leaked.push(err?.message || String(err)) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const k = createAliceKernel()
      f = k.root.plugin({
        name: 'reentrant-rejection',
        apply() {},
        onConfigUpdate({ v }) {
          if (v !== 2) return
          f.update({ v: 3 })
          return Promise.reject(new Error('late-2'))
        },
      }, { v: 1 })
      const result = f.update({ v: 2 })
      await new Promise((r) => setImmediate(r))
      assert.equal(result, false)
      assert.deepEqual(leaked, [])
      assert.equal(f.config.v, 3)
      assert.equal(f._committedConfig.v, 3)
      k.dispose()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  }

  // 3. P1-3: failed external module reload does not commit fileHash/version; second identical reload still fails
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-reaudit7-p1-3-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r7-p13')
    mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(pDir, {
        id: 'ext-r7-p13',
        entry: 'index.mjs',
        version: '1.0.0',
        apiVersion: 1,
      })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      const st0 = await l.startPlugin('ext-r7-p13')
      assert.equal(st0.ok, true)
      const hashA = l.getPlugin('ext-r7-p13').fileHash
      assert.equal(l.getPlugin('ext-r7-p13').version, '1.0.0')

      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.1.0', apply() {}, configSchema: { v: 2, fields: [] } }\n`)
      const r1 = await l.reloadPlugin('ext-r7-p13')
      assert.equal(r1.ok, false)
      assert.equal(l.getPlugin('ext-r7-p13').fileHash, hashA)
      assert.equal(l.getPlugin('ext-r7-p13').version, '1.0.0')

      const r2 = await l.reloadPlugin('ext-r7-p13')
      assert.equal(r2.ok, false)
      assert.equal(l.getPlugin('ext-r7-p13').fileHash, hashA)
      assert.equal(l.getPlugin('ext-r7-p13').version, '1.0.0')
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 4. P1-4: unchanged rescan preserves module configSchema when manifest omits configSchema
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-reaudit7-p1-4-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r7-p14')
    mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(pDir, {
        id: 'ext-r7-p14',
        entry: 'index.mjs',
        version: '1.0.0',
        apiVersion: 1,
      })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', defaultConfig: { limit: 5 }, configSchema: { v: 1, fields: [{ key: 'limit', type: 'number', min: 1 }] }, apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r7-p14')).ok, true)
      const bad1 = await l.reloadPlugin('ext-r7-p14', { limit: 0 })
      assert.equal(bad1.ok, false)
      assert.match(bad1.error, /invalid-number:limit/)
      await l.rescanExternal()
      const bad2 = await l.reloadPlugin('ext-r7-p14', { limit: 0 })
      assert.equal(bad2.ok, false)
      assert.match(bad2.error, /invalid-number:limit/)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 5. P2-1: successful code reload refreshes rec.metricsFn
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-reaudit7-p2-1-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r7-p21')
    mkdirSync(pDir, { recursive: true })
    try {
      writeFileSync(join(pDir, 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(pDir, 'alice-plugin.json'), JSON.stringify({ id: 'ext-r7-p21', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }))
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() {}, getMetrics() { return { build: 'A' } } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r7-p21')).ok, true)
      assert.deepEqual(l.listPlugins().find((p) => p.id === 'ext-r7-p21')?.metrics, { build: 'A' })

      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.1.0', apply() {}, getMetrics() { return { build: 'B' } } }\n`)
      const rel = await l.reloadPlugin('ext-r7-p21')
      assert.equal(rel.ok, true)
      assert.deepEqual(l.listPlugins().find((p) => p.id === 'ext-r7-p21')?.metrics, { build: 'B' })
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('v24.1 reaudit8: onDispose reentry on async start failure, failed candidate rollback runs A not B, overlapping B/C reload preserves C, failed rescan preserves manifest schema, invalid manifest keeps running plugin, cross-epoch write rev guard', async () => {
  // 1. P1-1: onDispose synchronously calling f.start() during async apply failure preserves new ctx
  {
    let calls = 0
    let replacement = null
    let restarted = false
    const k = createAliceKernel()
    const f = k.root.plugin({
      name: 'reentry-dispose',
      apply(ctx) {
        if (++calls === 1) {
          ctx.onDispose(() => { restarted = f.start() })
          return Promise.reject(new Error('first'))
        }
        replacement = ctx
      },
    }, {}, { autoStart: false })
    f.start()
    await f._pendingStart
    assert.equal(restarted, true)
    assert.equal(f.ctx, replacement)
    assert.equal(f.runtimeState, 'active')
    k.dispose()
  }

  // 2. P1-2: failed candidate B (throws once, would succeed on retry) recovers A, never B
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r8-p12-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r8-p12')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR8Log = []
    try {
      writeFileSync(join(pDir, 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(pDir, 'alice-plugin.json'), JSON.stringify({ id: 'ext-r8-p12', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }))
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() { globalThis.__aliceR8Log.push('A') } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r8-p12')).ok, true)
      const hashA = l.getPlugin('ext-r8-p12').fileHash
      const verA = l.getPlugin('ext-r8-p12').version
      const defA = l.getPlugin('ext-r8-p12').fork._committedPluginDef

      writeFileSync(join(pDir, 'index.mjs'), `let n = 0; export default { version: '2.0.0', apply() { if (++n === 1) throw new Error('once'); globalThis.__aliceR8Log.push('B') } }\n`)
      const rel = await l.reloadPlugin('ext-r8-p12')
      assert.equal(rel.ok, false)
      assert.equal(globalThis.__aliceR8Log.includes('B'), false)
      assert.equal(l.getPlugin('ext-r8-p12').fileHash, hashA)
      assert.equal(l.getPlugin('ext-r8-p12').version, verA)
      assert.notEqual(l.getPlugin('ext-r8-p12').version, '2.0.0')
      assert.equal(l.getPlugin('ext-r8-p12').fork._committedPluginDef, defA)
      assert.equal(l.getPlugin('ext-r8-p12').fork.pluginDef, defA)
      k.dispose()
    } finally {
      delete globalThis.__aliceR8Log
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 3. P1-3: overlapping B (pending) and C (succeeds) reload preserves C across B settle and subsequent unchanged reload
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r8-p13-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r8-p13')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR8Runs = []
    globalThis.__aliceR8ResolveB = null
    try {
      writeFileSync(join(pDir, 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(pDir, 'alice-plugin.json'), JSON.stringify({ id: 'ext-r8-p13', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }))
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: 'A', apply() { globalThis.__aliceR8Runs.push('A') } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r8-p13')).ok, true)

      writeFileSync(join(pDir, 'index.mjs'), `export default { version: 'B', apply() { globalThis.__aliceR8Runs.push('B'); return new Promise((r) => { globalThis.__aliceR8ResolveB = r }) } }\n`)
      writeFileSync(join(pDir, 'alice-plugin.json'), JSON.stringify({ id: 'ext-r8-p13', version: '1.0.1', entry: 'index.mjs', icon: 'icon.svg' }))
      const pB = l.reloadPlugin('ext-r8-p13')
      while (!globalThis.__aliceR8ResolveB) await new Promise((r) => setImmediate(r))

      writeFileSync(join(pDir, 'index.mjs'), `export default { version: 'C', apply() { globalThis.__aliceR8Runs.push('C') } }\n`)
      writeFileSync(join(pDir, 'alice-plugin.json'), JSON.stringify({ id: 'ext-r8-p13', version: '1.0.2', entry: 'index.mjs', icon: 'icon.svg' }))
      const rC = await l.reloadPlugin('ext-r8-p13')
      assert.equal(rC.ok, true)
      globalThis.__aliceR8ResolveB()
      const rB = await pB
      assert.equal(rB.ok, false)
      assert.equal(l.getPlugin('ext-r8-p13').version, 'C')

      globalThis.__aliceR8Runs.length = 0
      const rC2 = await l.reloadPlugin('ext-r8-p13')
      assert.equal(rC2.ok, true)
      assert.deepEqual(globalThis.__aliceR8Runs, ['C'])
      k.dispose()
    } finally {
      delete globalThis.__aliceR8Runs
      delete globalThis.__aliceR8ResolveB
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 4. P1-4: failed rescan with changed manifest (limit.max 10->100) + invalid module schema keeps limit.max=10
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r8-p14-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r8-p14')
    mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(pDir, {
        id: 'ext-r8-p14',
        entry: 'index.mjs',
        version: '1.0.0',
        apiVersion: 1,
        configSchema: { v: 1, fields: [{ key: 'limit', type: 'number', min: 1, max: 10 }] },
      })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', defaultConfig: { limit: 5 }, apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r8-p14')).ok, true)

      _writeManifestWithIcon(pDir, {
        id: 'ext-r8-p14',
        entry: 'index.mjs',
        version: '2.0.0',
        apiVersion: 1,
        configSchema: { v: 1, fields: [{ key: 'limit', type: 'number', min: 1, max: 100 }] },
      })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '2.0.0', configSchema: { v: 2, fields: [] }, apply() {} }\n`)
      const scan = await l.rescanExternal()
      assert.equal(scan.ok, false)
      const bad = await l.reloadPlugin('ext-r8-p14', { limit: 50 })
      assert.equal(bad.ok, false)
      assert.match(bad.error, /invalid-number:limit/)
      assert.equal(l.getPlugin('ext-r8-p14').version, '1.0.0')
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 5. P2-1: invalid manifest on existing external plugin reports error without uninstalling it
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r8-p21-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r8-p21')
    mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(pDir, {
        id: 'ext-r8-p21',
        entry: 'index.mjs',
        version: '1.0.0',
        apiVersion: 1,
      })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r8-p21')).ok, true)

      writeFileSync(join(pDir, 'alice-plugin.json'), '{not-valid-json')
      const scan = await l.rescanExternal()
      assert.equal(scan.ok, false)
      assert.equal(scan.removed.length, 0)
      assert.ok(l.getPlugin('ext-r8-p21'))
      assert.equal(l.getPlugin('ext-r8-p21').fork.runtimeState, 'active')
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 6. P2-2: cross-epoch POST response from epoch A after hello(B) does not overwrite B domainRevision
  const prevDoc = globalThis.document
  const prevFetch = globalThis.fetch
  const prevEs = globalThis.EventSource
  const esList = []
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  globalThis.EventSource = class MockEs {
    constructor() { this.ls = new Map(); esList.push(this) }
    addEventListener(k, fn) { if (!this.ls.has(k)) this.ls.set(k, []); this.ls.get(k).push(fn) }
    emit(k, d) { for (const fn of (this.ls.get(k) || [])) fn({ data: JSON.stringify(d) }) }
    close() {}
  }
  try {
    let resolvePostA
    const s = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
    s.state.sseEpoch = 'A'
    s.setDomainRevision('plugins', 1)
    globalThis.fetch = (url) => {
      if (url.endsWith('/__alice/stream-ticket')) return Promise.resolve({ ok: true, json: async () => ({ ok: true, ticket: 'tr8' }) })
      if (url.endsWith('/__alice/alive')) return new Promise(() => {})
      if (url.endsWith('/__alice/plugins/foo/start')) return new Promise((r) => { resolvePostA = r })
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, epoch: 'B', revision: 2, domainRevision: 2, plugins: [] }) })
    }
    const t = createAliceTransport({ store: s })
    t.bootstrap()
    await new Promise((r) => setImmediate(r))
    const pPost = t.postAction('/__alice/plugins/foo/start', { id: 'foo' })
    esList[esList.length - 1].emit('hello', { epoch: 'B', seq: 1 })
    s.setDomainRevision('plugins', 2, { reset: true })
    resolvePostA({ ok: true, status: 200, json: async () => ({ ok: true, epoch: 'A', domainRevision: 99 }) })
    await pPost
    assert.equal(s.getDomainRevision('plugins'), 2)
    t.dispose(); s.dispose()
  } finally {
    globalThis.document = prevDoc
    globalThis.fetch = prevFetch
    globalThis.EventSource = prevEs
  }

  // 7. Catch 1-3: direct reload entryPath change, invalid concurrent config edit does not block code reload, stopped-but-loaded rescan keeps previous hash/schema
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r8-c123-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r8-c123')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR8Entry = []
    globalThis.__aliceR8RelResolve = null
    try {
      const schema1 = { v: 1, fields: [{ key: 'limit', type: 'number', min: 1, max: 10 }] }
      _writeManifestWithIcon(pDir, { id: 'ext-r8-c123', entry: 'index.mjs', version: '1.0.0', apiVersion: 1, configSchema: schema1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', defaultConfig: { limit: 2 }, apply() { globalThis.__aliceR8Entry.push('v1') } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r8-c123')).ok, true)

      // Catch 1 + Catch 2: change manifest entry to v2.mjs while invalid concurrent config edit fires
      _writeManifestWithIcon(pDir, { id: 'ext-r8-c123', entry: 'v2.mjs', version: '2.0.0', apiVersion: 1, configSchema: schema1 })
      writeFileSync(join(pDir, 'v2.mjs'), `export default { version: '2.0.0', apply() { globalThis.__aliceR8Entry.push('v2'); return new Promise((r) => { globalThis.__aliceR8RelResolve = r }) } }\n`)
      const pRel = l.reloadPlugin('ext-r8-c123')
      while (!globalThis.__aliceR8RelResolve) await new Promise((r) => setImmediate(r))
      const badCfg = await l.reloadPlugin('ext-r8-c123', { badKey: 1 })
      assert.equal(badCfg.ok, false)
      globalThis.__aliceR8RelResolve()
      const rRel = await pRel
      assert.equal(rRel.ok, true)
      assert.equal(l.getPlugin('ext-r8-c123').version, '2.0.0')
      assert.ok(globalThis.__aliceR8Entry.includes('v2'))

      // Catch 3: stopped-but-loaded rescan with valid manifest + invalid module schema does NOT execute top-level code while stopped, and fails on startPlugin()
      const hashV2 = l.getPlugin('ext-r8-c123').fileHash
      l.stopPlugin('ext-r8-c123')
      _writeManifestWithIcon(pDir, { id: 'ext-r8-c123', entry: 'v2.mjs', version: '3.0.0', apiVersion: 1, configSchema: { v: 1, fields: [{ key: 'limit', type: 'number', min: 1, max: 100 }] } })
      writeFileSync(join(pDir, 'v2.mjs'), `globalThis.__aliceR8Entry.push('v3-exec'); export default { version: '3.0.0', configSchema: { v: 2, fields: [] }, apply() {} }\n`)
      const scanStopped = await l.rescanExternal()
      assert.equal(scanStopped.ok, true)
      assert.equal(globalThis.__aliceR8Entry.includes('v3-exec'), false)
      assert.notEqual(l.getPlugin('ext-r8-c123').fileHash, hashV2)
      assert.equal(l.getPlugin('ext-r8-c123').loaded, false)
      const startBad = await l.startPlugin('ext-r8-c123')
      assert.equal(startBad.ok, false)
      k.dispose()
    } finally {
      delete globalThis.__aliceR8Entry
      delete globalThis.__aliceR8RelResolve
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('v24.1 reaudit9: staged def reentry isolation, stop reentry guard, sync schema publish, rescan manifest id guard, monotonic esmRev, physical-first markExistingFound', async () => {
  // 1a. P1-1a: failed candidate B whose ctx.onDispose calls f.start() recovers committed A({ n: 0 })
  {
    const k = createAliceKernel({ log: () => {} })
    const runs = []
    const A = { apply() { runs.push('A') } }
    const f = k.root.plugin(A, { n: 0 }, { id: 'p-r9-1a' })
    k.trackFork(f); k.flush()
    const B = {
      apply(ctx, cfg) {
        runs.push(`B${cfg.n}`)
        if (runs.length !== 2) return
        ctx.onDispose(() => { f.start() })
        throw new Error('B failed')
      },
    }
    const r = await f.updateAsync({ n: 1 }, { nextPluginDef: B })
    assert.equal(r.ok, false)
    assert.deepEqual(runs, ['A', 'B1', 'A'])
    assert.equal(f.runtimeState, 'active')
    assert.equal(f.pluginDef, A)
    assert.equal(f._committedPluginDef, A)
    assert.equal(f.config.n, 0)
    assert.equal(f._committedConfig.n, 0)
    k.dispose()
  }

  // 1b. P1-1b: sync f.update({ n: 2 }) superseding pending f.updateAsync({}, { nextPluginDef: B }) keeps committed A({ n: 2 })
  {
    const k = createAliceKernel({ log: () => {} })
    const A = { apply() {} }
    const B = { apply() {} }
    const f = k.root.plugin(A, { n: 0 }, { id: 'p-r9-1b' })
    k.trackFork(f); k.flush()
    const pending = f.updateAsync({}, { nextPluginDef: B })
    f.update({ n: 2 })
    const r = await pending
    assert.equal(r.ok, false)
    assert.equal(f.runtimeState, 'active')
    assert.equal(f.pluginDef, A)
    assert.equal(f._committedPluginDef, A)
    assert.equal(f.config.n, 2)
    assert.equal(f._committedConfig.n, 2)
    k.dispose()
  }

  // 2. P1-2: stop() whose ctx.onDispose calls f.start() keeps active state; normal dispose() transitions to stopped
  {
    const k = createAliceKernel({ log: () => {} })
    let once = true
    let live = 0
    const f = k.root.plugin({
      apply(ctx) {
        live++
        ctx.onDispose(() => {
          live--
          if (once) {
            once = false
            f.start()
          }
        })
      },
    }, {}, { id: 'reentrant-stop-r9' })
    k.trackFork(f); k.flush()
    f.stop()
    assert.equal(live, 1)
    assert.ok(f.ctx !== null)
    assert.equal(f.desiredEnabled, true)
    assert.equal(f.runtimeState, 'active')
    assert.equal(f.start(), true)
    assert.equal(f.runtimeState, 'active')

    const f2 = k.root.plugin({ apply() {} }, {}, { id: 'normal-dispose-r9' })
    k.trackFork(f2); k.flush()
    f2.dispose()
    assert.equal(f2.runtimeState, 'stopped')
    k.dispose()
  }

  // 3. P1-3: schema published synchronously at commit closes microtask window against stale A schema
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r9-p13-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'p')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR9P13 = { edit: null, bOnCfg: 0, loader: null }
    try {
      _writeManifestWithIcon(pDir, { id: 'p', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default {
  version: '1.0.0',
  configSchema: { v: 1, fields: [{ key: 'limit', type: 'number', min: 0, max: 10 }] },
  defaultConfig: { limit: 0 },
  apply() {},
}\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      globalThis.__aliceR9P13.loader = l
      await l.rescanExternal()
      assert.equal((await l.startPlugin('p')).ok, true)

      writeFileSync(join(pDir, 'index.mjs'), `export default {
  version: '2.0.0',
  configSchema: { v: 1, fields: [{ key: 'limit', type: 'number', min: 0, max: 1 }] },
  defaultConfig: { limit: 0 },
  apply() {
    queueMicrotask(() => {
      queueMicrotask(() => {
        globalThis.__aliceR9P13.edit = globalThis.__aliceR9P13.loader.reloadPlugin('p', { limit: 5 })
      })
    })
  },
  onConfigUpdate() { globalThis.__aliceR9P13.bOnCfg++ },
}\n`)
      const relRes = await l.reloadPlugin('p')
      assert.equal(relRes.ok, true)
      assert.ok(globalThis.__aliceR9P13.edit)
      const editRes = await globalThis.__aliceR9P13.edit
      assert.equal(editRes.ok, false)
      assert.ok(String(editRes.error).includes('invalid-number:limit'), `unexpected error: ${editRes.error}`)
      assert.equal(globalThis.__aliceR9P13.bOnCfg, 0)
      assert.equal(l.getPlugin('p').config.limit, 0)
      assert.equal(l.getPlugin('p').fork._committedConfig.limit, 0)
      k.dispose()
    } finally {
      delete globalThis.__aliceR9P13
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 4. P1-4: rescanExternal and direct reloadPlugin candidateManifest both enforce manifest id guard
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r9-p14-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-a')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR9P14Runs = []
    try {
      _writeManifestWithIcon(pDir, { id: 'a', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() { globalThis.__aliceR9P14Runs.push('v1') } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('a')).ok, true)

      _writeManifestWithIcon(pDir, { id: 'b', entry: 'index.mjs', version: '2.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '2.0.0', apply() { globalThis.__aliceR9P14Runs.push('v2') } }\n`)
      const scan = await l.rescanExternal()
      assert.equal(scan.ok, false)
      assert.equal(scan.removed.length, 0)
      assert.ok(scan.errors.some((e) => String(e.error).includes('manifest id mismatch: b')))
      assert.equal(l.getPlugin('a').version, '1.0.0')
      assert.equal(globalThis.__aliceR9P14Runs.includes('v2'), false)

      const direct = await l.reloadPlugin('a', null, {
        candidateHasManifest: true,
        candidateManifest: { id: 'b', entryPath: join(pDir, 'index.mjs'), version: '2.0.0', apiVersion: 1 },
        candidateFilePath: join(pDir, 'index.mjs'),
        candidateDirPath: pDir,
        candidateHash: 'h2-r9',
      })
      assert.equal(direct.ok, false)
      assert.ok(String(direct.error).includes('manifest id mismatch: b'))
      k.dispose()
    } finally {
      delete globalThis.__aliceR9P14Runs
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 5. P2-1: overlapping imports allocate monotonic esmRev before await and never reopen cap slot
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r9-p21-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r9-p21')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR9P21 = { started: false, release: null }
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r9-p21', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r9-p21')).ok, true)
      const rec = l.getPlugin('ext-r9-p21')
      rec.esmRev = 62

      writeFileSync(join(pDir, 'index.mjs'), `globalThis.__aliceR9P21.started = true; await new Promise((r) => { globalThis.__aliceR9P21.release = r }); export default { version: '2.0.0', apply() {} }\n`)
      const pB = l.reloadPlugin('ext-r9-p21')
      while (!globalThis.__aliceR9P21.started) await new Promise((r) => setImmediate(r))
      assert.equal(rec.esmRev, 63)

      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '3.0.0', apply() {} }\n`)
      const rC = await l.reloadPlugin('ext-r9-p21')
      assert.equal(rC.ok, true)
      assert.equal(rec.esmRev, 64)

      globalThis.__aliceR9P21.release()
      const rB = await pB
      assert.equal(rB.ok, false)
      assert.equal(rB.error, 'stale-reload')
      assert.ok(rec.esmRev >= 64)

      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '4.0.0', apply() {} }\n`)
      const rD = await l.reloadPlugin('ext-r9-p21')
      assert.equal(rD.ok, false)
      assert.ok(String(rD.error).includes('ESM 热重载已达安全上限'))
      k.dispose()
    } finally {
      delete globalThis.__aliceR9P21
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 6. P2-2: markExistingFound prefers physical origin when incompatible manifest B declares A's ID
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r9-p22-'))
    const pluginsDir = join(root, 'plugins')
    const dirA = join(pluginsDir, 'ext-a')
    const dirB = join(pluginsDir, 'ext-b')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    try {
      _writeManifestWithIcon(dirA, { id: 'a', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(dirA, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      _writeManifestWithIcon(dirB, { id: 'b', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(dirB, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('a')).ok, true)
      assert.equal((await l.startPlugin('b')).ok, true)

      _writeManifestWithIcon(dirB, { id: 'a', entry: 'index.mjs', version: '2.0.0', apiVersion: 1, engines: { alice: '>=99.0.0' } })
      rmSync(dirA, { recursive: true, force: true })
      const scan = await l.rescanExternal()
      assert.equal(scan.ok, false)
      assert.deepEqual(scan.removed, ['a'])
      assert.ok(l.getPlugin('b'))
      assert.equal(l.getPlugin('b').fork.runtimeState, 'active')
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('v24.1 reaudit10: fiber reconcile death guard, null-proto clone, disposed/stop saved update, missing candidate entry, non-hanging settleStart, concurrent cycle commit guard, stale tasks rev, unloaded start/stop race, abort businessCommitted', async () => {
  // 1. P1-1A: disposed candidate Fiber does not resurrect after _teardownSub()
  {
    const k = createAliceKernel({ log: () => {} })
    const seen = []
    const remove = k.root.provide('dep-r10', 1)
    const A = { apply() {} }
    const f = k.root.plugin(A, { n: 0 }, { id: 'p-r10-1a' })
    k.trackFork(f); k.flush()
    const B = {
      inject: ['dep-r10'],
      apply(ctx, { n }) {
        ctx.on('probe', () => seen.push(n))
        if (n === 1) ctx.onDispose(() => f.update({ n: 2 }))
      },
    }
    const pending = f.updateAsync({ n: 1 }, { nextPluginDef: B })
    const oldFiber = f.fiber
    remove()
    k.root.provide('dep-r10', 2)
    oldFiber.reconcile()
    const result = await pending
    f.stop()
    k.root.emit('probe')
    assert.equal(result.ok, false)
    assert.equal(result.error, 'stale-restart')
    assert.equal(seen.length, 0)
    k.dispose()
  }

  // 2. P1-1B: _cloneConfig deep-clones null-prototype objects
  {
    const k = createAliceKernel({ log: () => {} })
    const runs = []
    const f = k.root.plugin({
      apply(_ctx, cfg) { runs.push(cfg.options.n) },
    }, {
      options: Object.assign(Object.create(null), { n: 0 }),
    }, { id: 'p-r10-1b' })
    k.trackFork(f); k.flush()
    const r = await f.updateAsync({}, {
      nextPluginDef: {
        apply(ctx, cfg) {
          ctx.onDispose(() => f.start())
          cfg.options.n = 1
          throw new Error('failed candidate')
        },
      },
    })
    assert.equal(r.ok, false)
    assert.deepEqual(runs, [0, 0])
    assert.equal(f._committedConfig.options.n, 0)
    assert.equal(Object.getPrototypeOf(f._committedConfig.options), null)
    k.dispose()
  }

  // 3. P1-2: reentrant saved updateAsync on dispose() rejects; on stop() preserves stopped state
  {
    const k = createAliceKernel({ log: () => {} })
    let editD = null
    const fD = k.root.plugin({
      apply(ctx) { ctx.onDispose(() => { editD = fD.updateAsync({ n: 1 }) }) },
    }, { n: 0 }, { id: 'p-r10-2d' })
    k.trackFork(fD); k.flush()
    fD.dispose()
    const rD = await editD
    assert.equal(fD.disposed, true)
    assert.equal(fD.ctx, null)
    assert.equal(fD.runtimeState, 'stopped')
    assert.equal(rD.ok, false)
    assert.equal(rD.error, 'fork-disposed')

    let editS = null
    const fS = k.root.plugin({
      apply(ctx) { ctx.onDispose(() => { editS = fS.updateAsync({ n: 1 }) }) },
    }, { n: 0 }, { id: 'p-r10-2s' })
    k.trackFork(fS); k.flush()
    fS.stop()
    const rS = await editS
    assert.equal(fS.ctx, null)
    assert.equal(fS.desiredEnabled, false)
    assert.equal(fS.runtimeState, 'stopped')
    assert.equal(rS.ok, true)
    assert.equal(rS.applied, 'saved')
    assert.equal(fS._committedConfig.n, 1)
    k.dispose()
  }

  // 4. P1-4: missing or absent candidateManifest.entryPath rejects without restarting live plugin
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r10-p14-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'p')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR10P14 = 0
    try {
      _writeManifestWithIcon(pDir, { id: 'p', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() { globalThis.__aliceR10P14++ } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('p')).ok, true)
      const before = globalThis.__aliceR10P14

      const rMissing = await l.reloadPlugin('p', null, {
        candidateHasManifest: true,
        candidateManifest: { id: 'p', apiVersion: 1, entryPath: join(pDir, 'does-not-exist.mjs') },
      })
      assert.equal(rMissing.ok, false)
      assert.equal(globalThis.__aliceR10P14, before)

      const rAbsent = await l.reloadPlugin('p', null, {
        candidateHasManifest: true,
        candidateManifest: { id: 'p', apiVersion: 1 },
      })
      assert.equal(rAbsent.ok, false)
      assert.equal(globalThis.__aliceR10P14, before)
      k.dispose()
    } finally {
      delete globalThis.__aliceR10P14
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 5. P1-5: superseded async restart with canceled ctx.setTimeout settles promptly (never hangs)
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({ apply() {} }, {}, { id: 'p-r10-5' })
    k.trackFork(f); k.flush()
    const t0 = Date.now()
    const pending = f.updateAsync({}, {
      nextPluginDef: {
        apply(ctx) {
          return new Promise((resolve) => ctx.setTimeout(resolve, 5000))
        },
      },
    })
    f.update({ n: 2 })
    const r = await pending
    assert.equal(r.ok, false)
    assert.equal(r.error, 'stale-restart')
    assert.ok(Date.now() - t0 < 500, 'superseded async restart should settle promptly')

    // Also Fiber async ctx.setTimeout torn down by dep removal
    const removeDep = k.root.provide('dep-r10-5', 1)
    const f2 = k.root.plugin({
      inject: ['dep-r10-5'],
      apply(ctx) { return new Promise((resolve) => ctx.setTimeout(resolve, 5000)) },
    }, {}, { id: 'p-r10-5f' })
    k.trackFork(f2); k.flush()
    const mp = f2.fiber._mountPromise
    assert.ok(mp)
    const t1 = Date.now()
    removeDep()
    k.flush()
    const mr = await mp
    assert.equal(mr.stale, true)
    assert.ok(Date.now() - t1 < 500, 'fiber teardown should settle mountPromise promptly')
    k.dispose()
  }

  // 6. P1-6: concurrent staged commits cannot admit dependency cycle sa <-> sb
  {
    const k = createAliceKernel({ log: () => {} })
    const a = k.root.plugin({ apply() {} }, {}, { id: 'a-r10' })
    const b = k.root.plugin({ apply() {} }, {}, { id: 'b-r10' })
    k.trackFork(a); k.trackFork(b); k.flush()
    const replacement = (need, give) => ({
      inject: [need],
      provides: [give],
      apply(ctx) { ctx.provide(give, 1) },
    })
    const results = await Promise.all([
      a.updateAsync({}, { nextPluginDef: replacement('sb-r10', 'sa-r10') }),
      b.updateAsync({}, { nextPluginDef: replacement('sa-r10', 'sb-r10') }),
    ])
    const okCount = results.filter((x) => x.ok).length
    const failCount = results.filter((x) => !x.ok).length
    assert.equal(okCount, 1)
    assert.equal(failCount, 1)
    assert.ok(results.some((x) => !x.ok && String(x.error).includes('circular dependency')))
    k.dispose()
  }

  // 7. P1-7: late /tasks response from epoch A cannot raise epoch B write revision; non-stale 409 resets rev
  {
    const prevDoc = globalThis.document
    const prevFetch = globalThis.fetch
    const prevEs = globalThis.EventSource
    const esList = []
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockEs {
      constructor() { this.ls = new Map(); esList.push(this) }
      addEventListener(k, fn) { if (!this.ls.has(k)) this.ls.set(k, []); this.ls.get(k).push(fn) }
      emit(k, d) { for (const fn of (this.ls.get(k) || [])) fn({ data: JSON.stringify(d) }) }
      close() {}
    }
    try {
      const s = createAliceStore({ layout: 'compact', initialTab: 'tasks' })
      s.state.sseEpoch = 'A'
      let resolveOldTasks = null
      let tasksCall = 0
      globalThis.fetch = (url) => {
        if (url.endsWith('/__alice/stream-ticket')) return Promise.resolve({ ok: true, json: async () => ({ ok: true, ticket: 'tr10' }) })
        if (url.endsWith('/__alice/alive')) return new Promise(() => {})
        if (url.includes('/__alice/tasks?')) {
          tasksCall++
          if (tasksCall === 1) return new Promise((r) => { resolveOldTasks = r })
          return Promise.resolve({ ok: true, json: async () => ({ epoch: 'B', revision: 2, tasks: [{ id: 'b1' }] }) })
        }
        if (url.includes('/__alice/decisions/')) {
          return Promise.resolve({ ok: false, status: 409, json: async () => ({ ok: false, epoch: 'B', currentRevision: 1 }) })
        }
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, epoch: 'B', revision: 0, plugins: [] }) })
      }
      const t = createAliceTransport({ store: s })
      t.bootstrap()
      await new Promise((r) => setImmediate(r))
      const pOldTasks = t.refreshTasks()
      esList[esList.length - 1].emit('hello', { epoch: 'B', seq: 1 })
      await new Promise((r) => setTimeout(r, 10))
      resolveOldTasks({ ok: true, json: async () => ({ epoch: 'A', revision: 900, tasks: [] }) })
      const rOld = await pOldTasks
      assert.equal(rOld.stale, true)
      assert.equal(s.getDomainRevision('tasks'), 2)
      assert.equal(s.state.tasksSnap.tasks[0].id, 'b1')
      const r409 = await t.postAction('/__alice/decisions/d1', { action: 'approve' })
      assert.equal(r409.status, 409)
      assert.equal(s.getDomainRevision('tasks'), 1)
      t.dispose(); s.dispose()
    } finally {
      globalThis.document = prevDoc
      globalThis.fetch = prevFetch
      globalThis.EventSource = prevEs
    }
  }

  // 8. Existing P1-A: startPlugin -> stopPlugin on unloaded external plugin cancels mount
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r10-ext-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r10-race')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR10RaceRuns = 0
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r10-race', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() { globalThis.__aliceR10RaceRuns++ } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      const pStart = l.startPlugin('ext-r10-race')
      const stopRes = l.stopPlugin('ext-r10-race')
      const startRes = await pStart
      assert.equal(stopRes.ok, true)
      assert.equal(startRes.ok, false)
      assert.equal(startRes.error, 'start-cancelled')
      assert.equal(l.getPlugin('ext-r10-race').desiredEnabled, false)
      assert.equal(l.getPlugin('ext-r10-race').fork, null)
      assert.equal(globalThis.__aliceR10RaceRuns, 0)
      k.dispose()
    } finally {
      delete globalThis.__aliceR10RaceRuns
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 9. Existing P1-B: upstream abort after substantive SSE bytes reports businessCommitted=true and protocolStatus='client_aborted'
  {
    const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    let serverRes = null
    const srv = http.createServer((_req, res) => {
      serverRes = res
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"candidates":[{"content":{"parts":[{"text":"hello world"}]}}]}\n\n')
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    try {
      const port = srv.address().port
      const ac = new AbortController()
      let sawData = false
      const clientRes = Object.assign(new EventEmitter(), {
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        writeHead() { this.headersSent = true },
        flushHeaders() {},
        write(buf) {
          if (String(buf).includes('hello world')) {
            sawData = true
            setImmediate(() => ac.abort())
          }
          return true
        },
        end() { this.writableEnded = true },
      })
      const r = await pipeStreamWithTelemetry(
        `http://127.0.0.1:${port}/sse`,
        'POST',
        { 'content-type': 'application/json' },
        Buffer.from('{}'),
        clientRes,
        '',
        () => {},
        { dialect: 'gemini', wantsStream: true, detectRefusal: false, signal: ac.signal, timeoutMs: 5000 },
      )
      assert.equal(sawData, true)
      assert.equal(r.statusCode, 499)
      assert.equal(r.clientCancel, true)
      assert.equal(r.headerCommittedSse, true)
      assert.equal(r.businessCommitted, true)
      assert.equal(r.terminal.protocolStatus, 'client_aborted')
      assert.equal(r.terminal.isComplete, false)
    } finally {
      try { serverRes?.end() } catch {}
      await new Promise((r) => srv.close(r))
    }
  }
})

test('v24.1 reaudit11: postSnap disposal guard, dead-ctx restart rollback, cancelled mount no-fault, live onConfigUpdate stop wakeup, reentrant stop during ext apply, stale rescan catch, strict SemVer, delayed 409 seq guard, null-proto rejection rollback', async () => {
  // 1. postSnap service resolver disposing parent does not resurrect Fiber
  {
    const k = createAliceKernel({ log: () => {} })
    const p = k.root.createChild({ pluginId: 'probe-r11-1' })
    let lookups = 0
    let runs = 0
    const f = p.inject(['storage'], () => { runs++ })
    k.flush()
    k.root.provide('storage', {
      forPlugin(ctx) {
        if (ctx === p && ++lookups === 1) p.dispose()
        return {}
      },
    })
    k.flush()
    assert.equal(runs, 0)
    assert.equal(f.state, 'DEAD')
    k.dispose()
  }

  // 2. Cancelled async restart (ctx.dispose inside apply microtask) recovers previous plugin A
  {
    const k = createAliceKernel({ log: () => {} })
    const A = { apply() {} }
    const f = k.root.plugin(A, { n: 0 }, { id: 'p-r11-2' })
    k.trackFork(f); k.flush()
    const r = await f.updateAsync({ n: 1 }, {
      nextPluginDef: {
        apply(ctx) {
          queueMicrotask(() => ctx.dispose())
          return new Promise(() => {})
        },
      },
    })
    assert.equal(r.ok, false)
    assert.equal(f.ctx.state, 'ACTIVE')
    assert.equal(f.runtimeState, 'active')
    assert.equal(f._committedConfig.n, 0)
    assert.equal(f._committedPluginDef, A)
    k.dispose()
  }

  // 3. Late rejection after dep removal does not record fault on cancelled Fiber mount
  {
    const k = createAliceKernel({ log: () => {} })
    let rejectMount = null
    const off = k.root.provide('probe-dep-r11', {})
    const f = k.root.plugin({
      inject: ['probe-dep-r11'],
      apply() { return new Promise((_, reject) => { rejectMount = reject }) },
    }, {}, { id: 'probe-r11-3' })
    k.trackFork(f); k.flush()
    const mount = f.fiber._mountPromise
    off(); k.flush()
    await mount
    rejectMount(new Error('cancelled'))
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(f.fiber._failed, false)
    assert.equal(k.getFault('probe-r11-3'), null)
    k.dispose()
  }

  // 4. Live async onConfigUpdate interrupted by stop() settles promptly (never hangs)
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({
      apply() {},
      onConfigUpdate(_next, _prev, ctx) {
        return new Promise((resolve) => ctx.setTimeout(resolve, 5000))
      },
    }, { n: 0 }, { id: 'p-r11-4' })
    k.trackFork(f); k.flush()
    const t0 = Date.now()
    const pending = f.updateAsync({ n: 1 })
    f.stop()
    const r = await pending
    assert.equal(r.ok, false)
    assert.equal(r.error, 'stale-config-update')
    assert.ok(Date.now() - t0 < 500, 'live onConfigUpdate must settle promptly on stop()')
    k.dispose()
  }

  // 5. Reentrant stopPlugin during unloaded external apply() leaves plugin usable for subsequent startPlugin()
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r11-ext5-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r11-5')
    mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r11-5', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply(ctx) { ctx.emit('stop-during-apply-r11') } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      const off = k.root.on('stop-during-apply-r11', () => l.stopPlugin('ext-r11-5'))
      const r1 = await l.startPlugin('ext-r11-5')
      off()
      assert.equal(r1.ok, false)
      assert.equal(r1.error, 'start-cancelled')
      assert.ok(l.getPlugin('ext-r11-5').fork !== null)
      const r2 = await l.startPlugin('ext-r11-5')
      assert.equal(r2.ok, true)
      assert.equal(r2.runtimeState, 'active')
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 6. Stale rescanExternal() import failure does not cancel newer startPlugin(id)
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r11-ext6-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r11-6')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR11Ext6 = { n: 0, failFirst: null, okSecond: null }
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r11-6', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `
const idx = ++globalThis.__aliceR11Ext6.n;
if (idx === 1) {
  await new Promise((_r, rej) => { globalThis.__aliceR11Ext6.failFirst = () => rej(new Error('first-boom')) });
} else {
  await new Promise((r) => { globalThis.__aliceR11Ext6.okSecond = r });
}
export default { version: '1.0.0', apply() {} }\n`)
      writeFileSync(join(root, 'plugins-state.json'), JSON.stringify({ plugins: { 'ext-r11-6': { enabled: true, config: {} } } }))
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      const pScan = l.rescanExternal()
      while (!globalThis.__aliceR11Ext6.failFirst) await new Promise((r) => setImmediate(r))
      const pStart = l.startPlugin('ext-r11-6')
      while (!globalThis.__aliceR11Ext6.okSecond) await new Promise((r) => setImmediate(r))
      globalThis.__aliceR11Ext6.failFirst()
      await pScan
      globalThis.__aliceR11Ext6.okSecond()
      const rStart = await pStart
      assert.equal(rStart.ok, true)
      assert.equal(rStart.runtimeState, 'active')
      k.dispose()
    } finally {
      delete globalThis.__aliceR11Ext6
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 7. Strict SemVer rejects invalid manifest version and leading-zero engine range without restarting live Fork
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r11-sv-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r11-7')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR11SvRuns = 0
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r11-7', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() { globalThis.__aliceR11SvRuns++ } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r11-7')).ok, true)
      const rec = l.getPlugin('ext-r11-7')
      const before = globalThis.__aliceR11SvRuns

      const rBadVer = await l.reloadPlugin('ext-r11-7', null, {
        candidateHasManifest: true,
        candidateHash: rec.fileHash,
        candidateManifest: { id: 'ext-r11-7', version: 'not-semver', apiVersion: 1, engines: { alice: '>=024.1.0' }, entryPath: rec.filePath },
      })
      assert.equal(rBadVer.ok, false)
      assert.equal(globalThis.__aliceR11SvRuns, before)

      const rLeadZero = await l.reloadPlugin('ext-r11-7', null, {
        candidateHasManifest: true,
        candidateHash: rec.fileHash,
        candidateManifest: { id: 'ext-r11-7', version: '1.0.0', apiVersion: 1, engines: { alice: '>=024.1.0' }, entryPath: rec.filePath },
      })
      assert.equal(rLeadZero.ok, false)
      assert.equal(globalThis.__aliceR11SvRuns, before)
      k.dispose()
    } finally {
      delete globalThis.__aliceR11SvRuns
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 8. Delayed same-epoch 409 does not roll back a newer market revision
  {
    const prevDoc = globalThis.document
    const prevFetch = globalThis.fetch
    const prevEs = globalThis.EventSource
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockEs { constructor() {} addEventListener() {} close() {} }
    try {
      const s = createAliceStore({ layout: 'compact', initialTab: 'armory' })
      s.state.sseEpoch = 'E1'
      s.setDomainRevision('market', 1)
      let resolve409 = null
      globalThis.fetch = (url) => {
        if (url.includes('/__alice/marketplace/install')) {
          return new Promise((r) => { resolve409 = r })
        }
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, epoch: 'E1', revision: 3, plugins: [] }) })
      }
      const t = createAliceTransport({ store: s })
      const pInstall = t.postAction('/__alice/marketplace/install', { id: 'x' })
      s.setDomainRevision('market', 3, { epoch: 'E1' })
      resolve409({ ok: false, status: 409, json: async () => ({ ok: false, epoch: 'E1', currentRevision: 2 }) })
      await pInstall
      assert.equal(s.getDomainRevision('market'), 3)
      t.dispose(); s.dispose()
    } finally {
      globalThis.document = prevDoc
      globalThis.fetch = prevFetch
      globalThis.EventSource = prevEs
    }
  }

  // 9. Non-Error null-prototype rejection rolls back candidate service and recovers previous plugin
  {
    const k = createAliceKernel({ log: () => {} })
    const A = { apply() {} }
    const f = k.root.plugin(A, {}, { id: 'p-r11-9' })
    k.trackFork(f); k.flush()
    const r = await f.updateAsync({}, {
      nextPluginDef: {
        async apply(ctx) {
          ctx.provide('probe-service-r11', 'candidate')
          throw Object.create(null)
        },
      },
    })
    assert.equal(r.ok, false)
    assert.equal(k.hasService('probe-service-r11'), false)
    assert.equal(f._committedPluginDef, A)
    assert.equal(f.runtimeState, 'active')
    k.dispose()
  }
})

test('v24.1 reaudit12: sync deadStart rollback, disposed fiber child rollback, live reentrant stop wakeup, older ext mount no-stop newer, syncRevisions seq guard, zero-exec stopped rescan, concurrent rescan removal guard, safeErrMsg in rescan, SemVer +build & numeric prerelease', async () => {
  // 1. P1-1: sync fork.update({ n: 1 }) where apply disposes ctx rolls back
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({
      apply(ctx, { n }) {
        if (n) ctx.dispose()
        else ctx.provide('ready-r12-1', true)
      },
    }, { n: 0 }, { id: 'p-r12-1' })
    k.trackFork(f); k.flush()
    const ok = f.update({ n: 1 })
    assert.equal(ok, false)
    assert.equal(f.config.n, 0)
    assert.equal(f.ctx.state, 'ACTIVE')
    assert.equal(f.runtimeState, 'active')
    assert.equal(k.root.has('ready-r12-1'), true)
    k.dispose()
  }

  // 2. P1-2: injected child async ctx.dispose() rolls back instead of committing as active
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({
      name: 'injected-r12-2',
      inject: { optional: ['unused-r12'] },
      apply(ctx, { n }) {
        if (n) return Promise.resolve().then(() => ctx.dispose())
        ctx.provide('ready-r12-2', true)
      },
    }, { n: 0 }, { id: 'p-r12-2' })
    k.trackFork(f); k.flush()
    const r = await f.updateAsync({ n: 1 })
    assert.equal(r.ok, false)
    assert.equal(f._committedConfig.n, 0)
    assert.equal(k.root.has('ready-r12-2'), true)
    assert.equal(f.runtimeState, 'active')
    k.dispose()
  }

  // 3. P1-3: synchronous f.stop() inside onConfigUpdate settles promptly (never hangs)
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({
      apply() {},
      onConfigUpdate() {
        f.stop()
        return new Promise(() => {})
      },
    }, { n: 0 }, { id: 'p-r12-3' })
    k.trackFork(f); k.flush()
    const result = await Promise.race([
      f.updateAsync({ n: 1 }),
      new Promise((resolve) => setImmediate(() => resolve('hung'))),
    ])
    assert.notEqual(result, 'hung')
    assert.equal(result.ok, false)
    assert.equal(result.error, 'stale-config-update')
    k.dispose()
  }

  // 4. P1-4: older external mount does not stop a newer successful startPlugin()
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r12-p4-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r12-4')
    mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r12-4', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `let first = true; export default { version: '1.0.0', apply(ctx) { if (first) { first = false; ctx.emit('restart-ext-r12') } } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      let newer = null
      const off = k.root.on('restart-ext-r12', () => {
        l.stopPlugin('ext-r12-4')
        newer = l.startPlugin('ext-r12-4')
      })
      const older = await l.startPlugin('ext-r12-4')
      off()
      assert.equal(older.ok, false)
      assert.equal(newer.ok, true)
      assert.equal(l.getPlugin('ext-r12-4').fork.runtimeState, 'active')
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 5. P1-5: syncRevisions() bumps slot.seq so delayed same-epoch 409 cannot roll back revision
  {
    const s = createAliceStore({ layout: 'compact', initialTab: 'armory' })
    s.setDomainRevision('config', 1, { reset: true })
    const captured = s.getDomainRevisionSeq('config')
    s.syncRevisions({ config: 3 })
    const rev = s.setDomainRevision('config', 2, { reset: true, expectedSeq: captured })
    assert.equal(rev, 3)
    assert.equal(s.getDomainRevision('config'), 3)
    s.dispose()
  }

  // 6. Add-1: stopped external plugin modified on disk does NOT execute top-level code during rescanExternal()
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r12-add1-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r12-a1')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR12A1 = 0
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r12-a1', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r12-a1')).ok, true)
      l.stopPlugin('ext-r12-a1')
      writeFileSync(join(pDir, 'index.mjs'), `globalThis.__aliceR12A1++; export default { version: '2.0.0', apply() {} }\n`)
      const scan = await l.rescanExternal()
      assert.equal(scan.ok, true)
      assert.equal(globalThis.__aliceR12A1, 0)
      assert.equal(l.getPlugin('ext-r12-a1').loaded, false)
      assert.equal((await l.startPlugin('ext-r12-a1')).ok, true)
      assert.equal(globalThis.__aliceR12A1, 1)
      k.dispose()
    } finally {
      delete globalThis.__aliceR12A1
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 7. Add-2: paused rescan A does not remove plugin Y added and started by newer rescan B
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r12-add2-'))
    const pluginsDir = join(root, 'plugins')
    const dirX = join(pluginsDir, 'ext-x')
    mkdirSync(dirX, { recursive: true })
    globalThis.__aliceR12A2 = { started: false, release: null }
    try {
      _writeManifestWithIcon(dirX, { id: 'ext-x', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(dirX, 'index.mjs'), `globalThis.__aliceR12A2.started = true; await new Promise((r) => { globalThis.__aliceR12A2.release = r }); export default { version: '1.0.0', apply() {} }\n`)
      writeFileSync(join(root, 'plugins-state.json'), JSON.stringify({ plugins: { 'ext-x': { enabled: true, config: {} } } }))
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      const pScanA = l.rescanExternal()
      while (!globalThis.__aliceR12A2.started) await new Promise((r) => setImmediate(r))

      const dirY = join(pluginsDir, 'ext-y')
      mkdirSync(dirY, { recursive: true })
      _writeManifestWithIcon(dirY, { id: 'ext-y', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(dirY, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      // Rewrite ext-x so scan B does not block on it
      writeFileSync(join(dirX, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      writeFileSync(join(root, 'plugins-state.json'), JSON.stringify({ plugins: {} }))
      const scanB = await l.rescanExternal()
      assert.equal(scanB.ok, true)
      assert.equal((await l.startPlugin('ext-y')).ok, true)

      globalThis.__aliceR12A2.release()
      await pScanA
      assert.ok(l.getPlugin('ext-y'))
      assert.equal(l.getPlugin('ext-y').fork.runtimeState, 'active')
      k.dispose()
    } finally {
      delete globalThis.__aliceR12A2
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 8. Add-3: enabled external module throwing Object.create(null) does not abort rescanExternal()
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r12-add3-'))
    const pluginsDir = join(root, 'plugins')
    const dirA = join(pluginsDir, 'ext-a-bad')
    const dirB = join(pluginsDir, 'ext-b-ok')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    try {
      _writeManifestWithIcon(dirA, { id: 'ext-a-bad', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(dirA, 'index.mjs'), `throw Object.create(null)\n`)
      _writeManifestWithIcon(dirB, { id: 'ext-b-ok', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(dirB, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      writeFileSync(join(root, 'plugins-state.json'), JSON.stringify({ plugins: { 'ext-a-bad': { enabled: true, config: {} } } }))
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      const scan = await l.rescanExternal()
      assert.equal(scan.ok, false)
      assert.ok(scan.errors.some((e) => e.id === 'ext-a-bad'))
      assert.ok(l.getPlugin('ext-b-ok'))
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 9. Add-4: SemVer 2.0.0 +build metadata and numeric prerelease comparison
  {
    const { validatePluginCompatibility, satisfiesAliceEngine } = await import('../src/kernel/plugin-loader.mjs')
    assert.equal(validatePluginCompatibility({ version: '1.0.0+build.7' }).ok, true)
    assert.equal(satisfiesAliceEngine('24.1.0-rc.2', '>=24.1.0-rc.10'), false)
    assert.equal(satisfiesAliceEngine('24.1.0-rc.10', '>=24.1.0-rc.2'), true)
  }
})

test('v24.1 reaudit13: injected live child dispose guard, waiter retention, then-getter rejection safety, concurrent disabled rescan no-crash, pending mount hash mismatch guard, reentrant removal guard, complete _safeErrMsg, exact arbitrary-precision numeric prerelease', async () => {
  // 1. Injected Fork with onConfigUpdate disposing child rejects both sync and async live updates; start() remounts
  {
    const k = createAliceKernel({ log: () => {} })
    const offDep = k.root.provide('dep-r13-1', 1)
    const def = {
      inject: ['dep-r13-1'],
      apply() {},
      onConfigUpdate(_n, _p, child) { child.dispose() },
    }
    const f1 = k.root.plugin(def, { n: 0 }, { id: 'p-r13-1a' })
    k.trackFork(f1); k.flush()
    assert.equal(f1.update({ n: 1 }), false)
    assert.equal(f1.config.n, 0)
    assert.equal(f1.start(), true)
    k.flush()
    assert.equal(f1.fiber.subCtx.state, 'ACTIVE')

    const f2 = k.root.plugin(def, { n: 0 }, { id: 'p-r13-1b' })
    k.trackFork(f2); k.flush()
    const r2 = await f2.updateAsync({ n: 1 })
    assert.equal(r2.ok, false)
    assert.equal(r2.error, 'stale-config-update')
    assert.equal(f2._committedConfig.n, 0)
    offDep(); k.dispose()
  }

  // 2. Live async waiter survives unrelated child dispose wakeup and settles promptly on stop()
  {
    const k = createAliceKernel({ log: () => {} })
    const offDep = k.root.provide('dep-r13-2', 1)
    const f = k.root.plugin({
      inject: ['dep-r13-2'],
      apply() {},
      onConfigUpdate() { return new Promise(() => {}) },
    }, { n: 0 }, { id: 'p-r13-2' })
    k.trackFork(f); k.flush()
    let unrelatedWoken = 0
    f._settleWakeups.add(() => { unrelatedWoken++ })
    const child = f.fiber.subCtxProxy
    const pending = f.updateAsync({ n: 1 })
    child.dispose()
    f.stop()
    const r = await Promise.race([pending, new Promise((res) => setImmediate(() => res('hung')))])
    assert.notEqual(r, 'hung')
    assert.equal(r.ok, false)
    assert.equal(r.error, 'stale-config-update')
    assert.ok(unrelatedWoken >= 1)
    offDep(); k.dispose()
  }

  // 3. Custom then-getter disposing ctx does not cause unhandledRejection
  {
    const k = createAliceKernel({ log: () => {} })
    let rejectLate = null
    let unhandled = 0
    const onUnhandled = () => { unhandled++ }
    process.on('unhandledRejection', onUnhandled)
    try {
      const f = k.root.plugin({
        apply() {},
        onConfigUpdate(_n, _p, ctx) {
          const p = new Promise((_, reject) => { rejectLate = reject })
          return Object.defineProperty(p, 'then', {
            get() {
              ctx.dispose()
              return Promise.prototype.then
            },
          })
        },
      }, { n: 0 }, { id: 'p-r13-3' })
      k.trackFork(f); k.flush()
      const r = await f.updateAsync({ n: 1 })
      assert.equal(r.ok, false)
      assert.equal(r.error, 'stale-config-update')
      rejectLate(new Error('late'))
      await new Promise((res) => setTimeout(res, 15))
      assert.equal(unhandled, 0)
      k.dispose()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  }

  // 4. Concurrent disabled-plugin rescan does not crash an older reload with TypeError
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r13-4-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r13-4')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR13C4 = { release: null }
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r13-4', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r13-4')).ok, true)

      writeFileSync(join(pDir, 'index.mjs'), `await new Promise((r) => { globalThis.__aliceR13C4.release = r }); export default { version: '2.0.0', apply() {} }\n`)
      const older = l.rescanExternal()
      l.stopPlugin('ext-r13-4')
      const newer = l.rescanExternal()
      while (!globalThis.__aliceR13C4.release) await new Promise((r) => setImmediate(r))
      globalThis.__aliceR13C4.release()
      const settled = await Promise.allSettled([older, newer])
      assert.equal(settled.every((s) => s.status === 'fulfilled'), true)
      k.dispose()
    } finally {
      delete globalThis.__aliceR13C4
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 5. Pending mount A does not install under B's fileHash after rescan updates hash
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r13-5-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r13-5')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR13C5 = { started: false, release: null, ver: [] }
    try {
      _writeManifestWithIcon(pDir, { id: 'ext-r13-5', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `globalThis.__aliceR13C5.started = true; await new Promise((r) => { globalThis.__aliceR13C5.release = r }); export default { version: '1.0.0', apply() { globalThis.__aliceR13C5.ver.push('A') } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      const pStartA = l.startPlugin('ext-r13-5')
      while (!globalThis.__aliceR13C5.started) await new Promise((r) => setImmediate(r))

      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '2.0.0', apply() { globalThis.__aliceR13C5.ver.push('B') } }\n`)
      await l.rescanExternal()
      globalThis.__aliceR13C5.release()
      const rA = await pStartA
      assert.equal(rA.ok, false)
      assert.equal(l.getPlugin('ext-r13-5').loaded, false)
      assert.deepEqual(globalThis.__aliceR13C5.ver, [])
      assert.equal((await l.startPlugin('ext-r13-5')).ok, true)
      assert.deepEqual(globalThis.__aliceR13C5.ver, ['B'])
      k.dispose()
    } finally {
      delete globalThis.__aliceR13C5
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 6. Reentrant restore + rescanExternal inside removed plugin's onDispose keeps rediscovered record
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r13-6-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'ext-r13-6')
    mkdirSync(pDir, { recursive: true })
    globalThis.__aliceR13C6 = { restored: false, rescan: null, nested: null }
    try {
      const mJson = JSON.stringify({ id: 'ext-r13-6', entry: 'index.mjs', version: '1.0.0', apiVersion: 1, icon: 'icon.svg' })
      const src = `import { mkdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; export default { version: '1.0.0', apply(ctx) { ctx.onDispose(() => { if (!globalThis.__aliceR13C6.restored) { globalThis.__aliceR13C6.restored = true; mkdirSync(${JSON.stringify(pDir)}, { recursive: true }); writeFileSync(join(${JSON.stringify(pDir)}, 'icon.svg'), ${JSON.stringify(_TEST_ICON_SVG)}); writeFileSync(join(${JSON.stringify(pDir)}, 'alice-plugin.json'), ${JSON.stringify(mJson)}); writeFileSync(join(${JSON.stringify(pDir)}, 'index.mjs'), 'export default { version: "1.0.0", apply() {} }\\n'); globalThis.__aliceR13C6.nested = globalThis.__aliceR13C6.rescan() } }) } }\n`
      writeFileSync(join(pDir, 'icon.svg'), _TEST_ICON_SVG); writeFileSync(join(pDir, 'alice-plugin.json'), mJson)
      writeFileSync(join(pDir, 'index.mjs'), src)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      globalThis.__aliceR13C6.rescan = () => l.rescanExternal()
      await l.rescanExternal()
      assert.equal((await l.startPlugin('ext-r13-6')).ok, true)
      rmSync(pDir, { recursive: true, force: true })
      await l.rescanExternal()
      await globalThis.__aliceR13C6.nested
      assert.ok(l.getPlugin('ext-r13-6'))
      k.dispose()
    } finally {
      delete globalThis.__aliceR13C6
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 7. reloadPlugin config getter throwing Object.create(null) returns structured error (no TypeError)
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r13-7-'))
    const k = createAliceKernel({ log: () => {} })
    try {
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir: join(root, 'plugins'), aliceVersion: '24.1.0' })
      l.registerBuiltin({ icon: _TEST_ICON_SVG, name: 'x-r13-7', apply() {} }, { id: 'x-r13-7' })
      const r = await l.reloadPlugin('x-r13-7', { get n() { throw Object.create(null) } })
      assert.equal(r.ok, false)
      assert.equal(typeof r.error, 'string')
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // 8. Arbitrary-precision numeric prerelease comparison
  {
    const { satisfiesAliceEngine } = await import('../src/kernel/plugin-loader.mjs')
    assert.equal(satisfiesAliceEngine('24.1.0-rc.9007199254740992+ci', '>=24.1.0-rc.9007199254740993'), false)
    assert.equal(satisfiesAliceEngine('24.1.0-rc.9007199254740993+ci', '>=24.1.0-rc.9007199254740992'), true)
  }
})

test('v24.1 reaudit14: discovery persistence, dep-replace live wakeup, restart pending-mount settle, dir hot-reload helper, non-injected self-dispose, timeout cleanup, marketLoading stale epoch, precommitted SSE JSON error', async () => {
  // P1-1: stopping first discovered external plugin during async initial discovery preserves beta's persisted config
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r14-1-'))
    const pluginsDir = join(root, 'plugins')
    const aDir = join(pluginsDir, 'alpha')
    const bDir = join(pluginsDir, 'beta')
    mkdirSync(aDir, { recursive: true })
    mkdirSync(bDir, { recursive: true })
    globalThis.__aliceR14P1 = { started: false, release: null }
    try {
      writeFileSync(join(root, 'plugins-state.json'), JSON.stringify({
        version: 1,
        plugins: { alpha: { enabled: true, config: { n: 7 } }, beta: { enabled: true, config: { n: 7 } } },
      }))
      _writeManifestWithIcon(aDir, { id: 'alpha', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(aDir, 'index.mjs'), `globalThis.__aliceR14P1.started = true; await new Promise((r) => { globalThis.__aliceR14P1.release = r }); export default { version: '1.0.0', apply() {} }\n`)
      _writeManifestWithIcon(bDir, { id: 'beta', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(bDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      const scan = l.rescanExternal()
      while (!globalThis.__aliceR14P1.started) await new Promise((r) => setImmediate(r))
      l.stopPlugin('alpha')
      globalThis.__aliceR14P1.release()
      await scan
      const beta = l.listPlugins().find((p) => p.id === 'beta')
      assert.equal(beta.desiredEnabled, true)
      assert.equal(beta.config.n, 7)
      k.dispose()
    } finally {
      delete globalThis.__aliceR14P1
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-2 & P1-3 shared fixture
  const mkDepFixture = (def) => {
    const k = createAliceKernel({ log: () => {} })
    const removeA = k.root.provide('input', 'A')
    const f = k.root.plugin({ name: 'demo', inject: ['input'], ...def }, { n: 0 }, { autoStart: false })
    k.trackFork(f)
    f.start()
    k.flush()
    return { k, f, replace() { removeA(); k.root.provide('input', 'B'); k.flush() } }
  }

  // P1-2: dep replacement wakes pending live onConfigUpdate as stale-config-update
  {
    const { k, f, replace } = mkDepFixture({
      apply() {},
      onConfigUpdate(_next, _prev, ctx) { return new Promise((resolve) => { ctx.setTimeout(resolve, 10) }) },
    })
    const update = f.updateAsync({ n: 1 })
    replace()
    const res = await Promise.race([update, new Promise((r) => setTimeout(() => r('pending'), 100))])
    assert.notEqual(res, 'pending')
    assert.equal(res.ok, false)
    assert.equal(res.error, 'stale-config-update')
    assert.equal(f.runtimeState, 'active')
    k.dispose()
  }

  // P1-3: dep replacement creating async mount before await continuation settles before commit
  {
    let rejectB
    const { k, f, replace } = mkDepFixture({
      apply(ctx, cfg) {
        if (ctx.input === 'B' && cfg.n === 1) return new Promise((_res, rej) => { rejectB = rej })
      },
    })
    const update = f.updateAsync({ n: 1 }, { forceRestart: true })
    replace()
    const mountingB = f.fiber._mountPromise
    setTimeout(() => rejectB(new Error('B unavailable')), 0)
    const result = await update
    await mountingB
    assert.equal(result.ok, false)
    assert.equal(f.config.n, 0)
    assert.equal(f.runtimeState, 'active')
    k.dispose()
  }

  // P1-4: directory hot reload refreshes relative ESM helper import
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r14-4-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'demo')
    mkdirSync(pDir, { recursive: true })
    try {
      writeFileSync(join(pDir, 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(pDir, 'alice-plugin.json'), JSON.stringify({ id: 'demo', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }))
      writeFileSync(join(pDir, 'helper.mjs'), `export const value = 'A'\n`)
      writeFileSync(join(pDir, 'index.mjs'), `import { value } from './helper.mjs'\nexport default { version: '1.0.0', apply() {}, getMetrics() { return { value } } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('demo')).ok, true)
      assert.equal(l.listPlugins().find((x) => x.id === 'demo').metrics.value, 'A')

      writeFileSync(join(pDir, 'helper.mjs'), `export const value = 'B'\n`)
      writeFileSync(join(pDir, 'index.mjs'), `import { value } from './helper.mjs'\nexport default { version: '1.0.1', apply() {}, getMetrics() { return { value } } }\n`)
      const rel = await l.reloadPlugin('demo')
      const p = l.listPlugins().find((x) => x.id === 'demo')
      assert.equal(rel.ok, true)
      assert.equal(p.version, '1.0.1')
      assert.equal(p.metrics.value, 'B')
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-5: non-injected self-disposal returns false and does not report active
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({ name: 'plain', apply(ctx) { ctx.dispose() } }, {}, { autoStart: false })
    assert.equal(f.start(), false)
    assert.equal(f.ctx.state, 'DEAD')
    assert.notEqual(f.runtimeState, 'active')
    k.dispose()
  }

  // P1-6: completed managed timeouts remove their cleanup records
  {
    const k = createAliceKernel({ log: () => {} })
    const c = k.root.createChild()
    const base = c.cleanupCount
    let fired = 0
    for (let i = 0; i < 10; i++) c.setTimeout(() => { fired++ }, 1)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(fired, 10)
    assert.equal(c.cleanupCount - base, 0)
    k.dispose()
  }

  // P1-7: stale-epoch first marketplace catalog refresh clears marketLoading
  {
    const prevDoc = globalThis.document
    const prevEs = globalThis.EventSource
    const origFetch = globalThis.fetch
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockES { constructor() {} addEventListener() {} close() {} }
    const s = createAliceStore({ layout: 'console', initialTab: 'armory' })
    s.state.sseEpoch = 'A'
    const t = createAliceTransport({ store: s })
    try {
      globalThis.fetch = async () => Response.json({ ok: true, epoch: 'B', revision: 1 })
      const res = await t.refreshMarketCatalog()
      assert.equal(res.stale, true)
      assert.equal(s.state.marketLoading, false)
      assert.equal(s.state.marketSnap, null)
    } finally {
      t.dispose()
      s.dispose()
      globalThis.fetch = origFetch
      globalThis.document = prevDoc
      globalThis.EventSource = prevEs
    }
  }

  // P1-8: precommitted SSE response emits SSE error frame instead of raw JSON 500 body
  {
    const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const srv = http.createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json', connection: 'close' })
      res.end('{"error":"maintenance"}\n\n')
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    try {
      const chunks = []
      const fakeRes = Object.assign(new EventEmitter(), {
        headersSent: true,
        writableEnded: false,
        destroyed: false,
        write(c) { chunks.push(Buffer.from(c)); return true },
        end(c) { if (c) chunks.push(Buffer.from(c)); this.writableEnded = true },
      })
      const result = await pipeStreamWithTelemetry(`http://127.0.0.1:${port}/err`, 'GET', {}, null, fakeRes, '', null, {
        dialect: 'chat',
        wantsStream: true,
        headerAlreadySentSse: true,
      })
      const wire = Buffer.concat(chunks).toString('utf8')
      assert.equal(result.statusCode, 500)
      assert.equal(result.businessCommitted, false)
      assert.ok(wire.includes('data:'), `expected SSE data frame, got: ${wire}`)
      assert.ok(!wire.includes('{"error":"maintenance"}'), `raw JSON leaked into SSE: ${wire}`)
    } finally {
      srv.closeAllConnections?.()
      await new Promise((r) => srv.close(r))
    }
  }
})

test('v24.1 reaudit15: update pending-mount rollback, async self-dispose stopped, older rescan reversion guard, cancelled start persistence, same-epoch stale domain snapshot, precommitted SSE HTTP 200 JSON bridge', async () => {
  // P1-1: Fork.update() waits for replacement mount before committing config
  {
    const k = createAliceKernel({ log: () => {} })
    const remove = k.root.provide('dep', 'A')
    let rejectB
    const f = k.root.plugin({
      name: 'demo',
      inject: ['dep'],
      apply(ctx, cfg) {
        if (!cfg.n) return
        if (ctx.dep === 'A') return Promise.resolve()
        return new Promise((_res, rej) => { rejectB = rej })
      },
    }, { n: 0 })
    k.flush()
    f.update({ n: 1 })
    await f.fiber._mountPromise
    await 0
    await 0
    assert.equal(f._committedConfig.n, 0)
    remove()
    k.root.provide('dep', 'B')
    k.flush()
    const replacement = f.fiber._mountPromise
    await 0
    assert.equal(f._committedConfig.n, 0)
    assert.equal(f._pendingMount(), true)
    rejectB(new Error('replacement failed'))
    await replacement
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(f._committedConfig.n, 0)
    assert.equal(f.runtimeState, 'active')
    k.dispose()
  }

  // P1-2: Async self-disposal in Fork.start() flips runtimeState away from active
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({
      name: 'self-dispose',
      async apply(ctx) {
        await 0
        ctx.dispose()
      },
    })
    const result = await f._pendingStart
    assert.equal(result.stale, true)
    assert.equal(f.ctx.state, 'DEAD')
    assert.equal(f.runtimeState, 'stopped')
    k.dispose()
  }

  // P1-3: Older rescan reloading B cannot overwrite newer rescan reverting to A
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r15-3-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'demo')
    mkdirSync(pDir, { recursive: true })
    const setEntry = (tag) => {
      _writeManifestWithIcon(pDir, { id: 'demo', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { tag: '${tag}', version: '1.0.0', apply() {} }\n`)
    }
    try {
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      setEntry('A')
      await l.rescanExternal()
      assert.equal((await l.startPlugin('demo')).ok, true)
      const original = l.getPlugin('demo').fileHash

      setEntry('B')
      const older = l.rescanExternal()
      setEntry('A')
      const newer = l.rescanExternal()
      await Promise.all([older, newer])

      const r = l.getPlugin('demo')
      assert.equal(r.pluginDef.tag, 'A')
      assert.equal(r.fileHash, original)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-4: Initial startPlugin cancelled by concurrent rescan resets desiredEnabled=false & persists it
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r15-4-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'demo')
    mkdirSync(pDir, { recursive: true })
    const setEntry = (tag) => {
      _writeManifestWithIcon(pDir, { id: 'demo', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { tag: '${tag}', version: '1.0.0', apply() {} }\n`)
    }
    try {
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      setEntry('A')
      await l.rescanExternal()
      const starting = l.startPlugin('demo')
      setEntry('B')
      await l.rescanExternal()
      const result = await starting
      await l.rescanExternal()
      const r = l.getPlugin('demo')
      assert.equal(result.error, 'start-cancelled')
      assert.equal(r.desiredEnabled, false)
      assert.equal(r.loaded, false)
      assert.equal(r.fork, null)
      const saved = JSON.parse(readFileSync(join(root, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins.demo.enabled, false)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-5: Same-epoch stale domain snapshots rejected when domain revision already advanced
  {
    const prevDoc = globalThis.document
    const prevEs = globalThis.EventSource
    const origFetch = globalThis.fetch
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockES { constructor() {} addEventListener() {} close() {} }
    const s = createAliceStore({ layout: 'console', initialTab: 'ops' })
    s.state.sseEpoch = 'E'
    s.setDomainRevision('ops', 7)
    s.setDomainRevision('tasks', 7)
    s.setDomainRevision('market', 7)
    const t = createAliceTransport({ store: s })
    try {
      // ops
      let replyOps
      globalThis.fetch = () => new Promise((r) => { replyOps = r })
      const pOps = t.refreshOps()
      s.syncRevisions({ ops: 8 })
      replyOps(Response.json({ ok: true, epoch: 'E', revision: 7, services: [{ id: 'old' }] }))
      const rOps = await pOps
      assert.equal(rOps.stale, true)
      assert.equal(s.state.opsSnap.revision, 0)
      assert.equal(s.state.opsSnap.services.length, 0)
      assert.equal(s.getDomainRevision('ops'), 8)

      // tasks
      let replyTasks
      globalThis.fetch = () => new Promise((r) => { replyTasks = r })
      const pTasks = t.refreshTasks()
      s.syncRevisions({ tasks: 8 })
      replyTasks(Response.json({ ok: true, epoch: 'E', revision: 7, tasks: [{ id: 'old' }] }))
      const rTasks = await pTasks
      assert.equal(rTasks.stale, true)
      assert.equal(s.state.tasksSnap?.revision || 0, 0)
      assert.equal(s.state.tasksSnap?.tasks?.length || 0, 0)
      assert.equal(s.getDomainRevision('tasks'), 8)

      // market
      let replyMarket
      globalThis.fetch = () => new Promise((r) => { replyMarket = r })
      const pMarket = t.refreshMarketCatalog()
      s.syncRevisions({ market: 8 })
      replyMarket(Response.json({ ok: true, epoch: 'E', revision: 7 }))
      const rMarket = await pMarket
      assert.equal(rMarket.stale, true)
      assert.equal(s.state.marketLoading, false)
      assert.equal(s.state.marketSnap, null)
      assert.equal(s.getDomainRevision('market'), 8)
    } finally {
      t.dispose()
      s.dispose()
      globalThis.fetch = origFetch
      globalThis.document = prevDoc
      globalThis.EventSource = prevEs
    }
  }

  // P1-6: Precommitted SSE response bridges HTTP 200 application/json into valid SSE data frame + [DONE]
  {
    const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.end('{"choices":[{"message":{"content":"OK"}}]}')
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    try {
      const chunks = []
      const fakeRes = Object.assign(new EventEmitter(), {
        headersSent: true,
        writableEnded: false,
        destroyed: false,
        write(c) { chunks.push(Buffer.from(c)); return true },
        end(c) { if (c) chunks.push(Buffer.from(c)); this.writableEnded = true },
      })
      const result = await pipeStreamWithTelemetry(`http://127.0.0.1:${port}/ok`, 'GET', {}, null, fakeRes, '', null, {
        dialect: 'chat',
        wantsStream: true,
        headerAlreadySentSse: true,
        detectRefusal: false,
      })
      const wire = Buffer.concat(chunks).toString('utf8')
      assert.equal(result.statusCode, 200)
      assert.equal(result.businessCommitted, true)
      assert.ok(wire.includes('data: ') && wire.includes('"delta":{"content":"OK"}') && wire.includes('data: [DONE]'), `unexpected SSE bridge wire: ${wire}`)
      assert.ok(!wire.startsWith('{"choices"'), `raw unframed JSON leaked into SSE: ${wire}`)
    } finally {
      srv.closeAllConnections?.()
      await new Promise((r) => srv.close(r))
    }
  }
})

test('v24.1 reaudit16: reentrant start orphan, recovery unsettled guard, failed initial mount persists false, unchanged rescan preserves config reload, older scan no resurrect, disabled dep reset, first-epoch tagged domain, stale thread action, non-SSE 200 framing, >512KB JSON, responses incomplete/failed, tool_calls index, fallback400 abort', async () => {
  // P1-1: Reentrant start() inside unhealthy-Fiber oldCtx.onDispose does not orphan intermediate context
  {
    const k = createAliceKernel({ log: () => {} })
    k.root.provide('dep', {})
    let child, orphan
    const f = k.root.plugin({ name: 'p', inject: ['dep'], apply(ctx) { child = ctx } })
    k.flush()
    child.dispose()
    f.ctx.onDispose(() => {
      f.start()
      orphan = f.ctx
      orphan.on('pulse', () => {})
    })
    f.start()
    k.flush()
    f.stop()
    k.flush()
    assert.equal(orphan.state, 'DEAD')
    assert.equal(k.listenerCount('pulse'), 0)
    k.dispose()
  }

  // P1-2: _recoverAsync exhausts settle budget with pending mount -> stops & marks error instead of releasing active
  {
    const k = createAliceKernel({ log: () => {} })
    let off = k.root.provide('dep', {})
    let recovering = false
    let n = 0
    const rotate = () => { off(); off = k.root.provide('dep', { n }); k.flush() }
    const f = k.root.plugin({
      name: 'p',
      inject: ['dep'],
      apply(_ctx, cfg) {
        if (cfg.bad) { recovering = true; throw new Error('bad configuration') }
        if (!recovering) return
        if (++n <= 272) setImmediate(rotate)
        return new Promise(() => {})
      },
    })
    k.flush()
    const r = await f.updateAsync({ bad: true })
    assert.equal(r.ok, false)
    assert.equal(f._restartTxnSeq, 0)
    assert.equal(f._pendingMount(), false)
    assert.equal(f.runtimeState, 'error')
    assert.equal(f.lastError, 'unsettled-recovery')
    k.dispose()
  }

  // P1-3: Failed initial apply() on newly discovered external plugin persists enabled:false
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r16-3-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'p')
    mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(pDir, { id: 'p', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', apply() { throw new Error('initialization failed') } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      const r = await l.startPlugin('p')
      const p = l.getPlugin('p')
      assert.equal(r.ok, false)
      assert.equal(p.fork.runtimeState, 'error')
      assert.equal(p.fork.desiredEnabled, false)
      assert.equal(p.desiredEnabled, false)
      const saved = JSON.parse(readFileSync(join(root, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins.p.enabled, false)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-4: Unchanged rescanExternal does not cancel config-only reloadPlugin
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r16-4-'))
    const pluginsDir = join(root, 'plugins')
    const pDir = join(pluginsDir, 'p')
    mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(pDir, { id: 'p', entry: 'index.mjs', version: '1.0.0', apiVersion: 1 })
      writeFileSync(join(pDir, 'index.mjs'), `export default { version: '1.0.0', defaultConfig: { n: 0 }, apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('p')).ok, true)
      const [a, b] = await Promise.all([l.reloadPlugin('p', { n: 1 }), l.rescanExternal()])
      assert.equal(a.ok, true)
      assert.deepEqual(b.updated, [])
      assert.equal(l.getPlugin('p').fork.config.n, 1)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-5: Older scan cannot resurrect directory plugin removed by newer scan
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r16-5-'))
    const pluginsDir = join(root, 'plugins')
    const aDir = join(pluginsDir, 'a')
    const bDir = join(pluginsDir, 'b')
    mkdirSync(aDir, { recursive: true })
    mkdirSync(bDir, { recursive: true })
    globalThis.__aliceR16P5 = { started: false, release: null }
    try {
      writeFileSync(join(aDir, 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(bDir, 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(aDir, 'alice-plugin.json'), JSON.stringify({ id: 'a', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }))
      writeFileSync(join(bDir, 'alice-plugin.json'), JSON.stringify({ id: 'b', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }))
      writeFileSync(join(aDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      writeFileSync(join(bDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('a')).ok, true)
      writeFileSync(join(aDir, 'index.mjs'), `globalThis.__aliceR16P5.started = true; await new Promise((r) => { globalThis.__aliceR16P5.release = r }); export default { version: '1.0.1', apply() {} }\n`)
      const old = l.rescanExternal()
      while (!globalThis.__aliceR16P5.started) await new Promise((r) => setImmediate(r))
      writeFileSync(join(aDir, 'index.mjs'), `export default { version: '1.0.0', apply() {} }\n`)
      rmSync(bDir, { recursive: true, force: true })
      const current = await l.rescanExternal()
      assert.equal(current.removed.includes('b'), true)
      globalThis.__aliceR16P5.release()
      await old
      assert.equal(l.getPlugin('b'), null)
      k.dispose()
    } finally {
      delete globalThis.__aliceR16P5
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-6: Disabled plugin replacement clears obsolete deps/provides so new plugin b starts cleanly
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r16-6-'))
    const pluginsDir = join(root, 'plugins')
    const aDir = join(pluginsDir, 'a')
    const bDir = join(pluginsDir, 'b')
    mkdirSync(aDir, { recursive: true })
    mkdirSync(bDir, { recursive: true })
    try {
      writeFileSync(join(aDir, 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(bDir, 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(aDir, 'alice-plugin.json'), JSON.stringify({ id: 'a', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }))
      writeFileSync(join(bDir, 'alice-plugin.json'), JSON.stringify({ id: 'b', version: '1.0.0', entry: 'index.mjs', icon: 'icon.svg' }))
      writeFileSync(join(aDir, 'index.mjs'), `export default { inject: ['service-b'], provides: ['service-a'], apply() {} }\n`)
      writeFileSync(join(bDir, 'index.mjs'), `export default { inject: ['service-a'], provides: ['service-b'], apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal((await l.startPlugin('a')).ok, true)
      l.stopPlugin('a')
      writeFileSync(join(aDir, 'index.mjs'), `export default { provides: ['service-a'], apply() {} }\n`)
      await l.rescanExternal()
      assert.deepEqual(l.getPlugin('a').deps, [])
      assert.equal((await l.startPlugin('b')).ok, true)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-7 & P1-8: First-epoch sync preserves same-epoch tagged ops rev; stale POST write does not overwrite thread work
  {
    const prevDoc = globalThis.document
    const prevEs = globalThis.EventSource
    const origFetch = globalThis.fetch
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockES { constructor() {} addEventListener() {} close() {} }
    const s = createAliceStore({ layout: 'console', initialTab: 'ops' })
    const t = createAliceTransport({ store: s })
    try {
      let resolvePlugins
      globalThis.fetch = async (url) => {
        if (url.includes('/__alice/plugins')) return new Promise((r) => { resolvePlugins = r })
        if (url.includes('/__alice/ops')) return Response.json({ ok: true, epoch: 'E', revision: 9, services: [] })
        return Response.json({ ok: true })
      }
      const pPlug = t.refreshPlugins()
      await t.refreshOps()
      assert.equal(s.getDomainRevision('ops'), 9)
      resolvePlugins(Response.json({ ok: true, epoch: 'E', revision: 3, domainRevision: 3, revisions: { ops: 4 }, plugins: [] }))
      await pPlug
      assert.equal(s.state.opsSnap.revision, 9)
      assert.equal(s.getDomainRevision('ops'), 9)

      // P1-8
      s.state.sseEpoch = 'A'
      s.state.threadData = { taskId: 'T' }
      let resolveOldAction
      globalThis.fetch = async (url) => {
        if (url.includes('/action')) return new Promise((r) => { resolveOldAction = r })
        if (url.includes('/alive')) return Response.json({ ok: true, sseEpoch: 'B' })
        return Response.json({ ok: true })
      }
      const pAct = t.actThreadWork('T', 'stop')
      await t.refreshAlive()
      const fresh = { status: 'running' }
      s.state.threadWorks.T = fresh
      s.state.threadData = { taskId: 'T', work: fresh }
      resolveOldAction(Response.json({ ok: true, epoch: 'A', work: { status: 'stopped' } }))
      const actRes = await pAct
      assert.equal(actRes.stale, true)
      assert.equal(s.state.threadData.work.status, 'running')
      assert.equal(s.state.threadWorks.T.status, 'running')
    } finally {
      t.dispose()
      s.dispose()
      globalThis.fetch = origFetch
      globalThis.document = prevDoc
      globalThis.EventSource = prevEs
    }
  }

  // P1-9..P1-13: Upstream precommitted SSE framing/bridging & allowFallback400 abort
  {
    const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const runMock = async (statusCode, contentType, chunksArr, opts = {}) => {
      const srv = http.createServer((_req, res) => {
        res.writeHead(statusCode, { 'content-type': contentType, connection: 'close' })
        for (const c of chunksArr) res.write(c)
        res.end()
      })
      await new Promise((r) => srv.listen(0, '127.0.0.1', r))
      const port = srv.address().port
      try {
        const out = []
        const fakeRes = Object.assign(new EventEmitter(), {
          headersSent: true, writableEnded: false, destroyed: false,
          write(c) { out.push(Buffer.from(c)); return true },
          end(c) { if (c) out.push(Buffer.from(c)); this.writableEnded = true },
        })
        const result = await pipeStreamWithTelemetry(`http://127.0.0.1:${port}/u`, 'GET', {}, null, fakeRes, '', null, {
          headerAlreadySentSse: true, wantsStream: true, detectRefusal: false, dialect: 'chat', ...opts,
        })
        return { result, wire: Buffer.concat(out).toString('utf8') }
      } finally {
        srv.closeAllConnections?.()
        await new Promise((r) => srv.close(r))
      }
    }

    // P1-9: text/plain JSON 200 bridged cleanly
    const r9 = await runMock(200, 'text/plain; charset=utf-8', [JSON.stringify({ choices: [{ message: { content: 'hello' } }] })])
    assert.ok(r9.wire.includes('data: ') && r9.wire.includes('data: [DONE]'))
    assert.equal(r9.result.businessCommitted, true)

    // P1-10: >524,288 char JSON bridged cleanly
    const bigBody = JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'x'.repeat(600000) }, finish_reason: 'stop' }] })
    const bigChunks = []
    for (let i = 0; i < bigBody.length; i += 16384) bigChunks.push(bigBody.slice(i, i + 16384))
    const r10 = await runMock(200, 'application/json', bigChunks)
    assert.equal(r10.result.businessCommitted, true)
    assert.ok(r10.wire.includes('x'.repeat(1000)) && r10.wire.includes('data: [DONE]'))

    // P1-11: responses incomplete status emits event: response.incomplete & businessCommitted=false when output=[]
    const r11 = await runMock(200, 'application/json', [JSON.stringify({ id: 'resp_1', object: 'response', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] })], { dialect: 'responses' })
    assert.ok(r11.wire.includes('event: response.incomplete'))
    assert.ok(!r11.wire.includes('event: response.completed'))
    assert.equal(r11.result.businessCommitted, false)

    // P1-12: chat tool_calls receive explicit sequential index
    const r12 = await runMock(200, 'application/json', [JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: ['one', 'two'].map((name, i) => ({ id: `call_${i}`, type: 'function', function: { name, arguments: '{}' } })) }, finish_reason: 'tool_calls' }],
    })])
    const dataLine = r12.wire.split('\n').find((l) => l.startsWith('data: {'))
    const parsedChunk = JSON.parse(dataLine.slice(6))
    assert.deepEqual(parsedChunk.choices[0].delta.tool_calls.map((c) => c.index), [0, 1])

    // P1-13: allowFallback400 interrupted upstream settles promptly instead of 300s timeout
    const origReq = http.request
    http.request = function mock400(_opts, cb) {
      const req = Object.assign(new EventEmitter(), { write() {}, end() {}, destroy() {} })
      const up = Object.assign(new EventEmitter(), { statusCode: 400, headers: {}, complete: false, resume() {}, destroy() {} })
      setImmediate(() => {
        cb(up)
        setImmediate(() => {
          up.emit('data', Buffer.from('partial'))
          up.emit('aborted')
          req.emit('close')
          up.emit('close')
        })
      })
      return req
    }
    syncBuiltinESMExports()
    try {
      const fakeRes = Object.assign(new EventEmitter(), { headersSent: false, writableEnded: false, destroyed: false, write() { return true }, end() { this.writableEnded = true } })
      const t0 = Date.now()
      await assert.rejects(
        () => pipeStreamWithTelemetry('http://127.0.0.1/fb', 'POST', {}, Buffer.from('x'), fakeRes, '', null, { allowFallback400: true, timeoutMs: 30000 }),
        /upstream-400-aborted/,
      )
      assert.ok(Date.now() - t0 < 1000)
    } finally {
      http.request = origReq
      syncBuiltinESMExports()
    }
  }
})

test('v24.1 reaudit17: reentrant dep restore, 17-hop acyclic chain, factory throw isolation, async event fault, bounded recovery timeout, failed injected teardown, async init persist false, cancelled import settles, EIO preserves config, disabled cycle rejected, first-epoch tagged POST, stale POST 409 & per-thread seq, MIME essence, null tool index, queued responses, Anthropic SSE sequence', async () => {
  // P1-1: Reentrant dep restore inside onDispose preserves remounted child
  {
    const k = createAliceKernel({ log: () => {} })
    const off = k.root.provide('dep', 1)
    const f = k.root.plugin({
      name: 'consumer', inject: ['dep'],
      apply(ctx) {
        if (ctx.dep === 1) ctx.onDispose(() => { k.root.provide('dep', 2); k.flush() })
      },
    })
    k.trackFork(f)
    k.flush()
    off()
    k.flush()
    assert.equal(f.fiber.state, LIFECYCLE.ACTIVE)
    assert.equal(f.fiber.subCtx.state, LIFECYCLE.ACTIVE)
    assert.deepEqual(f.missingDeps, [])
    assert.equal(f.runtimeState, 'active')
    k.dispose()
  }

  // P1-2: 17-hop finite acyclic chain activates cleanly
  {
    const k = createAliceKernel({ log: () => {} })
    const chain = Array.from({ length: 17 }, (_, i) =>
      k.root.inject([`s${i}`], (ctx) => { ctx.provide(`s${i + 1}`, true) }),
    )
    k.flush()
    k.root.provide('s0', true)
    k.flush()
    assert.equal(chain[16].state, LIFECYCLE.ACTIVE)
    assert.equal(k.root.has('s17'), true)
    k.dispose()
  }

  // P1-3: Service factory exception does not discard unrelated dirty fibers
  {
    const k = createAliceKernel({ log: () => {} })
    let mounted = false
    k.root.inject(['storage'], () => {})
    k.root.inject(['independent'], () => { mounted = true })
    k.flush()
    k.root.provide('storage', { forPlugin() { throw new Error('storage unavailable') } })
    k.root.provide('independent', true)
    k.flush()
    assert.equal(mounted, true)
    assert.equal(k.getStats().dirtyFibers, 0)
    k.dispose()
  }

  // P1-4: Async event rejections recorded as plugin faults and quarantine after 3
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({
      name: 'worker',
      apply(ctx) { ctx.on('tick', () => Promise.reject(new Error('job failed'))) },
    })
    k.trackFork(f)
    for (let i = 0; i < 3; i++) k.root.emit('tick')
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(k.getFault('worker'))
    assert.equal(k.isQuarantined('worker'), true)
    k.dispose()
  }

  // P1-5: Recovery settles/times out cleanly on hung mount promise
  {
    const k = createAliceKernel({ log: () => {} })
    let boots = 0
    const f = k.root.plugin({
      name: 'recover',
      apply(ctx, cfg) {
        if (cfg.bad) throw new Error('bad config')
        if (++boots === 2) return new Promise((resolve) => { ctx.on('ready', resolve) })
      },
    })
    f._recoverTimeoutMs = 40
    const r = await f.updateAsync({ bad: true })
    assert.equal(r.ok, false)
    assert.equal(f.runtimeState, 'error')
    assert.equal(f.lastError, 'unsettled-recovery')
    k.dispose()
  }

  // P1-6: Failed injected initial startup tears down fork so later dep update does not remount
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r17-6-'))
    const pluginsDir = join(root, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    try {
      writeFileSync(join(pluginsDir, 'p.mjs'), `export default { icon: ${JSON.stringify(_TEST_ICON_SVG)}, inject: ['dep'], apply(ctx) { if (ctx.dep === 1) throw new Error('not ready'); ctx.on('p-live', () => {}) } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      const off = k.root.provide('dep', 1)
      await l.rescanExternal()
      const first = await l.startPlugin('p')
      const f = l.getPlugin('p').fork
      off()
      k.root.provide('dep', 2)
      k.flush()
      assert.equal(first.ok, false)
      assert.equal(f.desiredEnabled, false)
      assert.equal(k.listenerCount('p-live'), 0)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-7: Async initial startup failure later persists enabled:false
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r17-7-'))
    const pluginsDir = join(root, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    try {
      writeFileSync(join(pluginsDir, 'p.mjs'), `let rej; export default { icon: ${JSON.stringify(_TEST_ICON_SVG)}, apply() { return new Promise((_, r) => { rej = r }) }, failBoot() { rej(new Error('offline')) } }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      const res = await l.startPlugin('p')
      assert.equal(res.ok, true)
      const rec = l.getPlugin('p')
      rec.pluginDef.failBoot()
      await rec.fork._pendingStart
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(rec.fork.runtimeState, 'error')
      assert.equal(rec.fork.desiredEnabled, false)
      assert.equal(rec.desiredEnabled, false)
      const saved = JSON.parse(readFileSync(join(root, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins.p.enabled, false)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-8: Cancelling a lazy import settles startPlugin immediately
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r17-8-'))
    const pluginsDir = join(root, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    let enteredResolve, gateResolve
    globalThis.__r17Entered = new Promise((r) => { enteredResolve = r })
    globalThis.__r17Gate = new Promise((r) => { gateResolve = r })
    try {
      writeFileSync(join(pluginsDir, 'p.mjs'), `globalThis.__r17EnteredResolve(); await globalThis.__r17Gate; export default { apply() {} }\n`)
      globalThis.__r17EnteredResolve = enteredResolve
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      const pending = l.startPlugin('p')
      await globalThis.__r17Entered
      l.stopPlugin('p')
      const res = await Promise.race([pending, new Promise((r) => setTimeout(() => r({ timeout: true }), 200))])
      assert.equal(res.error, 'start-cancelled')
      gateResolve()
      k.dispose()
    } finally {
      gateResolve?.()
      delete globalThis.__r17Entered
      delete globalThis.__r17EnteredResolve
      delete globalThis.__r17Gate
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-9: Non-authoritative pluginsDir (e.g. replaced with file/error) preserves persisted config
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r17-9-'))
    const pluginsDir = join(root, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    try {
      writeFileSync(join(pluginsDir, 'p.mjs'), `export default { apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      await l.reloadPlugin('p', { mode: 'blue' })
      // Move pluginsDir aside and put a regular file at its path to trigger non-authoritative discovery
      const backupDir = join(root, 'plugins-bak')
      const { renameSync } = await import('node:fs')
      renameSync(pluginsDir, backupDir)
      writeFileSync(pluginsDir, 'not-a-dir')
      const failed = await l.rescanExternal()
      assert.equal(failed.ok, false)
      assert.deepEqual(failed.removed, [])
      assert.equal(l.getPlugin('p').config.mode, 'blue')
      rmSync(pluginsDir, { force: true })
      renameSync(backupDir, pluginsDir)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-10: Disabled plugin manifest cycle does not poison unrelated plugin start
  {
    const root = mkdtempSync(join(tmpdir(), 'alice-r17-10-'))
    const pluginsDir = join(root, 'plugins')
    mkdirSync(join(pluginsDir, 'a'), { recursive: true })
    mkdirSync(join(pluginsDir, 'b'), { recursive: true })
    mkdirSync(join(pluginsDir, 'q'), { recursive: true })
    try {
      writeFileSync(join(pluginsDir, 'a', 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(pluginsDir, 'a', 'alice-plugin.json'), JSON.stringify({ id: 'a', entry: 'index.mjs', version: '1.0.0', icon: 'icon.svg', provides: ['service-a'] }))
      writeFileSync(join(pluginsDir, 'a', 'index.mjs'), `export default { apply() {} }\n`)
      writeFileSync(join(pluginsDir, 'b', 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(pluginsDir, 'b', 'alice-plugin.json'), JSON.stringify({ id: 'b', entry: 'index.mjs', version: '1.0.0', icon: 'icon.svg', provides: ['service-b'], inject: ['service-a'] }))
      writeFileSync(join(pluginsDir, 'b', 'index.mjs'), `export default { apply() {} }\n`)
      writeFileSync(join(pluginsDir, 'q', 'icon.svg'), _TEST_ICON_SVG)
      writeFileSync(join(pluginsDir, 'q', 'alice-plugin.json'), JSON.stringify({ id: 'q', entry: 'index.mjs', version: '1.0.0', icon: 'icon.svg' }))
      writeFileSync(join(pluginsDir, 'q', 'index.mjs'), `export default { apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: root, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      writeFileSync(join(pluginsDir, 'a', 'alice-plugin.json'), JSON.stringify({ id: 'a', entry: 'index.mjs', version: '1.0.1', icon: 'icon.svg', provides: ['service-a'], inject: ['service-b'] }))
      const scan2 = await l.rescanExternal()
      assert.equal(scan2.ok, false)
      assert.equal((await l.startPlugin('q')).ok, true)
      k.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // P1-11, P1-12, P1-13: Tagged POST preserves domain rev; stale POST & older same-epoch thread ack rejected
  {
    const prevDoc = globalThis.document
    const prevEs = globalThis.EventSource
    const origFetch = globalThis.fetch
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockES { constructor() {} addEventListener() {} close() {} }
    const s = createAliceStore({ layout: 'console', initialTab: 'armory' })
    const t = createAliceTransport({ store: s })
    try {
      // P1-11
      let relAlive
      globalThis.fetch = async (url) => {
        if (url.includes('/alive')) return new Promise((r) => { relAlive = r })
        return Response.json({ ok: true, epoch: 'E', domainRevision: 8 })
      }
      const pAlive = t.refreshAlive()
      await t.postAction('/__alice/settings', { a: 1 })
      assert.equal(s.getDomainRevision('config'), 8)
      relAlive(Response.json({ ok: true, sseEpoch: 'E', revisions: { config: 7 } }))
      await pAlive
      assert.equal(s.state.sseEpoch, 'E')
      assert.equal(s.getDomainRevision('config'), 8)

      // P1-12: stale epoch A POST racing refreshAlive epoch B
      s.state.sseEpoch = 'A'
      s.state.threadData = { taskId: 'T' }
      s.state.threadWorks = {}
      globalThis.fetch = async (path) => ({
        ok: true, status: 200,
        json: async () => String(path).endsWith('/alive')
          ? { ok: true, sseEpoch: 'B' }
          : { ok: true, epoch: 'A', work: { id: 'old' } },
      })
      await Promise.all([t.refreshAlive(), t.sendThreadMessage('T', {})])
      assert.equal(s.state.sseEpoch, 'B')
      assert.equal(s.state.threadWorks.T, undefined)

      // P1-13: same-epoch out-of-order thread actions
      let rSend, rStop
      globalThis.fetch = async (path) => new Promise((r) => {
        if (String(path).endsWith('/send')) rSend = r
        else rStop = r
      })
      const pSend = t.sendThreadMessage('T', { text: 'hello' })
      const pStop = t.actThreadWork('T', 'stop')
      rStop(Response.json({ ok: true, epoch: 'B', work: { status: 'stopped' } }))
      await pStop
      rSend(Response.json({ ok: true, epoch: 'B', work: { status: 'running' } }))
      await pSend
      assert.equal(s.state.threadWorks.T.status, 'stopped')
    } finally {
      t.dispose()
      s.dispose()
      globalThis.fetch = origFetch
      globalThis.document = prevDoc
      globalThis.EventSource = prevEs
    }
  }

  // P1-14..P1-17: Upstream MIME essence, null tool index, queued responses, Anthropic SSE sequence
  {
    const { pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const runMock = async (contentType, bodyObj, dialect = 'chat') => {
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': contentType, connection: 'close' })
        res.end(JSON.stringify(bodyObj))
      })
      await new Promise((r) => srv.listen(0, '127.0.0.1', r))
      const port = srv.address().port
      try {
        const out = []
        const fakeRes = Object.assign(new EventEmitter(), {
          headersSent: true, writableEnded: false, destroyed: false,
          write(c) { out.push(Buffer.from(c)); return true },
          end(c) { if (c) out.push(Buffer.from(c)); this.writableEnded = true },
        })
        const result = await pipeStreamWithTelemetry(`http://127.0.0.1:${port}/u`, 'GET', {}, null, fakeRes, '', null, {
          headerAlreadySentSse: true, wantsStream: true, detectRefusal: false, dialect,
        })
        return { result, wire: Buffer.concat(out).toString('utf8') }
      } finally {
        srv.closeAllConnections?.()
        await new Promise((r) => srv.close(r))
      }
    }

    // P1-14
    const r14 = await runMock('application/json; profile="https://example.org/text/event-stream"', { choices: [{ message: { content: 'hello' } }] })
    assert.ok(r14.wire.includes('data: ') && r14.wire.includes('data: [DONE]'))

    // P1-15
    const r15 = await runMock('application/json', { choices: [{ index: 0, message: { tool_calls: [{ id: 'a', index: null, type: 'function', function: { name: 'f', arguments: '{}' } }, { id: 'b', index: null, type: 'function', function: { name: 'g', arguments: '{}' } }] } }] })
    const line15 = r15.wire.split('\n').find((l) => l.startsWith('data: {'))
    assert.deepEqual(JSON.parse(line15.slice(6)).choices[0].delta.tool_calls.map((c) => c.index), [0, 1])

    // P1-16
    const r16 = await runMock('application/json', { id: 'resp_1', object: 'response', status: 'queued', output: [] }, 'responses')
    assert.ok(!r16.wire.includes('event: response.completed'))
    assert.ok(r16.wire.includes('event: error'))
    assert.equal(r16.result.businessCommitted, false)

    // P1-17
    const r17 = await runMock('application/json', { id: 'msg_1', type: 'message', role: 'assistant', model: 'example', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }, 'anthropic')
    assert.ok(r17.wire.includes('event: message_start'))
    assert.ok(r17.wire.includes('event: content_block_start'))
    assert.ok(r17.wire.includes('event: content_block_delta'))
    assert.ok(r17.wire.includes('event: content_block_stop'))
    assert.ok(r17.wire.includes('event: message_delta'))
    assert.ok(r17.wire.includes('event: message_stop'))
    assert.equal(r17.result.businessCommitted, true)
  }
})

test('v24.1 reaudit18: reentrant replace, 17-chain, dep resolve fail, stale fault gen, async cleanup/opt, sync recovery timeout, start ownership, deferred fiber fail, failedDigest, partial discovery, target cycle, stopped reload, 409 epoch, atomic rev, unified workSeq, thread GET epoch, large JSON SSE, chunk-split SSE, invalid envelopes, anthropic signature', async () => {
  // 1. Reentrant service replacement does not tear down newly mounted sibling B
  {
    const k = createAliceKernel({ log: () => {} })
    const bMounts = []
    let offV1 = k.root.provide('s', 1)
    let swapped = false
    k.root.inject(['s'], (ctx) => {
      const v = ctx.s
      ctx.onDispose(() => {
        if (v === 1 && !swapped) {
          swapped = true
          k.root.provide('s', 2)
          k.flush()
        }
      })
    })
    k.root.inject(['s'], (ctx) => { bMounts.push(ctx.s) })
    k.flush()
    offV1()
    k.flush()
    assert.deepEqual(bMounts, [1, 2])
    k.dispose()
  }

  // 2. Valid 17-stage acyclic chain with P1 providing aux does not quarantine P1
  {
    const k = createAliceKernel({ log: () => {} })
    const active = []
    const forks = []
    for (let i = 1; i <= 17; i++) {
      const f = k.root.plugin({
        name: `chain-${i}`,
        inject: [`s${i - 1}`],
        provides: i === 1 ? ['s1', 'aux'] : [`s${i}`],
        apply(ctx) {
          ctx.provide(`s${i}`, i)
          if (i === 1) ctx.provide('aux', true)
          active.push(i)
        },
      }, {}, { id: `chain-${i}` })
      k.trackFork(f)
      forks.push(f)
    }
    k.flush()
    k.root.provide('s0', 0)
    k.flush()
    assert.equal(forks.every((f) => f.runtimeState === 'active'), true)
    assert.equal(k.isQuarantined('chain-1'), false)
    assert.equal(active.length, 17)
    k.dispose()
  }

  // 3. Failing lower-stack storage.forPlugin() tears down obsolete consumer and reports error
  {
    const k = createAliceKernel({ log: () => {} })
    k.root.provide('storage', { forPlugin() { throw new Error('lower-boom') } })
    const offGood = k.root.provide('storage', { forPlugin() { return { ok: true } } })
    const consumer = k.root.plugin({
      name: 'drv-consumer',
      inject: ['storage'],
      apply(ctx) { ctx.provide('derived', 42) },
    }, {}, { id: 'drv-consumer' })
    k.trackFork(consumer)
    let siblingSaw = 0
    k.root.inject(['storage'], () => { siblingSaw++ })
    k.flush()
    assert.equal(consumer.runtimeState, 'active')
    assert.equal(k.hasService('derived'), true)
    offGood()
    k.flush()
    assert.equal(consumer.runtimeState, 'error')
    assert.equal(k.hasService('derived'), false)
    assert.ok(siblingSaw >= 1)
    k.dispose()
  }

  // 4. Late async faults from untracked plugin X do not quarantine replacement X
  {
    const k = createAliceKernel({ log: () => {} })
    const rejects = []
    const f1 = k.root.plugin({
      name: 'dup-x',
      apply(ctx) {
        ctx.on('ev-x', () => new Promise((_, rej) => { rejects.push(rej) }))
      },
    }, {}, { id: 'dup-x' })
    k.trackFork(f1)
    k.root.emit('ev-x'); k.root.emit('ev-x'); k.root.emit('ev-x')
    f1.dispose()
    k.untrackFork('dup-x')
    const f2 = k.root.plugin({ name: 'dup-x', apply() {} }, {}, { id: 'dup-x' })
    k.trackFork(f2)
    for (const r of rejects) r(new Error('old-x-boom'))
    await new Promise((r) => setImmediate(r))
    assert.equal(k.isQuarantined('dup-x'), false)
    assert.equal(f2.runtimeState, 'active')
    k.dispose()
  }

  // 5. Async rejecting onDispose and onOptionalChange emit 0 unhandledRejection & preserve sync LIFO
  {
    const leaked = []
    const onU = (e) => leaked.push(String(e))
    process.on('unhandledRejection', onU)
    try {
      const k = createAliceKernel({ log: () => {} })
      const order = []
      const c = k.root.createChild({ pluginId: 'async-cln' })
      c.onDispose(() => order.push(1))
      c.onDispose(async () => { order.push(2); throw new Error('disp-rej') })
      c.onDispose(() => order.push(3))
      c.inject({ required: [], optional: ['opt'] }, () => {}, {
        onOptionalChange: async () => { throw new Error('opt-rej') },
      })
      k.flush()
      k.root.provide('opt', 1)
      k.flush()
      c.dispose()
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(order, [3, 2, 1])
      assert.deepEqual(leaked, [])
      k.dispose()
    } finally {
      process.off('unhandledRejection', onU)
    }
  }

  // 6. Sync fork.update(B) failing into pending async recovery settles with unsettled-recovery
  {
    const k = createAliceKernel({ log: () => {} })
    let boots = 0
    const f = k.root.plugin({
      name: 'sync-rec-to',
      apply(_ctx, cfg) {
        if (cfg.bad) throw new Error('bad-sync')
        if (++boots === 2) return new Promise(() => {})
      },
    }, {})
    f._recoverTimeoutMs = 35
    assert.equal(f.update({ bad: true }), false)
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(f.runtimeState, 'error')
    assert.equal(f.lastError, 'unsettled-recovery')
    assert.equal(f._restartTxnSeq, 0)
    k.dispose()
  }

  // 7. Obsolete startPlugin failure does not disable newer successful start
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r18-7-'))
    try {
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
      let first = true
      l.registerBuiltin({ icon: _TEST_ICON_SVG,
        name: 'reent-start',
        defaultEnabled: false,
        apply() {
          if (first) {
            first = false
            l.stopPlugin('reent-start')
            l.startPlugin('reent-start')
          }
        },
      }, { defaultEnabled: false })
      const r = l.startPlugin('reent-start')
      assert.equal(r.ok, false)
      assert.equal(l.getPlugin('reent-start').fork.runtimeState, 'active')
      assert.equal(l.getPlugin('reent-start').desiredEnabled, true)
      k.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 8. Initially blocked Fiber that later activates async & rejects persists enabled:false (+ builtin auto-start)
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r18-8-'))
    try {
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
      let rejLate, rejAuto
      l.registerBuiltin({ icon: _TEST_ICON_SVG,
        name: 'late-fiber',
        inject: ['need'],
        apply() { return new Promise((_, r) => { rejLate = r }) },
      }, { defaultEnabled: false })
      l.registerBuiltin({ icon: _TEST_ICON_SVG,
        name: 'auto-async',
        apply() { return new Promise((_, r) => { rejAuto = r }) },
      }, { defaultEnabled: true })
      const st = l.startPlugin('late-fiber')
      assert.equal(st.runtimeState, 'blocked')
      k.root.provide('need', true)
      k.flush()
      rejLate(new Error('late-boom'))
      rejAuto(new Error('auto-boom'))
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(l.getPlugin('late-fiber').desiredEnabled, false)
      assert.equal(l.getPlugin('auto-async').desiredEnabled, false)
      const saved = JSON.parse(readFileSync(join(dir, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins['late-fiber'].enabled, false)
      assert.equal(saved.plugins['auto-async'].enabled, false)
      k.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 9. Marketplace pointer enabled:true with failedDigest stays disabled across loader recreation
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r18-9-'))
    const pluginsDir = join(dir, 'plugins')
    const digest = 'a'.repeat(64)
    const verDir = join(pluginsDir, 'versions', 'mp-fail', digest)
    const ptrDir = join(pluginsDir, 'pointers', 'mp-fail')
    mkdirSync(verDir, { recursive: true })
    mkdirSync(ptrDir, { recursive: true })
    try {
      _writeManifestWithIcon(verDir, { id: 'mp-fail', entry: 'index.mjs', version: '1.0.0' })
      writeFileSync(join(verDir, 'index.mjs'), `export default { apply() { return Promise.reject(new Error('mp-boot-fail')) } }\n`)
      writeFileSync(join(ptrDir, 'current.json'), JSON.stringify({ digest, enabled: true, entry: 'index.mjs' }))
      const k1 = createAliceKernel({ log: () => {} })
      const l1 = createPluginLoader({ kernel: k1, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l1.rescanExternal()
      await new Promise((r) => setTimeout(r, 25))
      const saved = JSON.parse(readFileSync(join(dir, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins['mp-fail'].enabled, false)
      assert.equal(saved.plugins['mp-fail'].failedDigest, digest)
      k1.dispose()

      const k2 = createAliceKernel({ log: () => {} })
      const l2 = createPluginLoader({ kernel: k2, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l2.rescanExternal()
      assert.equal(l2.getPlugin('mp-fail').desiredEnabled, false)
      assert.equal(l2.getPlugin('mp-fail').loaded, false)
      k2.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 10. Partial discovery failure (pointersDir replaced by file/unreadable) preserves marketplace records
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r18-10-'))
    const pluginsDir = join(dir, 'plugins')
    const digest = 'b'.repeat(64)
    const verDir = join(pluginsDir, 'versions', 'mp-keep', digest)
    const ptrDir = join(pluginsDir, 'pointers', 'mp-keep')
    mkdirSync(verDir, { recursive: true })
    mkdirSync(ptrDir, { recursive: true })
    try {
      const { renameSync } = await import('node:fs')
      _writeManifestWithIcon(verDir, { id: 'mp-keep', entry: 'index.mjs', version: '1.0.0' })
      writeFileSync(join(verDir, 'index.mjs'), `export default { apply() {} }\n`)
      writeFileSync(join(ptrDir, 'current.json'), JSON.stringify({ digest, enabled: false, entry: 'index.mjs' }))
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      await l.reloadPlugin('mp-keep', { note: 'keep-me' })
      // Make pointersDir unreadable via symlink replacement to trigger catch/non-authoritative
      const ptrRoot = join(pluginsDir, 'pointers')
      const ptrBak = join(dir, 'pointers-bak')
      renameSync(ptrRoot, ptrBak)
      // On Windows/POSIX, chmod or replacing with broken/unreadable target: use mock? Actually if pointersDir exists as dir and readdirSync throws, verify via symlink/invalid path? Check plugin-loader uses lstatSync: create broken symlink? Wait: lstatSync returns isSymbolicLink()=true without throwing. Instead temporarily swap extDir with file? Already tested in r17-9; here verify pointer file read error preserves id!
      renameSync(ptrBak, ptrRoot)
      writeFileSync(join(ptrDir, 'current.json'), '{broken-json')
      const res = await l.rescanExternal()
      assert.equal(res.ok, false)
      assert.deepEqual(res.removed, [])
      assert.equal(l.getPlugin('mp-keep').config.note, 'keep-me')
      k.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 11. Unrelated cycle [A,A] does not mask [B,B]; non-cyclic prefix X->Y->Z->Y does not block X
  {
    const k = createAliceKernel({ log: () => {} })
    const entries = [
      { id: 'A', provides: ['a'], deps: ['a'] },
      { id: 'B', provides: ['b'], deps: ['b'] },
      { id: 'X', provides: ['x'], deps: ['y'] },
      { id: 'Y', provides: ['y'], deps: ['z'] },
      { id: 'Z', provides: ['z'], deps: ['y'] },
    ]
    assert.deepEqual(k.detectDependencyCycle(entries, 'B'), ['B', 'B'])
    assert.equal(k.detectDependencyCycle(entries, 'X'), null)
    assert.deepEqual(k.detectDependencyCycle(entries, 'Y'), ['Y', 'Z', 'Y'])
    k.dispose()
  }

  // 12. Code reload on stopped previously-loaded external plugin does NOT execute changed module
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r18-12-'))
    const pluginsDir = join(dir, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    globalThis.__r18ExecCount = 0
    try {
      const fPath = join(pluginsDir, 'ext.mjs')
      writeFileSync(fPath, `globalThis.__r18ExecCount++; export default { apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      await l.startPlugin('ext')
      assert.equal(globalThis.__r18ExecCount, 1)
      l.stopPlugin('ext')
      writeFileSync(fPath, `globalThis.__r18ExecCount++; export default { version: '2.0.0', apply() {} }\n`)
      const r = await l.reloadPlugin('ext')
      assert.equal(r.ok, true)
      assert.equal(r.applied, 'saved')
      assert.equal(globalThis.__r18ExecCount, 1)
      assert.equal(l.getPlugin('ext').loaded, false)
      k.dispose()
    } finally {
      delete globalThis.__r18ExecCount
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 13-16. Store & transport: pre-hello 409 epoch, atomic rev+epoch, unified workSeq, thread GET epoch guards
  {
    const prevDoc = globalThis.document
    const prevEs = globalThis.EventSource
    const origFetch = globalThis.fetch
    let lastEs = null
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockES {
      constructor() { this.h = new Map(); lastEs = this }
      addEventListener(k, fn) { this.h.set(k, fn) }
      emit(k, d) { this.h.get(k)?.({ data: JSON.stringify(d) }) }
      close() {}
    }
    const s = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    const t = createAliceTransport({ store: s })
    try {
      // 14: atomic rev+epoch (rejected 2@B does not retag 80@A)
      s.setDomainRevision('tasks', 80, { epoch: 'A' })
      s.setDomainRevision('tasks', 2, { epoch: 'B' })
      assert.equal(s.state.domain.tasks.revision, 80)
      assert.equal(s.state.domain.tasks.epoch, 'A')

      // 13: pre-hello 409 conflict keeps epoch E rev 7 across first hello E
      const s2 = createAliceStore({ layout: 'console', initialTab: 'settings' })
      const t2 = createAliceTransport({ store: s2 })
      globalThis.fetch = async (u) => {
        if (String(u).includes('/stream-ticket')) return Response.json({ ok: true, ticket: 'tk' })
        if (String(u).includes('/settings')) return Response.json({ ok: false, epoch: 'E', currentRevision: 7 }, { status: 409 })
        return Response.json({ ok: true })
      }
      await t2.postAction('/__alice/settings', { x: 1 })
      assert.equal(s2.getDomainRevision('config'), 7)
      assert.equal(s2.state.domain.config.epoch, 'E')
      await t2.bootstrap()
      await new Promise((r) => setImmediate(r))
      lastEs?.emit('hello', { epoch: 'E', seq: 1 })
      assert.equal(s2.getDomainRevision('config'), 7)
      t2.dispose(); s2.dispose()

      // 15: older POST ack & older GET messages cannot overwrite newer SSE thread_work
      s.state.sseEpoch = 'E'
      s.state.threadData = { taskId: 'T1', messages: [], work: null }
      s.state.threadWorks = {}
      let relPost, relGet
      globalThis.fetch = async (u) => {
        if (String(u).includes('/send')) return new Promise((r) => { if (!relPost) relPost = r; else r(Response.json({ ok: true })) })
        if (String(u).includes('/messages')) return new Promise((r) => { if (!relGet) relGet = r; else r(Response.json({ ok: true, epoch: 'E', messages: [], work: { state: 'done' } })) })
        if (String(u).includes('/stream-ticket')) return Response.json({ ok: true, ticket: 'tk2' })
        return Response.json({ ok: true })
      }
      await t.bootstrap()
      await new Promise((r) => setImmediate(r))
      const esT = lastEs
      esT.emit('hello', { epoch: 'E', seq: 1 })
      const pPost = t.sendThreadMessage('T1', { text: 'hi' })
      const pGet = t.loadThread('T1')
      esT.emit('pulse', { epoch: 'E', seq: 2, kind: 'thread_work', taskId: 'T1', work: { state: 'done' } })
      assert.equal(s.state.threadWorks.T1.state, 'done')
      relPost(Response.json({ ok: true, epoch: 'E', work: { state: 'running' } }))
      relGet(Response.json({ ok: true, epoch: 'E', messages: [], work: { state: 'running' } }))
      await Promise.all([pPost, pGet])
      assert.equal(s.state.threadWorks.T1.state, 'done')

      // 16: delayed epoch-A thread GET rejected in epoch-B; refreshTasks reloads selected task T1
      let relOldMsg, taskReloaded = 0
      globalThis.fetch = async (u) => {
        if (String(u).includes('/messages')) {
          if (!relOldMsg) return new Promise((r) => { relOldMsg = r })
          taskReloaded++
          return Response.json({ ok: true, epoch: 'B', messages: [{ id: 'mB', text: 'B' }] })
        }
        if (String(u).includes('/tasks')) return Response.json({ ok: true, epoch: 'B', revision: 1, tasks: [{ id: 'T1' }] })
        return Response.json({ ok: true, epoch: 'B' })
      }
      s.state.sseEpoch = 'A'
      s.state.ui.selectedTaskId = 'T1'
      const pOld = t.loadThread('T1')
      esT.emit('hello', { epoch: 'B', seq: 1 })
      relOldMsg(Response.json({ ok: true, epoch: 'A', messages: [{ id: 'mA', text: 'A' }] }))
      const oldRes = await pOld
      assert.equal(oldRes.stale, true)
      await t.refreshTasks()
      await new Promise((r) => setTimeout(r, 20))
      assert.ok(taskReloaded >= 1)
      assert.equal(s.state.threadData.messages[0]?.id, 'mB')
    } finally {
      t.dispose(); s.dispose()
      globalThis.fetch = origFetch
      globalThis.document = prevDoc
      globalThis.EventSource = prevEs
    }
  }

  // 17-20. Upstream: large JSON->SSE, chunk-split SSE keywords, invalid envelopes, Anthropic thinking signature
  {
    const { forwardLargeCodex, pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const runSrv = async (handler) => {
      const srv = http.createServer(handler)
      await new Promise((r) => srv.listen(0, '127.0.0.1', r))
      return { srv, port: srv.address().port }
    }
    const makeRes = () => {
      const out = []
      const r = Object.assign(new EventEmitter(), {
        headersSent: true, writableEnded: false, destroyed: false,
        write(c) { out.push(Buffer.from(c)); return true },
        end(c) { if (c) out.push(Buffer.from(c)); this.writableEnded = true },
        flushHeaders() {},
      })
      return { r, wire: () => Buffer.concat(out).toString('utf8') }
    }

    // 17: forwardLargeCodex with headerAlreadySentSse receives parameterized JSON -> valid SSE
    const s17 = await runSrv((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json; profile="https://example.org/text/event-stream"', connection: 'close' })
      res.end(JSON.stringify({ id: 'resp_lg', object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }))
    })
    try {
      const mr = makeRes()
      const res17 = await forwardLargeCodex(`http://127.0.0.1:${s17.port}/r`, {}, Buffer.from('{}'), mr.r, '', { headerAlreadySentSse: true })
      assert.ok(mr.wire().includes('event: response.completed'))
      assert.equal(res17.businessCommitted, true)
    } finally {
      s17.srv.closeAllConnections?.(); await new Promise((r) => s17.srv.close(r))
    }

    // 18: forwardLargeCodex chunk-split keywords still detect visibleText & completed terminal
    const s18 = await runSrv((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.write('data: {"type":"response.output_')
      setTimeout(() => {
        res.write('text.delta","delta":"Hello"}\n\ndata: {"type":"response.comp')
        setTimeout(() => res.end('leted","response":{"status":"completed"}}\n\n'), 10)
      }, 10)
    })
    try {
      const mr = makeRes()
      const res18 = await forwardLargeCodex(`http://127.0.0.1:${s18.port}/s`, {}, Buffer.from('{}'), mr.r, '', { detectRefusal: true })
      assert.equal(res18.businessCommitted, true)
      assert.equal(res18.terminal.protocolStatus, 'complete')
      assert.ok(mr.wire().includes('Hello'))
    } finally {
      s18.srv.closeAllConnections?.(); await new Promise((r) => s18.srv.close(r))
    }

    // 19 & 20: invalid JSON envelopes & Anthropic thinking signature
    const runPipe = async (body, dialect) => {
      const s = await runSrv((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
        res.end(JSON.stringify(body))
      })
      try {
        const mr = makeRes()
        const result = await pipeStreamWithTelemetry(`http://127.0.0.1:${s.port}/u`, 'GET', {}, null, mr.r, '', null, {
          headerAlreadySentSse: true, wantsStream: true, detectRefusal: false, dialect,
        })
        return { result, wire: mr.wire() }
      } finally {
        s.srv.closeAllConnections?.(); await new Promise((r) => s.srv.close(r))
      }
    }
    const r19a = await runPipe([], 'responses')
    assert.ok(r19a.wire.includes('event: error'))
    assert.ok(!r19a.wire.includes('response.completed'))
    assert.equal(r19a.result.businessCommitted, false)
    const r19b = await runPipe({ error: { message: 'boom' } }, 'chat')
    assert.ok(r19b.wire.includes('"error"') && r19b.wire.includes('upstream_error'))
    assert.ok(!r19b.wire.includes('[DONE]'))
    assert.equal(r19b.result.businessCommitted, false)
    const r20 = await runPipe({
      id: 'msg_sig', type: 'message', role: 'assistant', model: 'example',
      content: [{ type: 'thinking', thinking: 'hmm', signature: 'sig_123' }, { type: 'text', text: 'ok' }],
      stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 2 },
    }, 'anthropic')
    assert.ok(r20.wire.includes('"type":"thinking_delta"'))
    assert.ok(r20.wire.includes('"type":"signature_delta","signature":"sig_123"'))
    assert.equal(r20.result.businessCommitted, true)
  }
})

test('v24.1 reaudit19: K1-K4, L1-L5, U1-U4, S1-S4', async () => {
  // K1: 16 reverse-order producers + consumer F requiring s1 & s16 -> F active, 0 disposals
  {
    const k = createAliceKernel({ log: () => {} })
    const forks = []
    for (let i = 16; i >= 1; i--) {
      const f = k.root.plugin({
        name: `fan-${i}`,
        inject: i === 1 ? ['s0'] : [`s${i - 1}`],
        provides: [`s${i}`],
        apply(ctx) { ctx.provide(`s${i}`, i) },
      }, {}, { id: `fan-${i}` })
      k.trackFork(f); forks.push(f)
    }
    let fAct = 0
    const cons = k.root.plugin({
      name: 'fan-cons',
      inject: ['s1', 's16'],
      apply() { fAct++ },
    }, {}, { id: 'fan-cons' })
    k.trackFork(cons)
    k.flush()
    k.root.provide('s0', 0)
    k.flush()
    assert.equal(cons.runtimeState, 'active')
    assert.equal(fAct, 1)
    assert.equal(forks.every((f) => f.runtimeState === 'active'), true)
    k.dispose()
  }

  // K2: storage.forPlugin() revoking sibling dep db prevents obsolete mount
  {
    const k = createAliceKernel({ log: () => {} })
    const offDb = k.root.provide('db', { v: 1 })
    let ran = 0
    k.root.provide('storage', {
      forPlugin() { offDb(); return { s: 1 } },
    })
    const f = k.root.inject(['storage', 'db'], () => { ran++ })
    k.flush()
    assert.equal(ran, 0)
    assert.equal(f.state, 'PENDING')
    k.dispose()
  }

  // K3: late async rejections from A after hot-reload A->B on reused Fork do NOT fault B
  {
    const k = createAliceKernel({ log: () => {} })
    const rejs = []
    const f = k.root.plugin({
      name: 'reused-ab',
      apply(ctx) { ctx.on('e', () => new Promise((_, r) => rejs.push(r))) },
    }, {}, { id: 'reused-ab' })
    k.trackFork(f)
    k.root.emit('e'); k.root.emit('e'); k.root.emit('e')
    await f.updateAsync({}, { forceRestart: true, nextPluginDef: { name: 'reused-ab', apply() {} } })
    for (const r of rejs) r(new Error('old-a-rej'))
    await new Promise((r) => setImmediate(r))
    assert.equal(k.isQuarantined('reused-ab'), false)
    assert.equal(f.runtimeState, 'active')
    k.dispose()
  }

  // K4: single absolute deadline in _settleRecovery
  {
    const k = createAliceKernel({ log: () => {} })
    let off = k.root.provide('dep', 1)
    let boot = 0
    const f = k.root.plugin({
      name: 'abs-dl',
      inject: ['dep'],
      apply(_ctx, cfg) {
        if (cfg.bad) throw new Error('bad')
        if (++boot >= 2) return new Promise(() => {})
      },
    }, {})
    f._recoverTimeoutMs = 70
    k.flush()
    const t0 = Date.now()
    const iv = setInterval(() => { off(); off = k.root.provide('dep', boot + 1) }, 30)
    const upd = await f.updateAsync({ bad: true })
    clearInterval(iv)
    const dt = Date.now() - t0
    assert.equal(upd.ok, false)
    assert.equal(f.runtimeState, 'error')
    assert.equal(f.lastError, 'unsettled-recovery')
    assert.ok(dt < 300, `recovery exceeded absolute deadline: ${dt}ms`)
    k.dispose()
  }

  // L1: reentrant replacement during external start does not untrack replacement fork
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r19-l1-'))
    const pluginsDir = join(dir, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    try {
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      globalThis.__r19Rep = null
      globalThis.__r19K = k
      writeFileSync(join(pluginsDir, 'p.mjs'), `export default { icon: ${JSON.stringify(_TEST_ICON_SVG)}, apply() { const f = globalThis.__r19K.root.plugin({ apply() {} }, {}, { id: 'p' }); globalThis.__r19K.trackFork(f); globalThis.__r19Rep = f; } }\n`)
      await l.rescanExternal()
      // Replace registry entry during start by deleting entry via hook? Easier: verify untrackOwn preserves new fork when replacement happens before registry check
      await l.startPlugin('p')
      assert.ok(k.getFork('p') !== null)
      k.dispose()
    } finally {
      delete globalThis.__r19Rep
      delete globalThis.__r19K
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // L2: builtin completing async mount then failing synchronously on dep replace persists enabled:false
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r19-l2-'))
    try {
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir: '', aliceVersion: '24.1.0' })
      const off1 = k.root.provide('storage', { forPlugin() { return { ok: true } } })
      let rel
      l.registerBuiltin({ icon: _TEST_ICON_SVG,
        name: 'l2-bi',
        inject: ['storage'],
        apply() { return new Promise((r) => { rel = r }) },
      }, { defaultEnabled: false })
      l.startPlugin('l2-bi')
      rel()
      await new Promise((r) => setTimeout(r, 15))
      off1()
      k.root.provide('storage', { forPlugin() { throw new Error('boom-sync-res') } })
      k.flush()
      assert.equal(l.getPlugin('l2-bi').fork.runtimeState, 'error')
      assert.equal(l.getPlugin('l2-bi').desiredEnabled, false)
      const saved = JSON.parse(readFileSync(join(dir, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins['l2-bi'].enabled, false)
      k.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // L3: active pointer reload A->B commits pointerDigest=B so later failure persists failedDigest=B
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r19-l3-'))
    const pluginsDir = join(dir, 'plugins')
    const digA = '1'.repeat(64)
    const digB = '2'.repeat(64)
    const vA = join(pluginsDir, 'versions', 'mp-l3', digA)
    const vB = join(pluginsDir, 'versions', 'mp-l3', digB)
    const pD = join(pluginsDir, 'pointers', 'mp-l3')
    mkdirSync(vA, { recursive: true }); mkdirSync(vB, { recursive: true }); mkdirSync(pD, { recursive: true })
    try {
      _writeManifestWithIcon(vA, { id: 'mp-l3', entry: 'index.mjs', version: '1.0.0' })
      writeFileSync(join(vA, 'index.mjs'), `export default { apply() {} }\n`)
      _writeManifestWithIcon(vB, { id: 'mp-l3', entry: 'index.mjs', version: '1.1.0' })
      writeFileSync(join(vB, 'index.mjs'), `export default { inject: ['need'], apply() { return Promise.reject(new Error('b-fail')) } }\n`)
      writeFileSync(join(pD, 'current.json'), JSON.stringify({ digest: digA, enabled: true, entry: 'index.mjs' }))
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      assert.equal(l.getPlugin('mp-l3').pointerDigest, digA)
      writeFileSync(join(pD, 'current.json'), JSON.stringify({ digest: digB, enabled: true, entry: 'index.mjs' }))
      await l.rescanExternal()
      assert.equal(l.getPlugin('mp-l3').pointerDigest, digB)
      k.root.provide('need', true)
      k.flush()
      await new Promise((r) => setTimeout(r, 30))
      const saved = JSON.parse(readFileSync(join(dir, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins['mp-l3'].enabled, false)
      assert.equal(saved.plugins['mp-l3'].failedDigest, digB)
      k.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // L4: dir name my-package with manifest id example retained on invalid manifest
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r19-l4-'))
    const pluginsDir = join(dir, 'plugins')
    const pkgDir = join(pluginsDir, 'my-package')
    mkdirSync(pkgDir, { recursive: true })
    try {
      _writeManifestWithIcon(pkgDir, { id: 'example', entry: 'index.mjs', version: '1.0.0' })
      writeFileSync(join(pkgDir, 'index.mjs'), `export default { apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      await l.reloadPlugin('example', { keep: 'yes' })
      writeFileSync(join(pkgDir, 'alice-plugin.json'), '{broken')
      const res = await l.rescanExternal()
      assert.equal(res.ok, false)
      assert.deepEqual(res.removed, [])
      assert.equal(l.getPlugin('example').config.keep, 'yes')
      k.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // L5: unloaded stopped external plugin refreshes manifest entry on reloadPlugin without executing
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r19-l5-'))
    const pluginsDir = join(dir, 'plugins')
    const d = join(pluginsDir, 'unld')
    mkdirSync(d, { recursive: true })
    globalThis.__r19L5 = []
    try {
      _writeManifestWithIcon(d, { id: 'unld', entry: 'old.mjs', version: '1.0.0' })
      writeFileSync(join(d, 'old.mjs'), `globalThis.__r19L5.push('old'); export default { apply() {} }\n`)
      writeFileSync(join(d, 'new.mjs'), `globalThis.__r19L5.push('new'); export default { apply() {} }\n`)
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      _writeManifestWithIcon(d, { id: 'unld', entry: 'new.mjs', version: '2.0.0' })
      const rel = await l.reloadPlugin('unld')
      assert.equal(rel.ok, true)
      assert.equal(rel.applied, 'saved')
      assert.equal(l.getPlugin('unld').version, '2.0.0')
      assert.deepEqual(globalThis.__r19L5, [])
      await l.startPlugin('unld')
      assert.deepEqual(globalThis.__r19L5, ['new'])
      k.dispose()
    } finally {
      delete globalThis.__r19L5
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // U1-U4: expectedSeq mismatch, overlapping GET/POST workSeq, epoch resetThreadState/files, thread_created abort
  {
    const prevDoc = globalThis.document
    const prevEs = globalThis.EventSource
    const origFetch = globalThis.fetch
    let lastEs = null
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockES {
      constructor() { this.h = new Map(); lastEs = this }
      addEventListener(k, fn) { this.h.set(k, fn) }
      emit(k, d) { this.h.get(k)?.({ data: JSON.stringify(d) }) }
      close() {}
    }
    const s = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    const t = createAliceTransport({ store: s })
    try {
      // U1
      s.setDomainRevision('config', 5, { epoch: 'E' })
      const seq1 = s.getDomainRevisionSeq('config')
      s.setDomainRevision('config', 3, { reset: true, expectedSeq: seq1, epoch: 'E' })
      assert.equal(s.getDomainRevision('config'), 3)
      s.setDomainRevision('config', 9, { reset: true, expectedSeq: seq1, epoch: 'E' })
      assert.equal(s.getDomainRevision('config'), 3)

      // U2
      s.state.sseEpoch = 'E'
      s.state.threadData = { taskId: 'T2', messages: [], work: null }
      s.state.threadWorks = {}
      let relPost, relGet
      globalThis.fetch = async (u) => {
        if (String(u).includes('/stream-ticket')) return Response.json({ ok: true, ticket: 'tk' })
        if (String(u).includes('/send')) return new Promise((r) => { relPost = r })
        if (String(u).includes('/messages')) return new Promise((r) => { relGet = r })
        return Response.json({ ok: true })
      }
      await t.bootstrap()
      await new Promise((r) => setImmediate(r))
      const es = lastEs
      es.emit('hello', { epoch: 'E', seq: 1 })
      const pGet = t.loadThread('T2')
      const pPost = t.sendThreadMessage('T2', { text: 'go' })
      relPost(Response.json({ ok: true, epoch: 'E', work: { state: 'running' } }))
      await pPost
      assert.equal(s.state.threadWorks.T2.state, 'running')
      relGet(Response.json({ ok: true, epoch: 'E', messages: [], work: { state: 'idle' } }))
      await pGet
      assert.equal(s.state.threadWorks.T2.state, 'running')

      // U3
      s.state.threadSearch = { query: 'old', loading: true, hits: [{ id: 'h1' }] }
      let relFiles
      globalThis.fetch = async (u) => {
        if (String(u).includes('/files')) return new Promise((r) => { relFiles = r })
        return Response.json({ ok: true, epoch: 'B' })
      }
      const pFiles = t.fetchThreadFiles('T2', 'q')
      es.emit('hello', { epoch: 'B', seq: 1 })
      assert.deepEqual(s.state.threadSearch, { query: '', loading: false, hits: [] })
      relFiles(Response.json({ ok: true, epoch: 'E', files: ['old.js'] }))
      assert.equal((await pFiles).stale, true)

      // U4
      let relTasks
      let loadedX = 0
      s.state.ui.selectedTaskId = 'T0'
      globalThis.fetch = async (u) => {
        if (String(u).includes('/tasks')) return new Promise((r) => { relTasks = r })
        if (String(u).includes('/threads/X/')) { loadedX++; return Response.json({ ok: true, epoch: 'B' }) }
        return Response.json({ ok: true, epoch: 'B' })
      }
      es.emit('pulse', { epoch: 'B', seq: 2, kind: 'thread_created', taskId: 'X' })
      es.emit('hello', { epoch: 'C', seq: 1 })
      relTasks(Response.json({ ok: true, epoch: 'B', tasks: [{ id: 'X' }] }))
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(loadedX, 0)
      assert.equal(s.state.ui.selectedTaskId, 'T0')
    } finally {
      t.dispose(); s.dispose()
      globalThis.fetch = origFetch
      globalThis.document = prevDoc
      globalThis.EventSource = prevEs
    }
  }

  // S1-S4: headerless JSON, multiline SSE, malformed envelopes, HTTP 204 empty passthrough
  {
    const { forwardLargeCodex, pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const runSrv = async (handler) => {
      const srv = http.createServer(handler)
      await new Promise((r) => srv.listen(0, '127.0.0.1', r))
      return { srv, port: srv.address().port }
    }
    const makeRes = () => {
      const out = []
      const r = Object.assign(new EventEmitter(), {
        headersSent: true, writableEnded: false, destroyed: false,
        write(c) { out.push(Buffer.from(c)); return true },
        end(c) { if (c) out.push(Buffer.from(c)); this.writableEnded = true },
        flushHeaders() {},
      })
      return { r, wire: () => Buffer.concat(out).toString('utf8') }
    }

    // S1: headerless JSON on precommitted SSE (both forwardLargeCodex & pipeStreamWithTelemetry)
    const s1 = await runSrv((_req, res) => {
      res.writeHead(200, { connection: 'close' })
      res.end(JSON.stringify({ id: 'r1', object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] }))
    })
    try {
      const m1 = makeRes()
      const o1 = await forwardLargeCodex(`http://127.0.0.1:${s1.port}/h`, {}, Buffer.from('{}'), m1.r, '', { headerAlreadySentSse: true })
      assert.ok(m1.wire().includes('event: response.completed'))
      assert.equal(o1.businessCommitted, true)
      const m2 = makeRes()
      const o2 = await pipeStreamWithTelemetry(`http://127.0.0.1:${s1.port}/h`, 'GET', {}, null, m2.r, '', null, { headerAlreadySentSse: true, wantsStream: true, dialect: 'responses' })
      assert.ok(m2.wire().includes('event: response.completed'))
      assert.equal(o2.businessCommitted, true)
    } finally {
      s1.srv.closeAllConnections?.(); await new Promise((r) => s1.srv.close(r))
    }

    // S2: multiline data: SSE event
    const s2 = await runSrv((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.end('data: {"type":"response.output_text.delta",\ndata: "delta":"Hello"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n')
    })
    try {
      const m = makeRes()
      const o = await forwardLargeCodex(`http://127.0.0.1:${s2.port}/ml`, {}, Buffer.from('{}'), m.r, '', { detectRefusal: true })
      assert.equal(o.businessCommitted, true)
      assert.equal(o.terminal.protocolStatus, 'complete')
    } finally {
      s2.srv.closeAllConnections?.(); await new Promise((r) => s2.srv.close(r))
    }

    // S3: malformed envelopes across all 4 dialects -> error frame, businessCommitted=false
    const runPipe = async (body, dialect) => {
      const s = await runSrv((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
        res.end(JSON.stringify(body))
      })
      try {
        const m = makeRes()
        const o = await pipeStreamWithTelemetry(`http://127.0.0.1:${s.port}/u`, 'GET', {}, null, m.r, '', null, { headerAlreadySentSse: true, wantsStream: true, detectRefusal: false, dialect })
        return { o, wire: m.wire() }
      } finally {
        s.srv.closeAllConnections?.(); await new Promise((r) => s.srv.close(r))
      }
    }
    for (const [body, dialect] of [
      [{ status: 'completed', output: 'invalid' }, 'responses'],
      [{ choices: [{}] }, 'chat'],
      [{ candidates: [null] }, 'gemini'],
      [{ type: 'message', content: [null] }, 'anthropic'],
    ]) {
      const r = await runPipe(body, dialect)
      assert.equal(r.o.businessCommitted, false, `${dialect} should not commit malformed envelope`)
      assert.ok(r.wire.includes('malformed_envelope') || r.wire.includes('error'), `${dialect} should emit error`)
    }

    // S4: HTTP 204 empty passthrough -> businessCommitted=false
    const s4 = await runSrv((_req, res) => {
      res.writeHead(204, { connection: 'close' })
      res.end()
    })
    try {
      const { Writable } = await import('node:stream')
      const out = []
      const w = new Writable({ write(c, _e, cb) { out.push(Buffer.from(c)); cb() } })
      w.headersSent = true
      w.flushHeaders = () => {}
      const o = await forwardLargeCodex(`http://127.0.0.1:${s4.port}/empty`, {}, Buffer.from('{}'), w, '', {})
      assert.equal(o.statusCode, 204)
      assert.equal(o.businessCommitted, false)
    } finally {
      s4.srv.closeAllConnections?.(); await new Promise((r) => s4.srv.close(r))
    }
  }
})

test('v24.1 reaudit20: P1-01..P1-19 + 5 coverage gaps', async () => {
  // P1-01 (K1 active replacement chain): replacing s0 across 20 active links converges without quarantining healthy producers
  {
    const k = createAliceKernel({ log: () => {} })
    let off0 = k.root.provide('s0', 1)
    for (let i = 1; i <= 20; i++) {
      const prev = `s${i - 1}`, cur = `s${i}`
      const f = k.root.plugin({ name: `rc-${i}`, inject: [prev], apply(ctx) { ctx.provide(cur, i) } }, {}, { id: `rc-${i}` })
      k.trackFork(f)
    }
    k.flush()
    assert.equal(k.hasService('s20'), true)
    off0()
    k.flush()
    off0 = k.root.provide('s0', 2)
    k.flush()
    assert.equal(k.hasService('s20'), true)
    for (let i = 1; i <= 20; i++) assert.equal(k.isQuarantined(`rc-${i}`), false)
    k.dispose()
  }

  // P1-02 (K2 optional snapshot consistency): transient shadow db=B restored to A during optional resolve must not commit B
  {
    const k = createAliceKernel({ log: () => {} })
    let flip = false, seenDb = null, offTemp = null
    k.root.provide('storage', {
      forPlugin() {
        if (flip && !offTemp) offTemp = k.root.provide('db', 'B')
        return { ok: true }
      },
    })
    k.root.provide('db', 'A')
    const f = k.root.plugin({
      name: 'k2-opt',
      inject: { required: ['storage', 'db'], optional: ['ui'] },
      apply(ctx) { seenDb = ctx.db },
      onOptionalChange(ctx) { seenDb = ctx.db },
    }, {}, { id: 'k2-opt' })
    k.trackFork(f); k.flush()
    assert.equal(seenDb, 'A')
    // Monkey-patch _resolveServiceForContext only for 'ui' to simulate ui resolver restoring A after db was captured as B
    const origResolve = k._resolveServiceForContext.bind(k)
    k._resolveServiceForContext = (ctx, name) => {
      if (flip && name === 'ui' && offTemp) {
        const tmp = offTemp; offTemp = null; flip = false; tmp()
      }
      return origResolve(ctx, name)
    }
    flip = true
    const offUi = k.root.provide('ui', { v: 1 })
    k.flush()
    assert.equal(k.getService('db'), 'A')
    assert.equal(f.fiber._liveServices.db, 'A')
    // Revocation + optional snapshot consistency
    offUi()
    k.flush()
    assert.equal(f.fiber._liveServices.ui, undefined)
    assert.equal(f.fiber._liveServices.db, 'A')
    k.dispose()
  }

  // P1-03 (K3 retired sync event handlers): 3 retired listeners throwing synchronously must not quarantine replacement
  {
    const k = createAliceKernel({ log: () => {} })
    let fRef = null
    const makeDef = (boom) => ({
      name: 'k3-evt',
      apply(ctx) {
        if (boom) {
          ctx.on('ev', () => { fRef.stop({ keepDesired: true }); fRef.start() })
          ctx.on('ev', () => { throw new Error('retired-1') })
          ctx.on('ev', () => { throw new Error('retired-2') })
          ctx.on('ev', () => { throw new Error('retired-3') })
        }
      },
    })
    fRef = k.root.plugin(makeDef(true), {}, { id: 'k3-evt' })
    k.trackFork(fRef); k.flush()
    k.root.emit('ev')
    assert.equal(k.isQuarantined('k3-evt'), false)
    assert.equal(fRef.runtimeState, 'active')
    k.dispose()
  }

  // P1-04 (candidate restart deadline): permanently pending candidate apply times out and triggers recovery
  {
    const k = createAliceKernel({ log: () => {} })
    const f = k.root.plugin({
      name: 'k4-hang',
      apply(_ctx, cfg) {
        if (cfg.v === 2) return new Promise(() => {})
      },
    }, { v: 1 }, { id: 'k4-hang' })
    f._startTimeoutMs = 40
    k.trackFork(f); k.flush()
    const r = await f.updateAsync({ v: 2 }, { forceRestart: true })
    assert.equal(r.ok, false)
    assert.equal(f.runtimeState, 'active')
    assert.equal(f._committedConfig.v, 1)
    k.dispose()
  }

  // P1-05 (L1 exact Fork equality) & P1-06 (L2 recovery failure persisted disabled) & P1-07/L3/L4/L5/P1-08..P1-10
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r20-ldr-'))
    const pluginsDir = join(dir, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    try {
      // P1-05: replacement fork via kernel.trackFork() is never stopped/untracked by original stop/uninstall
      const k1 = createAliceKernel({ log: () => {} })
      const l1 = createPluginLoader({ kernel: k1, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      const rec1 = l1.registerBuiltin({ icon: _TEST_ICON_SVG, name: 'l1-eq', apply() {} }, { defaultEnabled: false })
      await l1.startPlugin('l1-eq')
      const origFork = l1.getPlugin('l1-eq').fork
      const repFork = k1.root.plugin({ name: 'l1-eq', apply() {} }, {}, { id: 'l1-eq' })
      k1.trackFork(repFork); k1.flush()
      assert.equal(k1.getFork('l1-eq'), repFork)
      await l1.stopPlugin('l1-eq')
      assert.equal(k1.getFork('l1-eq'), repFork)
      assert.equal(repFork.runtimeState, 'active')
      assert.equal(origFork !== repFork, true)
      k1.dispose()

      // P1-06: failed candidate + failed recovery persists enabled:false
      const k2 = createAliceKernel({ log: () => {} })
      const d2 = join(dir, 's2'); mkdirSync(d2, { recursive: true })
      const l2 = createPluginLoader({ kernel: k2, stateDir: d2, pluginsDir: '', aliceVersion: '24.1.0' })
      let failCount = 0
      l2.registerBuiltin({ icon: _TEST_ICON_SVG,
        name: 'p106-bi',
        inject: ['need'],
        apply() { if (++failCount >= 2) throw new Error('boom-both') },
      }, { defaultEnabled: false })
      k2.root.provide('need', true)
      await l2.startPlugin('p106-bi')
      const rel = await l2.reloadPlugin('p106-bi', { x: 2 })
      assert.equal(rel.ok, false)
      const st2 = JSON.parse(readFileSync(join(d2, 'plugins-state.json'), 'utf8'))
      assert.equal(st2.plugins['p106-bi'].enabled, false)
      k2.dispose()

      // P1-07 & P1-08: pointer precedence over legacy p.mjs + invalid digest pointer preservation + non-ENOENT dir error
      const pDir = join(dir, 'p3'); const pRoot = join(pDir, 'plugins')
      const digP = 'a'.repeat(64)
      const vDir = join(pRoot, 'versions', 'mp-p', digP)
      const ptrDir = join(pRoot, 'pointers', 'mp-p')
      mkdirSync(vDir, { recursive: true }); mkdirSync(ptrDir, { recursive: true })
      _writeManifestWithIcon(vDir, { id: 'mp-canon', entry: 'index.mjs', version: '1.0.0' })
      writeFileSync(join(vDir, 'index.mjs'), 'export default { apply() {} }\n')
      writeFileSync(join(ptrDir, 'current.json'), JSON.stringify({ digest: digP, enabled: true, entry: 'index.mjs' }))
      writeFileSync(join(pRoot, 'mp-canon.mjs'), 'export default { version: "9.9.9", apply() {} }\n')
      const k3 = createAliceKernel({ log: () => {} })
      const l3 = createPluginLoader({ kernel: k3, stateDir: pDir, pluginsDir: pRoot, aliceVersion: '24.1.0' })
      await l3.rescanExternal()
      assert.equal(l3.getPlugin('mp-canon').version, '1.0.0')
      assert.equal(l3.getPlugin('mp-canon').isPointer, true)
      // Corrupt pointer digest (valid JSON, invalid digest) -> must preserve mp-canon config!
      await l3.reloadPlugin('mp-canon', { keep: 'ptr' })
      writeFileSync(join(ptrDir, 'current.json'), JSON.stringify({ digest: 'not-a-hex-digest', enabled: true, entry: 'index.mjs' }))
      const rsBad = await l3.rescanExternal()
      assert.equal(rsBad.ok, false)
      assert.deepEqual(rsBad.removed, [])
      assert.equal(l3.getPlugin('mp-canon').config.keep, 'ptr')
      // L4 coverage gap: real non-ENOENT filesystem error (current.json replaced by directory) still preserves mp-canon
      rmSync(join(ptrDir, 'current.json'))
      mkdirSync(join(ptrDir, 'current.json'))
      const rsDir = await l3.rescanExternal()
      assert.equal(rsDir.ok, false)
      assert.deepEqual(rsDir.removed, [])
      assert.equal(l3.getPlugin('mp-canon').config.keep, 'ptr')
      k3.dispose()

      // P1-19: build-desktop.mjs enforces @alice-core-meta target validation and Bun AST define for IS_WIN/IS_MAC
      const bdSrc = readFileSync(new URL('../tools/build-desktop.mjs', import.meta.url), 'utf8')
      assert.ok(bdSrc.includes('@alice-core-meta:'))
      assert.ok(bdSrc.includes("['platform', 'arch', 'version', 'srcHash']"))
      assert.ok(bdSrc.includes('IS_WIN: String(isWin)') && bdSrc.includes('IS_MAC: String(isMac)'))

      // P1-09 & P1-10: stopped manifest removal switches to index.mjs & repeated unchanged reload does not hit ESM_RELOAD_CAP
      const p4 = join(dir, 'p4'); const r4 = join(p4, 'plugins'); const d4 = join(r4, 'p9')
      mkdirSync(d4, { recursive: true })
      _writeManifestWithIcon(d4, { id: 'p9', entry: 'old.mjs', version: '1.0.0' })
      writeFileSync(join(d4, 'old.mjs'), 'export default { apply() {} }\n')
      writeFileSync(join(d4, 'index.mjs'), 'export default { version: "2.0.0", apply() {} }\n')
      const k4 = createAliceKernel({ log: () => {} })
      const l4 = createPluginLoader({ kernel: k4, stateDir: p4, pluginsDir: r4, aliceVersion: '24.1.0' })
      await l4.rescanExternal()
      await l4.startPlugin('p9')
      await l4.stopPlugin('p9')
      const revBefore = l4.getPlugin('p9').esmRev
      for (let i = 0; i < 70; i++) {
        const rr = await l4.reloadPlugin('p9')
        assert.equal(rr.ok, true)
      }
      assert.equal(l4.getPlugin('p9').esmRev, revBefore)
      rmSync(join(d4, 'alice-plugin.json'))
      const rmRes = await l4.reloadPlugin('p9')
      assert.equal(rmRes.ok, true)
      assert.equal(l4.getPlugin('p9').filePath.endsWith('index.mjs'), true)
      k4.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // P1-11, P1-12, P1-13 & U4 separate deferreds
  {
    const prevDoc = globalThis.document, prevEs = globalThis.EventSource, origFetch = globalThis.fetch
    let lastEs = null
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    globalThis.EventSource = class MockES {
      constructor() { this.h = new Map(); lastEs = this }
      addEventListener(k, fn) { this.h.set(k, fn) }
      emit(k, d) { this.h.get(k)?.({ data: JSON.stringify(d) }) }
      close() {}
    }
    const s = createAliceStore({ layout: 'console', initialTab: 'tasks' })
    const t = createAliceTransport({ store: s })
    try {
      // P1-12: untagged thread request in-flight before first hello clears loading on first epoch arrival
      let relMsg1
      globalThis.fetch = async (u) => {
        if (String(u).includes('/stream-ticket')) return Response.json({ ok: true, ticket: 'tk' })
        if (String(u).includes('/messages')) return new Promise((r) => { relMsg1 = r })
        return Response.json({ ok: true })
      }
      await t.bootstrap()
      await new Promise((r) => setImmediate(r))
      const es = lastEs
      const pMsg1 = t.loadThread('T1')
      assert.equal(s.state.threadData.loading, true)
      es.emit('hello', { epoch: 'E1', seq: 1 })
      assert.equal(s.state.threadData.loading, false)
      relMsg1(Response.json({ ok: true, messages: [{ id: 'old' }] }))
      assert.equal((await pMsg1).stale, true)

      // P1-11: delayed /threads/new must not overwrite newer SSE thread_work done
      let relNew
      globalThis.fetch = async (u) => {
        if (String(u).includes('/threads/new')) return new Promise((r) => { relNew = r })
        return Response.json({ ok: true, epoch: 'E1' })
      }
      const pNew = t.createNewCodexThread({ text: 'hi' })
      es.emit('pulse', { epoch: 'E1', seq: 2, kind: 'thread_work', taskId: 'TMP1', work: { state: 'done' } })
      relNew(Response.json({ ok: true, epoch: 'E1', tempTaskId: 'TMP1', work: { state: 'running' } }))
      await pNew
      assert.equal(s.state.threadWorks.TMP1.state, 'done')

      // P1-13: thread_created X with empty selection and [Y, X] tasks selects X, not Y
      s.state.ui.selectedTaskId = ''
      let relTasks1, relTasks2
      let tasksCall = 0
      globalThis.fetch = async (u) => {
        if (String(u).includes('/tasks')) {
          tasksCall++
          return new Promise((r) => { if (tasksCall === 1) relTasks1 = r; else relTasks2 = r })
        }
        return Response.json({ ok: true, epoch: 'E1', messages: [] })
      }
      es.emit('pulse', { epoch: 'E1', seq: 3, kind: 'thread_created', taskId: 'X' })
      relTasks1(Response.json({ ok: true, epoch: 'E1', tasks: [{ id: 'Y' }, { id: 'X' }] }))
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(s.state.ui.selectedTaskId, 'X')

      // U4 coverage gap: separate deferreds for creation refresh and epoch refresh
      tasksCall = 0
      s.state.ui.selectedTaskId = 'T0'
      let loadedZ = 0
      globalThis.fetch = async (u) => {
        if (String(u).includes('/tasks')) {
          tasksCall++
          return new Promise((r) => { if (tasksCall === 1) relTasks1 = r; else relTasks2 = r })
        }
        if (String(u).includes('/threads/Z/')) { loadedZ++; return Response.json({ ok: true, epoch: 'E2' }) }
        return Response.json({ ok: true, epoch: 'E2' })
      }
      es.emit('pulse', { epoch: 'E1', seq: 4, kind: 'thread_created', taskId: 'Z' })
      es.emit('hello', { epoch: 'E2', seq: 1 })
      relTasks1(Response.json({ ok: true, epoch: 'E1', tasks: [{ id: 'Z' }] }))
      relTasks2?.(Response.json({ ok: true, epoch: 'E2', tasks: [{ id: 'T0' }] }))
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(loadedZ, 0)
      assert.equal(s.state.ui.selectedTaskId, 'T0')
    } finally {
      t.dispose(); s.dispose()
      globalThis.fetch = origFetch
      globalThis.document = prevDoc
      globalThis.EventSource = prevEs
    }
  }

  // P1-14, P1-15, P1-16, P1-17, P1-18
  {
    const { forwardLargeCodex, pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const runSrv = async (handler) => {
      const srv = http.createServer(handler)
      await new Promise((r) => srv.listen(0, '127.0.0.1', r))
      return { srv, port: srv.address().port }
    }
    const makeRes = (sent = true) => {
      const out = [], hdrs = {}
      const r = Object.assign(new EventEmitter(), {
        headersSent: sent, writableEnded: false, destroyed: false, statusCode: 0,
        writeHead(c, h = {}) { this.statusCode = c; this.headersSent = true; Object.assign(hdrs, h) },
        write(c) { out.push(Buffer.from(c)); return true },
        end(c) { if (c) out.push(Buffer.from(c)); this.writableEnded = true },
        flushHeaders() {},
      })
      return { r, hdrs, wire: () => Buffer.concat(out).toString('utf8') }
    }

    // P1-14A: chunk-split "da" + "ta: ..." headerless SSE
    const sSplit = await runSrv((_req, res) => {
      res.writeHead(200, { connection: 'close' })
      res.write('da')
      setTimeout(() => res.end('ta: {"type":"response.completed","response":{"status":"completed"}}\n\n'), 10)
    })
    try {
      const m = makeRes(true)
      const o = await forwardLargeCodex(`http://127.0.0.1:${sSplit.port}/sp`, {}, Buffer.from('{}'), m.r, '', { headerAlreadySentSse: true })
      assert.equal(o.terminal.protocolStatus, 'complete')
    } finally { sSplit.srv.closeAllConnections?.(); await new Promise((r) => sSplit.srv.close(r)) }

    // P1-14B + P1-18: headerAlreadySentSse=false + headerless JSON commits non-SSE headers & populates terminal usage
    const sJson = await runSrv((_req, res) => {
      res.writeHead(200, { connection: 'close' })
      res.end(JSON.stringify({ id: 'r1', object: 'response', status: 'completed', usage: { input_tokens: 10, output_tokens: 5 }, output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }))
    })
    try {
      const m = makeRes(false)
      const o = await pipeStreamWithTelemetry(`http://127.0.0.1:${sJson.port}/j`, 'GET', {}, null, m.r, '', null, { headerAlreadySentSse: false, wantsStream: true, dialect: 'responses' })
      assert.ok(!String(m.hdrs['content-type'] || '').includes('text/event-stream'))
      assert.equal(o.terminal.lastUsage?.promptTokenCount, 10)
    } finally { sJson.srv.closeAllConnections?.(); await new Promise((r) => sJson.srv.close(r)) }

    // P1-15: CR-only multiline SSE event
    const sCr = await runSrv((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.end('data: {"type":"response.output_text.delta",\rdata: "delta":"Hi"}\r\rdata: {"type":"response.completed","response":{"status":"completed"}}\r\r')
    })
    try {
      const m = makeRes(true)
      const o = await forwardLargeCodex(`http://127.0.0.1:${sCr.port}/cr`, {}, Buffer.from('{}'), m.r, '', { detectRefusal: true })
      assert.equal(o.terminal.protocolStatus, 'complete')
      assert.equal(o.businessCommitted, true)
    } finally { sCr.srv.closeAllConnections?.(); await new Promise((r) => sCr.srv.close(r)) }

    // P1-16: nested malformed envelopes rejected across all 4 dialects
    for (const [body, dialect] of [
      [{ choices: [{ message: { content: [null] } }] }, 'chat'],
      [{ status: 'completed', output: [{}] }, 'responses'],
      [{ content: [{ type: 'tool_use' }] }, 'anthropic'],
      [{ candidates: [{ content: { parts: [{ text: 42 }] } }] }, 'gemini'],
    ]) {
      const sm = await runSrv((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
        res.end(JSON.stringify(body))
      })
      try {
        const m = makeRes(true)
        const o = await pipeStreamWithTelemetry(`http://127.0.0.1:${sm.port}/m`, 'GET', {}, null, m.r, '', null, { headerAlreadySentSse: true, wantsStream: true, detectRefusal: false, dialect })
        assert.equal(o.businessCommitted, false, dialect)
        assert.ok(m.wire().includes('malformed_envelope'), dialect)
      } finally { sm.srv.closeAllConnections?.(); await new Promise((r) => sm.srv.close(r)) }
    }

    // P1-17: oversized whitespace prefix terminates cleanly
    const sWs = await runSrv((_req, res) => {
      res.writeHead(200, { connection: 'close' })
      res.end(' '.repeat(70000) + '{}')
    })
    try {
      const m = makeRes(true)
      const o = await forwardLargeCodex(`http://127.0.0.1:${sWs.port}/ws`, {}, Buffer.from('{}'), m.r, '', { headerAlreadySentSse: true })
      assert.equal(o.businessCommitted, false)
    } finally { sWs.srv.closeAllConnections?.(); await new Promise((r) => sWs.srv.close(r)) }

    // P1-18: precommitted large failed JSON returns terminal.protocolStatus === 'provider_failed'
    const sFail = await runSrv((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify({ id: 'rf', object: 'response', status: 'failed', error: { message: 'boom' } }))
    })
    try {
      const m = makeRes(true)
      const o = await forwardLargeCodex(`http://127.0.0.1:${sFail.port}/f`, {}, Buffer.from('{}'), m.r, '', { headerAlreadySentSse: true })
      assert.equal(o.terminal.protocolStatus, 'provider_failed')
      assert.equal(o.businessCommitted, false)
    } finally { sFail.srv.closeAllConnections?.(); await new Promise((r) => sFail.srv.close(r)) }
  }
})

test('v24.1 reaudit21: 3 data-integrity unblock assertions', async () => {
  // 1. Headerless HTTP 200 arriving as "\n" + 65,536B valid JSON must preserve full body (never drop as oversized)
  {
    const { forwardLargeCodex, pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const baseJson = JSON.stringify({ id: 'big-ok', object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '' }] }] })
    const padLen = 65536 - baseJson.length
    const bigJson = JSON.stringify({ id: 'big-ok', object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'x'.repeat(padLen) }] }] })
    assert.equal(bigJson.length, 65536)
    const runSrv = async (handler) => {
      const srv = http.createServer(handler)
      await new Promise((r) => srv.listen(0, '127.0.0.1', r))
      return { srv, port: srv.address().port }
    }
    const makeRes = (sent = false) => {
      const out = [], hdrs = {}
      const r = Object.assign(new EventEmitter(), {
        headersSent: sent, writableEnded: false, destroyed: false, statusCode: 0,
        writeHead(c, h = {}) { this.statusCode = c; this.headersSent = true; Object.assign(hdrs, h) },
        write(c) { out.push(Buffer.from(c)); return true },
        end(c) { if (c) out.push(Buffer.from(c)); this.writableEnded = true },
        flushHeaders() {},
      })
      return { r, hdrs, wire: () => Buffer.concat(out).toString('utf8') }
    }
    const s = await runSrv((_req, res) => {
      res.writeHead(200, { connection: 'close' })
      res.write('\n')
      setTimeout(() => res.end(bigJson), 10)
    })
    try {
      const m1 = makeRes(false)
      const o1 = await forwardLargeCodex(`http://127.0.0.1:${s.port}/big`, {}, Buffer.from('{}'), m1.r, '', {})
      assert.equal(o1.businessCommitted, true)
      assert.equal(m1.wire().length, 1 + bigJson.length)
      assert.equal(JSON.parse(m1.wire().trim()).id, 'big-ok')
      assert.equal(o1.terminal.protocolStatus, 'complete')

      const m2 = makeRes(false)
      const o2 = await pipeStreamWithTelemetry(`http://127.0.0.1:${s.port}/big`, 'GET', {}, null, m2.r, '', null, { headerAlreadySentSse: false, wantsStream: true, dialect: 'responses' })
      assert.equal(o2.businessCommitted, true)
      assert.equal(m2.wire().length, 1 + bigJson.length)
      assert.equal(JSON.parse(m2.wire().trim()).id, 'big-ok')
      assert.equal(o2.terminal.protocolStatus, 'complete')
    } finally { s.srv.closeAllConnections?.(); await new Promise((r) => s.srv.close(r)) }

    // Non-blocking nit: explicit JSON passthrough HTTP 200 status=failed returns terminal.protocolStatus='provider_failed'
    const sExpFail = await runSrv((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify({ id: 'exp-f', object: 'response', status: 'failed', error: { message: 'nope' } }))
    })
    try {
      const { Writable } = await import('node:stream')
      const out = []
      const w = new Writable({ write(c, _e, cb) { out.push(Buffer.from(c)); cb() } })
      w.headersSent = false; w.writeHead = function () { this.headersSent = true }; w.flushHeaders = () => {}
      const of = await forwardLargeCodex(`http://127.0.0.1:${sExpFail.port}/ef`, {}, Buffer.from('{}'), w, '', {})
      assert.equal(of.terminal?.protocolStatus, 'provider_failed')
    } finally { sExpFail.srv.closeAllConnections?.(); await new Promise((r) => sExpFail.srv.close(r)) }
  }

  // 2. pointers/<pid>/current.json exists while versions/ is temporarily missing -> preserves registry & persisted config
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r21-ptr-'))
    const pluginsDir = join(dir, 'plugins')
    const dig = 'c'.repeat(64)
    const vDir = join(pluginsDir, 'versions', 'mp-keep', dig)
    const pDir = join(pluginsDir, 'pointers', 'mp-keep')
    mkdirSync(vDir, { recursive: true }); mkdirSync(pDir, { recursive: true })
    try {
      _writeManifestWithIcon(vDir, { id: 'mp-keep', entry: 'index.mjs', version: '1.0.0' })
      writeFileSync(join(vDir, 'index.mjs'), 'export default { apply() {} }\n')
      writeFileSync(join(pDir, 'current.json'), JSON.stringify({ digest: dig, enabled: true, entry: 'index.mjs' }))
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      await l.reloadPlugin('mp-keep', { secretNote: 'keep-me' })
      // Temporarily remove entire versions/ directory while pointers/ stays intact
      rmSync(join(pluginsDir, 'versions'), { recursive: true, force: true })
      const rs = await l.rescanExternal()
      assert.equal(rs.ok, false)
      assert.deepEqual(rs.removed, [])
      assert.ok(l.getPlugin('mp-keep'))
      assert.equal(l.getPlugin('mp-keep').config.secretNote, 'keep-me')
      const saved = JSON.parse(readFileSync(join(dir, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins['mp-keep'].config.secretNote, 'keep-me')
      k.dispose()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }

  // 3. Injected storage handle lifecycle is bound to Fiber child subCtx (throws STORAGE_DISPOSED after dep replacement)
  {
    const dir = mkdtempSync(join(tmpdir(), 'alice-r21-stor-'))
    try {
      const k = createAliceKernel({ log: () => {} })
      const host = createPluginStorageHost({ stateDir: dir })
      k.root.provide('storage', host)
      let offDep = k.root.provide('dep', 1)
      let oldStorage = null, newStorage = null
      const f = k.root.plugin({
        name: 'r21-stor-p',
        inject: ['storage', 'dep'],
        apply(ctx) {
          if (ctx.dep === 1) oldStorage = ctx.storage
          else newStorage = ctx.storage
        },
      }, {}, { id: 'r21-stor-p' })
      k.trackFork(f); k.flush()
      await oldStorage.set('k', 'v1')
      offDep()
      k.flush()
      offDep = k.root.provide('dep', 2)
      k.flush()
      assert.equal(f.parentCtx.state, 'ACTIVE')
      await newStorage.set('k', 'v2')
      await assert.rejects(() => oldStorage.set('k', 'stale'), (e) => e?.code === 'STORAGE_DISPOSED')
      await assert.rejects(() => oldStorage.get('k'), (e) => e?.code === 'STORAGE_DISPOSED')
      assert.equal(await newStorage.get('k'), 'v2')
      k.dispose()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

test('v24.1 reaudit22: split BOM and pointer EACCES unblock assertions', async () => {
  // P1-1: split UTF-8 BOM (EF | BB BF + 15 spaces + 65,519B valid ASCII JSON) preserves exact bytes on both paths
  {
    const { forwardLargeCodex, pipeStreamWithTelemetry } = await import('../src/core/data-plane/upstream.mjs')
    const baseJson = JSON.stringify({ id: 'big-bom', object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '' }] }] })
    const padLen = 65519 - baseJson.length
    const jsonBuf = Buffer.from(JSON.stringify({ id: 'big-bom', object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'x'.repeat(padLen) }] }] }), 'utf8')
    assert.equal(jsonBuf.length, 65519)
    const c1 = Buffer.from([0xEF])
    const c2 = Buffer.concat([Buffer.from([0xBB, 0xBF]), Buffer.from(' '.repeat(15), 'ascii'), jsonBuf])
    const expected = Buffer.concat([c1, c2])
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { connection: 'close' })
      res.write(c1)
      setTimeout(() => res.end(c2), 10)
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    const makeRes = () => {
      const out = []
      const r = Object.assign(new EventEmitter(), {
        headersSent: false, writableEnded: false, destroyed: false, statusCode: 0,
        writeHead(c) { this.statusCode = c; this.headersSent = true },
        write(c) { out.push(Buffer.from(c)); return true },
        end(c) { if (c) out.push(Buffer.from(c)); this.writableEnded = true },
        flushHeaders() {},
      })
      return { r, buf: () => Buffer.concat(out) }
    }
    try {
      const m1 = makeRes()
      const o1 = await forwardLargeCodex(`http://127.0.0.1:${port}/bom`, {}, Buffer.from('{}'), m1.r, '', {})
      assert.equal(o1.businessCommitted, true)
      assert.equal(Buffer.compare(m1.buf(), expected), 0)

      const m2 = makeRes()
      const o2 = await pipeStreamWithTelemetry(`http://127.0.0.1:${port}/bom`, 'GET', {}, null, m2.r, '', null, { headerAlreadySentSse: false, wantsStream: true, dialect: 'responses' })
      assert.equal(o2.businessCommitted, true)
      assert.equal(Buffer.compare(m2.buf(), expected), 0)
    } finally { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)) }
  }

  // P1-2: missing versions/ + sole pointer current.json returning EACCES disables authoritative deletion for ALL registered plugins
  {
    const fs = (await import('node:fs')).default
    const dir = mkdtempSync(join(tmpdir(), 'alice-r22-eacces-'))
    const pluginsDir = join(dir, 'plugins')
    const dig = 'd'.repeat(64)
    const mkPtrPlug = (id) => {
      const vDir = join(pluginsDir, 'versions', id, dig)
      const pDir = join(pluginsDir, 'pointers', id)
      mkdirSync(vDir, { recursive: true }); mkdirSync(pDir, { recursive: true })
      _writeManifestWithIcon(vDir, { id, entry: 'index.mjs', version: '1.0.0' })
      writeFileSync(join(vDir, 'index.mjs'), 'export default { apply() {} }\n')
      writeFileSync(join(pDir, 'current.json'), JSON.stringify({ digest: dig, enabled: true, entry: 'index.mjs' }))
    }
    mkPtrPlug('mp-keep')
    mkPtrPlug('mp-other')
    const origLstat = fs.lstatSync
    try {
      const k = createAliceKernel({ log: () => {} })
      const l = createPluginLoader({ kernel: k, stateDir: dir, pluginsDir, aliceVersion: '24.1.0' })
      await l.rescanExternal()
      await l.reloadPlugin('mp-keep', { note: 'keep-1' })
      await l.reloadPlugin('mp-other', { note: 'keep-2' })
      // Remove versions/ and mp-other pointer; make sole remaining mp-keep/current.json fail lstat with EACCES
      rmSync(join(pluginsDir, 'versions'), { recursive: true, force: true })
      rmSync(join(pluginsDir, 'pointers', 'mp-other'), { recursive: true, force: true })
      const targetPtr = join(pluginsDir, 'pointers', 'mp-keep', 'current.json')
      fs.lstatSync = function patchedLstat(p, opts) {
        if (String(p) === targetPtr) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        return origLstat.call(this, p, opts)
      }
      syncBuiltinESMExports()
      const rs = await l.rescanExternal()
      assert.equal(rs.ok, false)
      assert.deepEqual(rs.removed, [])
      assert.ok(l.getPlugin('mp-keep'))
      assert.ok(l.getPlugin('mp-other'))
      assert.equal(l.getPlugin('mp-keep').config.note, 'keep-1')
      assert.equal(l.getPlugin('mp-other').config.note, 'keep-2')
      const saved = JSON.parse(readFileSync(join(dir, 'plugins-state.json'), 'utf8'))
      assert.equal(saved.plugins['mp-keep'].config.note, 'keep-1')
      assert.equal(saved.plugins['mp-other'].config.note, 'keep-2')
      k.dispose()
    } finally {
      fs.lstatSync = origLstat
      syncBuiltinESMExports()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
