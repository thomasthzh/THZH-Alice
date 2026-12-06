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
