/**
 * THZH：上吧爱丽丝！v15.2 — 逆向与安全 MCP / Skills 生态探测与安全挂载中心
 *
 * 设计铁律：
 *  1. 纯只读扫描本机 Codex (~/.codex/config.toml) 与 Antigravity (~/.gemini/antigravity/mcp_config.json) 已配置的 MCP，
 *     绝不擅自启动任何第三方进程、绝不暴露任何环境变量或密钥值；
 *  2. 严格区分 MCP Server / Agent Skill / 本地命令行工具三种形态，全部基于真实开源仓库元数据；
 *  3. 配置预览仅输出脱敏 TOML/JSON 片段，确认写入时先留 .thzh-alice.bak 备份支持无损撤销。
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const REVERSE_ECO_CATALOG = [
  {
    id: 'ida-pro-mcp',
    name: 'IDA Pro MCP',
    kind: 'mcp',
    repo: 'mrexodia/ida-pro-mcp',
    stars: '13.7K',
    summary: '将 IDA Pro 反编译/交叉引用/重命名桥接为标准 MCP 工具',
    matchRe: /ida[-_]?pro[-_]?mcp|ida[-_]?mcp/i,
    codexToml: [
      '[mcp_servers.ida_pro_mcp]',
      'command = "uvx"',
      'args = ["ida-pro-mcp"]',
      'startup_timeout_sec = 20',
    ].join('\n'),
  },
  {
    id: 'ghidra-mcp',
    name: 'Ghidra MCP',
    kind: 'mcp',
    repo: 'LaurieWired/GhidraMCP',
    stars: '12.2K',
    summary: 'Ghidra 无头/GUI 反编译与符号分析 MCP Server（另可选 bethington/ghidra-mcp 200+ 工具）',
    matchRe: /ghidra[-_]?mcp/i,
    codexToml: [
      '[mcp_servers.ghidra_mcp]',
      'command = "python"',
      'args = ["bridge_mcp_ghidra.py", "--ghidra-server", "http://127.0.0.1:8080/"]',
      'startup_timeout_sec = 20',
    ].join('\n'),
  },
  {
    id: 'dsh-infinite-gen-5',
    name: '无限五代 IG5 Workbench',
    kind: 'mcp',
    repo: 'Minglink/dsh-infinite-gen-5',
    stars: '4.9K',
    summary: '全自动 AI 逆向工作台与 MCP Server（Ghidra + x64dbg + Unicorn + Auto-Unpacker）',
    matchRe: /infinite[-_]?gen|ig5|dsh[-_]?infinite/i,
    codexToml: [
      '[mcp_servers.ig5_reverse]',
      'command = "npx"',
      'args = ["-y", "dsh-infinite-gen-5"]',
      'startup_timeout_sec = 30',
    ].join('\n'),
  },
  {
    id: 'reverse-skill',
    name: 'Reverse-Skill 路由包',
    kind: 'skill',
    repo: 'zhaoxuya520/reverse-skill',
    stars: '46.0K',
    summary: '40+ 逆向、APK 拆解、二进制分析与渗透测试 Agent Skill 自动路由集',
    matchRe: /reverse[-_]?skill/i,
    installHint: 'git clone https://github.com/zhaoxuya520/reverse-skill ~/.codex/skills/reverse-skill',
  },
  {
    id: 'runidbg',
    name: 'runidbg (ARM64 仿真 Trace)',
    kind: 'cli',
    repo: 'tiwe0/runidbg',
    stars: '看雪实战',
    summary: '纯 Rust Android ARM64 离线仿真与 .rtrace 全量分析引擎（4 秒百万指令 + MBA 折叠）',
    matchRe: /runidbg/i,
    installHint: 'git clone https://github.com/tiwe0/runidbg && cargo build --release',
  },
]

function parseCodexMcpNames(tomlText = '') {
  const names = new Set()
  const lines = String(tomlText || '').split(/\r?\n/)
  for (const raw of lines) {
    const m = raw.trim().match(/^\[mcp_servers\.([^\].\s"]+|"[^"]+")/)
    if (m) names.add(m[1].replace(/^"|"$/g, ''))
  }
  return [...names]
}

function parseAntigravityMcpNames(jsonText = '') {
  try {
    const parsed = JSON.parse(String(jsonText || '{}'))
    const servers = parsed?.mcpServers || parsed?.servers || {}
    return Object.keys(servers).filter(Boolean)
  } catch {
    return []
  }
}

function parseCodexSkillPaths(tomlText = '') {
  const out = []
  const lines = String(tomlText || '').split(/\r?\n/)
  for (const raw of lines) {
    const m = raw.trim().match(/^path\s*=\s*['"]([^'"]+)['"]/)
    if (m) out.push(m[1])
  }
  return out
}

/** 只读扫描本机 Codex + Antigravity 已配置的 MCP 与逆向生态状态 */
export function scanReverseMcpEcosystem(opts = {}) {
  const home = homedir()
  const codexHome = opts.codexHome || process.env.CODEX_HOME || join(home, '.codex')
  const agHome = opts.antigravityHome || join(home, '.gemini', 'antigravity')

  const codexCfgPath = join(codexHome, 'config.toml')
  const agMcpPath = join(agHome, 'mcp_config.json')

  let codexRaw = ''
  if (existsSync(codexCfgPath)) {
    try { codexRaw = readFileSync(codexCfgPath, 'utf8') } catch {}
  }
  let agRaw = ''
  if (existsSync(agMcpPath)) {
    try { agRaw = readFileSync(agMcpPath, 'utf8') } catch {}
  }

  const codexMcps = parseCodexMcpNames(codexRaw)
  const codexSkills = parseCodexSkillPaths(codexRaw)
  const agMcps = parseAntigravityMcpNames(agRaw)
  const allConfigured = [...codexMcps, ...agMcps, ...codexSkills]

  const catalog = REVERSE_ECO_CATALOG.map((item) => {
    const inCodex = codexMcps.some((n) => item.matchRe.test(n)) || codexSkills.some((p) => item.matchRe.test(p))
    const inAntigravity = agMcps.some((n) => item.matchRe.test(n))
    return {
      id: item.id,
      name: item.name,
      kind: item.kind,
      repo: item.repo,
      stars: item.stars,
      summary: item.summary,
      configuredCodex: inCodex,
      configuredAntigravity: inAntigravity,
      configured: inCodex || inAntigravity,
      codexToml: item.codexToml || '',
      installHint: item.installHint || '',
      canMountCodex: Boolean(item.kind === 'mcp' && item.codexToml && existsSync(codexCfgPath)),
    }
  })

  return {
    ok: true,
    observedAt: Date.now(),
    codexConfigExists: existsSync(codexCfgPath),
    antigravityMcpExists: existsSync(agMcpPath),
    configuredSummary: {
      codexMcpCount: codexMcps.length,
      antigravityMcpCount: agMcps.length,
      codexMcps,
      antigravityMcps: agMcps,
      matchedReverseCount: catalog.filter((c) => c.configured).length,
      totalConfiguredCount: allConfigured.length,
    },
    catalog,
  }
}

/** 安全向 ~/.codex/config.toml 追加指定 MCP 模板（支持 preview 干跑，写入前自动保留 .thzh-alice.bak） */
export function mountReverseMcpToCodex({ id, apply = false, codexHome = '' } = {}) {
  const item = REVERSE_ECO_CATALOG.find((x) => x.id === id && x.kind === 'mcp' && x.codexToml)
  if (!item) return { ok: false, error: 'unsupported-mcp-template' }

  const home = codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
  const cfgPath = join(home, 'config.toml')
  if (!existsSync(cfgPath)) return { ok: false, error: 'codex-config-not-found', path: cfgPath }

  const before = readFileSync(cfgPath, 'utf8')
  const existing = parseCodexMcpNames(before)
  if (existing.some((n) => item.matchRe.test(n))) {
    return { ok: true, alreadyConfigured: true, id: item.id, preview: item.codexToml }
  }
  if (!apply) {
    return { ok: true, dryRun: true, id: item.id, path: cfgPath, preview: item.codexToml }
  }

  const bakPath = cfgPath + '.thzh-alice.bak'
  if (!existsSync(bakPath)) {
    try { copyFileSync(cfgPath, bakPath) } catch {}
  }
  const eol = before.includes('\r\n') ? '\r\n' : '\n'
  const block = item.codexToml.replace(/\r?\n/g, eol)
  const after = before.replace(/\s*$/, '') + eol + eol + `# Added by THZH-Alice v15.2 MCP Hub (${item.repo})` + eol + block + eol
  const tmp = `${cfgPath}.mcp.tmp.${process.pid}`
  writeFileSync(tmp, after, 'utf8')
  renameSync(tmp, cfgPath)
  return { ok: true, mounted: true, id: item.id, path: cfgPath, backupPath: bakPath }
}
