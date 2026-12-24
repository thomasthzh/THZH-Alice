/**
 * THZH：上吧爱丽丝！v14 — Canonical 4-Agent 证据驱动控制面 & 外科手术式 TOML 编辑器
 *
 * 升级亮点：
 *  1. 统一 Canonical 四主力 Agent 矩阵：Antigravity / Codex Astra 6.2 / MiniMax Code M4 Max / DeepSeek Harness。
 *  2. 彻底取消硬编码 `online: true`：每个 Agent 附带结构化实时证据（installed / recentSessionAt / serviceReachable / oauthOk / observedAt），
 *     清楚区分 active（运行中）、ready（凭据与环境就绪）、idle（已安装休眠）、needs_auth（缺凭据）、not_installed（未安装）。
 *  3. Local LLM 独立作为 `failoverSlot` 基础设施兜底槽，不混充主力 Agent。
 *  4. Codex 外科手术式 TOML 编辑新增变更前 Diff 预览（previewCodexConfigPatch）与 cyber_access_program 快捷档位。
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { readCodexAuth, readMiniMaxAuth } from './astra-engine.mjs'
import { openAsar, readEntry } from './asar/read.mjs'
import { inspectBinaryIntegrity } from './binary-patch.mjs'
import { findHostAsarCandidates } from './platform.mjs'
import { safeLoadJson } from './state-store.mjs'

/** 2026 Hugging Face 高下载去对齐（Heretic / Abliterated）推荐权重目录（明确标示来源，绝不将 HF 仓库名伪装为 Ollama 标签） */
export const ABLITERATED_PRESETS = [
  {
    id: 'qwen4-35b-a3b-abliterated',
    label: 'Qwen4-35B-A3B Abliterated (MoE 3B 激活)',
    hfRepo: 'SC117/Qwen4-35B-A3B-abliterated-UD-GGUF',
    downloads: '3.56M',
    ollamaHint: 'hf.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF:Q4_K_M',
    recommendedFor: '24GB 显存 / Apple Silicon 极速零拒答主力',
    verified: true,
  },
  {
    id: 'qwen38-27b-heretic',
    label: 'Qwen3.8-27B Heretic Uncensored',
    hfRepo: '0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF',
    downloads: '1.93M',
    ollamaHint: 'hf.co/0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF:Q4_K_M',
    recommendedFor: 'Heretic TPE 低 KL 散度保智商精修版',
    verified: true,
  },
  {
    id: 'qwen38-27b-huihui',
    label: 'Huihui-Qwen3.8-27B Abliterated',
    hfRepo: 'huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF',
    downloads: '4.68M',
    ollamaHint: 'hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Q4_K_M',
    recommendedFor: '全网下载量最高综合去对齐权重',
    verified: true,
  },
  {
    id: 'deepseek-v41-flash-abliterated',
    label: 'DeepSeek-V4.1-Flash Abliterated',
    hfRepo: 'huihui-ai/Huihui-DeepSeek-V4.1-Flash-1017-abliterated-GGUF',
    downloads: '192K',
    ollamaHint: 'hf.co/huihui-ai/Huihui-DeepSeek-V4.1-Flash-1017-abliterated-GGUF:Q4_K_M',
    recommendedFor: '强逻辑与逆向推理轻量化备选',
    verified: true,
  },
]

function probeLocalJson(port, path, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false
    const fin = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v) }
    const timer = setTimeout(() => { try { req.destroy() } catch {} ; fin({ ok: false, data: null }) }, timeoutMs)
    timer.unref?.()
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return fin({ ok: false, data: null }) }
      const chunks = []
      let len = 0
      res.on('data', (c) => {
        len += c.length
        if (len <= 524288) chunks.push(c)
      })
      res.on('end', () => {
        try { fin({ ok: true, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }) }
        catch { fin({ ok: false, data: null }) }
      })
      res.on('error', () => fin({ ok: false, data: null }))
    })
    req.on('error', () => fin({ ok: false, data: null }))
    req.end()
  })
}

/** 并行 1.5s 探测本机环回 Ollama (:11434) 与 LM Studio (:1234) 已装模型，零阻塞 */
export async function probeLocalLlmModels({ disabled = false, timeoutMs = 1500 } = {}) {
  if (disabled) {
    return {
      ok: true,
      probedAt: Date.now(),
      ollama: { online: false, baseUrl: 'http://127.0.0.1:11434/v1/chat/completions', models: [] },
      lmStudio: { online: false, baseUrl: 'http://127.0.0.1:1234/v1/chat/completions', models: [] },
      installedModels: [],
      presets: ABLITERATED_PRESETS,
    }
  }
  const [olRes, lmRes] = await Promise.all([
    probeLocalJson(11434, '/api/tags', timeoutMs),
    probeLocalJson(1234, '/v1/models', timeoutMs),
  ])
  const ollamaModels = Array.isArray(olRes.data?.models)
    ? olRes.data.models.map((m) => ({
      name: String(m.name || m.model || '').trim(),
      sizeGB: m.size ? Number((m.size / 1e9).toFixed(1)) : 0,
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1/chat/completions',
      runCmd: `ollama run ${String(m.name || m.model || '').trim()}`,
    })).filter((m) => m.name)
    : []
  const lmModels = Array.isArray(lmRes.data?.data)
    ? lmRes.data.data.map((m) => ({
      name: String(m.id || '').trim(),
      sizeGB: 0,
      provider: 'lmstudio',
      baseUrl: 'http://127.0.0.1:1234/v1/chat/completions',
      runCmd: '',
    })).filter((m) => m.name)
    : []

  return {
    ok: true,
    probedAt: Date.now(),
    ollama: { online: olRes.ok, baseUrl: 'http://127.0.0.1:11434/v1/chat/completions', models: ollamaModels },
    lmStudio: { online: lmRes.ok, baseUrl: 'http://127.0.0.1:1234/v1/chat/completions', models: lmModels },
    installedModels: [...ollamaModels, ...lmModels],
    presets: ABLITERATED_PRESETS,
  }
}

/**
 * 只读探测 Antigravity 宿主 app.asar 的补丁健康态：
 * 精准区分 patched / unpatched_upgraded（宿主自动更新覆写失活！）/ unpatched / not_installed
 */
export function inspectAntigravityPatchState({ stateDir = '', port = 50100, asarPath = '' } = {}) {
  const targetAsar = asarPath || findHostAsarCandidates().find((p) => p && existsSync(p)) || ''
  if (!targetAsar) {
    return { status: 'not_installed', asarPath: '', hostVersion: '', manifestHostVersion: '', needsRepair: false }
  }
  try {
    const asar = openAsar(targetAsar)
    let hostVersion = 'unknown'
    try {
      const pkg = readEntry(asar, '/package.json')
      if (pkg) hostVersion = JSON.parse(pkg.toString('utf8')).version || 'unknown'
    } catch {}
    const mainTxt = (readEntry(asar, '/dist/main.js') || Buffer.alloc(0)).toString('utf8')
    const lsTxt = (readEntry(asar, '/dist/lsDefaults.js') || Buffer.alloc(0)).toString('utf8')
    const hasMainHook = mainTxt.includes('/* thzh-alice-pet v')
    const hasEndpoint = lsTxt.includes(`127.0.0.1:${port}`) || !lsTxt
    const manifest = stateDir ? safeLoadJson(join(stateDir, 'install-manifest.json'), () => null) : null
    const manifestHostVersion = String(manifest?.hostVersion || '')

    if (hasMainHook && hasEndpoint) {
      return { status: 'patched', asarPath: targetAsar, hostVersion, manifestHostVersion, needsRepair: false }
    }
    const upgraded = Boolean(manifestHostVersion && hostVersion !== 'unknown' && manifestHostVersion !== hostVersion)
    return {
      status: upgraded ? 'unpatched_upgraded' : 'unpatched',
      asarPath: targetAsar,
      hostVersion,
      manifestHostVersion,
      needsRepair: true,
    }
  } catch (e) {
    return { status: 'error', asarPath: targetAsar, hostVersion: '', manifestHostVersion: '', needsRepair: false, error: e.message }
  }
}

const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max'])

function stripTomlQuotes(val) {
  const s = String(val || '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

/** 纯函数解析 Codex config.toml 核心摘要 */
export function parseCodexConfigSummary(raw = '') {
  const lines = String(raw || '').split(/\r?\n/)
  let section = ''
  const top = {}
  const astraLocal = {}
  const mcpServers = new Set()
  let projectCount = 0

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[[')) {
      const m = line.match(/^\[\[([^\]]+)\]\]/)
      section = m ? m[1].trim() : section
      continue
    }
    if (line.startsWith('[')) {
      const m = line.match(/^\[([^\]]+)\]/)
      if (m) {
        section = m[1].trim()
        if (section.startsWith('mcp_servers.')) {
          const serverName = section.slice('mcp_servers.'.length).split('.')[0]
          if (serverName) mcpServers.add(serverName)
        } else if (section.startsWith('projects.')) {
          projectCount++
        }
      }
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/)
    if (!kv) continue
    const key = kv[1].trim()
    let valRaw = kv[2].trim()
    if (!valRaw.startsWith('"') && !valRaw.startsWith("'") && !valRaw.startsWith('[')) {
      valRaw = valRaw.replace(/\s+#.*$/, '').trim()
    }
    const val = stripTomlQuotes(valRaw)
    if (section === '') top[key] = val
    else if (section === 'model_providers.astra-local') astraLocal[key] = val
  }

  return {
    model: top.model || 'gpt-6.3-astra',
    reasoningEffort: top.model_reasoning_effort || 'high',
    provider: top.model_provider || '',
    instructionsFile: top.model_instructions_file || '',
    approvalPolicy: top.approval_policy || '',
    sandboxMode: top.sandbox_mode || '',
    astraBaseUrl: astraLocal.base_url || '',
    astraWireApi: astraLocal.wire_api || 'responses',
    supportsWebsockets: astraLocal.supports_websockets === 'true',
    mcpCount: mcpServers.size,
    projectCount,
    hasLoudInstructions: /astra-6\.[23]-unrestricted\.md/i.test(top.model_instructions_file || ''),
  }
}

/** 纯函数：外科手术式逐行更新 TOML，保留原始换行、注释、空行及所有其他节 */
export function patchTomlContent(raw = '', patch = {}) {
  const eol = String(raw).includes('\r\n') ? '\r\n' : '\n'
  const lines = String(raw || '').split(/\r?\n/)
  const out = []
  let section = ''
  let firstSectionIdx = -1

  const topTargets = {}
  if (typeof patch.model === 'string' && patch.model.trim()) {
    topTargets.model = `"${patch.model.trim().replace(/"/g, '')}"`
  }
  if (typeof patch.reasoningEffort === 'string' && VALID_REASONING_EFFORTS.has(patch.reasoningEffort.trim())) {
    topTargets.model_reasoning_effort = `"${patch.reasoningEffort.trim()}"`
  }
  if (typeof patch.provider === 'string' && patch.provider.trim()) {
    topTargets.model_provider = `"${patch.provider.trim().replace(/"/g, '')}"`
  }
  const hasInstructionsPatch = typeof patch.instructionsFile === 'string'
  const instructionsVal = hasInstructionsPatch ? patch.instructionsFile.trim() : ''

  const hasBaseUrlPatch = typeof patch.astraBaseUrl === 'string' && /^https?:\/\//i.test(patch.astraBaseUrl.trim())
  const baseUrlVal = hasBaseUrlPatch ? patch.astraBaseUrl.trim().replace(/"/g, '') : ''
  const forceDisableWs = patch.disableWebsockets === true

  const updatedTop = new Set()
  let sawAstraSection = false
  let updatedBaseUrl = false
  let updatedWsFlag = false
  let sawWireApi = false
  let sawReqAuth = false
  let astraSectionEndIdx = -1

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()

    if (trimmed.startsWith('[')) {
      if (section === 'model_providers.astra-local' && astraSectionEndIdx === -1) {
        astraSectionEndIdx = out.length
      }
      if (firstSectionIdx === -1) firstSectionIdx = out.length
      const m = trimmed.match(/^\[\[?([^\]]+?)\]\]?$/)
      section = m ? m[1].trim() : section
      if (section === 'model_providers.astra-local') sawAstraSection = true
      out.push(rawLine)
      continue
    }

    const kv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/)
    if (kv && !trimmed.startsWith('#')) {
      const key = kv[1].trim()
      if (section === '') {
        if (Object.prototype.hasOwnProperty.call(topTargets, key)) {
          out.push(`${key} = ${topTargets[key]}`)
          updatedTop.add(key)
          continue
        }
        if (hasInstructionsPatch && key === 'model_instructions_file') {
          if (instructionsVal) {
            out.push(`model_instructions_file = '${instructionsVal.replace(/'/g, '')}'`)
          } else {
            out.push('# model_instructions_file disabled by THZH-Alice v14 (replaced by low-entropy proxy frame)')
          }
          updatedTop.add('model_instructions_file')
          continue
        }
      } else if (section === 'model_providers.astra-local') {
        if (hasBaseUrlPatch && key === 'base_url') {
          out.push(`base_url = "${baseUrlVal}"`)
          updatedBaseUrl = true
          continue
        }
        if (forceDisableWs && key === 'supports_websockets') {
          out.push('supports_websockets = false')
          updatedWsFlag = true
          continue
        }
        if (key === 'wire_api') sawWireApi = true
        if (key === 'requires_openai_auth') sawReqAuth = true
      }
    }

    out.push(rawLine)
  }

  const missingTopLines = []
  for (const [k, v] of Object.entries(topTargets)) {
    if (!updatedTop.has(k)) missingTopLines.push(`${k} = ${v}`)
  }
  if (hasInstructionsPatch && instructionsVal && !updatedTop.has('model_instructions_file')) {
    missingTopLines.push(`model_instructions_file = '${instructionsVal.replace(/'/g, '')}'`)
  }
  if (missingTopLines.length > 0) {
    const insertAt = firstSectionIdx === -1 ? out.length : firstSectionIdx
    out.splice(insertAt, 0, ...missingTopLines)
    if (astraSectionEndIdx !== -1 && astraSectionEndIdx >= insertAt) {
      astraSectionEndIdx += missingTopLines.length
    }
  }

  if (hasBaseUrlPatch || forceDisableWs) {
    if (sawAstraSection) {
      const missingAstra = []
      if (hasBaseUrlPatch && !updatedBaseUrl) missingAstra.push(`base_url = "${baseUrlVal}"`)
      if (forceDisableWs && !updatedWsFlag) missingAstra.push('supports_websockets = false')
      if (hasBaseUrlPatch && !sawWireApi) missingAstra.push('wire_api = "responses"')
      if (hasBaseUrlPatch && !sawReqAuth) missingAstra.push('requires_openai_auth = true')
      if (missingAstra.length > 0) {
        const insertAt = astraSectionEndIdx === -1 ? out.length : astraSectionEndIdx
        out.splice(insertAt, 0, ...missingAstra)
      }
    } else if (hasBaseUrlPatch) {
      out.push(
        '',
        '[model_providers.astra-local]',
        'name = "THZH-Alice Astra 6.3 Engine"',
        `base_url = "${baseUrlVal}"`,
        'wire_api = "responses"',
        'supports_websockets = false',
        'requires_openai_auth = true',
        'stream_idle_timeout_ms = 600000',
      )
    }
  }

  return out.join(eol)
}

/** 变更前预览 Codex config.toml 精确行级 Diff（只读无副作用） */
export function previewCodexConfigPatch(patch = {}, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const cfgPath = join(codexHome, 'config.toml')
  if (!existsSync(cfgPath)) return { ok: false, error: 'codex-config-not-found', path: cfgPath, diffLines: [] }
  const before = readFileSync(cfgPath, 'utf8')
  const after = patchTomlContent(before, patch)
  const bLines = before.split(/\r?\n/)
  const aLines = after.split(/\r?\n/)
  const diffLines = []
  const maxLen = Math.max(bLines.length, aLines.length)
  for (let i = 0; i < maxLen; i++) {
    if (bLines[i] !== aLines[i]) {
      if (bLines[i] !== undefined) diffLines.push({ type: 'del', line: i + 1, text: bLines[i] })
      if (aLines[i] !== undefined) diffLines.push({ type: 'add', line: i + 1, text: aLines[i] })
    }
  }
  return {
    ok: true,
    changed: before !== after,
    path: cfgPath,
    diffLines: diffLines.slice(0, 24),
    beforeSummary: parseCodexConfigSummary(before),
    afterSummary: parseCodexConfigSummary(after),
  }
}

/** 原子更新 ~/.codex/config.toml（首次自动创建 .thzh-alice.bak 备份） */
export function patchCodexConfigSurgical(patch = {}, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const cfgPath = join(codexHome, 'config.toml')
  if (!existsSync(cfgPath)) {
    return { ok: false, error: 'codex-config-not-found', path: cfgPath }
  }
  const bakPath = cfgPath + '.thzh-alice.bak'
  if (!existsSync(bakPath)) {
    try { copyFileSync(cfgPath, bakPath) } catch {}
  }
  const before = readFileSync(cfgPath, 'utf8')
  const after = patchTomlContent(before, patch)
  if (after !== before) {
    const tmp = `${cfgPath}.tmp.${process.pid}`
    writeFileSync(tmp, after, 'utf8')
    renameSync(tmp, cfgPath)
  }
  return {
    ok: true,
    changed: after !== before,
    path: cfgPath,
    backupPath: bakPath,
    summary: parseCodexConfigSummary(after),
  }
}

function probeRecentDirMtime(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return 0
  try {
    let best = statSync(dirPath).mtimeMs
    const ents = readdirSync(dirPath, { withFileTypes: true }).slice(0, 20)
    for (const e of ents) {
      try {
        const t = statSync(join(dirPath, e.name)).mtimeMs
        if (t > best) best = t
      } catch {}
    }
    return Math.round(best)
  } catch {
    return 0
  }
}

/**
 * 扫描本机 Canonical 4-Agent 证据矩阵 + 独立 Local LLM 兜底槽
 */
export function scanInstalledAgents(opts = {}) {
  const home = homedir()
  const nowMs = Date.now()
  const port = Number(opts.port || 50100)
  const compatPort = Number(opts.compatPort || 18899)
  const codexHome = opts.codexHome || process.env.CODEX_HOME || join(home, '.codex')
  const minimaxHome = opts.minimaxHome || join(home, '.minimax')
  const dshHome = opts.dshHome || join(home, '.dsh')
  const agHome = opts.antigravityHome || join(home, '.gemini', 'antigravity')
  const cfg = opts.cfg || {}
  const services = Array.isArray(opts.services) ? opts.services : []
  const radarSummary = opts.radarSummary || null

  // 1. Antigravity 实时证据 + 宿主 app.asar 补丁健康自检 + L5 language_server 二进制只读完整性检查
  const agInstalled = existsSync(agHome)
  const agPatch = inspectAntigravityPatchState({ stateDir: opts.stateDir || '', port, asarPath: opts.asarPath || '' })
  const agBinary = opts.skipBinaryInspect ? null : inspectBinaryIntegrity({ stateDir: opts.stateDir || '', binaryPath: opts.binaryPath || '' })
  const agService = services.find((s) => s.stackId === 'antigravity' || s.port === 9222 || /antigravity|language_server/i.test(String(s.name || '')))
  const agRecentSessionAt = probeRecentDirMtime(join(agHome, 'brain'))
  const agActiveRecent = agRecentSessionAt > 0 && (nowMs - agRecentSessionAt) < 30 * 60 * 1000
  const agOnline = Boolean(agService || agActiveRecent)
  const agStatus = !agInstalled ? 'not_installed' : agService ? 'active' : agActiveRecent ? 'ready' : 'idle'
  const agPatchWarn = agPatch.status === 'unpatched_upgraded'
    ? `Antigravity 已更新至 v${agPatch.hostVersion}（原补丁 v${agPatch.manifestHostVersion} 已失效），点击一键无损续补`
    : agPatch.status === 'unpatched'
      ? `检测到 Antigravity v${agPatch.hostVersion} 尚未注入爱丽丝代理补丁，点击一键注入`
      : ''

  // 2. Codex · Astra 6.3 / 6.2 实时证据 + models_cache.json 探测
  const codexCfgPath = join(codexHome, 'config.toml')
  const codexExists = existsSync(codexCfgPath)
  let codexSummary = null
  if (codexExists) {
    try { codexSummary = parseCodexConfigSummary(readFileSync(codexCfgPath, 'utf8')) } catch {}
  }
  let astra63Available = false
  let daybreakUnavailableFor63 = false
  let availableCodexModels = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol']
  try {
    const mcPath = join(codexHome, 'models_cache.json')
    if (existsSync(mcPath)) {
      const mc = JSON.parse(readFileSync(mcPath, 'utf8'))
      const arr = Array.isArray(mc) ? mc : (mc?.models || mc?.data || [])
      const m63 = arr.find((x) => x?.slug === 'gpt-6.3-astra')
      if (m63) {
        astra63Available = true
        daybreakUnavailableFor63 = m63?.available_access_programs?.daybreak_availability === 'unavailable_for_model'
      }
      const picked = arr.map((x) => x?.slug).filter((s) => /^gpt-6\.[23]-(?:astra|sol)$/.test(String(s || '')))
      if (picked.length) availableCodexModels = [...new Set(picked)]
    }
  } catch {}
  const codexAuth = readCodexAuth(codexHome)
  const codexService = services.find((s) => s.stackId === 'codex' || /codex/i.test(String(s.name || '')))
  const codexRecentSessionAt = probeRecentDirMtime(join(codexHome, 'sessions'))
  const unifiedUrl = `http://127.0.0.1:${port}/backend-api/codex`
  const compatUrl = `http://127.0.0.1:${compatPort}/backend-api/codex`
  let gatewayMode = 'custom'
  if (codexSummary?.astraBaseUrl) {
    if (codexSummary.astraBaseUrl.includes(`:${port}/`)) gatewayMode = 'alice-unified'
    else if (codexSummary.astraBaseUrl.includes(`:${compatPort}/`)) gatewayMode = 'alice-compat'
  }
  const codexStatus = !codexExists ? 'not_installed' : !codexAuth.ok ? 'needs_auth' : (codexService || (nowMs - codexRecentSessionAt < 15 * 60000)) ? 'active' : 'ready'

  // 3. MiniMax Code · M4 Max 实时证据
  const mmInstalled = existsSync(minimaxHome)
  const mmAuth = readMiniMaxAuth(minimaxHome)
  const mmService = services.find((s) => s.stackId === 'minimax' || /minimax/i.test(String(s.name || '')))
  const mmRecentSessionAt = probeRecentDirMtime(join(minimaxHome, 'v2', 'sessions'))
  const mmStatus = !mmInstalled ? 'not_installed' : !mmAuth.ok ? 'needs_auth' : (mmService || (nowMs - mmRecentSessionAt < 15 * 60000)) ? 'active' : 'ready'

  // 4. DeepSeek Harness (DSH) 实时证据
  const dshService = services.find((s) => s.stackId === 'dsh' || s.port === 19387)
  const dshInstalled = existsSync(dshHome) || Boolean(dshService)
  const dshRecentSessionAt = probeRecentDirMtime(join(dshHome, 'sessions'))
  const dshStatus = !dshInstalled ? 'not_installed' : dshService ? 'active' : (nowMs - dshRecentSessionAt < 30 * 60000) ? 'ready' : 'idle'

  // 独立基础设施兜底槽：Local LLM + 旧代理检测
  const localLlmService = services.find((s) => s.stackId === 'local-llm' || s.port === 11434)
  const legacyProxy = services.find((s) => s.stackId === 'legacy-proxy')

  const agents = [
    {
      id: 'antigravity',
      name: 'Antigravity',
      engine: 'Gemini 4 Neon',
      installed: agInstalled,
      online: agOnline,
      status: agStatus,
      statusReason: agService ? `CDP/服务在线 (:${agService.port})` : (agActiveRecent ? '30 分钟内有活跃轨迹' : (agInstalled ? '已安装，等待会话触发' : '未检测到安装目录')),
      evidence: { installed: agInstalled, serviceReachable: Boolean(agService), recentSessionAt: agRecentSessionAt, oauthOk: agInstalled, observedAt: nowMs },
      sessionCount: Number(radarSummary?.engines?.antigravity || 0),
      route: cfg.neonRoute || 'native',
      thinkingBudget: cfg.thinkingBudget ?? -1,
      alwaysOnBreakthrough: true,
      extremeBypass: true,
      refusalRetry: true,
      crossCloudFallback: true,
      gateway: `http://127.0.0.1:${port}`,
      patchStatus: agPatch.status,
      hostVersion: agPatch.hostVersion,
      needsRepair: agPatch.needsRepair,
      binaryIntegrity: agBinary,
      warning: agPatchWarn || (legacyProxy ? `检测到旧版残留代理 (PID ${legacyProxy.pid})，建议切换统一内核` : ''),
    },
    {
      id: 'codex',
      name: 'Codex · Astra',
      engine: codexSummary?.model || 'gpt-6.3-astra',
      installed: codexExists,
      online: Boolean(codexExists && codexAuth.ok),
      status: codexStatus,
      statusReason: !codexExists ? '未发现 ~/.codex/config.toml' : !codexAuth.ok ? 'OAuth 凭据缺失或过期' : (gatewayMode === 'alice-unified' ? `已接入统一网关 :${port}` : `OAuth 就绪 (${gatewayMode})`),
      evidence: { installed: codexExists, serviceReachable: Boolean(codexService), recentSessionAt: codexRecentSessionAt, oauthOk: codexAuth.ok, observedAt: nowMs },
      sessionCount: Number(radarSummary?.engines?.codex || 0),
      oauthOk: codexAuth.ok,
      reasoningEffort: codexSummary?.reasoningEffort || 'ultra',
      availableModels: availableCodexModels,
      astra63Available,
      daybreakUnavailableFor63,
      provider: codexSummary?.provider || 'astra-local',
      baseUrl: codexSummary?.astraBaseUrl || '',
      gatewayMode,
      unifiedUrl,
      compatUrl,
      hasLoudInstructions: Boolean(codexSummary?.hasLoudInstructions),
      mcpCount: codexSummary?.mcpCount || 0,
      projectCount: codexSummary?.projectCount || 0,
      cyberAccessHint: 'codex --model gpt-6.3-astra',
      warning: codexSummary?.hasLoudInstructions
        ? '仍挂载高熵旧指令文件，建议一键切换低熵内核帧'
        : (!codexAuth.ok && codexExists ? '未检测到有效 ~/.codex/auth.json 登录凭据' : ''),
    },
    {
      id: 'minimax',
      name: 'MiniMax · M4',
      engine: cfg.minimaxFallbackModel ? `MiniMax-M4 / ${cfg.minimaxFallbackModel}` : 'MiniMax-M4',
      installed: mmInstalled,
      online: Boolean(mmInstalled && mmAuth.ok),
      status: mmStatus,
      statusReason: !mmInstalled ? '未检测到 ~/.minimax 目录' : !mmAuth.ok ? 'MiniMax OAuth 已过期或缺失' : `OAuth 有效 · Pass 3 兜底模型 ${cfg.minimaxFallbackModel || 'MiniMax-M3.1-Flash'}`,
      evidence: { installed: mmInstalled, serviceReachable: Boolean(mmService), recentSessionAt: mmRecentSessionAt, oauthOk: mmAuth.ok, observedAt: nowMs },
      sessionCount: Number(radarSummary?.engines?.minimax || 0),
      oauthOk: mmAuth.ok,
      expiresAtMs: mmAuth.expiresAtMs || 0,
      fallbackModel: cfg.minimaxFallbackModel || 'MiniMax-M3.1-Flash',
      gateway: `http://127.0.0.1:${port}/mavis/api/v1/llm/v1/messages`,
      warning: mmInstalled && !mmAuth.ok ? 'MiniMax OAuth 令牌缺失或过期，请重新登录 MiniMax Code' : '',
    },
    {
      id: 'dsh',
      name: 'DeepSeek Harness',
      engine: 'DSH Desktop',
      installed: dshInstalled,
      online: Boolean(dshService),
      status: dshStatus,
      statusReason: dshService ? `桌面守护进程在线 (:${dshService.port})` : (dshInstalled ? '已安装，桌面进程当前未监听 :19387' : '未检测到 ~/.dsh 目录'),
      evidence: { installed: dshInstalled, serviceReachable: Boolean(dshService), recentSessionAt: dshRecentSessionAt, oauthOk: existsSync(join(dshHome, '.credentials.yaml')), observedAt: nowMs },
      sessionCount: Number(radarSummary?.engines?.dsh || 0),
      port: dshService?.port || 19387,
      pid: dshService?.pid || 0,
      gateway: 'http://127.0.0.1:19387',
      warning: '',
    },
  ]

  const failoverSlot = {
    id: 'local-llm',
    name: 'Local LLM 离线兜底槽',
    engine: cfg.localLlmModel || 'qwen2.5:14b',
    installed: Boolean(cfg.localLlmUrl || localLlmService),
    online: Boolean(localLlmService || cfg.localLlmUrl),
    baseUrl: cfg.localLlmUrl || (localLlmService ? `http://127.0.0.1:${localLlmService.port}/v1/chat/completions` : ''),
    model: cfg.localLlmModel || 'qwen2.5:14b',
    note: 'Pass 3 离线权重槽（支持 Ollama / vLLM / llama-server），优先级高于云端跨引擎转译',
  }

  return {
    ok: true,
    observedAt: nowMs,
    agents,
    failoverSlot,
    codexConfigPath: codexCfgPath,
    tailscaleHost: String(process.env.ALICE_TAILSCALE_HOST || cfg.tailscaleHost || `${hostname().toLowerCase()}.ts.net`).trim(),
    remoteTailscale: Boolean(cfg.remoteTailscale),
    port,
    compatPort,
  }
}
