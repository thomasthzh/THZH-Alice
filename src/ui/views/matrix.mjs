/* THZH：上吧爱丽丝！v14 — 视图 04: Canonical 4-Agent 证据矩阵 + Local LLM 兜底条 + 五层破甲控制面 */
import { copyTextSafe, escHtml, fmtAge } from '../dom-patch.mjs'

function agentStatusBadge(a) {
  if (a.status === 'active') return { cls: 'al-pill is-ok', text: '活跃在线' }
  if (a.status === 'ready') return { cls: 'al-pill is-info', text: '凭据就绪' }
  if (a.status === 'needs_auth') return { cls: 'al-pill is-warn', text: '待登录' }
  if (a.status === 'idle') return { cls: 'al-pill', text: '已安装休眠' }
  return { cls: 'al-pill', text: '未安装' }
}

export function createMatrixView({ store, transport }) {
  const root = document.createElement('div')
  root.className = 'al-view-matrix'
  root.style.display = 'flex'
  root.style.flexDirection = 'column'
  root.style.gap = '14px'

  // 1. Canonical 4-Agent 证据矩阵区
  const matrixSection = document.createElement('section')
  const matrixHead = document.createElement('div')
  matrixHead.className = 'al-section-hd'
  matrixHead.innerHTML = `
    <div>
      <h3 class="al-section-title">Canonical 4-Agent 实测证据矩阵</h3>
      <span class="al-section-sub" data-observed>基于本机安装、OAuth 凭据、监听服务与最近会话实测判定（零硬编码假在线）</span>
    </div>
    <button type="button" class="al-btn al-btn-sm" data-act="refresh-agents">刷新探针</button>
  `
  matrixHead.querySelector('[data-act="refresh-agents"]').addEventListener('click', () => transport.refreshAgents())
  const agentGrid = document.createElement('div')
  agentGrid.className = 'al-agent-grid'
  matrixSection.append(matrixHead, agentGrid)
  root.appendChild(matrixSection)

  // 2. 独立基础设施兜底条：Local LLM（固定输入框不重建）
  const failoverCard = document.createElement('section')
  failoverCard.className = 'al-card'
  failoverCard.innerHTML = `
    <div class="al-section-hd">
      <div>
        <h3 class="al-section-title">Pass 3 离线兜底基础设施槽（Local LLM）</h3>
        <span class="al-section-sub">优先于跨云借道（支持 Ollama / vLLM / llama-server OpenAI 兼容端点）</span>
      </div>
      <span class="al-pill" data-fl-status>未配置</span>
    </div>
    <div style="display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) auto;gap:8px;align-items:center">
      <input type="url" class="al-input al-mono" data-fl-url placeholder="http://127.0.0.1:11434/v1/chat/completions" aria-label="Local LLM 接口地址" />
      <input type="text" class="al-input al-mono" data-fl-model placeholder="qwen2.5:14b" aria-label="Local LLM 模型名" />
      <button type="button" class="al-btn al-btn-primary al-btn-sm" data-fl-save>保存兜底槽</button>
    </div>
  `
  const flUrlIn = failoverCard.querySelector('[data-fl-url]')
  const flModelIn = failoverCard.querySelector('[data-fl-model]')
  failoverCard.querySelector('[data-fl-save]').addEventListener('click', async () => {
    const r = await transport.postAction('/__alice/agents/update', {
      agent: 'local-llm',
      baseUrl: flUrlIn.value.trim(),
      model: flModelIn.value.trim() || 'qwen2.5:14b',
    })
    if (r?.ok) {
      store.state.agentsSnap = r
      store.notify('agents')
      store.showToast('已更新 Local LLM 兜底基础设施槽')
    }
  })
  root.appendChild(failoverCard)

  // 3. 五层破甲引擎开关 + Tailscale 手机配对
  const controlCard = document.createElement('section')
  controlCard.className = 'al-card'
  root.appendChild(controlCard)

  // 4. 实时脱敏日志
  const logCard = document.createElement('section')
  logCard.className = 'al-card'
  logCard.innerHTML = `
    <div class="al-section-hd">
      <h3 class="al-section-title">代理内核实时脱敏日志</h3>
      <div style="display:flex;gap:6px">
        <button type="button" class="al-btn al-btn-sm" data-act="reload-core">热重载内核帧</button>
        <button type="button" class="al-btn al-btn-sm" data-act="refresh-logs">刷新日志</button>
      </div>
    </div>
    <div class="al-log-box" data-log-box>等待日志...</div>
  `
  logCard.querySelector('[data-act="reload-core"]').addEventListener('click', async () => {
    const r = await transport.postAction('/__alice/reload', {})
    store.showToast(r?.ok ? `已热重载 (${r.frameBytes}B)` : '热重载失败')
    transport.refreshAlive()
  })
  logCard.querySelector('[data-act="refresh-logs"]').addEventListener('click', () => transport.refreshLogs())
  const logBox = logCard.querySelector('[data-log-box]')
  root.appendChild(logCard)

  let lastAgentsSig = ''
  let lastSettingsSig = ''

  const renderAgentCards = (state) => {
    const snap = state.agentsSnap || { agents: [] }
    const diff = state.ui.codexDiff
    const sig = JSON.stringify([snap.observedAt, snap.agents, diff])
    if (sig === lastAgentsSig) return
    lastAgentsSig = sig

    const obsEl = matrixHead.querySelector('[data-observed]')
    if (obsEl && snap.observedAt) {
      obsEl.textContent = `最近探针观测：${fmtAge(snap.observedAt)} · 全部状态均来自实测证据`
    }

    const agents = Array.isArray(snap.agents) ? snap.agents : []
    agentGrid.innerHTML = agents.map((a) => {
      const st = agentStatusBadge(a)
      let controls = ''
      if (a.id === 'antigravity') {
        const routes = ['native', 'carbon', 'hydrogen']
        controls = `
          <div style="display:flex;gap:4px;flex-wrap:wrap">
            ${routes.map((r) => `<button type="button" class="al-chip ${a.route === r ? 'is-active' : ''}" data-ag-route="${r}">${r}</button>`).join('')}
          </div>
        `
      } else if (a.id === 'codex') {
        const efforts = ['high', 'xhigh', 'ultra', 'persistent']
        const diffHtml = diff && diff.diffLines?.length
          ? `<div class="al-diff-box">${diff.diffLines.map((l) => `<div class="${l.type === 'add' ? 'al-diff-add' : 'al-diff-del'}">${l.type === 'add' ? '+' : '-'} L${l.line}: ${escHtml(l.text)}</div>`).join('')}</div>`
          : ''
        controls = `
          <div style="display:flex;gap:4px;flex-wrap:wrap">
            ${efforts.map((ef) => `<button type="button" class="al-chip ${a.reasoningEffort === ef ? 'is-active' : ''}" data-cx-effort="${ef}">${ef}</button>`).join('')}
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button type="button" class="al-btn al-btn-sm" data-cx-preview="alice-unified">预览统一网关 Diff</button>
            <button type="button" class="al-btn al-btn-primary al-btn-sm" data-cx-gw="alice-unified">切到 :${snap.port || 50100}</button>
            <button type="button" class="al-btn al-btn-sm" data-cx-copy-red>复制 daybreak_red</button>
          </div>
          ${a.hasLoudInstructions ? '<button type="button" class="al-btn al-btn-danger al-btn-sm" data-cx-clear-loud>一键卸载高熵旧指令</button>' : ''}
          ${diffHtml}
        `
      } else if (a.id === 'minimax') {
        const models = ['MiniMax-M3.1-Flash', 'MiniMax-M4']
        controls = `
          <div style="display:flex;gap:4px;flex-wrap:wrap">
            ${models.map((m) => `<button type="button" class="al-chip ${a.fallbackModel === m ? 'is-active' : ''}" data-mm-model="${m}">${m}</button>`).join('')}
          </div>
        `
      } else if (a.id === 'dsh') {
        controls = `<div class="al-mono" style="font-size:11px;color:var(--ink-3)">端口 :${a.port || 19387}${a.pid ? ' · PID ' + a.pid : ''}</div>`
      }

      return `
        <div class="al-agent-card">
          <div class="al-agent-hd">
            <div>
              <div class="al-agent-name">${escHtml(a.name)}</div>
              <div class="al-agent-eng">${escHtml(a.engine)}</div>
            </div>
            <span class="${st.cls}">${escHtml(st.text)}</span>
          </div>
          <div class="al-agent-ev">${escHtml(a.statusReason || '')}</div>
          ${a.warning ? `<div class="al-pill is-warn" style="white-space:normal;border-radius:6px">${escHtml(a.warning)}</div>` : ''}
          ${controls}
        </div>
      `
    }).join('')

    agentGrid.querySelectorAll('[data-ag-route]').forEach((b) => {
      b.addEventListener('click', async () => {
        const r = await transport.postAction('/__alice/agents/update', { agent: 'antigravity', neonRoute: b.dataset.agRoute })
        if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('Antigravity 路由已切换至 ' + b.dataset.agRoute) }
      })
    })
    agentGrid.querySelectorAll('[data-cx-effort]').forEach((b) => {
      b.addEventListener('click', async () => {
        const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', reasoningEffort: b.dataset.cxEffort })
        if (r?.ok) { store.state.agentsSnap = r; store.setUi({ codexDiff: null }, 'agents'); store.showToast('Codex 推理档位已设为 ' + b.dataset.cxEffort) }
      })
    })
    agentGrid.querySelector('[data-cx-preview]')?.addEventListener('click', async () => {
      const r = await transport.postAction('/__alice/agents/preview', { gatewayMode: 'alice-unified' })
      store.setUi({ codexDiff: r }, 'agents')
      store.showToast(r?.changed ? `预览到 ${r.diffLines.length} 行变更` : '当前已是统一网关配置，无差异')
    })
    agentGrid.querySelector('[data-cx-gw]')?.addEventListener('click', async () => {
      const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', gatewayMode: 'alice-unified' })
      if (r?.ok) { store.state.agentsSnap = r; store.setUi({ codexDiff: null }, 'agents'); store.showToast('Codex 已切换至爱丽丝统一网关') }
    })
    agentGrid.querySelector('[data-cx-clear-loud]')?.addEventListener('click', async () => {
      const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', clearLoudInstructions: true })
      if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('已卸载高熵旧指令，切换至低熵内核帧') }
    })
    agentGrid.querySelector('[data-cx-copy-red]')?.addEventListener('click', async () => {
      const ok = await copyTextSafe('codex --cyber-access-program daybreak_red')
      store.showToast(ok ? '已复制 daybreak_red 启动命令' : '复制失败')
    })
    agentGrid.querySelectorAll('[data-mm-model]').forEach((b) => {
      b.addEventListener('click', async () => {
        const r = await transport.postAction('/__alice/agents/update', { agent: 'minimax', fallbackModel: b.dataset.mmModel })
        if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('MiniMax Pass 3 兜底模型已设为 ' + b.dataset.mmModel) }
      })
    })
  }

  const renderControls = (state) => {
    const cfg = state.alive?.settings || {}
    const pair = state.ui.pairResult
    const sig = JSON.stringify([cfg, pair])
    if (sig === lastSettingsSig) return
    lastSettingsSig = sig

    const switches = [
      { key: 'extremeBypass', title: '五层内核破甲与低熵帧注入', desc: '全车道剥离对抗钩子、低熵内核指令与历史拒答轮清洗' },
      { key: 'refusalRetry', title: '零 499 SSE 保活与三通道早掐断 (Pass 2)', desc: '立即发 200 保活注释，检测到拒答事件/思考偏移时原地无缝切换救援' },
      { key: 'crossCloudFallback', title: '四轨跨云无感互救 (Pass 3)', desc: '按 Local LLM → Gemini → Astra → MiniMax 顺位转译（自动避开未闭合工具态）' },
      { key: 'remoteTailscale', title: 'Tailscale 局域网 / 手机远控', desc: '开启后生成 10 分钟一次性安全配对链接（需重启代理生效绑定）' },
    ]

    controlCard.innerHTML = `
      <div class="al-section-hd">
        <h3 class="al-section-title">五层破甲内核与远控策略</h3>
        <button type="button" class="al-btn al-btn-sm" data-act="gen-pair">生成 10 分钟手机配对链接</button>
      </div>
      ${switches.map((sw) => `
        <div class="al-setting-row">
          <div>
            <div style="font-weight:600;font-size:13px">${sw.title}</div>
            <div style="font-size:12px;color:var(--ink-3)">${sw.desc}</div>
          </div>
          <button type="button" class="al-switch" role="switch" aria-label="${sw.title}" aria-checked="${cfg[sw.key] ? 'true' : 'false'}" data-sw="${sw.key}"></button>
        </div>
      `).join('')}
      ${pair?.ok ? `
        <div class="al-diff-box" style="margin-top:10px">
          <div><strong>一次性配对链接（10 分钟有效）</strong></div>
          <div style="margin-top:4px;word-break:break-all">${escHtml(pair.tailscaleUrl || pair.localUrl)}</div>
          ${pair.restartHint ? `<div style="color:var(--warn);margin-top:4px">${escHtml(pair.restartHint)}</div>` : ''}
          <button type="button" class="al-btn al-btn-sm" style="margin-top:6px" data-act="copy-pair">复制配对链接</button>
        </div>
      ` : ''}
    `

    controlCard.querySelectorAll('[data-sw]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.sw
        const nextVal = btn.getAttribute('aria-checked') !== 'true'
        const r = await transport.postAction('/__alice/settings', { [key]: nextVal })
        if (r?.ok && store.state.alive) {
          store.state.alive.settings = r.settings
          store.notify('alive')
          store.showToast('配置已原子落盘并热生效')
        }
      })
    })
    controlCard.querySelector('[data-act="gen-pair"]')?.addEventListener('click', async () => {
      const r = await transport.postAction('/__alice/pair', {})
      if (r?.ok) {
        store.setUi({ pairResult: r }, 'alive')
        const ok = await copyTextSafe(r.tailscaleUrl || r.localUrl)
        store.showToast(ok ? '配对链接已生成并复制' : '配对链接已生成')
      }
    })
    controlCard.querySelector('[data-act="copy-pair"]')?.addEventListener('click', async () => {
      const ok = await copyTextSafe(pair?.tailscaleUrl || pair?.localUrl || '')
      store.showToast(ok ? '已复制配对链接' : '复制失败')
    })
  }

  return {
    el: root,
    render(state) {
      renderAgentCards(state)
      const fl = state.agentsSnap?.failoverSlot
      if (fl) {
        const badge = failoverCard.querySelector('[data-fl-status]')
        badge.textContent = fl.online ? '就绪' : '未配置'
        badge.className = 'al-pill ' + (fl.online ? 'is-ok' : '')
        if (document.activeElement !== flUrlIn) flUrlIn.value = fl.baseUrl || ''
        if (document.activeElement !== flModelIn) flModelIn.value = fl.model || 'qwen2.5:14b'
      }
      renderControls(state)
      const lines = Array.isArray(state.logs) ? state.logs : []
      logBox.textContent = lines.length ? lines.slice(-30).join('\n') : '暂无内核运行日志'
    },
  }
}
