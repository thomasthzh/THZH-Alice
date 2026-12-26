/**
 * THZH-Alice Watching v2.0 — Shared Cross-Platform Codex CLI Resolver
 *
 * Resolution order (P0-06 locked):
 *   1. explicitBin argument
 *   2. CODEX_PATH / CODEX_BIN environment variable
 *   3. System PATH (codex.exe preferred over codex.cmd on Windows)
 *   4. Windows HKCU AppModel registry (OpenAI.Codex_* -> PackageRootFolder\app\resources\codex.exe)
 *      NEVER reads C:\Program Files\WindowsApps directly (Access Denied when non-elevated).
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

const HKCU_APPMODEL_KEY = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages'
const CODEX_PKG_RE = /\\(OpenAI\.Codex_([0-9]+(?:\.[0-9]+)*)_[^\\]+)\s*$/i
const PKG_ROOT_RE = /^\s*PackageRootFolder\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i

export function comparePackageVersions(a = '', b = '') {
  const pa = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pb = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0
    const vb = pb[i] || 0
    if (va !== vb) return va - vb
  }
  return 0
}

/**
 * Pure parser for `reg.exe query <HKCU_APPMODEL_KEY> /s /v PackageRootFolder` output.
 * Extracts all OpenAI.Codex_* entries sorted by highest version descending.
 */
export function parseWindowsAppsRegistryOutput(stdout = '') {
  const lines = String(stdout || '').split(/\r?\n/)
  const found = []
  let currentPkg = null

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      currentPkg = null
      continue
    }
    if (/^HKEY_CURRENT_USER\\/i.test(trimmed)) {
      const m = CODEX_PKG_RE.exec(trimmed)
      currentPkg = m ? { packageFullName: m[1], version: m[2] } : null
      continue
    }
    if (currentPkg) {
      const rm = PKG_ROOT_RE.exec(line)
      if (rm) {
        const rootFolder = rm[1].trim()
        if (rootFolder) {
          found.push({
            packageFullName: currentPkg.packageFullName,
            version: currentPkg.version,
            packageRootFolder: rootFolder,
            codexExe: join(rootFolder, 'app', 'resources', 'codex.exe'),
          })
        }
        currentPkg = null
      }
    }
  }

  found.sort((a, b) => comparePackageVersions(b.version, a.version) || b.packageFullName.localeCompare(a.packageFullName))
  return found
}

export function queryWindowsAppsCodexCandidates({ execFileSyncFn = execFileSync } = {}) {
  try {
    const out = execFileSyncFn(
      'reg.exe',
      ['query', HKCU_APPMODEL_KEY, '/s', '/v', 'PackageRootFolder'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000, maxBuffer: 8 * 1024 * 1024 },
    )
    return parseWindowsAppsRegistryOutput(out)
  } catch {
    return []
  }
}

/**
 * Resolve codex CLI command safely across Windows (including WindowsApps Store package) & Unix.
 * Returns { cmd, argsPrefix, source, version? }.
 */
export function resolveCodexCommand(explicitBinOrOpts = '') {
  const opts = typeof explicitBinOrOpts === 'string'
    ? { explicitBin: explicitBinOrOpts }
    : (explicitBinOrOpts || {})

  const explicitBin = String(opts.explicitBin || '').trim()
  const env = opts.env || process.env
  const platform = opts.platform || process.platform
  const pathExists = typeof opts.pathExists === 'function' ? opts.pathExists : existsSync
  const execFileSyncFn = typeof opts.execFileSyncFn === 'function' ? opts.execFileSyncFn : execFileSync
  const pathSep = opts.pathDelimiter || (platform === 'win32' ? ';' : delimiter)

  if (explicitBin) {
    return { cmd: explicitBin, argsPrefix: [], source: 'explicit' }
  }

  const envBin = String(env.CODEX_PATH || env.CODEX_BIN || '').trim()
  if (envBin) {
    return { cmd: envBin, argsPrefix: [], source: 'env' }
  }

  const pathDirs = String(env.PATH || env.Path || '').split(pathSep).filter(Boolean)
  if (platform !== 'win32') {
    for (const dir of pathDirs) {
      const bin = join(dir, 'codex')
      if (pathExists(bin)) return { cmd: bin, argsPrefix: [], source: 'path' }
    }
    return { cmd: 'codex', argsPrefix: [], source: 'fallback' }
  }

  // Windows PATH: prefer .exe over .cmd to prevent shell flicker and quoting bugs
  for (const dir of pathDirs) {
    const exe = join(dir, 'codex.exe')
    if (pathExists(exe)) return { cmd: exe, argsPrefix: [], source: 'path-exe' }
  }
  for (const dir of pathDirs) {
    const cmdFile = join(dir, 'codex.cmd')
    if (pathExists(cmdFile)) {
      return {
        cmd: env.ComSpec || 'cmd.exe',
        argsPrefix: ['/d', '/s', '/c', cmdFile],
        source: 'path-cmd',
      }
    }
  }

  // WindowsApps non-elevated discovery via HKCU AppModel registry
  const candidates = queryWindowsAppsCodexCandidates({ execFileSyncFn })
  for (const c of candidates) {
    if (pathExists(c.codexExe)) {
      return {
        cmd: c.codexExe,
        argsPrefix: [],
        source: 'windowsapps-hkcu',
        version: c.version,
        packageFullName: c.packageFullName,
      }
    }
  }

  return { cmd: 'codex', argsPrefix: [], source: 'fallback' }
}

export function inspectCodexResolution(opts = {}) {
  const resolved = resolveCodexCommand(opts)
  const pathExists = typeof opts.pathExists === 'function' ? opts.pathExists : existsSync
  const found = resolved.source !== 'fallback' && (resolved.source === 'path-cmd' ? true : pathExists(resolved.cmd))
  return {
    found,
    source: resolved.source,
    version: resolved.version || '',
    // Never leak arbitrary user paths into public logs; expose basename/kind only when needed
    binaryKind: resolved.source === 'windowsapps-hkcu'
      ? 'windowsapps'
      : resolved.source === 'env'
        ? 'env'
        : resolved.source.startsWith('path')
          ? 'path'
          : resolved.source,
  }
}
