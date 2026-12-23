/**
 * THZH：上吧爱丽丝！v22.0 — 实时 Agent 线程驱动桥接器（吸收 AliceIsWatching host/actions.go + T3 Code Server Controller）
 *
 * 能力边界：
 *  1. Codex 线程：通过官方 `codex app-server --listen stdio://`（全程 windowsHide: true，零终端闪烁！）
 *     原生执行 `thread/resume` / `thread/start` -> `turn/start`、`turn/interrupt` 与交互式命令审批 (`accept`/`decline`)，
 *     支持动态选择模型、推理强度 (`low|medium|high|xhigh|ultra|max`)、单轮速度与审批权限 (`read|ask|strict|auto`)；
 *  2. Antigravity / DSH / MiniMax 线程：支持待办反馈草稿排队（`queue`）与一键交接胶囊，绝不破坏宿主数据库。
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { atomicWriteJson, safeLoadJson } from '../state-store.mjs'

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const TURN_TIMEOUT_MS = 10 * 60 * 1000
const APPROVAL_TIMEOUT_MS = 4 * 60 * 1000

/** Windows 安全解析 codex 可执行文件（优先 .exe，避免 npm .cmd 导致 ENOENT 或终端闪窗） */
function resolveCodexCommand(explicitBin = '') {
  if (explicitBin) return { cmd: explicitBin, argsPrefix: [] }
  if (process.platform !== 'win32') return { cmd: 'codex', argsPrefix: [] }
  const dirs = String(process.env.PATH || '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    const exe = join(dir, 'codex.exe')
    if (existsSync(exe)) return { cmd: exe, argsPrefix: [] }
  }
  for (const dir of dirs) {
    const cmdFile = join(dir, 'codex.cmd')
    if (existsSync(cmdFile)) return { cmd: process.env.ComSpec || 'cmd.exe', argsPrefix: ['/d', '/s', '/c', cmdFile] }
  }
  return { cmd: 'codex', argsPrefix: [] }
}

function mapCodexPolicy(approval = 'ask') {
  switch (String(approval || 'ask')) {
    case 'read':
      return { sandbox: 'read-only', approvalPolicy: 'on-request', reviewer: 'user' }
    case 'strict':
      return { sandbox: 'workspace-write', approvalPolicy: 'untrusted', reviewer: 'user' }
    case 'auto':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request', reviewer: 'auto_review' }
    case 'ask':
    default:
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request', reviewer: 'user' }
  }
}

export function createThreadActionBridge({ stateDir = '', onWorkChanged, onThreadCreated, codexBin = '', spawnImpl = spawn } = {}) {
  const works = new Map() // taskId -> work record
  const queueFile = stateDir ? join(stateDir, 'thread-feedback-queue.json') : ''
  const queuedDrafts = queueFile ? safeLoadJson(queueFile, () => ({})) : {}

  const persistQueue = () => {
    if (!queueFile) return
    try { atomicWriteJson(queueFile, queuedDrafts) } catch {}
  }

  const publicWork = (taskId) => {
    const w = works.get(taskId)
    if (!w) {
      const q = queuedDrafts[taskId]
      if (q) {
        return {
          state: 'queued',
          note: q.note || '已加入待交接队列（可在原 IDE 继续或一键复制）',
          text: q.text || '',
          createdAt: q.createdAt || 0,
          stoppable: false,
        }
      }
      return { state: 'idle', note: '', stoppable: false }
    }
    return {
      state: w.state,
      note: w.note,
      plan: w.plan || '',
      activeModel: w.activeModel || '',
      effort: w.effort || '',
      approval: w.approval || '',
      request: w.request || '',
      review: w.review || '',
      deadline: w.deadline || 0,
      stoppable: Boolean(w.stoppable),
      streamText: w.streamText || '',
      threadId: w.threadId || '',
      updatedAt: w.updatedAt || Date.now(),
    }
  }

  const emit = (taskId) => {
    onWorkChanged?.(taskId, publicWork(taskId))
  }

  const runCodexAppServerTurn = ({ taskId, threadId = '', workspacePath, text, model = '', effort = '', speed = '', approval = 'ask', isNew = false }) => {
    const prev = works.get(taskId)
    if (prev && (prev.state === 'running' || prev.state === 'approval')) {
      return { ok: false, error: '当前线程已有轮次正在运行，请等待完成或先点击中断' }
    }
    if (!workspacePath || !existsSync(workspacePath)) {
      return { ok: false, error: '缺少有效项目工作区目录，无法启动 Codex 会话' }
    }

    const policy = mapCodexPolicy(approval)
    const nonce = randomBytes(6).toString('hex')
    const rec = {
      nonce,
      state: 'running',
      note: isNew ? '正在通过 codex app-server 创建新线程…' : '正在连接 codex app-server 续跑线程…',
      plan: '',
      activeModel: model || '',
      effort: effort || '',
      approval,
      request: '',
      review: '',
      deadline: 0,
      stoppable: true,
      streamText: '',
      threadId,
      turnId: '',
      updatedAt: Date.now(),
      stopFn: null,
      answerFn: null,
    }
    works.set(taskId, rec)
    emit(taskId)

    let child = null
    let rl = null
    let settled = false
    let approvalTimer = null
    let turnTimer = null
    const stderrBuf = []
    let stderrBytes = 0
    const MAX_STDERR_BYTES = 4096

    const killChildTree = (proc) => {
      if (!proc) return
      if (process.platform === 'win32' && Number.isInteger(proc.pid) && proc.pid > 0) {
        try {
          execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, () => {})
          return
        } catch {}
      }
      try { proc.kill() } catch {}
    }

    const finish = (state, note) => {
      if (settled) return
      settled = true
      if (approvalTimer) { clearTimeout(approvalTimer); approvalTimer = null }
      if (turnTimer) { clearTimeout(turnTimer); turnTimer = null }
      rec.state = state
      rec.note = note
      rec.stoppable = false
      rec.request = ''
      rec.deadline = 0
      rec.stopFn = null
      rec.answerFn = null
      rec.updatedAt = Date.now()
      try { rl?.close() } catch {}
      try { child?.stdin?.end() } catch {}
      killChildTree(child)
      emit(taskId)
    }

    try {
      const resolved = resolveCodexCommand(codexBin)
      child = spawnImpl(resolved.cmd, [...resolved.argsPrefix, 'app-server', '--listen', 'stdio://'], {
        cwd: workspacePath,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      if (child?.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => {
          const text = String(chunk || '')
          stderrBuf.push(text)
          stderrBytes += text.length
          while (stderrBytes > MAX_STDERR_BYTES && stderrBuf.length > 0) {
            stderrBytes -= stderrBuf.shift().length
          }
        })
      }
    } catch (e) {
      finish('error', `无法拉起 codex CLI：${e?.message || '请确认已安装 codex 并登录'}`)
      return { ok: false, error: rec.note, work: publicWork(taskId) }
    }

    turnTimer = setTimeout(() => {
      finish('error', '本轮执行超过 10 分钟已自动超时停止')
    }, TURN_TIMEOUT_MS)
    turnTimer.unref?.()

    const sendRpc = (obj) => {
      try {
        if (child?.stdin?.writable) child.stdin.write(JSON.stringify(obj) + '\n')
      } catch {}
    }

    rec.stopFn = () => {
      if (rec.threadId && rec.turnId) {
        rec.note = '正在发送中断信号…'
        rec.updatedAt = Date.now()
        emit(taskId)
        sendRpc({ id: 90, method: 'turn/interrupt', params: { threadId: rec.threadId, turnId: rec.turnId } })
        setTimeout(() => finish('stopped', '已中断当前轮次'), 1500).unref?.()
      } else {
        finish('stopped', '已取消启动')
      }
    }

    let step = 1
    let resolvedThreadId = threadId
    rl = createInterface({ input: child.stdout, crlfDelay: Infinity })

    rl.on('line', (line) => {
      if (settled || !line.trim()) return
      let msg
      try { msg = JSON.parse(line) } catch { return }

      // 1. 服务端通知事件
      if (msg.method && msg.id === undefined) {
        const p = msg.params || {}
        if (msg.method === 'turn/plan/updated' && Array.isArray(p.plan)) {
          const done = p.plan.filter((s) => s.status === 'completed').length
          const active = p.plan.find((s) => s.status === 'inProgress')?.step || ''
          rec.plan = active ? `${done}/${p.plan.length} · ${active.slice(0, 72)}` : `${done}/${p.plan.length}`
          rec.updatedAt = Date.now()
          emit(taskId)
        } else if (msg.method === 'item/started') {
          const t = p.item?.type
          if (t === 'commandExecution') rec.note = '正在执行项目命令…'
          else if (t === 'fileChange') rec.note = '正在修改项目文件…'
          else if (t === 'mcpToolCall') rec.note = '正在调用 MCP 工具…'
          else if (t === 'agentMessage') rec.note = '正在生成回复…'
          rec.updatedAt = Date.now()
          emit(taskId)
        } else if (msg.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
          rec.streamText = (rec.streamText + p.delta).slice(-8000)
          rec.updatedAt = Date.now()
          emit(taskId)
        } else if (msg.method === 'turn/completed') {
          const st = p.turn?.status || 'completed'
          if (st === 'completed') finish('done', '本轮已完成，会话正文已同步')
          else if (st === 'interrupted') finish('stopped', '已中断当前轮次')
          else finish('error', p.turn?.error?.message || '本轮执行失败')
        }
        return
      }

      // 2. 服务端发起的交互式审批请求（命令执行放行/拒绝）
      if (msg.method && msg.id !== undefined) {
        const p = msg.params || {}
        if (msg.method === 'item/commandExecution/requestApproval') {
          const cmdText = Array.isArray(p.command) ? p.command.join(' ') : String(p.command || p.reason || '请求执行命令')
          rec.state = 'approval'
          rec.request = cmdText.slice(0, 320)
          rec.note = '等待你审批命令执行'
          rec.deadline = Date.now() + APPROVAL_TIMEOUT_MS
          rec.answerFn = (decision) => {
            if (approvalTimer) { clearTimeout(approvalTimer); approvalTimer = null }
            const dec = decision === 'accept' ? 'accept' : 'decline'
            rec.state = 'running'
            rec.request = ''
            rec.deadline = 0
            rec.answerFn = null
            rec.note = dec === 'accept' ? '已批准，继续执行…' : '已拒绝该命令，继续处理…'
            rec.updatedAt = Date.now()
            emit(taskId)
            sendRpc({ id: msg.id, result: { decision: dec } })
          }
          approvalTimer = setTimeout(() => {
            rec.answerFn?.('decline')
          }, APPROVAL_TIMEOUT_MS)
          approvalTimer.unref?.()
          emit(taskId)
        } else {
          // 其他未授权交互请求默认安全拒绝，避免卡死进程
          sendRpc({ id: msg.id, result: { decision: 'decline' } })
        }
        return
      }

      // 3. 响应我方按步骤发出的 RPC 请求
      if (msg.id === step) {
        if (msg.error) {
          finish('error', msg.error.message || 'Codex app-server 返回错误')
          return
        }
        const res = msg.result || {}
        if (step === 1) {
          sendRpc({ method: 'initialized' })
          if (isNew || !UUID_RE.test(resolvedThreadId)) {
            step = 2
            sendRpc({
              id: 2,
              method: 'thread/start',
              params: {
                cwd: workspacePath,
                sandbox: policy.sandbox,
                approvalPolicy: policy.approvalPolicy,
                approvalsReviewer: policy.reviewer,
                ...(model ? { model } : {}),
              },
            })
          } else {
            step = 2
            sendRpc({
              id: 2,
              method: 'thread/resume',
              params: {
                threadId: resolvedThreadId,
                cwd: workspacePath,
                sandbox: policy.sandbox,
                approvalPolicy: policy.approvalPolicy,
                approvalsReviewer: policy.reviewer,
                persistExtendedHistory: true,
              },
            })
          }
        } else if (step === 2) {
          resolvedThreadId = res.thread?.id || res.threadId || resolvedThreadId
          rec.threadId = resolvedThreadId
          if (res.model && !rec.activeModel) rec.activeModel = String(res.model)
          if (isNew && resolvedThreadId) {
            onThreadCreated?.({ taskId: `codex:${resolvedThreadId}`, threadId: resolvedThreadId, workspacePath })
          }
          step = 3
          const turnParams = {
            threadId: resolvedThreadId,
            input: [{ type: 'text', text, text_elements: [] }],
          }
          if (model) turnParams.model = model
          if (effort) turnParams.effort = effort
          if (speed && speed !== 'default') turnParams.serviceTierForTurn = speed
          rec.note = '已提交新轮次，等待模型响应…'
          rec.updatedAt = Date.now()
          emit(taskId)
          sendRpc({ id: 3, method: 'turn/start', params: turnParams })
        } else if (step === 3) {
          rec.turnId = res.turn?.id || ''
          rec.note = '模型已开始处理…'
          rec.updatedAt = Date.now()
          emit(taskId)
          step = 4
        }
      }
    })

    child.on('error', (err) => {
      finish('error', `codex CLI 启动失败 (${err?.code || err?.message || 'ENOENT'})，请确认本机已安装 codex`)
    })
    child.on('exit', (code) => {
      if (!settled) {
        finish(code === 0 ? 'done' : 'error', code === 0 ? '轮次已结束' : `codex app-server 退出 (code ${code ?? -1})`)
      }
    })

    sendRpc({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'thzh_alice_t3', title: 'THZH-Alice T3 Workspace', version: '22.0' } },
    })

    return { ok: true, work: publicWork(taskId) }
  }

  return {
    getWork(taskId) {
      return { ok: true, taskId, work: publicWork(taskId) }
    },

    sendTurn(source, { text = '', model = '', effort = '', speed = '', approval = 'ask' } = {}) {
      const cleanText = String(text || '').trim()
      if (!cleanText || cleanText.length > 12000) {
        return { ok: false, error: '请输入 1~12000 字的指令或反馈内容' }
      }
      if (!source || !source.id) {
        return { ok: false, error: '未找到目标会话线程' }
      }
      if (source.engine === 'codex') {
        const rawUuid = source.rawId || source.id.replace(/^codex:/, '')
        return runCodexAppServerTurn({
          taskId: source.id,
          threadId: rawUuid,
          workspacePath: source.workspacePath,
          text: cleanText,
          model,
          effort,
          speed,
          approval,
          isNew: false,
        })
      }
      // Antigravity / DSH / MiniMax：安全排队草稿 + 交接提示（不破坏第三方 IDE 内部私有 DB）
      queuedDrafts[source.id] = {
        text: cleanText,
        engine: source.engine,
        note: source.engine === 'antigravity'
          ? '已保存反馈排队草稿（已复制/可一键切回 Antigravity 续接）'
          : '已保存待交接草稿（可一键复制到对应 Agent 窗口）',
        createdAt: Date.now(),
      }
      persistQueue()
      emit(source.id)
      return { ok: true, queued: true, work: publicWork(source.id) }
    },

    createNewThread({ workspacePath = '', text = '', model = '', effort = '', speed = '', approval = 'ask' } = {}) {
      const cleanText = String(text || '').trim()
      if (!cleanText || cleanText.length > 12000) {
        return { ok: false, error: '请输入首轮任务提示词' }
      }
      const tempId = `codex:new_${Date.now().toString(36)}`
      const r = runCodexAppServerTurn({
        taskId: tempId,
        threadId: '',
        workspacePath,
        text: cleanText,
        model,
        effort,
        speed,
        approval,
        isNew: true,
      })
      return { ...r, tempTaskId: tempId }
    },

    act(taskId, action = '') {
      const act = String(action || '').toLowerCase()
      const w = works.get(taskId)
      if (act === 'stop' || act === 'cancel') {
        if (w?.stopFn) {
          w.stopFn()
          return { ok: true, work: publicWork(taskId) }
        }
        if (queuedDrafts[taskId]) {
          delete queuedDrafts[taskId]
          persistQueue()
          emit(taskId)
          return { ok: true, work: publicWork(taskId) }
        }
        return { ok: false, error: '当前没有运行中的轮次或排队草稿' }
      }
      if (act === 'accept' || act === 'decline') {
        if (w?.state === 'approval' && typeof w.answerFn === 'function') {
          w.answerFn(act)
          return { ok: true, work: publicWork(taskId) }
        }
        return { ok: false, error: '当前没有待审批的命令请求' }
      }
      if (act === 'clear') {
        works.delete(taskId)
        if (queuedDrafts[taskId]) {
          delete queuedDrafts[taskId]
          persistQueue()
        }
        emit(taskId)
        return { ok: true, work: publicWork(taskId) }
      }
      return { ok: false, error: `未知操作: ${action}` }
    },

    dispose() {
      for (const [, w] of works) {
        try { w.stopFn?.() } catch {}
      }
      works.clear()
    },
  }
}
