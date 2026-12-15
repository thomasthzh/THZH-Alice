import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'

import {
  groupActivityMessages,
  listAntigravityArtifacts,
  parseTaskChecklist,
  readAntigravityArtifact,
  readThreadMessages,
  searchThreadTranscripts,
} from '../src/radar/thread-reader.mjs'
import { getWorkspaceChanges, getWorkspaceFileDiff, isSafeRepoRelPath, listWorkspaceFiles } from '../src/radar/thread-git.mjs'
import { createThreadActionBridge } from '../src/radar/codex-bridge.mjs'
import { clearTaskCache, resolveThreadSource, scanTasks } from '../src/radar/index.mjs'
import { startAliceProxy } from '../src/proxy.mjs'

test('v22.0 thread-reader: parses all 4 engines (Codex dedup + pagination, AG artifacts, DSH zstd board, MiniMax) & search', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v22-reader-'))
  try {
    // 1. Codex dual-format (event_msg + duplicate response_item) + turn_context + activity grouping + reverse pagination
    const codexFile = join(dir, 'rollout-2026-12-16-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl')
    const codexLines = [
      JSON.stringify({ type: 'session_meta', payload: { cwd: dir, model: 'gpt-6.3-astra' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'xhigh' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T04:00:01Z', payload: { type: 'user_message', message: '请检查 T3 Code 三栏会话工作台架构' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-16T04:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请检查 T3 Code 三栏会话工作台架构' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T04:00:02Z', payload: { type: 'exec_command_end', exit_code: 0 } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T04:00:03Z', payload: { type: 'patch_apply_end', success: true } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T04:00:04Z', payload: { type: 'agent_message', message: '三栏工作台已完成设计，支持 Diff 抽屉与实时续跑。' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-16T04:00:04Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '三栏工作台已完成设计，支持 Diff 抽屉与实时续跑。' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T04:00:05Z', payload: { type: 'task_complete' } }),
    ]
    writeFileSync(codexFile, codexLines.join('\n') + '\n', 'utf8')
    const codexRes = readThreadMessages({ id: 'codex:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', engine: 'codex', logPath: codexFile })
    assert.equal(codexRes.ok, true)
    assert.equal(codexRes.model, 'gpt-6.3-astra')
    assert.equal(codexRes.effort, 'xhigh')
    assert.equal(codexRes.turnStatus, 'closed')
    // Must deduplicate response_item against event_msg and collapse 2 activities into 1 group -> 3 messages total (me, activity_group, agent)
    assert.equal(codexRes.messages.length, 3)
    assert.equal(codexRes.messages[0].role, 'me')
    assert.equal(codexRes.messages[1].role, 'activity_group')
    assert.equal(codexRes.messages[1].count, 2)
    assert.equal(codexRes.messages[2].role, 'agent')

    // 2. Antigravity transcript (<USER_REQUEST> stripping) + task.md checklist + artifacts
    const agDir = join(dir, 'ag-11111111-1111-1111-1111-111111111111')
    mkdirSync(join(agDir, '.system_generated', 'logs'), { recursive: true })
    const agLog = join(agDir, '.system_generated', 'logs', 'transcript.jsonl')
    writeFileSync(agLog, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'prefix\n<USER_REQUEST>\n实现任务看板重构\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>' }),
      JSON.stringify({ type: 'VIEW_FILE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'read_file' }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '已接通 Antigravity 文档与进度清单。' }),
    ].join('\n') + '\n', 'utf8')
    writeFileSync(join(agDir, 'task.md'), '# 任务清单\n- [x] 完成后端解析器\n- [/] 联调前端 UI\n- [ ] 打包发布\n', 'utf8')
    writeFileSync(join(agDir, 'implementation_plan.md'), '# 实施计划\n采用 T3 Code 三栏布局。', 'utf8')

    const agRes = readThreadMessages({ id: 'ag-1', engine: 'antigravity', logPath: agLog, brainDir: agDir })
    assert.equal(agRes.ok, true)
    assert.equal(agRes.messages[0].text, '实现任务看板重构')
    assert.equal(agRes.artifacts.length, 2)
    assert.equal(agRes.artifacts[0].checklist.done, 1)
    assert.equal(agRes.artifacts[0].checklist.running, 1)
    assert.equal(agRes.artifacts[0].checklist.total, 3)
    const artDoc = readAntigravityArtifact(agDir, 'implementation_plan.md')
    assert.equal(artDoc.ok, true)
    assert.match(artDoc.content, /T3 Code/)
    assert.equal(readAntigravityArtifact(agDir, '../secret.txt').ok, false)

    // 3. DSH Harness (both plain jsonl and native Node zstd .jsonl.zstd)
    const dshRaw = [
      JSON.stringify({ type: 'session', cwd: dir }),
      JSON.stringify({ type: 'turn/start', data: { turn: 1 } }),
      JSON.stringify({ type: 'user/message', data: { role: 'user', content: '核查 DSH 交付物与轮次账本' } }),
      JSON.stringify({ type: 'todo/write', data: { todos: [{ status: 'completed', content: '拉取仓代码' }, { status: 'in_progress', content: '验证单测' }] } }),
      JSON.stringify({ type: 'deliverables/presented', data: { turn: 1, files: [{ path: 'src/radar/thread-reader.mjs', description: '反向游标阅读器' }] } }),
      JSON.stringify({ type: 'step/start', data: { turn: 1 } }),
      JSON.stringify({ type: 'tool/call', data: { turn: 1, name: 'run_command' } }),
      JSON.stringify({ type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'DSH 账本校验通过。' }] }, usage: { inputTokens: 1200, outputTokens: 340 } } }),
      JSON.stringify({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
    ].join('\n') + '\n'
    const dshPath = typeof zlib.zstdCompressSync === 'function'
      ? join(dir, 'session.v4.jsonl.zstd')
      : join(dir, 'session.jsonl')
    writeFileSync(dshPath, typeof zlib.zstdCompressSync === 'function' ? zlib.zstdCompressSync(Buffer.from(dshRaw, 'utf8')) : dshRaw)
    const dshRes = readThreadMessages({ id: 'dsh:1', engine: 'dsh', logPath: dshPath })
    assert.equal(dshRes.ok, true)
    assert.equal(dshRes.harness.doneTodos, 1)
    assert.equal(dshRes.harness.totalTodos, 2)
    assert.equal(dshRes.harness.deliverables[0].name, 'thread-reader.mjs')
    assert.equal(dshRes.harness.turns[0].input, 1200)

    // 4. MiniMax messages.jsonl + cross-session full-text search
    const mmFile = join(dir, 'messages.jsonl')
    writeFileSync(mmFile, [
      JSON.stringify({ role: 'user', content: '排查 MiniMax M4 长文渲染性能' }),
      JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: '采用增量签名比对避免重复重绘。' }] }),
    ].join('\n') + '\n', 'utf8')
    const mmRes = readThreadMessages({ id: 'minimax:m1', engine: 'minimax', logPath: mmFile })
    assert.equal(mmRes.ok, true)
    assert.equal(mmRes.messages.length, 2)

    const searchRes = searchThreadTranscripts([
      { id: 'codex:1', engine: 'codex', title: 'Codex T3', logPath: codexFile },
      { id: 'minimax:m1', engine: 'minimax', title: 'MiniMax Perf', logPath: mmFile },
    ], '增量签名')
    assert.equal(searchRes.ok, true)
    assert.equal(searchRes.hits.length, 1)
    assert.equal(searchRes.hits[0].taskId, 'minimax:m1')

    // Helper direct assertions
    assert.equal(parseTaskChecklist('- [x] A\n- [ ] B').done, 1)
    assert.equal(listAntigravityArtifacts(agDir).length, 2)
    assert.equal(groupActivityMessages([{ id: 1, role: 'activity', text: 'A', time: '' }, { id: 2, role: 'activity', text: 'B', time: '' }])[0].count, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v22.0 thread-git: blocks sensitive paths and reads real Git changes/diff/@files without PowerShell', async () => {
  assert.equal(isSafeRepoRelPath('src/ui/views/radar.mjs'), true)
  assert.equal(isSafeRepoRelPath('.env'), false)
  assert.equal(isSafeRepoRelPath('config/secret.key'), false)
  assert.equal(isSafeRepoRelPath('certs/server.pem'), false)
  assert.equal(isSafeRepoRelPath('../escape.txt'), false)
  assert.equal(isSafeRepoRelPath('node_modules/pkg/index.js'), false)

  const repo = mkdtempSync(join(tmpdir(), 'thzh-v22-git-'))
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'alice@thzh.local'], { cwd: repo, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'THZH Alice'], { cwd: repo, windowsHide: true })
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'app.js'), 'export const v = 1\n', 'utf8')
    writeFileSync(join(repo, '.env'), 'SECRET=123\n', 'utf8')
    execFileSync('git', ['add', 'src/app.js'], { cwd: repo, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true })

    writeFileSync(join(repo, 'src', 'app.js'), 'export const v = 2\nexport const t3 = true\n', 'utf8')
    writeFileSync(join(repo, 'src', 'newfile.js'), 'console.log("hi")\n', 'utf8')

    const ch = await getWorkspaceChanges(repo)
    assert.equal(ch.ok, true)
    assert.equal(ch.branch, 'main')
    assert.ok(ch.unstaged.files.some((f) => f.name === 'src/app.js' && f.plus >= 2 && f.minus >= 1))
    assert.ok(ch.unstaged.files.some((f) => f.name === 'src/newfile.js' && f.untracked === true))
    assert.equal(ch.unstaged.files.some((f) => f.name.includes('.env')), false)

    const diffOk = await getWorkspaceFileDiff(repo, 'src/app.js')
    assert.equal(diffOk.ok, true)
    assert.match(diffOk.diff, /\+export const t3 = true/)

    const diffBlocked = await getWorkspaceFileDiff(repo, '.env')
    assert.equal(diffBlocked.ok, false)

    const files = await listWorkspaceFiles(repo, 'app')
    assert.equal(files.ok, true)
    assert.equal(files.files[0].name, 'src/app.js')
    assert.equal(files.files[0].code, 'M')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('v22.0 codex-bridge: drives live JSON-RPC turn + interactive command approval + non-Codex safe queue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v22-bridge-'))
  try {
    const rpcLog = []
    const workEvents = []

    const fakeSpawn = () => {
      const child = new EventEmitter()
      child.stdin = new PassThrough()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = () => { child.emit('exit', 0) }

      let buf = ''
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const msg = JSON.parse(line)
          rpcLog.push(msg)
          if (msg.method === 'initialize') {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\n')
          } else if (msg.method === 'thread/resume') {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId }, model: 'gpt-6.3-astra' } }) + '\n')
          } else if (msg.method === 'turn/start') {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_001' } } }) + '\n')
            child.stdout.write(JSON.stringify({ method: 'turn/plan/updated', params: { plan: [{ status: 'inProgress', step: '运行校验' }] } }) + '\n')
            child.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: '正在执行测试…' } }) + '\n')
            child.stdout.write(JSON.stringify({ id: 500, method: 'item/commandExecution/requestApproval', params: { command: ['npm', 'test'] } }) + '\n')
          } else if (msg.id === 500 && msg.result?.decision === 'accept') {
            child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\n')
          }
        }
      })
      return child
    }

    const bridge = createThreadActionBridge({
      stateDir: dir,
      spawnImpl: fakeSpawn,
      onWorkChanged: (taskId, work) => workEvents.push({ taskId, state: work.state, request: work.request, streamText: work.streamText }),
    })

    const codexId = 'codex:12345678-1234-1234-1234-123456789abc'
    const startRes = bridge.sendTurn(
      { id: codexId, engine: 'codex', rawId: '12345678-1234-1234-1234-123456789abc', workspacePath: dir },
      { text: '运行单测', model: 'gpt-6.3-astra', effort: 'high', approval: 'ask' }
    )
    assert.equal(startRes.ok, true)

    await new Promise((r) => setTimeout(r, 80))
    const midWork = bridge.getWork(codexId).work
    assert.equal(midWork.state, 'approval')
    assert.equal(midWork.request, 'npm test')
    assert.match(midWork.streamText, /正在执行测试/)

    const approveRes = bridge.act(codexId, 'accept')
    assert.equal(approveRes.ok, true)

    await new Promise((r) => setTimeout(r, 80))
    const endWork = bridge.getWork(codexId).work
    assert.equal(endWork.state, 'done')
    assert.ok(rpcLog.some((m) => m.method === 'thread/resume'))
    assert.ok(rpcLog.some((m) => m.method === 'turn/start' && m.params.model === 'gpt-6.3-astra'))

    // Non-Codex thread saves safe queued draft without mutating host DB
    const agQueue = bridge.sendTurn({ id: 'ag-uuid', engine: 'antigravity', workspacePath: dir }, { text: '请继续推进第二步' })
    assert.equal(agQueue.ok, true)
    assert.equal(agQueue.queued, true)
    assert.equal(bridge.getWork('ag-uuid').work.state, 'queued')
    assert.equal(bridge.act('ag-uuid', 'clear').ok, true)
    assert.equal(bridge.getWork('ag-uuid').work.state, 'idle')

    bridge.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v22.0 HTTP /__alice/threads/* control plane + Gate 5 zero path leak on /__alice/tasks', async () => {
  clearTaskCache()
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v22-http-'))
  const brainDir = join(dir, 'brain')
  const agId = '44444444-4444-4444-4444-444444444444'
  mkdirSync(join(brainDir, agId, '.system_generated', 'logs'), { recursive: true })
  writeFileSync(join(brainDir, agId, '.system_generated', 'logs', 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '验证 HTTP 线程工作台端点' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '所有 `/__alice/threads/*` 路由已就绪。' }),
  ].join('\n') + '\n', 'utf8')
  writeFileSync(join(brainDir, agId, 'task.md'), '- [x] 完成端点验证\n- [ ] 发布 v22.0\n', 'utf8')

  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const token = 'tok-v22-http-test'

  const proxy = startAliceProxy({
    port: 0,
    proxyUrl: '',
    stateDir,
    logDir: join(dir, 'logs'),
    brainDir,
    convDir: join(dir, 'conv'),
    codexSessionsDir: '',
    minimaxSessionsDir: '',
    dshSessionsDir: '',
    ipcToken: token,
    disableSignals: true,
    disableTokscale: true,
    disableNetworkProbe: true,
  })
  await new Promise((r) => proxy.once('listening', r))
  const base = `http://127.0.0.1:${proxy.address().port}`
  const headers = { 'x-alice-token': token, 'content-type': 'application/json' }

  try {
    // Gate 5 check: /__alice/tasks must NEVER expose internal _source / logPath / brainDir
    const tasksRes = await fetch(`${base}/__alice/tasks`, { headers }).then((r) => r.json())
    assert.equal(tasksRes.tasks.length, 1)
    assert.equal(tasksRes.tasks[0]._source, undefined)
    assert.equal(tasksRes.tasks[0].logPath, undefined)
    assert.equal(tasksRes.tasks[0].brainDir, undefined)
    assert.ok(resolveThreadSource(agId)?.logPath)

    // Unauthorized request must be rejected with 401
    const unauth = await fetch(`${base}/__alice/threads/${agId}/messages`)
    assert.equal(unauth.status, 401)

    // Authorized messages + artifact + search + send(queue)
    const msgRes = await fetch(`${base}/__alice/threads/${agId}/messages`, { headers }).then((r) => r.json())
    assert.equal(msgRes.ok, true)
    assert.equal(msgRes.messages.length, 2)
    assert.equal(msgRes.artifacts.length, 1)

    const artRes = await fetch(`${base}/__alice/threads/${agId}/artifact?name=task.md`, { headers }).then((r) => r.json())
    assert.equal(artRes.ok, true)
    assert.equal(artRes.checklist.done, 1)

    const searchRes = await fetch(`${base}/__alice/threads/search?q=${encodeURIComponent('工作台端点')}`, { headers }).then((r) => r.json())
    assert.equal(searchRes.ok, true)
    assert.equal(searchRes.hits.length, 1)

    const sendRes = await fetch(`${base}/__alice/threads/${agId}/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '下一步执行打包' }),
    }).then((r) => r.json())
    assert.equal(sendRes.ok, true)
    assert.equal(sendRes.queued, true)

    // Direct scanTasks sanity check
    const directSnap = scanTasks(stateDir, 10, { brainDir, convDir: join(dir, 'conv') })
    assert.equal(directSnap.tasks[0]._source, undefined)
  } finally {
    await new Promise((r) => proxy.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})
