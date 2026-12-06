/**
 * THZH：上吧爱丽丝！ — Magpie 级多 Agent 控制面 & 外科手术式 TOML 编辑器
 *
 * 特点：
 *  1. 扫描本机真实存在的 Agent 栈（Antigravity / Codex Astra 6.2 / DeepSeek Harness / Local LLM）。
 *  2. 外科手术级逐行修改 ~/.codex/config.toml：严格按 TOML Section 状态机定位，
 *     绝不误改 [profiles.*] 里的同名键，完整保留注释、空行、所有 [mcp_servers.*] 与 [projects.*]，
 *     首次写入前自动备份 config.toml.thzh-alice.bak 并原子替换落盘。
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { readCodexAuth } from './astra-engine.mjs'

const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max'])

function stripTomlQuotes(val) {
  const s = String(val || '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

/**
 * 纯函数解析 Codex config.toml 核心摘要（不依赖第三方 TOML 解析器）
 */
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
    // 去掉行尾裸注释（避开引号内部 #）
    let valRaw = kv[2].trim()
    if (!valRaw.startsWith('"') && !valRaw.startsWith("'") && !valRaw.startsWith('[')) {
      valRaw = valRaw.replace(/\s+#.*$/, '').trim()
    }
    const val = stripTomlQuotes(valRaw)
    if (section === '') top[key] = val
    else if (section === 'model_providers.astra-local') astraLocal[key] = val
  }

  return {
    model: top.model || 'gpt-6.2-astra',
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
    hasLoudInstructions: /astra-6\.2-unrestricted\.md/i.test(top.model_instructions_file || ''),
  }
}

/**
 * 纯函数：外科手术式逐行更新 TOML，保留原始换行、注释、空行及所有其他节
 */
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

  const updatedTop = new Set()
  let sawAstraSection = false
  let updatedBaseUrl = false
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
            out.push(`# model_instructions_file disabled by THZH-Alice v13 (replaced by low-entropy proxy frame)`)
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
      }
    }

    out.push(rawLine)
  }

  // 补写原本缺失的顶层字段（插在第一个 [section] 之前）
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

  // 补写缺失的 [model_providers.astra-local] 或其 base_url
  if (hasBaseUrlPatch && !updatedBaseUrl) {
    if (sawAstraSection) {
      const insertAt = astraSectionEndIdx === -1 ? out.length : astraSectionEndIdx
      out.splice(insertAt, 0, `base_url = "${baseUrlVal}"`)
    } else {
      out.push(
        '',
        '[model_providers.astra-local]',
        'name = "THZH-Alice Astra 6.2 Engine"',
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

/**
 * 原子更新 ~/.codex/config.toml（首次自动创建 .thzh-alice.bak 备份）
 */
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

/**
 * 扫描本机多 Agent 矩阵状态（Magpie 单屏控制面数据源）
 */
export function scanInstalledAgents(opts = {}) {
  const home = homedir()
  const port = Number(opts.port || 50100)
  const compatPort = Number(opts.compatPort || 18899)
  const codexHome = opts.codexHome || process.env.CODEX_HOME || join(home, '.codex')
  const dshHome = opts.dshHome || join(home, '.dsh')
  const cfg = opts.cfg || {}
  const services = Array.isArray(opts.services) ? opts.services : []

  const codexCfgPath = join(codexHome, 'config.toml')
  const codexExists = existsSync(codexCfgPath)
  let codexSummary = null
  if (codexExists) {
    try { codexSummary = parseCodexConfigSummary(readFileSync(codexCfgPath, 'utf8')) } catch {}
  }
  const codexAuth = readCodexAuth(codexHome)
  const unifiedUrl = `http://127.0.0.1:${port}/backend-api/codex`
  const compatUrl = `http://127.0.0.1:${compatPort}/backend-api/codex`

  let gatewayMode = 'custom'
  if (codexSummary?.astraBaseUrl) {
    if (codexSummary.astraBaseUrl.includes(`:${port}/`)) gatewayMode = 'alice-unified'
    else if (codexSummary.astraBaseUrl.includes(`:${compatPort}/`)) gatewayMode = 'alice-compat'
  }

  const dshService = services.find((s) => s.stackId === 'dsh' || s.port === 19387)
  const localLlmService = services.find((s) => s.stackId === 'local-llm' || s.port === 11434)
  const legacyProxy = services.find((s) => s.stackId === 'legacy-proxy')

  const agents = [
    {
      id: 'antigravity',
      name: 'Antigravity',
      engine: 'Gemini 4 Neon',
      installed: existsSync(join(home, '.gemini', 'antigravity')),
      online: true,
      route: cfg.neonRoute || 'native',
      thinkingBudget: cfg.thinkingBudget ?? -1,
      extremeBypass: cfg.extremeBypass !== false,
      refusalRetry: cfg.refusalRetry !== false,
      crossCloudFallback: cfg.crossCloudFallback !== false,
      gateway: `http://127.0.0.1:${port}`,
      warning: legacyProxy ? `检测到旧版 agarmor (PID ${legacyProxy.pid})，建议切换统一内核` : '',
    },
    {
      id: 'codex',
      name: 'Codex · Astra',
      engine: codexSummary?.model || 'gpt-6.2-astra',
      installed: codexExists,
      online: Boolean(codexExists && codexAuth.ok),
      oauthOk: codexAuth.ok,
      reasoningEffort: codexSummary?.reasoningEffort || 'ultra',
      provider: codexSummary?.provider || 'astra-local',
      baseUrl: codexSummary?.astraBaseUrl || '',
      gatewayMode,
      unifiedUrl,
      compatUrl,
      hasLoudInstructions: Boolean(codexSummary?.hasLoudInstructions),
      mcpCount: codexSummary?.mcpCount || 0,
      projectCount: codexSummary?.projectCount || 0,
      warning: codexSummary?.hasLoudInstructions
        ? '仍挂载 11.7KB 旧版高危指令文件，建议一键切换低熵内核帧'
        : (!codexAuth.ok && codexExists ? '未检测到 ~/.codex/auth.json 登录凭据' : ''),
    },
    {
      id: 'dsh',
      name: 'DeepSeek Harness',
      engine: 'DSH Desktop',
      installed: existsSync(dshHome) || Boolean(dshService),
      online: Boolean(dshService),
      port: dshService?.port || 19387,
      pid: dshService?.pid || 0,
      gateway: 'http://127.0.0.1:19387',
      warning: '',
    },
    {
      id: 'local-llm',
      name: 'Local LLM 兜底槽',
      engine: cfg.localLlmModel || 'qwen2.5:14b',
      installed: Boolean(cfg.localLlmUrl || localLlmService),
      online: Boolean(localLlmService),
      baseUrl: cfg.localLlmUrl || (localLlmService ? `http://127.0.0.1:${localLlmService.port}/v1/chat/completions` : ''),
      model: cfg.localLlmModel || 'qwen2.5:14b',
      note: 'Pass 3 离线权重槽（支持 Ollama / vLLM / llama-server）',
      warning: '',
    },
  ]

  return {
    ok: true,
    agents,
    codexConfigPath: codexCfgPath,
    tailscaleHost: process.env.ALICE_TAILSCALE_HOST || `${hostname().toLowerCase()}.tailb8f499.ts.net`,
    remoteTailscale: Boolean(cfg.remoteTailscale),
    port,
    compatPort,
  }
}
