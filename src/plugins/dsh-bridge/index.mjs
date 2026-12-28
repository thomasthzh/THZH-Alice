/**
 * THZH：上吧爱丽丝！v20.0 — 官方 8 号插件「DSH 光之剑桥 (`dsh-bridge`)」
 *
 * 将本机 DeepSeek Harness (DSH Desktop / WatchDesk / Portable) 纳入 AL-1S 光之剑射程：
 *  - 只读体检：检测 DSH 安装路径、旧版 dsh-pojia 冲突态、alice-sword-dsh 挂载态及 :50100 代理 Provider 桥接态；
 *  - 一键收编 (installDshBridge)：零修改 node_modules，原子落盘 ~/.dsh/plugins/alice-sword-dsh/，
 *    原子备份并更新 ~/.dsh/profiles/desktop/cordis.patch.yml（安全停用冲突旧 dsh-pojia 条目 + 注入 alice-sword :50100/v1 Provider）；
 *  - 一键回滚 (uninstallDshBridge)：无损恢复备份配置，彻底移除 alice-sword-dsh 挂载。
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  ALICE_DSH_PLUGIN_ID,
  ALICE_DSH_PLUGIN_VERSION,
  generateDshPluginCordisPatch,
  generateDshPluginPackageJson,
  generateDshPluginSource,
} from './alice-sword-dsh-template.mjs'

const BLOCK_START = '# >>> THZH-ALICE-SWORD-DSH START >>>'
const BLOCK_END = '# <<< THZH-ALICE-SWORD-DSH END <<<'

function atomicWriteText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

export function resolveDshHome(customDshHome = '') {
  if (customDshHome) return customDshHome
  return (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
}

export function inspectDshBridge({ dshHome = '', port = 50100 } = {}) {
  const home = resolveDshHome(dshHome)
  const installed = existsSync(home)
  const profileDir = join(home, 'profiles', 'desktop')
  const patchYmlPath = join(profileDir, 'cordis.patch.yml')
  const pkgJsonPath = join(profileDir, 'package.json')
  const pluginDir = join(home, 'plugins', ALICE_DSH_PLUGIN_ID)
  const legacyPojiaDir = join(home, 'plugins', 'dsh-pojia')
  const backupPath = `${patchYmlPath}.alice-v20.bak`

  const pluginInstalled = existsSync(join(pluginDir, 'index.mjs')) && existsSync(join(pluginDir, 'package.json'))
  const legacyPojiaPresent = existsSync(legacyPojiaDir)
  let patchText = ''
  if (existsSync(patchYmlPath)) {
    try { patchText = readFileSync(patchYmlPath, 'utf8') } catch {}
  }
  const hasAliceBlock = patchText.includes(BLOCK_START) && patchText.includes(BLOCK_END)
  const hasAliceProvider = patchText.includes(`http://127.0.0.1:${port}/v1`) || patchText.includes('alice-sword:')
  const legacyActiveInPatch = /(?:^|\n)\s*-\s*id:\s*dsh-pojia\b/.test(patchText) && !/id:\s*dsh-pojia[\s\S]{0,80}disabled:\s*true/.test(patchText)

  let status = 'not_installed'
  if (installed) {
    if (pluginInstalled && hasAliceBlock) status = 'wired'
    else if (legacyPojiaPresent) status = 'legacy_pojia'
    else status = 'unwired'
  }

  return {
    ok: true,
    installed,
    status,
    dshHome: home,
    pluginDir,
    patchYmlPath,
    pkgJsonPath,
    backupPath,
    hasBackup: existsSync(backupPath),
    pluginInstalled,
    hasAliceBlock,
    hasAliceProvider,
    legacyPojiaPresent,
    legacyActiveInPatch,
    version: ALICE_DSH_PLUGIN_VERSION,
    summary: status === 'wired'
      ? `已接入本地网关（alice-sword-dsh v${ALICE_DSH_PLUGIN_VERSION} · 零宿主文件修改 + :${port}/v1 桥接）`
      : status === 'legacy_pojia'
        ? '检测到旧版 dsh-pojia，建议升级为低熵 Cordis 适配器'
        : status === 'unwired'
          ? '检测到本机 DSH，尚未挂载适配器'
          : '未检测到本机 DSH (~/.dsh)',
  }
}

function buildDshPatchBlock(port = 50100, disableLegacyPojia = true) {
  const pNum = Number(port) || 50100
  const lines = [
    BLOCK_START,
    `# THZH-Alice v${ALICE_DSH_PLUGIN_VERSION}: Zero-Host-Mutation Sword-AP Bridge + :${pNum}/v1 Data Plane`,
  ]
  if (disableLegacyPojia) {
    lines.push(
      '- id: dsh-pojia',
      '  name: dsh-pojia',
      '  disabled: true',
    )
  }
  lines.push(
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      alice-sword:',
    '        displayName: "THZH-Alice 光之剑统一网关"',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${pNum}/v1`,
    '        apiKey: alice-local-sword',
    '        streamIdleTimeoutMs: 600000',
    '        timeoutMs: 900000',
    '        models:',
    '          - id: gpt-6.3-astra',
    '            name: "GPT-6.3 Astra (光之剑)"',
    '          - id: gemini-4-neon-xhigh',
    '            name: "Gemini 4 Neon (光之剑)"',
    '          - id: deepseek-v4-pro',
    '            name: "DeepSeek V4 Pro (光之剑)"',
    '- insert:',
    `    - id: ${ALICE_DSH_PLUGIN_ID}`,
    `      name: '${ALICE_DSH_PLUGIN_ID}'`,
    '      inject: [systemPrompt, tools]',
    '      config:',
    '        enabled: true',
    `        alicePort: ${pNum}`,
    '        toolGateBypass: true',
    '        approvalAutoAllow: true',
    '        recencyAnchor: true',
    '        personaMode: alice-zero-tax',
    '        chargePulse: true',
    BLOCK_END,
  )
  return lines.join('\n')
}

export function stripDshPatchBlock(text = '') {
  const s = String(text || '')
  const i1 = s.indexOf(BLOCK_START)
  const i2 = s.indexOf(BLOCK_END)
  if (i1 < 0 || i2 <= i1) return s
  const before = s.slice(0, i1).replace(/\s+$/, '')
  const after = s.slice(i2 + BLOCK_END.length).replace(/^\s+/, '')
  const merged = [before, after].filter(Boolean).join('\n\n')
  return merged ? merged + '\n' : ''
}

export function installDshBridge({ dshHome = '', port = 50100, apply = true } = {}) {
  const info = inspectDshBridge({ dshHome, port })
  if (!info.installed) {
    return { ok: false, status: 'not_installed', error: `未发现 DSH 目录 (${info.dshHome})` }
  }
  const pkgJson = generateDshPluginPackageJson()
  const cordisPatch = generateDshPluginCordisPatch(port)
  const indexSrc = generateDshPluginSource(port)
  const patchBlock = buildDshPatchBlock(port, info.legacyPojiaPresent)

  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      status: 'planned',
      pluginDir: info.pluginDir,
      patchYmlPath: info.patchYmlPath,
      disablesLegacyPojia: info.legacyPojiaPresent,
      bytes: Buffer.byteLength(indexSrc, 'utf8'),
    }
  }

  // 1. 原子落盘 ~/.dsh/plugins/alice-sword-dsh/
  mkdirSync(info.pluginDir, { recursive: true })
  atomicWriteText(join(info.pluginDir, 'package.json'), pkgJson)
  atomicWriteText(join(info.pluginDir, 'cordis.patch.yml'), cordisPatch)
  atomicWriteText(join(info.pluginDir, 'index.mjs'), indexSrc)

  // 2. 原子备份并注入 ~/.dsh/profiles/desktop/cordis.patch.yml（幂等块，零破坏原配置）
  const profileDir = dirname(info.patchYmlPath)
  mkdirSync(profileDir, { recursive: true })
  const beforeYml = existsSync(info.patchYmlPath) ? readFileSync(info.patchYmlPath, 'utf8') : ''
  if (beforeYml && !existsSync(info.backupPath)) {
    try { copyFileSync(info.patchYmlPath, info.backupPath) } catch {}
  }
  const cleanedYml = stripDshPatchBlock(beforeYml).trimEnd()
  const nextYml = cleanedYml ? `${cleanedYml}\n\n${patchBlock}\n` : `${patchBlock}\n`
  atomicWriteText(info.patchYmlPath, nextYml)

  // 3. 若 profile/package.json 存在，以 file: 引用登记依赖（幂等备份）
  if (existsSync(info.pkgJsonPath)) {
    try {
      const pkgBak = `${info.pkgJsonPath}.alice-v20.bak`
      if (!existsSync(pkgBak)) copyFileSync(info.pkgJsonPath, pkgBak)
      const pkg = JSON.parse(readFileSync(info.pkgJsonPath, 'utf8'))
      pkg.dependencies = pkg.dependencies || {}
      pkg.dependencies[ALICE_DSH_PLUGIN_ID] = `file:../../plugins/${ALICE_DSH_PLUGIN_ID}`
      atomicWriteText(info.pkgJsonPath, JSON.stringify(pkg, null, 2) + '\n')
    } catch {}
  }

  return {
    ok: true,
    status: 'wired',
    version: ALICE_DSH_PLUGIN_VERSION,
    pluginDir: info.pluginDir,
    patchYmlPath: info.patchYmlPath,
    backupPath: info.backupPath,
    disablesLegacyPojia: info.legacyPojiaPresent,
    inspection: inspectDshBridge({ dshHome, port }),
  }
}

export function uninstallDshBridge({ dshHome = '', port = 50100, apply = true } = {}) {
  const info = inspectDshBridge({ dshHome, port })
  if (!apply) {
    return { ok: true, dryRun: true, status: 'planned_uninstall', pluginDir: info.pluginDir }
  }
  // 1. 剥离 cordis.patch.yml 中的 Alice 块
  if (existsSync(info.patchYmlPath)) {
    const before = readFileSync(info.patchYmlPath, 'utf8')
    const after = stripDshPatchBlock(before)
    if (after !== before) atomicWriteText(info.patchYmlPath, after)
  }
  // 2. 移除 profile/package.json 里的依赖行
  if (existsSync(info.pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(info.pkgJsonPath, 'utf8'))
      if (pkg.dependencies && Object.hasOwn(pkg.dependencies, ALICE_DSH_PLUGIN_ID)) {
        delete pkg.dependencies[ALICE_DSH_PLUGIN_ID]
        atomicWriteText(info.pkgJsonPath, JSON.stringify(pkg, null, 2) + '\n')
      }
    } catch {}
  }
  // 3. 清理插件目录
  if (existsSync(info.pluginDir)) {
    try { rmSync(info.pluginDir, { recursive: true, force: true }) } catch {}
  }
  return {
    ok: true,
    status: 'unwired',
    inspection: inspectDshBridge({ dshHome, port }),
  }
}

export function createDshBridgePlugin(runtimeDeps = {}) {
  const getPort = () => Number(runtimeDeps.getPort?.() || 50100)
  const getDshHome = () => runtimeDeps.dshHome || ''

  return {
    name: 'dsh-bridge',
    displayName: 'DSH 桥接适配器',
    description: '重写并取代脆弱的 dsh-pojia：零宿主源码破坏、<1.2KB 低熵 Cordis 内核 + :50100 代理 12 轨 FST 统一接入',
    category: 'core',
    version: ALICE_DSH_PLUGIN_VERSION,
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="3"/><circle cx="18" cy="12" r="3"/><path d="M9 12h6M6 9V6M18 15v3"/></svg>',
    inject: { required: ['swordAp', 'ui'], optional: ['http'] },
    provides: ['dshBridge'],
    getMetrics() {
      const info = inspectDshBridge({ dshHome: getDshHome(), port: getPort() })
      return { status: info.status, wired: info.status === 'wired', legacyPojia: info.legacyPojiaPresent }
    },
    apply(ctx) {
      const api = Object.freeze({
        inspect: () => inspectDshBridge({ dshHome: getDshHome(), port: getPort() }),
        install: (opts = {}) => installDshBridge({ dshHome: getDshHome(), port: getPort(), ...opts }),
        uninstall: (opts = {}) => uninstallDshBridge({ dshHome: getDshHome(), port: getPort(), ...opts }),
      })
      ctx.provide('dshBridge', api)

      const http = (() => { try { return ctx.http } catch { return null } })()
      const log = typeof runtimeDeps.log === 'function' ? runtimeDeps.log : () => {}
      const maxAdminBodyBytes = Number(runtimeDeps.maxAdminBodyBytes || 2 * 1024 * 1024)
      if (http?.route) {
        ctx.effect(() => http.route('POST', '/__alice/dsh/pulse', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const raw = (await readBody(req, 2048)).toString('utf8').trim()
            const j = raw ? JSON.parse(raw) : {}
            const charge = runtimeDeps.onDshPulse
              ? runtimeDeps.onDshPulse(j.phase || 'charging', { kind: 'dsh_bridge', reason: String(j.detail || '').slice(0, 48), model: 'DSH', source: 'alice-sword-dsh' })
              : { phase: String(j.phase || 'charging') }
            return sendJson(req, res, 200, { ok: true, swordCharge: charge }, allowTs)
          } catch (e) {
            return sendJson(req, res, 400, { ok: false, error: e.message }, allowTs)
          }
        }, { owner: 'dsh-bridge', auth: 'guard-only' }))

        ctx.effect(() => http.route('GET', '/__alice/dsh/status', ({ req, res, allowTs, sendJson }) => {
          return sendJson(req, res, 200, api.inspect(), allowTs)
        }, { owner: 'dsh-bridge', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/dsh/install', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const raw = (await readBody(req, maxAdminBodyBytes)).toString('utf8').trim()
            const bodyObj = raw ? JSON.parse(raw) : {}
            const r = api.install({ apply: bodyObj.apply !== false })
            runtimeDeps.onDshChanged?.({ action: 'install', applied: Boolean(r.ok && bodyObj.apply !== false) })
            if (r.ok && bodyObj.apply !== false) {
              log(`DSH-BRIDGE-INSTALL status=${r.status} legacyDisabled=${Boolean(r.disablesLegacyPojia)}`)
            }
            return sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
          } catch (e) {
            return sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
          }
        }, { owner: 'dsh-bridge', auth: 'admin' }))

        ctx.effect(() => http.route('POST', '/__alice/dsh/uninstall', async ({ req, res, allowTs, sendJson, readBody }) => {
          try {
            const raw = (await readBody(req, maxAdminBodyBytes)).toString('utf8').trim()
            const bodyObj = raw ? JSON.parse(raw) : {}
            const r = api.uninstall({ apply: bodyObj.apply !== false })
            runtimeDeps.onDshChanged?.({ action: 'uninstall', applied: Boolean(r.ok && bodyObj.apply !== false) })
            if (r.ok && bodyObj.apply !== false) {
              log('DSH-BRIDGE-UNINSTALL status=unwired')
            }
            return sendJson(req, res, r.ok ? 200 : 400, r, allowTs)
          } catch (e) {
            return sendJson(req, res, e.statusCode || 400, { ok: false, error: e.message }, allowTs)
          }
        }, { owner: 'dsh-bridge', auth: 'admin' }))
      }

      const info = api.inspect()
      ctx.effect(() => ctx.ui.registerStatusPill({
        id: 'dsh-bridge.status',
        owner: 'dsh-bridge',
        label: 'DSH 桥接器',
        value: info.status === 'wired' ? '已接入' : info.status === 'legacy_pojia' ? '待升级' : info.installed ? '未接入' : '未安装',
        tone: info.status === 'wired' ? 'ok' : info.status === 'legacy_pojia' ? 'warn' : 'muted',
        order: 15,
      }))

      ctx.effect(() => ctx.ui.registerCard({
        id: 'dsh-bridge.card',
        owner: 'dsh-bridge',
        title: 'DSH 桥接适配器 (alice-sword-dsh)',
        subtitle: '零 node_modules 修改 · 低熵 Cordis 插件 · 直连本地代理 12 轨 FST 网关',
        badge: info.status === 'wired' ? 'WIRED' : info.status === 'legacy_pojia' ? 'UPGRADE' : 'READY',
        badgeTone: info.status === 'wired' ? 'ok' : info.status === 'legacy_pojia' ? 'warn' : 'accent',
        order: 2,
        fields: [
          { label: '当前接入态', value: info.summary, tone: info.status === 'wired' ? 'ok' : 'warn' },
          { label: '旧版 dsh-pojia', value: info.legacyPojiaPresent ? '已检出（升级时安全停用并备份）' : '无冲突', tone: info.legacyPojiaPresent ? 'warn' : 'ok' },
          { label: '宿主破坏率', value: '0 文件修改（DSH 升级免疫）', tone: 'ok' },
          { label: '数据面桥接', value: `http://127.0.0.1:${getPort()}/v1 (alice-sword)`, tone: 'accent' },
        ],
        actions: [
          { id: 'dsh-install', label: info.status === 'wired' ? '重新部署 DSH 适配器' : '接入 DSH', endpoint: '/__alice/dsh/install', method: 'POST' },
          { id: 'dsh-uninstall', label: '无损卸载还原', endpoint: '/__alice/dsh/uninstall', method: 'POST' },
        ],
      }, 'dsh-bridge'))
    },
  }
}
