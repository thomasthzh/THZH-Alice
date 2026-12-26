/**
 * THZH-Alice Watching v2.0 — Safe Antigravity `.agents/hooks.json` Inspector & Atomic Merger
 *
 * Strictly enforces P0-02 & P0-06:
 *  - Preserves all existing user hook entries untouched.
 *  - Rejects symlink/junction escapes via `lstatSync` + `realpathSync` containment.
 *  - Uses atomic temp-file rename writes; requires explicit `apply: true` + `confirm: true`.
 *  - Cleanly uninstalls only `alice-watching` managed entries.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export const AG_HOOK_OWNER = 'alice-watching-v2'

function isInsideDir(baseReal, targetReal) {
  const rel = relative(baseReal, targetReal)
  return Boolean(rel) && !rel.startsWith('..') && resolve(rel) !== targetReal
}

function assertNotSymlink(p) {
  if (!existsSync(p)) return
  if (lstatSync(p).isSymbolicLink()) {
    throw new Error(`symlink_forbidden: ${p}`)
  }
}

function atomicWriteJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true })
  assertNotSymlink(filePath)
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
}

export function buildWatchingAgHookEntry({ hostPort = 47821, hostBinary = 'AliceIsWatchingHost' } = {}) {
  const p = Number(hostPort) || 47821
  return {
    id: AG_HOOK_OWNER,
    owner: AG_HOOK_OWNER,
    event: 'PreInvocation',
    command: hostBinary,
    args: ['--ag-hook', '--port', String(p)],
    timeoutMs: 3000,
    failOpen: true,
  }
}

export function inspectAgHooks(workspaceDir = '') {
  const ws = String(workspaceDir || '').trim()
  if (!ws || !existsSync(ws)) {
    return { ok: false, exists: false, hookInstalled: false, hookBadge: 'none', error: 'workspace_not_found' }
  }
  try {
    if (lstatSync(ws).isSymbolicLink()) {
      return { ok: false, exists: false, hookInstalled: false, hookBadge: 'error', error: 'symlink_forbidden' }
    }
    const realWs = realpathSync(ws)
    const agentsDir = join(ws, '.agents')
    const hooksPath = join(agentsDir, 'hooks.json')
    if (existsSync(agentsDir)) {
      assertNotSymlink(agentsDir)
      if (!isInsideDir(realWs, realpathSync(agentsDir))) {
        return { ok: false, exists: false, hookInstalled: false, hookBadge: 'error', error: 'path_escape' }
      }
    }
    if (!existsSync(hooksPath)) {
      return { ok: true, exists: false, hookInstalled: false, hookBadge: 'none', totalHooks: 0 }
    }
    assertNotSymlink(hooksPath)
    if (!isInsideDir(realWs, realpathSync(hooksPath))) {
      return { ok: false, exists: true, hookInstalled: false, hookBadge: 'error', error: 'path_escape' }
    }
    const raw = JSON.parse(readFileSync(hooksPath, 'utf8'))
    const hooks = Array.isArray(raw?.hooks) ? raw.hooks : []
    const managed = hooks.filter((h) => h && (h.owner === AG_HOOK_OWNER || h.id === AG_HOOK_OWNER))
    return {
      ok: true,
      exists: true,
      hookInstalled: managed.length > 0,
      hookBadge: managed.length > 0 ? 'installed' : 'none',
      totalHooks: hooks.length,
      managedCount: managed.length,
    }
  } catch (err) {
    return {
      ok: false,
      exists: false,
      hookInstalled: false,
      hookBadge: 'error',
      error: err?.message?.startsWith('symlink_forbidden') ? 'symlink_forbidden' : 'invalid_hooks_json',
    }
  }
}

export function installAgHooks(workspaceDir = '', { hostPort = 47821, hostBinary = 'AliceIsWatchingHost', apply = false, confirm = false } = {}) {
  const info = inspectAgHooks(workspaceDir)
  if (!info.ok) return { ok: false, error: info.error || 'inspect_failed' }

  const entry = buildWatchingAgHookEntry({ hostPort, hostBinary })
  if (!apply || !confirm) {
    return {
      ok: true,
      dryRun: true,
      requiresConfirm: true,
      plannedEntry: entry,
      inspection: info,
    }
  }

  const realWs = realpathSync(workspaceDir)
  const agentsDir = join(workspaceDir, '.agents')
  const hooksPath = join(agentsDir, 'hooks.json')
  mkdirSync(agentsDir, { recursive: true })
  assertNotSymlink(agentsDir)
  if (!isInsideDir(realWs, realpathSync(agentsDir))) {
    return { ok: false, error: 'path_escape' }
  }

  let doc = { version: 1, hooks: [] }
  if (existsSync(hooksPath)) {
    assertNotSymlink(hooksPath)
    doc = JSON.parse(readFileSync(hooksPath, 'utf8'))
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return { ok: false, error: 'invalid_hooks_json' }
    }
    if (!Array.isArray(doc.hooks)) doc.hooks = []
  }

  const preserved = doc.hooks.filter((h) => !(h && (h.owner === AG_HOOK_OWNER || h.id === AG_HOOK_OWNER)))
  doc.hooks = [...preserved, entry]
  atomicWriteJson(hooksPath, doc)

  return {
    ok: true,
    dryRun: false,
    inspection: inspectAgHooks(workspaceDir),
  }
}

export function uninstallAgHooks(workspaceDir = '', { apply = false, confirm = false } = {}) {
  const info = inspectAgHooks(workspaceDir)
  if (!info.ok) return { ok: false, error: info.error || 'inspect_failed' }
  if (!apply || !confirm) {
    return { ok: true, dryRun: true, requiresConfirm: true, inspection: info }
  }

  const hooksPath = join(workspaceDir, '.agents', 'hooks.json')
  if (!existsSync(hooksPath)) {
    return { ok: true, dryRun: false, inspection: inspectAgHooks(workspaceDir) }
  }
  assertNotSymlink(hooksPath)
  const doc = JSON.parse(readFileSync(hooksPath, 'utf8'))
  if (doc && typeof doc === 'object' && Array.isArray(doc.hooks)) {
    doc.hooks = doc.hooks.filter((h) => !(h && (h.owner === AG_HOOK_OWNER || h.id === AG_HOOK_OWNER)))
    atomicWriteJson(hooksPath, doc)
  }

  return {
    ok: true,
    dryRun: false,
    inspection: inspectAgHooks(workspaceDir),
  }
}
