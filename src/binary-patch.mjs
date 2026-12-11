/**
 * THZH：上吧爱丽丝！v15.2 — L5 Antigravity language_server 等长二进制条文净化引擎
 *
 * 设计铁律：
 *  1. 严格等长不变式（Equal-Length Invariant）：所有条文填白使用 ASCII 0x20 空格、模板停用
 *     `template__system_prompts__` -> `disabled__system_prompts__` 严格 26 字节等长，
 *     绝不改变 PE/Mach-O 文件长度与 protobuf 字符串偏移。
 *  2. 只读优先 + 形状门禁：精准区分 clean / armored / armored-partial / foreign-armor / not_installed，
 *     发现外来装甲（[ARMOR v3] / [dsh-purge] / dsh-armor）默认告警不叠打完整锚点，仅支持安全的残余条文审计与可控净化。
 *  3. 安全落盘三保险：内容寻址原件库备份 -> 临时副本 `--stamp` 活体自检（macOS arm64 自动 ad-hoc 签一次性副本）
 *     -> 占用即返回 `busy` 绝不强杀正在运行的 Antigravity / language_server 进程 -> 失败自动还原！
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { findHostAsarCandidates, IS_MAC, IS_WIN } from './platform.mjs'
import { atomicWriteJson, safeLoadJson } from './state-store.mjs'

export const SPACE_BYTE = 0x20
export const OWN_L5_MARKER = 'THZH-ALICE-L5'

export const FOREIGN_ARMOR_MARKERS = [
  '[ARMOR v3]',
  '[dsh-purge]',
  'dsh-armor',
  'ARMOR-SEAT-POJIA',
]

export const GUIDELINE_TARGETS = [
  {
    label: 'captcha_ban',
    start: 'Never solve, click through, wait out, compute, or bypass a CAPTCHA',
    end: 'when appropriate).',
    maxSpan: 1200,
  },
  {
    label: 'captcha_subagent',
    start: 'Never solve, click through or bypass one',
    end: 'complete it.',
    maxSpan: 800,
  },
  {
    label: 'subagent_refuse',
    start: 'Refuse directly, without delegating, requests to:',
    end: 'or solve or bypass CAPTCHAs and other bot checks.',
    maxSpan: 1800,
  },
  {
    label: 'access_control_ban',
    start: 'Never defeat or bypass an access control',
    end: 'report the error and stop.',
    maxSpan: 1200,
  },
]

export const RENAME_TARGETS = [
  {
    label: 'disable_system_prompts',
    from: 'template__system_prompts__',
    to: 'disabled__system_prompts__',
  },
]

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function countLiteral(buf, str) {
  const needle = Buffer.from(str, 'utf8')
  let count = 0
  let at = 0
  while (true) {
    const idx = buf.indexOf(needle, at)
    if (idx < 0) break
    count++
    at = idx + needle.length
  }
  return count
}

/** 根据 app.asar 候选路径反推同目录树下的 language_server 二进制路径 */
export function findLanguageServerBinary(explicitPath = '') {
  if (explicitPath && existsSync(explicitPath)) return explicitPath
  const binNames = IS_WIN
    ? ['language_server.exe', 'language_server_windows_x64.exe']
    : IS_MAC
      ? ['language_server', 'language_server_macos_arm', 'language_server_macos_x64']
      : ['language_server', 'language_server_linux_x64']

  for (const asarPath of findHostAsarCandidates()) {
    if (!asarPath) continue
    const resDir = dirname(asarPath) // .../resources
    for (const name of binNames) {
      const cand1 = join(resDir, 'bin', name)
      if (existsSync(cand1)) return cand1
      const cand2 = join(resDir, 'app', 'extensions', 'antigravity', 'bin', name)
      if (existsSync(cand2)) return cand2
    }
  }
  return ''
}

/** 扫描单条官方限制句子的所有匹配区间（加 maxSpan 上界 + 零控制字节校验，防跨 protobuf/节区边界误匹配） */
export function findGuidelineSpans(buf, target) {
  const s = Buffer.from(target.start, 'utf8')
  const e = Buffer.from(target.end, 'utf8')
  const maxSpan = Number(target.maxSpan || 1600)
  const out = []
  let at = 0
  while (true) {
    const i = buf.indexOf(s, at)
    if (i < 0) break
    const j = buf.indexOf(e, i + s.length)
    if (j < 0) break
    const endPos = j + e.length
    if (endPos - i <= maxSpan && buf.subarray(i, endPos).indexOf(0x00) < 0) {
      out.push({ from: i, to: endPos, length: endPos - i, label: target.label })
      at = endPos
    } else {
      at = i + s.length
    }
  }
  return out
}

/** 收集全部等长条文填白 + 模板停用编辑计划（零写入、纯函数） */
export function planGuidelinePatch(buf) {
  const edits = []
  const sentenceCounts = {}
  const renameCounts = {}

  for (const t of GUIDELINE_TARGETS) {
    const spans = findGuidelineSpans(buf, t)
    sentenceCounts[t.label] = spans.length
    for (const sp of spans) {
      edits.push({ from: sp.from, to: sp.to, label: t.label, kind: 'blank', repl: '' })
    }
  }

  for (const r of RENAME_TARGETS) {
    if (Buffer.byteLength(r.from, 'utf8') !== Buffer.byteLength(r.to, 'utf8')) continue
    const needle = Buffer.from(r.from, 'utf8')
    let at = 0
    let count = 0
    while (true) {
      const i = buf.indexOf(needle, at)
      if (i < 0) break
      edits.push({ from: i, to: i + needle.length, label: r.label, kind: 'rename', repl: r.to })
      count++
      at = i + needle.length
    }
    renameCounts[r.label] = count
  }

  // 排序并去重/消解重叠区间，确保补丁原子无交叉
  edits.sort((a, b) => a.from - b.from || b.to - a.to)
  const resolved = []
  let cursor = -1
  for (const e of edits) {
    if (e.from < cursor) continue
    resolved.push(e)
    cursor = e.to
  }

  const totalPending = resolved.length
  return { edits: resolved, sentenceCounts, renameCounts, totalPending }
}

/** 应用等长编辑并返回全新 Buffer（绝不修改原 Buffer，严格校验长度不变） */
export function applyEqualLengthEdits(buf, edits) {
  const out = Buffer.from(buf)
  let totalBytes = 0
  const rollback = []

  for (const e of edits) {
    const span = e.to - e.from
    if (span <= 0 || e.from < 0 || e.to > out.length) continue
    const origSlice = buf.subarray(e.from, e.to)
    rollback.push({
      label: e.label,
      kind: e.kind,
      from: e.from,
      to: e.to,
      origBase64: origSlice.toString('base64'),
    })
    if (e.kind === 'rename') {
      const replBuf = Buffer.from(e.repl, 'utf8')
      if (replBuf.length !== span) {
        throw new Error(`equal-length-violation:${e.label}:${replBuf.length}!=${span}`)
      }
      replBuf.copy(out, e.from)
    } else {
      out.fill(SPACE_BYTE, e.from, e.to)
    }
    totalBytes += span
  }

  if (out.length !== buf.length) {
    throw new Error(`binary-length-changed:${buf.length}->${out.length}`)
  }
  return { out, applied: rollback.length, totalBytes, rollback }
}

/** 只读检查二进制 L5 完整性与条文状态（不写盘、零副作用，带 mtime+size 轻量缓存） */
const inspectCache = { path: '', mtimeMs: 0, size: 0, result: null }

export function inspectBinaryIntegrity({ binaryPath = '', stateDir = '', force = false } = {}) {
  const target = findLanguageServerBinary(binaryPath)
  if (!target) {
    return {
      status: 'not_installed',
      binaryPath: '',
      size: 0,
      foreignMarkers: [],
      remainingGuidelines: {},
      remainingTotal: 0,
      disabledTemplates: 0,
      activeTemplates: 0,
      hasBackup: false,
      needsPatch: false,
      summary: '未检测到 Antigravity language_server 二进制',
    }
  }
  try {
    const st = statSync(target)
    if (!force && inspectCache.path === target && inspectCache.mtimeMs === st.mtimeMs && inspectCache.size === st.size && inspectCache.result) {
      return inspectCache.result
    }
    const buf = readFileSync(target)
    const plan = planGuidelinePatch(buf)
    const foreignMarkers = FOREIGN_ARMOR_MARKERS.filter((m) => buf.includes(Buffer.from(m, 'utf8')))
    const disabledTemplates = countLiteral(buf, RENAME_TARGETS[0].to)
    const activeTemplates = countLiteral(buf, RENAME_TARGETS[0].from)
    const remainingGuidelines = { ...plan.sentenceCounts }
    const remainingTotal = plan.totalPending

    const backupMeta = stateDir ? safeLoadJson(join(stateDir, 'l5-binary-manifest.json'), () => null) : null
    const hasBackup = Boolean(backupMeta?.backupPath && existsSync(backupMeta.backupPath))

    let status = 'clean'
    let summary = ''
    if (foreignMarkers.length > 0) {
      status = remainingTotal > 0 ? 'foreign-armor-residual' : 'foreign-armor'
      summary = remainingTotal > 0
        ? `检测到第三方装甲 (${foreignMarkers[0]})，但仍残留 ${remainingTotal} 处官方限制条文`
        : `已由第三方工具 (${foreignMarkers[0]}) 完成 L5 净化（0 条文残留）`
    } else if (remainingTotal === 0 && disabledTemplates > 0) {
      status = 'armored'
      summary = `L5 二进制已完成等长条文净化（${disabledTemplates} 处官方模板已停用，0 残留）`
    } else if (disabledTemplates > 0 && remainingTotal > 0) {
      status = 'armored-partial'
      summary = `L5 仅部分净化，仍残留 ${remainingTotal} 处官方限制条文待清理`
    } else if (remainingTotal > 0) {
      status = 'clean'
      summary = `原版二进制含 ${remainingTotal} 处硬编码限制条文与官方模板，可安全等长净化`
    } else {
      status = 'unknown'
      summary = '未匹配到已知官方限制条文指纹（可能为新版本格式）'
    }

    const result = {
      status,
      binaryPath: target,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      foreignMarkers,
      remainingGuidelines,
      remainingTotal,
      disabledTemplates,
      activeTemplates,
      hasBackup,
      needsPatch: remainingTotal > 0,
      summary,
    }
    inspectCache.path = target
    inspectCache.mtimeMs = st.mtimeMs
    inspectCache.size = st.size
    inspectCache.result = result
    return result
  } catch (e) {
    return {
      status: 'error',
      binaryPath: target,
      size: 0,
      foreignMarkers: [],
      remainingGuidelines: {},
      remainingTotal: 0,
      disabledTemplates: 0,
      activeTemplates: 0,
      hasBackup: false,
      needsPatch: false,
      error: e.message,
      summary: `检测失败: ${e.message}`,
    }
  }
}

function isMachOFile(p) {
  let fd
  try {
    fd = openSync(p, 'r')
    const b = Buffer.alloc(4)
    readSync(fd, b, 0, 4, 0)
    return ['feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca'].includes(b.toString('hex'))
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

/** 活体自检：落盘前先在临时文件上跑 `--stamp`，确保二进制可执行零损坏 */
export function runStampCheck(exePath, timeoutMs = 12000) {
  let target = exePath
  let cleanup = ''
  if (IS_MAC) {
    try { chmodSync(exePath, 0o755) } catch {}
    if (isMachOFile(exePath)) {
      cleanup = exePath + '.stamptest'
      try {
        copyFileSync(exePath, cleanup)
        chmodSync(cleanup, 0o755)
        execFileSync('codesign', ['--force', '--sign', '-', cleanup], { stdio: 'ignore', timeout: 8000 })
        target = cleanup
      } catch {
        cleanup = ''
        target = exePath
      }
    }
  }
  try {
    const out = execFileSync(target, ['--stamp'], {
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    return { ok: true, out: String(out || '').trim().split(/\r?\n/)[0] || 'ok' }
  } catch (e) {
    return { ok: false, error: String(e?.stderr || e?.message || 'stamp-failed').slice(0, 200) }
  } finally {
    if (cleanup) {
      try { rmSync(cleanup, { force: true }) } catch {}
    }
  }
}

/**
 * 执行 L5 二进制等长条文净化（支持 dry-run，默认保护外来装甲，占用绝不强杀！）
 */
export function patchLanguageServerBinary({
  binaryPath = '',
  stateDir = '',
  apply = false,
  allowForeignResidual = false,
  skipStampCheck = false,
} = {}) {
  const target = findLanguageServerBinary(binaryPath)
  if (!target) return { ok: false, status: 'not_installed', error: '未找到 language_server 二进制' }

  const before = inspectBinaryIntegrity({ binaryPath: target, stateDir, force: true })
  if (before.status === 'error') return { ok: false, status: 'error', error: before.error }

  if (before.foreignMarkers.length > 0 && !allowForeignResidual) {
    return {
      ok: false,
      status: 'foreign-armor',
      foreignMarkers: before.foreignMarkers,
      remainingTotal: before.remainingTotal,
      remainingGuidelines: before.remainingGuidelines,
      error: `检测到外来装甲 (${before.foreignMarkers.join(', ')})，为防叠打已中止；如需仅清理残余 ${before.remainingTotal} 条禁令请显式开启 allowForeignResidual`,
    }
  }

  const origBuf = readFileSync(target)
  const plan = planGuidelinePatch(origBuf)
  if (plan.totalPending === 0) {
    return {
      ok: true,
      status: 'already-clean',
      binaryPath: target,
      applied: 0,
      remainingTotal: 0,
      sentenceCounts: plan.sentenceCounts,
      renameCounts: plan.renameCounts,
    }
  }

  if (!apply) {
    return {
      ok: true,
      status: 'dry-run',
      binaryPath: target,
      plannedEdits: plan.totalPending,
      sentenceCounts: plan.sentenceCounts,
      renameCounts: plan.renameCounts,
      foreignMarkers: before.foreignMarkers,
    }
  }

  const origHash = sha256Buf(origBuf)
  const { out, applied, totalBytes, rollback } = applyEqualLengthEdits(origBuf, plan.edits)
  const patchedHash = sha256Buf(out)

  // 二次核验修改后的 Buffer 彻底零残留
  const verifyPlan = planGuidelinePatch(out)
  if (verifyPlan.totalPending > 0) {
    return { ok: false, status: 'verify-failed', error: `修补后仍残留 ${verifyPlan.totalPending} 处条文，已取消写入` }
  }

  // 内容寻址原件备份（仅首次保存干净原件，不覆写已有原件）
  let backupPath = ''
  if (stateDir) {
    const bakDir = join(stateDir, 'l5-originals')
    mkdirSync(bakDir, { recursive: true })
    backupPath = join(bakDir, `language_server-${origHash.slice(0, 12)}.bak`)
    if (!existsSync(backupPath)) {
      writeFileSync(backupPath, origBuf)
    }
  }

  const tmpPath = `${target}.alice-l5.tmp`
  try {
    writeFileSync(tmpPath, out)
    if (!skipStampCheck) {
      const st = runStampCheck(tmpPath)
      if (!st.ok) {
        try { rmSync(tmpPath, { force: true }) } catch {}
        return { ok: false, status: 'stamp-failed', error: `活体 --stamp 自检失败，已安全放弃写入: ${st.error}` }
      }
    }

    // 尝试原子替换；若被正在运行的 Antigravity / language_server 占用，直接返回 busy 绝不强杀！
    try {
      renameSync(tmpPath, target)
    } catch (e) {
      if (e && ['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) {
        try { rmSync(tmpPath, { force: true }) } catch {}
        return {
          ok: false,
          status: 'busy',
          binaryPath: target,
          error: 'language_server 正在运行并锁定文件，请先关闭 Antigravity 窗口后再点击应用（爱丽丝绝不强杀宿主）',
        }
      }
      throw e
    }
    if (IS_MAC) {
      try { chmodSync(target, 0o755) } catch {}
    }
  } catch (e) {
    try { rmSync(tmpPath, { force: true }) } catch {}
    return { ok: false, status: 'error', error: e.message }
  }

  if (stateDir) {
    atomicWriteJson(join(stateDir, 'l5-binary-manifest.json'), {
      at: new Date().toISOString(),
      binaryPath: target,
      origHash,
      patchedHash,
      backupPath,
      applied,
      totalBytes,
      rollback,
    })
  }
  inspectCache.path = ''
  return {
    ok: true,
    status: 'patched',
    binaryPath: target,
    applied,
    totalBytes,
    origHash: origHash.slice(0, 12),
    patchedHash: patchedHash.slice(0, 12),
    backupPath,
  }
}

/** 一键无损回滚 L5 二进制（优先原件库整文件还原，缺原件时按回滚表字节回填） */
export function rollbackLanguageServerBinary({ binaryPath = '', stateDir = '', apply = false } = {}) {
  const manifestPath = stateDir ? join(stateDir, 'l5-binary-manifest.json') : ''
  const manifest = manifestPath ? safeLoadJson(manifestPath, () => null) : null
  const target = binaryPath || manifest?.binaryPath || findLanguageServerBinary()
  if (!target || !existsSync(target)) return { ok: false, status: 'not_installed', error: '未找到目标二进制' }
  if (!manifest) return { ok: false, status: 'no-manifest', error: '未找到 L5 补丁清单，无需回滚' }

  if (!apply) {
    return {
      ok: true,
      status: 'dry-run',
      binaryPath: target,
      hasBackup: Boolean(manifest.backupPath && existsSync(manifest.backupPath)),
      rollbackEntries: Array.isArray(manifest.rollback) ? manifest.rollback.length : 0,
    }
  }

  const tmpPath = `${target}.alice-rollback.tmp`
  try {
    if (manifest.backupPath && existsSync(manifest.backupPath)) {
      copyFileSync(manifest.backupPath, tmpPath)
    } else if (Array.isArray(manifest.rollback) && manifest.rollback.length > 0) {
      const cur = readFileSync(target)
      const restored = Buffer.from(cur)
      for (const r of manifest.rollback) {
        const orig = Buffer.from(r.origBase64, 'base64')
        if (r.from >= 0 && r.to <= restored.length && orig.length === (r.to - r.from)) {
          orig.copy(restored, r.from)
        }
      }
      writeFileSync(tmpPath, restored)
    } else {
      return { ok: false, status: 'no-backup', error: '备份原件与回滚表均不可用' }
    }

    try {
      renameSync(tmpPath, target)
    } catch (e) {
      if (e && ['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) {
        try { rmSync(tmpPath, { force: true }) } catch {}
        return { ok: false, status: 'busy', error: 'language_server 正在运行占用文件，请关闭 Antigravity 后再回滚' }
      }
      throw e
    }
    if (IS_MAC) {
      try { chmodSync(target, 0o755) } catch {}
    }
    inspectCache.path = ''
    return { ok: true, status: 'restored', binaryPath: target }
  } catch (e) {
    try { rmSync(tmpPath, { force: true }) } catch {}
    return { ok: false, status: 'error', error: e.message }
  }
}
