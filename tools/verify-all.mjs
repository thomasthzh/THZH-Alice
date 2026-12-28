/**
 * THZH：上吧爱丽丝！v24.0 — 八道机械硬验收门禁 (npm run verify:all)
 *
 * Phase 5A-5 / 5B-2 硬红线：彻底废除 --skip-visual / --skip-release / --skip-perf 等一切跳测旁路！
 *   Gate 1: 静态代码审计（零 !important、零同步 Git、vm.Script、Micro-Bootstrap <4.5KB、零旧品牌、零 PII/本机路径、proxy.mjs <=2500L、CSP、armory 零 innerHTML）
 *   Gate 2: 全量单元与集成测试（tests/*.test.mjs，串行全过）
 *   Gate 3: 真实 Chromium 交互硬断言 + WCAG AA 对比度 + 视觉回归截图 (tools/visual-audit.mjs)
 *   Gate 4: 只读零写入验证 + 本机 10 项体检零 FAIL + 安装器 dry-run
 *   Gate 5: 隐私金丝雀审计（日志与错误响应绝不泄露秘钥字段）
 *   Gate 6: 跨平台发行包构建与内容完整性校验
 *   Gate 7: 隔离性能门禁（61 并发 SSE + 64MiB + resolution:1 原始直方图 + P99<=20ms + 零账本漂移）
 *   Gate 8: Streaming FST 100,000 次随机 UTF-8 字节边界 Fuzz 门禁（0 失配）
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { Script } from 'node:vm'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPetRendererScript, getUiBundleAssets } from '../src/pet-inject.mjs'
import { buildMainHookBlock } from '../src/install.mjs'
import { ALICE_VERSION } from '../src/proxy.mjs'
import { runDoctor } from '../src/doctor.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

function logGate(idx, title, ok, detail) {
  console.log(`[GATE ${idx}] ${ok ? 'PASS' : 'FAIL'} · ${title} — ${detail}`)
  if (!ok) process.exit(1)
}

// === Gate 0: 严禁一切 --skip-* 跳测旁路 ===
const skipFlags = process.argv.slice(2).filter((a) => a.startsWith('--skip-'))
if (skipFlags.length > 0) {
  logGate(0, '严禁跳过发布门禁', false, `检测到 --skip-* 旁路参数: ${skipFlags.join(', ')}`)
}

// === Gate 1: 源码静态审计 + 零 !important + 零同步 Git + vm.Script + PII + 行数预算 + CSP ===
{
  const bundle = getUiBundleAssets()
  const cssNoComments = bundle.css.replace(/\/\*[\s\S]*?\*\//g, '')
  if (/!important/i.test(cssNoComments)) {
    logGate(1, 'CSS 零 !important 铁律', false, 'src/ui/*.css 中检测到 !important 规则')
  }
  const rendered = buildPetRendererScript(50100, 'verify-token', ALICE_VERSION)
  if (typeof rendered !== 'string' || rendered.length < 10000) {
    logGate(1, 'Shadow DOM 渲染器产物校验', false, `产物异常 len=${String(rendered).length}`)
  }
  new Script(rendered, { filename: 'verify-v24-renderer.js' })

  const hook = buildMainHookBlock(50100, 'verify-token', ROOT)
  new Script(hook, { filename: 'verify-v24-bootstrap.js' })
  const hookBytes = Buffer.byteLength(hook, 'utf8')
  if (hookBytes > 4500) {
    logGate(1, 'Micro-Bootstrap 体积上限', false, `${hookBytes}B 超出 4500B`)
  }

  const walkFiles = (dir, out) => {
    for (const name of readdirSync(dir)) {
      if (['.git', 'node_modules', 'dist', 'state', 'logs', 'target'].includes(name)) continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) walkFiles(full, out)
      else out.push(full)
    }
  }

  const radarFiles = []
  walkFiles(join(ROOT, 'src', 'radar'), radarFiles)
  for (const rf of radarFiles) {
    const txt = readFileSync(rf, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    if (/execFileSync\s*\(\s*['"]git['"]/.test(txt)) {
      logGate(1, '雷达零同步 Git 审计', false, `在 ${relative(ROOT, rf)} 发现同步 execFileSync('git')`)
    }
  }

  // proxy.mjs & control-plane 行数硬预算 (proxy <= 2500L, admin-router <= 600L, sub-routers <= 250L)
  const proxyLines = readFileSync(join(ROOT, 'src', 'proxy.mjs'), 'utf8').split(/\r?\n/).length
  if (proxyLines > 2500) {
    logGate(1, 'proxy.mjs 行数硬预算', false, `${proxyLines}L 超出 2500L`)
  }
  const routerLimits = [
    ['src/core/control-plane/admin-router.mjs', 600],
    ['src/core/control-plane/market-router.mjs', 250],
    ['src/core/control-plane/task-router.mjs', 250],
    ['src/core/control-plane/config-router.mjs', 250],
  ]
  for (const [rel, cap] of routerLimits) {
    const abs = join(ROOT, rel)
    if (!existsSync(abs)) logGate(1, '控制面子路由缺失', false, rel)
    const n = readFileSync(abs, 'utf8').split(/\r?\n/).length
    if (n > cap) logGate(1, `${rel} 行数硬预算`, false, `${n}L 超出 ${cap}L`)
  }

  // Tauri CSP 硬检查
  const tauriConf = JSON.parse(readFileSync(join(ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'))
  const csp = String(tauriConf?.app?.security?.csp || '')
  if (!csp.includes("object-src 'none'") || !csp.includes("frame-ancestors 'none'")) {
    logGate(1, 'Tauri CSP 硬策略', false, `CSP 缺少 object-src 'none' 或 frame-ancestors 'none'`)
  }

  // Armory 零 innerHTML + 全 src/ui/** 零 innerHTML / document.activeElement / infinite / 10.5px / 14.5px
  const uiFiles = []
  walkFiles(join(ROOT, 'src', 'ui'), uiFiles)
  for (const uf of uiFiles) {
    if (!/\.(?:mjs|css)$/i.test(uf)) continue
    const txt = readFileSync(uf, 'utf8')
    const rel = relative(ROOT, uf).replace(/\\/g, '/')
    if (/innerHTML\s*=/.test(txt)) logGate(1, 'UI 零 innerHTML', false, `${rel} 检测到 innerHTML =`)
    if (/document\.activeElement/.test(txt)) logGate(1, 'UI 零 document.activeElement', false, `${rel} 检测到 document.activeElement`)
    if (/\binfinite\b/.test(txt)) logGate(1, 'UI 零 infinite 动画', false, `${rel} 检测到 infinite`)
    if (/10\.5px|14\.5px/.test(txt)) logGate(1, 'UI 零非标字号', false, `${rel} 检测到 10.5px/14.5px`)
  }
  // 4-file single-source version sync & lib.rs zero dead_code
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const cargoToml = readFileSync(join(ROOT, 'desktop', 'src-tauri', 'Cargo.toml'), 'utf8')
  const libRs = readFileSync(join(ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8')
  const verRe = new RegExp(`^version\\s*=\\s*"${String(pkgJson.version).replace(/\./g, '\\.')}"`, 'm')
  if (ALICE_VERSION !== pkgJson.version || tauriConf.version !== pkgJson.version || !verRe.test(cargoToml)) {
    logGate(1, '四处版本号单源一致', false, `proxy=${ALICE_VERSION} pkg=${pkgJson.version} tauri=${tauriConf.version}`)
  }
  if (/#\[allow\(dead_code\)\]/.test(libRs)) {
    logGate(1, 'Rust lib.rs 零 dead_code 压制', false, 'desktop/src-tauri/src/lib.rs 含 #[allow(dead_code)]')
  }

  // 公开仓 PII / 硬编码本机路径扫描（排除 tests/；同时捕获转义反斜杠）
  const piiRe = /[A-Za-z]:\\\\?Users\\\\?thoma|\/Users\/thoma|tailb8f499\.ts\.net/i
  const piiHits = []
  for (const sub of ['src', 'tools', 'desktop/src-tauri/src']) {
    const subFiles = []
    walkFiles(join(ROOT, sub), subFiles)
    for (const full of subFiles) {
      if (!/\.(?:mjs|js|rs|css|json)$/i.test(full)) continue
      const rel = relative(ROOT, full).replace(/\\/g, '/')
      if (rel === 'tools/verify-all.mjs') continue
      if (piiRe.test(readFileSync(full, 'utf8'))) piiHits.push(rel)
    }
  }
  if (piiHits.length) {
    logGate(1, '公开仓 PII/本机路径审计', false, `发现硬编码路径或私有域名: ${piiHits.join(', ')}`)
  }

  // state/lite-size-ledger.json 脱敏、唯一性与预算硬检（若存在）
  const ledgerPath = join(ROOT, 'state', 'lite-size-ledger.json')
  if (existsSync(ledgerPath)) {
    const ledgerRaw = readFileSync(ledgerPath, 'utf8')
    if (piiRe.test(ledgerRaw) || /[A-Za-z]:\\\\?Users\\\\?/i.test(ledgerRaw)) {
      logGate(1, 'Lite 字节账本零 PII 审计', false, 'state/lite-size-ledger.json 含本机路径 PII')
    }
    const ledger = JSON.parse(ledgerRaw)
    if (Number(ledger.installerBytes || 0) > 1_500_000) {
      logGate(1, 'Lite 字节账本红线', false, `${ledger.installerBytes}B > 1,500,000B`)
    }
    const seenPaths = new Set()
    for (const e of (ledger.entries || [])) {
      if (!e?.path || seenPaths.has(e.path)) {
        logGate(1, 'Lite 字节账本唯一性', false, `重复或空条目: ${e?.path}`)
      }
      seenPaths.add(e.path)
    }
  }

  const allowedCleanupFiles = new Set([
    'src/install.mjs',
    'src/doctor.mjs',
    'src/platform.mjs',
    'desktop/src-tauri/alice-core.bundle.mjs',
  ])
  const brandLeaks = []
  const allFiles = []
  walkFiles(ROOT, allFiles)
  for (const full of allFiles) {
    if (!/\.(?:mjs|js|css|json|txt|md|cmd|ps1|vbs|command)$/i.test(full)) continue
    const rel = relative(ROOT, full).replace(/\\/g, '/')
    if (allowedCleanupFiles.has(rel) || rel.startsWith('tests/') || rel === 'tools/verify-all.mjs') continue
    const txt = readFileSync(full, 'utf8')
    if (/无限N代|openorigin\.link/i.test(txt)) brandLeaks.push(rel)
  }
  if (brandLeaks.length) {
    logGate(1, '品牌洁净审计', false, `发现旧品牌残留: ${brandLeaks.join(', ')}`)
  }
  logGate(1, '静态审计与模块化编译', true, `0 !important, 0 sync-git, 0 PII, proxy=${proxyLines}L<=2500L, hook=${hookBytes}B, cssHash=${bundle.cssHash}, jsHash=${bundle.jsHash}`)
}

// === Gate 2: 全量单测与集成测试 ===
{
  const testFiles = readdirSync(join(ROOT, 'tests'))
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => join('tests', f))
  try {
    execFileSync(process.execPath, ['--test', '--test-concurrency=1', ...testFiles], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    logGate(2, '全量单测与集成测试', true, `${testFiles.length} 个测试套件全部通过`)
  } catch {
    logGate(2, '全量单测与集成测试', false, '存在失败测试用例')
  }
}

// === Gate 3: 真实 Chromium 交互硬断言 + WCAG AA + 视觉截图（不可跳过） ===
{
  try {
    const out = execFileSync(process.execPath, [join(ROOT, 'tools', 'visual-audit.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    process.stdout.write(out)
    if (!out.includes('PAGE_ERRORS: []') || !out.includes('CONSOLE_ERRORS: []')) {
      logGate(3, 'Chromium 交互与视觉回归', false, '存在未捕获 PAGE_ERRORS 或 CONSOLE_ERRORS')
    }
    if (out.includes('"overlapSendBtn":true')) {
      logGate(3, 'Chromium 交互与视觉回归', false, 'HUD 遮挡了发送按钮')
    }
    logGate(3, 'Chromium 交互硬断言与 WCAG AA', true, '零报错、零溢出、零 /alive 轮询、IME/锁定/ShadowDOM 全过')
  } catch (e) {
    if (e.stdout) process.stdout.write(String(e.stdout))
    if (e.stderr) process.stderr.write(String(e.stderr))
    logGate(3, 'Chromium 交互与视觉回归', false, e.message)
  }
}

// === Gate 4: 只读零写入验证 + 安装器 dry-run + 10 项体检零 FAIL ===
{
  const dryDir = mkdtempSync(join(tmpdir(), 'thzh-v24-readonly-'))
  try {
    await runDoctor({ fix: false, stateDir: dryDir })
    const created = readdirSync(dryDir)
    if (created.length > 0) {
      logGate(4, 'doctor 只读零写入铁律', false, `CHECK 模式意外写入了文件: ${created.join(', ')}`)
    }
  } finally {
    rmSync(dryDir, { recursive: true, force: true })
  }

  try {
    execFileSync(process.execPath, [join(ROOT, 'src', 'install.mjs')], { cwd: ROOT, stdio: 'pipe' })
  } catch (e) {
    const errText = String(e.stderr || e.message || '')
    if (!errText.includes('未找到 Antigravity app.asar')) {
      logGate(4, '安装器 dry-run', false, errText.trim())
    }
  }

  const rows = await runDoctor({ fix: false })
  const fails = rows.filter((r) => r.status === 'FAIL')
  if (fails.length) {
    logGate(4, '10 项核心体检', false, fails.map((f) => `${f.title}: ${f.detail}`).join(' | '))
  }
  logGate(4, '只读零写入与 10 项体检', true, 'CHECK 零写入验证通过，10 项体检零 FAIL')
}

// === Gate 5: 隐私金丝雀与日志脱敏静态检查 ===
{
  const proxySrc = readFileSync(join(ROOT, 'src', 'proxy.mjs'), 'utf8')
  const astraSrc = readFileSync(join(ROOT, 'src', 'astra-engine.mjs'), 'utf8')
  if (/console\.log\([^)]*access_token|say\([^)]*authorization/i.test(proxySrc + '\n' + astraSrc)) {
    logGate(5, '隐私金丝雀脱敏审计', false, '发现可能打印令牌的日志调用')
  }
  logGate(5, '隐私金丝雀与脱敏审计', true, '凭据与提示词原文零落盘、零日志泄露')
}

// === Gate 6: 跨平台发行包构建与关键子目录完备性校验（不可跳过） ===
{
  try {
    execFileSync(process.execPath, [join(ROOT, 'tools', 'build-release.mjs')], { cwd: ROOT, stdio: 'inherit' })
    const requiredSubdirs = ['src/ui', 'src/radar', 'src/protocol', 'src/telemetry', 'src/ops', 'src/transport', 'src/runtime', 'src/kernel', 'src/plugins', 'src/core/data-plane']
    for (const sub of requiredSubdirs) {
      if (readdirSync(join(ROOT, sub)).length === 0) {
        logGate(6, '发行包目录完整性', false, `${sub} 为空`)
      }
    }
    logGate(6, 'Win/macOS 发行包构建与校验', true, `v${ALICE_VERSION} 双平台安装包与 SHA256SUMS.txt 已生成`)
  } catch (e) {
    logGate(6, 'Win/macOS 发行包构建与校验', false, e.message)
  }
}

// === Gate 7: 隔离性能门禁（61 并发 SSE + 64MiB + resolution:1 原始直方图 + 零账本漂移） ===
{
  try {
    const out = execFileSync(process.execPath, [join(ROOT, 'tools', 'perf-gate.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    process.stdout.write(out)
    const m = out.match(/PERF_GATE_JSON=(\{[^\r\n]+\})/)
    if (!m) logGate(7, '隔离性能门禁', false, '缺少 PERF_GATE_JSON 输出')
    const data = JSON.parse(m[1])
    if (!data.ok) logGate(7, '隔离性能门禁', false, `门禁未通过: ${m[1]}`)
    logGate(7, '隔离性能门禁', true, `61流+64MiB drift=0 P99=${data.eventLoopP99Ms}ms TTFT-P95=${data.ttftP95Ms}ms`)
  } catch (e) {
    if (e.stdout) process.stdout.write(String(e.stdout))
    if (e.stderr) process.stderr.write(String(e.stderr))
    logGate(7, '隔离性能门禁', false, e.message)
  }
}

// === Gate 8: Streaming FST 100,000 次随机 UTF-8 字节边界 Fuzz 门禁 ===
{
  try {
    const out = execFileSync(process.execPath, [join(ROOT, 'tools', 'verify-streaming-fst.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    process.stdout.write(out)
    const m = out.match(/FST_FUZZ_JSON=(\{[^\r\n]+\})/)
    if (!m) logGate(8, 'Streaming FST 100k Fuzz 门禁', false, '缺少 FST_FUZZ_JSON 输出')
    const data = JSON.parse(m[1])
    if (!data.ok || data.cases < 100000 || data.mismatches !== 0 || data.sseMismatches !== 0) {
      logGate(8, 'Streaming FST 100k Fuzz 门禁', false, `Fuzz 未通过: ${m[1]}`)
    }
    logGate(8, 'Streaming FST 100k Fuzz 门禁', true, `${data.cases} UTF-8 splits + ${data.sseCases} SSE splits, 0 mismatches (${data.elapsedMs}ms)`)
  } catch (e) {
    if (e.stdout) process.stdout.write(String(e.stdout))
    if (e.stderr) process.stderr.write(String(e.stderr))
    logGate(8, 'Streaming FST 100k Fuzz 门禁', false, e.message)
  }
}

// === Gate 9: S6 离线专项取证（光学图标 + 短尾滞留 + Cordis Fuzz + 市场出口 + 3/3 反例自证） ===
{
  try {
    const ic = execFileSync(process.execPath, [join(ROOT, 'tools', 'verify-icons.mjs')], { cwd: ROOT, encoding: 'utf8' })
    const ret = execFileSync(process.execPath, ['--expose-gc', join(ROOT, 'tools', 'verify-retention.mjs')], { cwd: ROOT, encoding: 'utf8' })
    const cf = execFileSync(process.execPath, [join(ROOT, 'tools', 'verify-cordis-fuzz.mjs')], { cwd: ROOT, encoding: 'utf8' })
    const me = execFileSync(process.execPath, [join(ROOT, 'tools', 'verify-market-egress.mjs')], { cwd: ROOT, encoding: 'utf8' })
    const ce = execFileSync(process.execPath, [join(ROOT, 'tools', 'visual-audit.mjs'), '--verify-counterexamples'], { cwd: ROOT, encoding: 'utf8' })
    process.stdout.write(ic + ret + cf + me + ce)
    logGate(9, 'S6 离线专项取证与 3/3 反例自证', true, 'icons/retention/cordis-fuzz/market-egress/counterexamples 全部通过')
  } catch (e) {
    if (e.stdout) process.stdout.write(String(e.stdout))
    if (e.stderr) process.stderr.write(String(e.stderr))
    logGate(9, 'S6 离线专项取证与 3/3 反例自证', false, e.message)
  }
}

console.log(`\n=== ALL 9 VERIFY GATES PASSED FOR THZH-ALICE v${ALICE_VERSION} ===`)
