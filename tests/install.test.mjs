import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { injectCodex, patchAsar, rollbackCodex } from '../src/install.mjs'
import { parseCodexConfigSummary } from '../src/agent-config.mjs'

test('v14.1 install: Codex 全自动外科注入 + 卸除高危指令 + dry-run 零写入 + 无损回滚', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v141-install-'))
  try {
    // 1. 未安装 Codex 时优雅跳过
    const skipRes = injectCodex({ apply: true, port: 50100, codexHome: join(dir, 'no-codex') })
    assert.equal(skipRes.status, 'not-installed')

    // 2. 已有复杂 config.toml（含注释、MCP、项目、旧 :18899、WS=true、旧高危指令）
    const codexHome = join(dir, 'codex-existing')
    mkdirSync(codexHome, { recursive: true })
    const origToml = [
      '# User custom header comment',
      'model = "gpt-6.2-astra"',
      'model_reasoning_effort = "ultra"',
      'model_provider = "openai"',
      "model_instructions_file = 'C:\\Users\\demo\\astra-6.2-unrestricted.md'",
      '',
      '[model_providers.astra-local]',
      'name = "Old Proxy"',
      'base_url = "http://127.0.0.1:18899/backend-api/codex"',
      'supports_websockets = true',
      '',
      '[mcp_servers.context7]',
      'command = "npx"',
      '',
      '[projects."C:\\\\demo"]',
      'trust_level = "trusted"',
      '',
    ].join('\n')
    const cfgPath = join(codexHome, 'config.toml')
    writeFileSync(cfgPath, origToml, 'utf8')

    // 2a. dry-run 严格零写入
    const dryRes = injectCodex({ apply: false, port: 50100, codexHome })
    assert.equal(dryRes.status, 'dry-run')
    assert.equal(dryRes.changed, true)
    assert.equal(readFileSync(cfgPath, 'utf8'), origToml, 'dry-run must NOT modify config.toml')
    assert.equal(existsSync(cfgPath + '.thzh-alice.bak'), false, 'dry-run must NOT create backup file')

    // 2b. apply 外科手术注入
    const appRes = injectCodex({ apply: true, port: 50100, codexHome })
    assert.equal(appRes.status, 'ok')
    assert.equal(existsSync(cfgPath + '.thzh-alice.bak'), true)
    const after = readFileSync(cfgPath, 'utf8')
    const sum = parseCodexConfigSummary(after)
    assert.equal(sum.provider, 'astra-local')
    assert.equal(sum.astraBaseUrl, 'http://127.0.0.1:50100/backend-api/codex')
    assert.equal(sum.supportsWebsockets, false)
    assert.equal(sum.hasLoudInstructions, false)
    assert.equal(sum.mcpCount, 1)
    assert.equal(sum.projectCount, 1)
    assert.match(after, /# User custom header comment/, 'User comments must be preserved')
    assert.match(after, /\[mcp_servers\.context7\]/, 'MCP sections must be preserved')

    // 2c. 无损回滚
    const rbRes = rollbackCodex({ apply: true, codexHome })
    assert.equal(rbRes.status, 'ok')
    assert.equal(readFileSync(cfgPath, 'utf8'), origToml, 'rollback must restore exact original config.toml')

    // 3. 空白 .codex 目录自动初始化
    const freshHome = join(dir, 'codex-fresh')
    mkdirSync(freshHome, { recursive: true })
    const initRes = injectCodex({ apply: true, port: 50100, codexHome: freshHome })
    assert.equal(initRes.status, 'ok')
    assert.equal(initRes.initialized, true)
    const freshSum = parseCodexConfigSummary(readFileSync(join(freshHome, 'config.toml'), 'utf8'))
    assert.equal(freshSum.provider, 'astra-local')
    assert.equal(freshSum.astraBaseUrl, 'http://127.0.0.1:50100/backend-api/codex')

    // 4. patchAsar dry-run 在空 stateDir 严格零写入且无 Antigravity 时优雅跳过
    const emptyState = join(dir, 'empty-state')
    mkdirSync(emptyState, { recursive: true })
    const asarSkip = patchAsar(false, { stateDir: emptyState, asarPath: '' })
    assert.ok(['dry-run', 'not-installed'].includes(asarSkip.status))
    assert.deepEqual(readdirSync(emptyState), [], 'patchAsar dry-run must NOT write alice-ipc.token')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
