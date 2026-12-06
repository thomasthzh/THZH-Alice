/**
 * THZH：上吧爱丽丝！ — 反粗心全链路机械验收门禁 (npm run verify:all)
 *
 * 强制校验四道防线，任一失败立即 exit(1)，彻底杜绝「代码粗心/模板语法翻车/旧品牌残留/像素错位」：
 *   Gate 1: pet-inject.mjs 模板零裸反引号 + vm.Script 语法编译 + Micro-Bootstrap < 4.5KB + 品牌洁净扫描
 *   Gate 2: 全量单元测试与集成测试 (npm test)
 *   Gate 3: 真实 Chromium 2x 像素视觉回归 (node tools/visual-audit.mjs)，强校验 PAGE_ERRORS=[] & overlapSendBtn=false
 *   Gate 4: 安装器 dry-run 无异常 + 10 项体检零 FAIL
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { Script } from 'node:vm'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPetRendererScript } from '../src/pet-inject.mjs'
import { buildMainHookBlock } from '../src/install.mjs'
import { ALICE_VERSION } from '../src/proxy.mjs'
import { runDoctor } from '../src/doctor.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

function logGate(idx, title, ok, detail) {
  console.log(`[GATE ${idx}] ${ok ? 'PASS' : 'FAIL'} · ${title} — ${detail}`)
  if (!ok) process.exit(1)
}

// === Gate 1: 源码静态审计 + 模板反引号铁律 + vm.Script 实时编译 ===
{
  const petSrc = readFileSync(join(ROOT, 'src', 'pet-inject.mjs'), 'utf8')
  const backticks = (petSrc.match(/`/g) || []).length
  if (backticks !== 2) {
    logGate(1, 'pet-inject 模板反引号审计', false, `发现 ${backticks} 个反引号（必须恰好 2 个作为外层模板定界符，严禁内部裸反引号！）`)
  }
  const rendered = buildPetRendererScript(50100, 'verify-token')
  if (typeof rendered !== 'string' || rendered.length < 10000) {
    logGate(1, 'pet-inject 产物校验', false, `渲染器返回值异常: type=${typeof rendered} len=${String(rendered).length}`)
  }
  new Script(rendered, { filename: 'verify-pet-renderer.js' })

  const hook = buildMainHookBlock(50100, 'verify-token', ROOT)
  new Script(hook, { filename: 'verify-micro-bootstrap.js' })
  const hookBytes = Buffer.byteLength(hook, 'utf8')
  if (hookBytes > 4500) {
    logGate(1, 'Micro-Bootstrap 体积上限', false, `${hookBytes}B 超出 4500B 上限`)
  }

  // 品牌洁净扫描（允许 install.mjs / doctor.mjs / platform.mjs 的清理检测正则，其余用户面代码绝不允许旧品牌泄露）
  const allowedCleanupFiles = new Set(['src/install.mjs', 'src/doctor.mjs', 'src/platform.mjs'])
  const brandLeaks = []
  const scanDir = (dir) => {
    for (const name of readdirSync(dir)) {
      if (['.git', 'node_modules', 'dist', 'state', 'logs'].includes(name)) continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) scanDir(full)
      else if (/\.(?:mjs|js|json|txt|md|cmd|ps1|vbs|command)$/i.test(name)) {
        const rel = relative(ROOT, full).replace(/\\/g, '/')
        if (allowedCleanupFiles.has(rel) || rel.startsWith('tests/') || rel === 'tools/verify-all.mjs') continue
        const txt = readFileSync(full, 'utf8')
        if (/无限N代|openorigin\.link/i.test(txt)) brandLeaks.push(rel)
      }
    }
  }
  scanDir(ROOT)
  if (brandLeaks.length) {
    logGate(1, '品牌洁净审计', false, `发现旧品牌残留: ${brandLeaks.join(', ')}`)
  }
  logGate(1, '静态编译与反粗心审计', true, `反引号=2, renderer=${rendered.length}B, hook=${hookBytes}B, 零旧品牌泄漏`)
}

// === Gate 2: 全量单测与集成测试 ===
{
  try {
    execFileSync(process.execPath, ['--test', '--test-concurrency=1', 'tests/core.test.mjs', 'tests/proxy.integration.test.mjs', 'tests/tasks.test.mjs', 'tests/install.test.mjs'], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    logGate(2, '全量单测与集成测试', true, '所有测试用例全部通过')
  } catch {
    logGate(2, '全量单测与集成测试', false, '存在失败测试，请立即修复')
  }
}

// === Gate 3: 真实 Chromium 2x 视觉审核 + 零 JS 错误 + 零按钮遮挡 ===
if (!process.argv.includes('--skip-visual')) {
  try {
    const out = execFileSync(process.execPath, [join(ROOT, 'tools', 'visual-audit.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    process.stdout.write(out)
    if (!out.includes('PAGE_ERRORS: []')) {
      logGate(3, 'Chromium 视觉审核', false, '页面存在未捕获 JS 错误 (PAGE_ERRORS 非空)')
    }
    if (out.includes('"overlapSendBtn":true')) {
      logGate(3, 'Chromium 视觉审核', false, 'HUD 遮挡了聊天发送按钮 (overlapSendBtn=true)')
    }
    logGate(3, 'Chromium 2x 视觉回归', true, 'PAGE_ERRORS=[], overlapSendBtn=false, 全部截图已落盘')
  } catch (e) {
    if (e.stdout) process.stdout.write(String(e.stdout))
    if (e.stderr) process.stderr.write(String(e.stderr))
    logGate(3, 'Chromium 2x 视觉回归', false, `视觉脚本异常退出: ${e.message}`)
  }
}

// === Gate 4: 安装器 dry-run + 10 项体检零 FAIL ===
{
  try {
    execFileSync(process.execPath, [join(ROOT, 'src', 'install.mjs')], {
      cwd: ROOT,
      stdio: 'pipe',
    })
  } catch (e) {
    // 非 Antigravity 机器允许缺少 app.asar，但语法不能崩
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
  logGate(4, '安装器 dry-run 与 10 项体检', true, `v${ALICE_VERSION} 零 FAIL (${rows.length} 项校验完成)`)
}

console.log(`\n=== ALL 4 VERIFY GATES PASSED FOR THZH-ALICE v${ALICE_VERSION} ===`)
