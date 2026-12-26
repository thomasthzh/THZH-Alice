/**
 * THZH-Alice Watching v2.0 — Optional Tier-1 Zero-Host-Mutation DSH Live Bridge Plugin Generator
 *
 * Strictly enforces P0-06 & board #19:
 *  - ZERO modification to DSH `node_modules/@deepseek-ai/*`.
 *  - Generates `~/.dsh/plugins/alice-watching-dsh/` (`package.json`, `cordis.patch.yml`, `index.mjs`)
 *    that bridges live `sessionController`, `session/event`, and `approval/request` inside DSH Desktop
 *    to the local Go Host v2.0 loopback bridge endpoint (distinguishing send / steer / queue / interrupt / approve).
 *  - Rejects symlinks (`lstatSync` + `realpathSync` containment) and uses atomic temp-file writes.
 *  - NEVER mutates live `~/.dsh` automatically; requires explicit `apply: true` + `confirm: true`.
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

export const ALICE_WATCHING_DSH_ID = 'alice-watching-dsh'
export const ALICE_WATCHING_DSH_VERSION = '2.0.0'

const BLOCK_START = '# >>> ALICE-WATCHING-DSH START >>>'
const BLOCK_END = '# <<< ALICE-WATCHING-DSH END <<<'

function isInsideDir(baseReal, targetReal) {
  const rel = relative(baseReal, targetReal)
  return Boolean(rel) && !rel.startsWith('..') && resolve(rel) !== targetReal
}

function assertNotSymlink(targetPath) {
  if (!existsSync(targetPath)) return
  const st = lstatSync(targetPath)
  if (st.isSymbolicLink()) {
    throw new Error(`symlink_forbidden: ${targetPath}`)
  }
}

function atomicWriteText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  assertNotSymlink(filePath)
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

export function resolveDshHome(customDshHome = '') {
  if (customDshHome) return customDshHome
  return (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
}

export function generateWatchingDshPackageJson() {
  return JSON.stringify({
    name: ALICE_WATCHING_DSH_ID,
    version: ALICE_WATCHING_DSH_VERSION,
    description: 'AliceIsWatching v2.0 Zero-Host-Mutation DSH Live Bridge Cordis Plugin',
    type: 'module',
    main: './index.mjs',
    exports: {
      '.': { default: './index.mjs' },
      './package.json': './package.json',
    },
    dsh: {
      bundle: {
        patch: './cordis.patch.yml',
      },
    },
    peerDependencies: {
      '@deepseek-ai/cordis': '^4.0.1',
    },
    engines: { node: '>=20' },
  }, null, 2) + '\n'
}

export function generateWatchingDshCordisPatch(hostPort = 47821) {
  const p = Number(hostPort) || 47821
  return `# AliceIsWatching v${ALICE_WATCHING_DSH_VERSION} — Zero-Host-Mutation DSH Live Bridge
- insert:
    - id: ${ALICE_WATCHING_DSH_ID}
      name: '${ALICE_WATCHING_DSH_ID}'
      inject:
        optional: [sessionController, logger]
      config:
        enabled: true
        hostPort: ${p}
        bridgeHost: '127.0.0.1'
`
}

export function generateWatchingDshSource(hostPort = 47821) {
  const p = Number(hostPort) || 47821
  return `/**
 * ${ALICE_WATCHING_DSH_ID} v${ALICE_WATCHING_DSH_VERSION} — Zero-Host-Mutation Live Bridge for AliceIsWatching v2.0
 *
 * Bridges live DSH session events & approvals to loopback Go Host v2.0 (127.0.0.1:${p}).
 * Explicitly distinguishes send / steer / queue / interrupt / approve semantics.
 */
export const name = '${ALICE_WATCHING_DSH_ID}'
export const inject = { optional: ['sessionController', 'logger'] }

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  const hostPort = Number(config.hostPort || ${p}) || ${p}
  const bridgeUrl = \`http://127.0.0.1:\${hostPort}/v2/internal/dsh-bridge\`
  const disposers = []
  let active = true

  const postEvent = (eventType, payload) => {
    if (!active) return
    try {
      fetch(bridgeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventType, payload, tsMs: Date.now() }),
        signal: AbortSignal.timeout(1500),
      }).catch(() => {})
    } catch {}
  }

  const safeOff = (fn) => { if (typeof fn === 'function') disposers.push(fn) }

  try {
    safeOff(ctx.on('session/event', (session, event) => {
      const sid = String(session?.id || session?.sessionId || '')
      if (!sid) return
      postEvent('session_event', {
        sessionId: sid,
        type: String(event?.type || ''),
        turnId: String(event?.turnId || ''),
        sourceEventId: String(event?.id || ''),
      })
    }, { global: true }))
  } catch {}

  try {
    safeOff(ctx.on('approval/request', (request, next) => {
      const sid = String(request?.agent?.session?.id || '')
      postEvent('approval_request', {
        sessionId: sid,
        approvalId: String(request?.id || ''),
        title: String(request?.title || request?.toolName || 'DSH Approval').slice(0, 200),
      })
      return typeof next === 'function' ? next() : undefined
    }, { global: true }))
  } catch {}

  ctx.on?.('dispose', () => {
    active = false
    for (let i = disposers.length - 1; i >= 0; i--) {
      try { disposers[i]() } catch {}
    }
    disposers.length = 0
  })
}
`
}

export function stripWatchingDshPatchBlock(text = '') {
  const s = String(text || '')
  const i1 = s.indexOf(BLOCK_START)
  const i2 = s.indexOf(BLOCK_END)
  if (i1 < 0 || i2 <= i1) return s
  const before = s.slice(0, i1).replace(/\s+$/, '')
  const after = s.slice(i2 + BLOCK_END.length).replace(/^\s+/, '')
  const merged = [before, after].filter(Boolean).join('\n\n')
  return merged ? merged + '\n' : ''
}

function buildWatchingPatchBlock(hostPort = 47821) {
  const p = Number(hostPort) || 47821
  return [
    BLOCK_START,
    `# AliceIsWatching v${ALICE_WATCHING_DSH_VERSION}: Optional Tier-1 Zero-Host-Mutation Live Bridge`,
    '- insert:',
    `    - id: ${ALICE_WATCHING_DSH_ID}`,
    `      name: '${ALICE_WATCHING_DSH_ID}'`,
    '      config:',
    '        enabled: true',
    `        hostPort: ${p}`,
    '        bridgeHost: "127.0.0.1"',
    BLOCK_END,
  ].join('\n')
}

export function inspectWatchingDshBridge({ dshHome = '', hostPort = 47821 } = {}) {
  const home = resolveDshHome(dshHome)
  const installed = existsSync(home)
  const profileDir = join(home, 'profiles', 'desktop')
  const patchYmlPath = join(profileDir, 'cordis.patch.yml')
  const pkgJsonPath = join(profileDir, 'package.json')
  const pluginDir = join(home, 'plugins', ALICE_WATCHING_DSH_ID)

  let symlinkDetected = false
  try {
    if (installed && lstatSync(home).isSymbolicLink()) symlinkDetected = true
    if (existsSync(pluginDir) && lstatSync(pluginDir).isSymbolicLink()) symlinkDetected = true
    if (existsSync(patchYmlPath) && lstatSync(patchYmlPath).isSymbolicLink()) symlinkDetected = true
  } catch {
    symlinkDetected = true
  }

  const pluginInstalled = !symlinkDetected
    && existsSync(join(pluginDir, 'index.mjs'))
    && existsSync(join(pluginDir, 'package.json'))

  let patchText = ''
  if (!symlinkDetected && existsSync(patchYmlPath)) {
    try { patchText = readFileSync(patchYmlPath, 'utf8') } catch {}
  }
  const hasBlock = patchText.includes(BLOCK_START) && patchText.includes(BLOCK_END)

  let tier = 'history-only'
  if (!installed) tier = 'not_installed'
  else if (symlinkDetected) tier = 'symlink_blocked'
  else if (pluginInstalled && hasBlock) tier = 'tier1-bridge-wired'
  else tier = 'tier2-zstd-readonly'

  return {
    ok: !symlinkDetected,
    installed,
    symlinkDetected,
    tier,
    pluginInstalled,
    hasBlock,
    hostPort: Number(hostPort) || 47821,
    version: ALICE_WATCHING_DSH_VERSION,
    pluginId: ALICE_WATCHING_DSH_ID,
  }
}

export function installWatchingDshBridge({ dshHome = '', hostPort = 47821, apply = false, confirm = false } = {}) {
  const home = resolveDshHome(dshHome)
  const info = inspectWatchingDshBridge({ dshHome: home, hostPort })
  if (!info.installed) {
    return { ok: false, error: 'dsh_not_installed', tier: 'not_installed' }
  }
  if (info.symlinkDetected) {
    return { ok: false, error: 'symlink_forbidden', tier: 'symlink_blocked' }
  }

  const pkgJson = generateWatchingDshPackageJson()
  const cordisPatch = generateWatchingDshCordisPatch(hostPort)
  const indexSrc = generateWatchingDshSource(hostPort)
  const patchBlock = buildWatchingPatchBlock(hostPort)

  if (!apply || !confirm) {
    return {
      ok: true,
      dryRun: true,
      requiresConfirm: true,
      version: ALICE_WATCHING_DSH_VERSION,
      bytes: Buffer.byteLength(indexSrc, 'utf8'),
      tier: info.tier,
    }
  }

  const realHome = realpathSync(home)
  const pluginDir = join(home, 'plugins', ALICE_WATCHING_DSH_ID)
  const profileDir = join(home, 'profiles', 'desktop')
  const patchYmlPath = join(profileDir, 'cordis.patch.yml')
  const pkgJsonPath = join(profileDir, 'package.json')
  const backupPath = `${patchYmlPath}.alice-watching-v2.bak`

  mkdirSync(pluginDir, { recursive: true })
  const realPluginDir = realpathSync(pluginDir)
  if (!isInsideDir(realHome, realPluginDir)) {
    return { ok: false, error: 'path_escape_blocked' }
  }

  atomicWriteText(join(pluginDir, 'package.json'), pkgJson)
  atomicWriteText(join(pluginDir, 'cordis.patch.yml'), cordisPatch)
  atomicWriteText(join(pluginDir, 'index.mjs'), indexSrc)

  mkdirSync(profileDir, { recursive: true })
  const beforeYml = existsSync(patchYmlPath) ? readFileSync(patchYmlPath, 'utf8') : ''
  if (beforeYml && !existsSync(backupPath)) {
    try { copyFileSync(patchYmlPath, backupPath) } catch {}
  }
  const cleaned = stripWatchingDshPatchBlock(beforeYml).trimEnd()
  const nextYml = cleaned ? `${cleaned}\n\n${patchBlock}\n` : `${patchBlock}\n`
  atomicWriteText(patchYmlPath, nextYml)

  if (existsSync(pkgJsonPath)) {
    try {
      assertNotSymlink(pkgJsonPath)
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
      pkg.dependencies = pkg.dependencies || {}
      pkg.dependencies[ALICE_WATCHING_DSH_ID] = `file:../../plugins/${ALICE_WATCHING_DSH_ID}`
      atomicWriteText(pkgJsonPath, JSON.stringify(pkg, null, 2) + '\n')
    } catch {}
  }

  return {
    ok: true,
    dryRun: false,
    version: ALICE_WATCHING_DSH_VERSION,
    inspection: inspectWatchingDshBridge({ dshHome: home, hostPort }),
  }
}

export function uninstallWatchingDshBridge({ dshHome = '', hostPort = 47821, apply = false, confirm = false } = {}) {
  const home = resolveDshHome(dshHome)
  const info = inspectWatchingDshBridge({ dshHome: home, hostPort })
  if (info.symlinkDetected) {
    return { ok: false, error: 'symlink_forbidden' }
  }
  if (!apply || !confirm) {
    return { ok: true, dryRun: true, requiresConfirm: true, tier: info.tier }
  }

  const profileDir = join(home, 'profiles', 'desktop')
  const patchYmlPath = join(profileDir, 'cordis.patch.yml')
  const pkgJsonPath = join(profileDir, 'package.json')
  const pluginDir = join(home, 'plugins', ALICE_WATCHING_DSH_ID)

  if (existsSync(patchYmlPath)) {
    assertNotSymlink(patchYmlPath)
    const before = readFileSync(patchYmlPath, 'utf8')
    const after = stripWatchingDshPatchBlock(before)
    if (after !== before) atomicWriteText(patchYmlPath, after)
  }
  if (existsSync(pkgJsonPath)) {
    try {
      assertNotSymlink(pkgJsonPath)
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
      if (pkg.dependencies && Object.hasOwn(pkg.dependencies, ALICE_WATCHING_DSH_ID)) {
        delete pkg.dependencies[ALICE_WATCHING_DSH_ID]
        atomicWriteText(pkgJsonPath, JSON.stringify(pkg, null, 2) + '\n')
      }
    } catch {}
  }
  if (existsSync(pluginDir)) {
    assertNotSymlink(pluginDir)
    rmSync(pluginDir, { recursive: true, force: true })
  }

  return {
    ok: true,
    dryRun: false,
    inspection: inspectWatchingDshBridge({ dshHome: home, hostPort }),
  }
}
