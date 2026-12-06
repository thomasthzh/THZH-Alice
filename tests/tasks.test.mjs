import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clearTaskCache, detectSessionState, normalizeWorkspacePath, scanTasks } from '../src/tasks.mjs'

function makeSession(brainDir, id, lines, ageMs = 0) {
  const logDir = join(brainDir, id, '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  const tr = join(logDir, 'transcript.jsonl')
  writeFileSync(tr, lines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8')
  const t = new Date(Date.now() - ageMs)
  utimesSync(tr, t, t)
  utimesSync(join(brainDir, id), t, t)
}

test('tasks: detectSessionState 区分明确决策请求与礼貌问句', () => {
  const now = Date.now()
  assert.equal(detectSessionState([{ tool_calls: [{ name: 'ask_question' }] }], now - 1000, now).state, 'asking')
  assert.equal(detectSessionState([{ tool_calls: [{ name: 'notify_user', arguments: { BlockedOnUser: true } }] }], now - 1000, now).state, 'asking')
  // 普通礼貌问句绝不误报 asking
  assert.equal(detectSessionState([{ type: 'PLANNER_RESPONSE', status: 'DONE', content: '已完成修复，需要我帮你提交代码吗？' }], now - 5000, now).state, 'done')
  // 10 分钟内明确决策提问标为 asking，超时自动回落 done
  assert.equal(detectSessionState([{ type: 'PLANNER_RESPONSE', status: 'DONE', content: '请确认是否继续部署生产环境' }], now - 60000, now).state, 'asking')
  assert.equal(detectSessionState([{ type: 'PLANNER_RESPONSE', status: 'DONE', content: '请确认是否继续部署生产环境' }], now - 900000, now).state, 'done')
})

test('tasks: 渐进尾读超过 16KB 大行 + 精确过滤子 Agent + 僵尸状态 TTL 过期', () => {
  clearTaskCache()
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-alice-tasks-'))
  const brainDir = join(tmpDir, 'brain')
  const convDir = join(tmpDir, 'conv')
  const stateDir = join(tmpDir, 'state')
  mkdirSync(brainDir, { recursive: true })
  mkdirSync(convDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  try {
    const idUser = '11111111-1111-4111-8111-111111111111'
    const idSub = '22222222-2222-4222-8222-222222222222'
    const idRun = '33333333-3333-4333-8333-333333333333'

    // 1. 尾部存在 >24KB 超长输出行，仍能通过 64KB 渐进尾读精准解析
    makeSession(brainDir, idUser, [
      { type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>测试超长尾行解析</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'X'.repeat(24000), tool_calls: [{ name: 'ask_question' }] },
    ], 1000)

    // 2. 子 Agent 会话（SYSTEM_MESSAGE 起手、无 USER_INPUT），默认必须过滤
    makeSession(brainDir, idSub, [
      { type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Subagent prompt' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' },
    ], 1000)

    // 3. 正在运行会话：初始 running，在 mtime 不变且推进 120s 后自动退出僵尸 running 状态
    makeSession(brainDir, idRun, [
      { type: 'USER_INPUT', status: 'RUNNING', content: '<USER_REQUEST>编译测试项目</USER_REQUEST>' },
    ], 2000)

    const now1 = Date.now()
    const r1 = scanTasks(stateDir, 1, { brainDir, convDir, nowMs: now1 })
    // limit=1 仅返回 1 条，但 summary 必须反映全量统计（1 running + 1 asking）
    assert.equal(r1.tasks.length, 1)
    assert.equal(r1.summary.running, 1)
    assert.equal(r1.summary.asking, 1)

    const rAll = scanTasks(stateDir, 10, { brainDir, convDir, nowMs: now1 })
    assert.equal(rAll.tasks.some((t) => t.id === idSub), false, '子 Agent 默认不得混入任务雷达')
    assert.equal(rAll.tasks.find((t) => t.id === idUser)?.state, 'asking')
    assert.equal(rAll.tasks.find((t) => t.id === idRun)?.state, 'running')

    // 模拟 120 秒后 mtime 仍未变：TTL 触发复算，running 自动回落为 done
    const rExpired = scanTasks(stateDir, 10, { brainDir, convDir, nowMs: now1 + 120000 })
    assert.equal(rExpired.tasks.find((t) => t.id === idRun)?.state, 'done', '超龄无更新会话不得僵死在 running')
    assert.equal(typeof rExpired.tasks.find((t) => t.id === idRun)?.isRecentDone, 'boolean')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('tasks: 跨平台 Windows + macOS/POSIX 工作区路径规范化', () => {
  const projDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  const normalized = normalizeWorkspacePath('file:///' + projDir.replace(/\\/g, '/'))
  assert.equal(normalized.name, 'THZH-Alice')
  assert.equal(normalized.path, projDir)

  // macOS POSIX 风格路径（在 Windows 宿主机上磁盘不存在时，仍准确提取项目名且 path 安全置空）
  const mac = normalizeWorkspacePath('file:///Users/alice/Projects/DemoMacApp')
  assert.equal(mac.name, 'DemoMacApp')
  assert.equal(mac.path, '')
})

test('tasks v13: 统一聚合 Codex 会话 + 清除死僵尸子代理(>1h) + 过期 asking/ERROR 回收 + 24h 聚焦/归档切换', () => {
  clearTaskCache()
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-alice-tasks-v13-'))
  const brainDir = join(tmpDir, 'brain')
  const convDir = join(tmpDir, 'conv')
  const codexDir = join(tmpDir, 'codex-sessions', '2026', '12', '06')
  const stateDir = join(tmpDir, 'state')
  mkdirSync(brainDir, { recursive: true })
  mkdirSync(convDir, { recursive: true })
  mkdirSync(codexDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  try {
    const now = Date.now()
    // 1. 超过 45 分钟的僵尸 asking -> 自动回落 done
    assert.equal(detectSessionState([{ tool_calls: [{ name: 'ask_question' }] }], now - 60 * 60000, now).state, 'done')
    // 2. 超过 20 分钟的僵尸 ERROR -> 自动回落 done
    assert.equal(detectSessionState([{ status: 'ERROR', type: 'ERROR_MESSAGE' }], now - 30 * 60000, now).state, 'done')

    // 3. 3 小时前的死子代理不得计入活跃子代理计数
    makeSession(brainDir, 'dead0000-0000-4000-8000-000000000001', [
      { type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Old subagent' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' },
    ], 3 * 3600 * 1000)

    // 4. 3 天前的历史归档主会话（默认聚焦 24h 时折叠为 archived）
    makeSession(brainDir, 'a1000000-0000-4000-8000-000000000002', [
      { type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>三天前的老会话</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' },
    ], 72 * 3600 * 1000)

    // 5. Codex rollout-*.jsonl 活跃会话
    const codexFile = join(codexDir, 'rollout-2026-12-06T10-00-00-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl')
    writeFileSync(codexFile, [
      JSON.stringify({ type: 'session_meta', payload: { cwd: 'Z:\\Users\\thoma\\Desktop\\GenMap', model: 'gpt-6.2-astra' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '用 Astra 6.2 排查协议解析器边界问题' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell' } }),
    ].join('\n') + '\n', 'utf8')
    const recentT = new Date(now - 20000)
    utimesSync(codexFile, recentT, recentT)

    const focused = scanTasks(stateDir, 20, { brainDir, convDir, codexSessionsDir: join(tmpDir, 'codex-sessions'), nowMs: now })
    assert.equal(focused.summary.subagents, 0, '超过 1 小时的死子代理不得计入活跃子代理')
    assert.equal(focused.summary.engines.codex, 1, '必须扫描到 Codex · Astra 会话')
    assert.equal(focused.summary.archived, 1, '3 天前的老会话应计入 archived')
    const cx = focused.tasks.find((t) => t.engine === 'codex')
    assert.ok(cx, '默认 24h 聚焦视图必须包含活跃 Codex 会话')
    assert.equal(cx.engineLabel, 'Codex · Astra')
    assert.match(cx.title, /Astra 6\.2/)
    assert.equal(focused.tasks.some((t) => t.id.startsWith('a1000000')), false, '默认不混入 3 天前历史归档')

    const withArch = scanTasks(stateDir, 20, { brainDir, convDir, codexSessionsDir: join(tmpDir, 'codex-sessions'), nowMs: now, includeArchived: true })
    assert.equal(withArch.tasks.some((t) => t.id.startsWith('a1000000')), true, '开启 includeArchived=true 后应展示历史归档')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
