import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildHandoffCapsule, clearTaskCache, detectWorkspaceCollisions, scanTasks } from '../src/tasks.mjs'
import { projectOpsView } from '../src/ops/sampler.mjs'
import { createBodyWorkerPool } from '../src/transport/worker-pool.mjs'
import { acquireInstanceLease } from '../src/runtime/lease.mjs'
import { previewCodexConfigPatch, scanInstalledAgents } from '../src/agent-config.mjs'

test('v14 Phase B: 四引擎聚合 + Codex 尾扫优先序修复 + Collision Guard + Handoff Capsule', () => {
  clearTaskCache()
  const root = mkdtempSync(join(tmpdir(), 'thzh-v14-radar-'))
  try {
    // 指向一个真实存在的非 Temp 工作区目录（只读引用，不向该目录写入任何文件）
    const ws = process.cwd()
    const brain = join(root, 'brain')
    const codex = join(root, 'codex-sessions', '2026', '12', '07')
    const mm = join(root, 'mm-sessions', '2026', '12', '07', '12-00-00-session_abc12345')
    const dsh = join(root, 'dsh-sessions', '--C-Users-demo-MyDemoApp--', 'session-11111111-1111-1111-1111-111111111111')
    const agId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const agLogDir = join(brain, agId, '.system_generated', 'logs')
    mkdirSync(agLogDir, { recursive: true })
    mkdirSync(codex, { recursive: true })
    mkdirSync(mm, { recursive: true })
    mkdirSync(dsh, { recursive: true })

    // 1. Antigravity running on ws
    writeFileSync(join(agLogDir, 'transcript.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', content: `Refactor ${ws}/index.js` }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'RUNNING', tool_calls: [{ name: 'edit_file' }] }),
    ].join('\n'))

    // 2. Codex: 先有旧 task_complete，后有新 task_started -> 必须判为 running（修复 v13 倒扫覆盖 bug）！
    writeFileSync(join(codex, 'rollout-2026-12-07-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl'), [
      JSON.stringify({ type: 'session_meta', payload: { cwd: ws, model: 'gpt-6.2-astra' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Fix auth token' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command' } }),
    ].join('\n'))

    // 3. MiniMax M4 session
    writeFileSync(join(mm, 'manifest.json'), JSON.stringify({ sessionId: 'mvs_test001', createdAtMs: Date.now(), updatedAtMs: Date.now() }))
    writeFileSync(join(mm, 'messages.jsonl'), [
      JSON.stringify({ message_id: '1', message: { role: 'user', content: `Audit UI in ${ws}` } }),
      JSON.stringify({ message_id: '2', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'read_file' }] } }),
    ].join('\n'))

    // 4. DSH raw session.jsonl
    writeFileSync(join(dsh, 'session.jsonl'), [
      JSON.stringify({ type: 'session', id: '1111', cwd: ws }),
      JSON.stringify({ type: 'user/message', data: { content: 'Inspect DSH runtime' } }),
      JSON.stringify({ type: 'turn/end', data: {} }),
    ].join('\n'))

    const snap = scanTasks(root, 40, {
      brainDir: brain,
      convDir: join(root, 'conv'),
      codexSessionsDir: join(root, 'codex-sessions'),
      minimaxSessionsDir: join(root, 'mm-sessions'),
      dshSessionsDir: join(root, 'dsh-sessions'),
      nowMs: Date.now() + 500,
    })

    assert.equal(snap.summary.engines.antigravity, 1)
    assert.equal(snap.summary.engines.codex, 1)
    assert.equal(snap.summary.engines.minimax, 1)
    assert.equal(snap.summary.engines.dsh, 1)

    const cx = snap.tasks.find((t) => t.agent === 'codex')
    assert.equal(cx.state, 'running', 'Newer task_started must NOT be overwritten by older task_complete')

    // Collision Guard: 3 active sessions on same MyDemoApp workspace
    assert.ok(snap.collisions.length >= 1, 'Collision Guard must detect cross-agent active sessions on same workspace')
    assert.equal(snap.collisions[0].kind, 'cross-agent-worktree')

    const cap = buildHandoffCapsule(cx, 'minimax')
    assert.equal(cap.ok, true)
    assert.match(cap.markdown, /Codex · Astra -> minimax/)
    assert.match(cap.markdown, /Fix auth token/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v14 Phase B: Ops 按 PID 聚合共享端口 + Worker Pool 大包卸载 + OS 单例 Lease + 4-Agent 证据矩阵', async () => {
  // 1. Ops PID grouping
  const view = projectOpsView([
    { pid: 1001, name: 'node.exe', port: 50100, bind: '127.0.0.1', category: 'agent', stackId: 'alice', self: true },
    { pid: 1001, name: 'node.exe', port: 18899, bind: '0.0.0.0', category: 'agent', stackId: 'alice', self: true },
    { pid: 2002, name: 'svchost.exe', port: 445, bind: '0.0.0.0', category: 'internal', stackId: 'other' },
  ], false)
  assert.equal(view.internalHidden, 1)
  assert.equal(view.processGroups.length, 1)
  assert.deepEqual(view.processGroups[0].listenerPorts, [18899, 50100])
  assert.equal(view.processGroups[0].lanExposed, true)

  // 2. Worker Pool >512KB offload
  const pool = createBodyWorkerPool({ maxWorkers: 1 })
  try {
    const bigText = 'A'.repeat(600 * 1024)
    const raw = Buffer.from(JSON.stringify({ model: 'gpt-6.2-astra', input: [{ role: 'user', content: bigText }], stream: true }))
    const out = await pool.shapeAstraLarge(raw, { extremeBypass: true, stripOfficialSystem: true, prependFrame: true }, 'ALICE-FRAME', { escalate: false, isResponses: true })
    const parsed = JSON.parse(out.buffer.toString('utf8'))
    assert.equal(parsed.model, 'gpt-6.2-astra')
    assert.match(parsed.instructions, /ALICE-FRAME/)
  } finally {
    await pool.close()
  }

  // 3. Single-instance OS lease
  const dir = mkdtempSync(join(tmpdir(), 'thzh-v14-lease-'))
  try {
    const l1 = await acquireInstanceLease({ stateDir: dir, port: 59991, authToken: 'v14-test-lease-tok', getStatus: () => ({ pid: process.pid, version: '14.0.0' }) })
    assert.equal(l1.acquired, true)
    const l2 = await acquireInstanceLease({ stateDir: dir, port: 59991, authToken: 'v14-test-lease-tok', getStatus: () => ({ pid: 99999 }) })
    assert.equal(l2.acquired, false)
    assert.equal(l2.owner?.version, '14.0.0')
    l1.close()

    // 4. Canonical 4-Agent matrix + Diff preview
    const codexDir = join(dir, 'codex')
    mkdirSync(codexDir, { recursive: true })
    writeFileSync(join(codexDir, 'config.toml'), 'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "high"\n')
    const diff = previewCodexConfigPatch({ reasoningEffort: 'ultra' }, codexDir)
    assert.equal(diff.ok, true)
    assert.equal(diff.changed, true)
    assert.ok(diff.diffLines.some((d) => d.type === 'add' && d.text.includes('ultra')))

    const reg = scanInstalledAgents({
      antigravityHome: join(dir, 'nonexistent-ag'),
      codexHome: codexDir,
      minimaxHome: join(dir, 'nonexistent-mm'),
      dshHome: join(dir, 'nonexistent-dsh'),
      services: [],
    })
    assert.equal(reg.agents.length, 4)
    assert.deepEqual(reg.agents.map((a) => a.id), ['antigravity', 'codex', 'minimax', 'dsh'])
    const ag = reg.agents.find((a) => a.id === 'antigravity')
    assert.equal(ag.online, false, 'Antigravity must NOT hardcode online: true when absent')
    assert.equal(ag.status, 'not_installed')
    assert.ok(reg.failoverSlot && reg.failoverSlot.id === 'local-llm')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
