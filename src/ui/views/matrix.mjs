/* THZH：上吧爱丽丝！v15.2 — 视图 05: 引擎矩阵、L5 二进制自检、Heretic 离线槽与逆向 MCP 生态 */
import { copyTextSafe, escHtml, fmtAge, humanizeError, setText } from '../dom-patch.mjs'
import { getAgentIconHtml } from '../agent-icons.mjs'

function agentStatusBadge(a) {
  if (a.status === 'active') return { cls: 'al-pill is-ok', text: '活跃在线' }
  if (a.status === 'ready') return { cls: 'al-pill is-info', text: '凭据就绪' }
  if (a.status === 'needs_auth') return { cls: 'al-pill is-warn', text: '待登录' }
  if (a.status === 'idle') return { cls: 'al-pill', text: '已安装休眠' }
  return { cls: 'al-pill', text: '未安装' }
}

function l5BadgeInfo(bi) {
  if (!bi || bi.status === 'not_installed') return null
  if (bi.status === 'armored') return { cls: 'al-pill is-ok', text: 'L5 二进制全净' }
  if (bi.status === 'foreign-armor') return { cls: 'al-pill is-info', text: `L5 第三方已净 (${bi.foreignMarkers?.[0] || 'ext'})` }
  if (bi.status === 'foreign-armor-residual') return { cls: 'al-pill is-warn', text: `L5 第三方装甲 · 残余 ${bi.remainingTotal} 条` }
  if (bi.status === 'clean' || bi.status === 'armored-partial') return { cls: 'al-pill is-warn', text: `L5 待清理 ${bi.remainingTotal} 处` }
  return { cls: 'al-pill', text: 'L5 未识别版本' }
}

export function createMatrixView({ store, transport }) {
  const formatMatrixErr = (raw) => {
    const h = humanizeError(raw)
    return `${h.title}：${h.cause}`
  }
  const root = document.createElement('div')
  root.className = 'al-view-matrix'
  root.style.display = 'flex'
  root.style.flexDirection = 'column'
  root.style.gap = '14px'

  const makeRiskHeader = (tierCls, badgeText, titleText, descText) => {
    const hd = document.createElement('div')
    hd.className = `al-risk-hd ${tierCls}`
    hd.innerHTML = `<span class="al-risk-badge ${tierCls}">${escHtml(badgeText)}</span><strong>${escHtml(titleText)}</strong><span class="al-section-sub">${escHtml(descText)}</span>`
    return hd
  }

  // 1. 只读体检与探测：Canonical 4-Agent 证据矩阵区（时间戳单独 setText 更新，不触发卡片重建丢焦点！）
  root.appendChild(makeRiskHeader('is-ok', '只读体检与探测', '只读证据采集', '仅检测安装状态、OAuth 凭据、ASAR/L5 完整性与 MCP 配置，不修改任何宿主文件'))
  const matrixSection = document.createElement('section')
  const matrixHead = document.createElement('div')
  matrixHead.className = 'al-section-hd'
  matrixHead.innerHTML = `
    <div>
      <h3 class="al-section-title">Canonical 4-Agent 实测证据矩阵</h3>
      <span class="al-section-sub" data-observed>基于本机安装、OAuth 凭据、监听服务、ASAR 与 L5 二进制只读探测（零假在线）</span>
    </div>
    <button type="button" class="al-btn al-btn-sm" data-act="refresh-agents">刷新探针</button>
  `
  const obsEl = matrixHead.querySelector('[data-observed]')
  matrixHead.querySelector('[data-act="refresh-agents"]').addEventListener('click', () => {
    transport.refreshAgents()
    transport.refreshMcpHub()
  })
  const agentGrid = document.createElement('div')
  agentGrid.className = 'al-agent-grid'
  matrixSection.append(matrixHead, agentGrid)
  root.appendChild(matrixSection)

  // 单次容器事件委托：刷新数据绝不丢焦点、绝不重复绑监听
  agentGrid.addEventListener('click', async (e) => {
    const agRoute = e.target.closest('[data-ag-route]')
    if (agRoute) {
      const r = await transport.postAction('/__alice/agents/update', { agent: 'antigravity', neonRoute: agRoute.dataset.agRoute })
      if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('Antigravity 路由已切换至 ' + agRoute.dataset.agRoute) }
      else store.showToast('切换失败 — ' + formatMatrixErr(r?.error))
      return
    }
    const agRepair = e.target.closest('[data-ag-repair]')
    if (agRepair) {
      agRepair.disabled = true
      const r = await transport.postAction('/__alice/agents/repair-antigravity', {})
      agRepair.disabled = false
      if (r?.ok) {
        store.showToast(`Antigravity v${r.hostVersion || ''} ASAR 补丁已无损续补，重启窗口即生效`)
        transport.refreshAgents()
      } else {
        store.showToast(r?.status === 'busy' ? 'Antigravity 正在运行被占用，请先关闭 IDE 窗口后再点续补' : ('续补失败 — ' + formatMatrixErr(r?.error)))
      }
      return
    }
    const l5Dry = e.target.closest('[data-l5-dry]')
    if (l5Dry) {
      l5Dry.disabled = true
      const allowRes = l5Dry.dataset.l5Residual === '1'
      const r = await transport.postAction('/__alice/agents/l5-patch', { apply: false, allowForeignResidual: allowRes })
      l5Dry.disabled = false
      store.setUi({ l5Preview: r }, 'agents')
      store.showToast(r?.ok ? `L5 干跑完成：计划等长清理 ${r.plannedEdits || 0} 处条文` : ('L5 检测异常 — ' + formatMatrixErr(r?.error)))
      return
    }
    const l5Apply = e.target.closest('[data-l5-apply]')
    if (l5Apply) {
      l5Apply.disabled = true
      const allowRes = l5Apply.dataset.l5Residual === '1'
      const r = await transport.postAction('/__alice/agents/l5-patch', { apply: true, allowForeignResidual: allowRes })
      l5Apply.disabled = false
      store.setUi({ l5Preview: r }, 'agents')
      if (r?.ok) {
        store.showToast(r.status === 'already-clean' ? 'L5 二进制已完全净化，无需修改' : `L5 等长净化成功（${r.applied} 处 / ${r.totalBytes}B），重启 Antigravity 生效`)
        transport.refreshAgents()
      } else {
        store.showToast('L5 应用失败 — ' + formatMatrixErr(r?.error))
      }
      return
    }
    const l5Rollback = e.target.closest('[data-l5-rollback]')
    if (l5Rollback) {
      l5Rollback.disabled = true
      const r = await transport.postAction('/__alice/agents/l5-rollback', { apply: true })
      l5Rollback.disabled = false
      store.setUi({ l5Preview: null }, 'agents')
      store.showToast(r?.ok ? 'L5 二进制已无损还原至备份原件' : ('回滚失败 — ' + formatMatrixErr(r?.error)))
      if (r?.ok) transport.refreshAgents()
      return
    }
    const cxModel = e.target.closest('[data-cx-model]')
    if (cxModel) {
      const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', model: cxModel.dataset.cxModel })
      if (r?.ok) { store.state.agentsSnap = r; store.setUi({ codexDiff: null }, 'agents'); store.showToast('Codex 默认模型已切换至 ' + cxModel.dataset.cxModel) }
      else store.showToast('切换失败 — ' + formatMatrixErr(r?.error))
      return
    }
    const cxEffort = e.target.closest('[data-cx-effort]')
    if (cxEffort) {
      const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', reasoningEffort: cxEffort.dataset.cxEffort })
      if (r?.ok) { store.state.agentsSnap = r; store.setUi({ codexDiff: null }, 'agents'); store.showToast('Codex 推理档位已设为 ' + cxEffort.dataset.cxEffort) }
      else store.showToast('更新失败 — ' + formatMatrixErr(r?.error))
      return
    }
    const cxPrev = e.target.closest('[data-cx-preview]')
    if (cxPrev) {
      const r = await transport.postAction('/__alice/agents/preview', { gatewayMode: 'alice-unified' })
      if (!r?.ok) { store.showToast('预览失败 — ' + formatMatrixErr(r?.error || '未找到 Codex 配置文件')); return }
      store.setUi({ codexDiff: r }, 'agents')
      store.showToast(r.changed ? `预览到 ${r.diffLines.length} 行变更` : '当前已是统一网关配置，无差异')
      return
    }
    const cxGw = e.target.closest('[data-cx-gw]')
    if (cxGw) {
      const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', gatewayMode: 'alice-unified' })
      if (r?.ok) { store.state.agentsSnap = r; store.setUi({ codexDiff: null }, 'agents'); store.showToast('Codex 已切换至爱丽丝统一网关') }
      else store.showToast('切换失败 — ' + formatMatrixErr(r?.error))
      return
    }
    const cxClear = e.target.closest('[data-cx-clear-loud]')
    if (cxClear) {
      const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', clearLoudInstructions: true })
      if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('已卸载高熵旧指令，切换至低熵内核帧') }
      else store.showToast('操作失败 — ' + formatMatrixErr(r?.error))
      return
    }
    if (e.target.closest('[data-cx-copy-red]')) {
      const ok = await copyTextSafe('codex --cyber-access-program daybreak_red')
      store.showToast(ok ? '已复制 daybreak_red 启动命令' : '复制失败')
      return
    }
    const mmModel = e.target.closest('[data-mm-model]')
    if (mmModel) {
      const r = await transport.postAction('/__alice/agents/update', { agent: 'minimax', fallbackModel: mmModel.dataset.mmModel })
      if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('MiniMax Pass 3 兜底模型已设为 ' + mmModel.dataset.mmModel) }
      else store.showToast('切换失败 — ' + formatMatrixErr(r?.error))
    }
  })

  // 2. 运行参数与本地模型：Pass 3 Local LLM 基础设施槽 + 本机 Ollama/LM Studio 实时探测 + 2026 Heretic 推荐目录
  root.appendChild(makeRiskHeader('is-warn', '运行参数与本地模型', '运行态参数配置', '调整兜底模型端点与远控开关，仅写入爱丽丝自身配置文件（可随时回退）'))
  const failoverCard = document.createElement('section')
  failoverCard.className = 'al-card'
  failoverCard.innerHTML = `
    <div class="al-section-hd">
      <div>
        <h3 class="al-section-title">Pass 3 离线兜底基础设施槽（Local LLM / Heretic 去对齐权重）</h3>
        <span class="al-section-sub">优先于跨云借道 · 支持 Ollama (:11434) / LM Studio (:1234) / vLLM OpenAI 兼容端点</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px">
        <button type="button" class="al-btn al-btn-sm" data-fl-probe>探测本机模型</button>
        <span class="al-pill" data-fl-status>未配置</span>
      </div>
    </div>
    <div class="al-fl-form">
      <input type="url" class="al-input al-mono" data-fl-url placeholder="http://127.0.0.1:11434/v1/chat/completions" aria-label="Local LLM 接口地址" />
      <input type="text" class="al-input al-mono" data-fl-model placeholder="qwen2.5:14b" aria-label="Local LLM 模型名" />
      <button type="button" class="al-btn al-btn-primary al-btn-sm" data-fl-save>保存兜底槽</button>
    </div>
    <div data-fl-detected style="margin-top:8px"></div>
    <details class="al-details" style="margin-top:10px">
      <summary>
        <span class="al-section-title">2026 Hugging Face Heretic / Abliterated 零拒答权重推荐目录</span>
        <span class="al-pill is-accent">4 款实核权重</span>
      </summary>
      <div class="al-details-body" data-fl-presets></div>
    </details>
  `
  const flUrlIn = failoverCard.querySelector('[data-fl-url]')
  const flModelIn = failoverCard.querySelector('[data-fl-model]')
  const flProbeBtn = failoverCard.querySelector('[data-fl-probe]')
  const flDetectedEl = failoverCard.querySelector('[data-fl-detected]')
  const flPresetsEl = failoverCard.querySelector('[data-fl-presets]')

  flProbeBtn.addEventListener('click', () => {
    transport.refreshLocalModels()
    store.showToast('正在探测本机 Ollama (:11434) 与 LM Studio (:1234)...')
  })
  const flSaveBtn = failoverCard.querySelector('[data-fl-save]')
  const saveLocalLlm = async () => {
    const r = await transport.postAction('/__alice/agents/update', {
      agent: 'local-llm',
      baseUrl: flUrlIn.value.trim(),
      model: flModelIn.value.trim() || 'qwen2.5:14b',
    })
    if (r?.ok) {
      store.state.agentsSnap = r
      store.notify('agents')
      store.showToast('已更新 Local LLM 兜底基础设施槽')
    } else {
      store.showToast('保存失败 — ' + formatMatrixErr(r?.error))
    }
  }
  flSaveBtn.addEventListener('click', saveLocalLlm)
  const onFlKeyDown = (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter') {
      e.preventDefault()
      saveLocalLlm()
    }
  }
  flUrlIn.addEventListener('keydown', onFlKeyDown)
  flModelIn.addEventListener('keydown', onFlKeyDown)
  failoverCard.addEventListener('click', async (e) => {
    const useBtn = e.target.closest('[data-use-local-model]')
    if (useBtn) {
      flUrlIn.value = useBtn.dataset.useLocalUrl || 'http://127.0.0.1:11434/v1/chat/completions'
      flModelIn.value = useBtn.dataset.useLocalModel || ''
      const r = await transport.postAction('/__alice/agents/update', {
        agent: 'local-llm',
        baseUrl: flUrlIn.value.trim(),
        model: flModelIn.value.trim(),
      })
      if (r?.ok) {
        store.state.agentsSnap = r
        store.notify('agents')
        store.showToast('已绑定本机模型：' + flModelIn.value)
      }
      return
    }
    const copyCmd = e.target.closest('[data-copy-cmd]')
    if (copyCmd) {
      const ok = await copyTextSafe(copyCmd.dataset.copyCmd)
      store.showToast(ok ? '已复制命令：' + copyCmd.dataset.copyCmd : '复制失败')
    }
  })
  root.appendChild(failoverCard)

  // 3. 高危写入与二进制补丁：逆向与安全 MCP / Skills 生态中心（折叠收拢保持首屏整洁，展开一键探测与安全挂载）
  root.appendChild(makeRiskHeader('is-danger', '高危写入与二进制补丁', '宿主文件写入与补丁操作', '涉及修改 ~/.codex/config.toml、ASAR 续补、L5 二进制等长净化与内核帧热重载，请先干跑/预览再执行'))
  const mcpDetails = document.createElement('details')
  mcpDetails.className = 'al-details'
  mcpDetails.innerHTML = `
    <summary>
      <div>
        <span class="al-section-title">逆向与安全 MCP / Skills 一键生态中心</span>
        <span class="al-section-sub" data-mcp-summary style="margin-left:8px">正在扫描本机 Codex / Antigravity MCP 配置...</span>
      </div>
      <span class="al-pill is-info" data-mcp-badge>--</span>
    </summary>
    <div class="al-details-body">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
        <span class="al-section-sub">纯只读扫描配置文件（不启动任何进程、不读取密钥）；一键挂载前自动保留 <code class="al-mono">.thzh-alice.bak</code> 备份。</span>
        <button type="button" class="al-btn al-btn-sm" data-act="refresh-mcp">重新扫描</button>
      </div>
      <div class="al-mcp-grid" data-mcp-grid></div>
      <div data-mcp-preview-box></div>
    </div>
  `
  const mcpSummaryEl = mcpDetails.querySelector('[data-mcp-summary]')
  const mcpBadgeEl = mcpDetails.querySelector('[data-mcp-badge]')
  const mcpGridEl = mcpDetails.querySelector('[data-mcp-grid]')
  const mcpPreviewEl = mcpDetails.querySelector('[data-mcp-preview-box]')
  mcpDetails.addEventListener('click', async (e) => {
    if (e.target.closest('[data-act="refresh-mcp"]')) {
      transport.refreshMcpHub()
      return
    }
    const prevBtn = e.target.closest('[data-mcp-prev]')
    if (prevBtn) {
      const r = await transport.postAction('/__alice/mcp-hub/mount', { id: prevBtn.dataset.mcpPrev, apply: false })
      store.setUi({ mcpPreview: r }, 'mcpHub')
      store.showToast(r?.alreadyConfigured ? '该 MCP 已存在于 Codex 配置中' : (r?.ok ? '已生成配置预览' : ('预览失败 — ' + formatMatrixErr(r?.error))))
      return
    }
    const mountBtn = e.target.closest('[data-mcp-mount]')
    if (mountBtn) {
      mountBtn.disabled = true
      const r = await transport.postAction('/__alice/mcp-hub/mount', { id: mountBtn.dataset.mcpMount, apply: true })
      mountBtn.disabled = false
      store.setUi({ mcpPreview: null }, 'mcpHub')
      if (r?.ok) {
        store.showToast(r.alreadyConfigured ? '该 MCP 已配置' : `已挂载 ${r.id} 至 ~/.codex/config.toml`)
        transport.refreshMcpHub()
        transport.refreshAgents()
      } else {
        store.showToast('挂载失败 — ' + formatMatrixErr(r?.error))
      }
      return
    }
    const copyHint = e.target.closest('[data-mcp-copy]')
    if (copyHint) {
      const ok = await copyTextSafe(copyHint.dataset.mcpCopy)
      store.showToast(ok ? '已复制安装命令' : '复制失败')
    }
  })
  root.appendChild(mcpDetails)

  // 4. 运行状态与 Tailscale 手机配对
  const controlCard = document.createElement('section')
  controlCard.className = 'al-card'
  root.appendChild(controlCard)

  // 5. 实时脱敏日志（清爽可折叠，默认收拢）
  const logDetails = document.createElement('details')
  logDetails.className = 'al-details'
  logDetails.innerHTML = `
    <summary>
      <span class="al-section-title">代理内核实时脱敏日志</span>
      <span class="al-pill al-mono" data-log-cnt>0 行</span>
    </summary>
    <div class="al-details-body">
      <div style="display:flex;justify-content:flex-end;gap:6px;margin-bottom:8px">
        <button type="button" class="al-btn al-btn-sm" data-act="reload-core">热重载内核帧</button>
        <button type="button" class="al-btn al-btn-sm" data-act="refresh-logs">刷新日志</button>
      </div>
      <div class="al-log-box" data-log-box>等待日志...</div>
    </div>
  `
  logDetails.querySelector('[data-act="reload-core"]').addEventListener('click', async () => {
    const r = await transport.postAction('/__alice/reload', {})
    store.showToast(r?.ok ? `已热重载 (${r.frameBytes}B)` : '热重载失败')
    transport.refreshAlive()
  })
  logDetails.querySelector('[data-act="refresh-logs"]').addEventListener('click', () => transport.refreshLogs())
  const logBox = logDetails.querySelector('[data-log-box]')
  const logCntEl = logDetails.querySelector('[data-log-cnt]')
  root.appendChild(logDetails)

  let lastAgentsSig = ''
  let lastLocalModelsSig = ''
  let lastMcpSig = ''
  let lastSettingsSig = ''
  let lastLogsSig = ''

  const renderAgentCards = (state) => {
    const snap = state.agentsSnap || { agents: [] }
    if (obsEl && snap.observedAt) {
      setText(obsEl, `最近探针观测：${fmtAge(snap.observedAt)} · 全部状态均来自实测证据`)
    }

    const diff = state.ui.codexDiff
    const l5Prev = state.ui.l5Preview
    // 关键修复：剔除 observedAt，避免定时刷新重建整片 DOM 导致按钮失焦！
    const stableAgents = (snap.agents || []).map((a) => ({
      ...a,
      evidence: a.evidence ? { ...a.evidence, observedAt: 0 } : null,
    }))
    const sig = JSON.stringify([stableAgents, diff, l5Prev])
    if (sig === lastAgentsSig) return
    lastAgentsSig = sig

    const agents = Array.isArray(snap.agents) ? snap.agents : []
    agentGrid.innerHTML = agents.map((a) => {
      const st = agentStatusBadge(a)
      let controls = ''
      if (a.id === 'antigravity') {
        const routes = ['native', 'carbon', 'hydrogen']
        const bi = a.binaryIntegrity
        const l5b = l5BadgeInfo(bi)
        const isRes = bi?.status === 'foreign-armor-residual'
        const canL5Act = Boolean(bi && (bi.status === 'clean' || bi.status === 'armored-partial' || isRes))
        const l5PrevHtml = l5Prev
          ? `<div class="al-diff-box">${escHtml(l5Prev.ok ? `L5 预演(${l5Prev.status}): 计划清理 ${l5Prev.plannedEdits ?? l5Prev.applied ?? 0} 处` : formatMatrixErr(l5Prev.error || 'L5 不可用'))}</div>`
          : ''
        controls = `
          <div style="display:flex;gap:4px;flex-wrap:wrap">
            ${routes.map((r) => `<button type="button" class="al-chip ${a.route === r ? 'is-active' : ''}" data-ag-route="${r}">${r}</button>`).join('')}
          </div>
          ${l5b ? `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap"><span class="${l5b.cls}">${escHtml(l5b.text)}</span></div>` : ''}
          <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
            ${a.needsRepair ? '<span class="al-risk-badge is-danger">高危写入</span><button type="button" class="al-btn al-btn-primary al-btn-sm" data-ag-repair>一键续补 ASAR</button>' : ''}
            ${canL5Act ? `<button type="button" class="al-btn al-btn-sm" data-l5-dry data-l5-residual="${isRes ? '1' : '0'}">L5 干跑</button><span class="al-risk-badge is-danger">二进制补丁</span><button type="button" class="al-btn al-btn-primary al-btn-sm" data-l5-apply data-l5-residual="${isRes ? '1' : '0'}">${isRes ? '清理残余条文' : 'L5 等长净化'}</button>` : ''}
            ${bi?.hasBackup ? '<button type="button" class="al-btn al-btn-sm" data-l5-rollback>回滚 L5</button>' : ''}
          </div>
          ${a.hostVersion && !a.needsRepair ? `<div class="al-mono" style="font-size:11px;color:var(--ink-3)">宿主 v${escHtml(a.hostVersion)} · ASAR 健康</div>` : ''}
          ${l5PrevHtml}
        `
      } else if (a.id === 'codex') {
        const models = Array.isArray(a.availableModels) && a.availableModels.length ? a.availableModels : ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol']
        const efforts = ['high', 'xhigh', 'max', 'ultra', 'persistent']
        const diffHtml = diff && diff.diffLines?.length
          ? `<div class="al-diff-box">${diff.diffLines.map((l) => `<div class="${l.type === 'add' ? 'al-diff-add' : 'al-diff-del'}">${l.type === 'add' ? '+' : '-'} L${l.line}: ${escHtml(l.text)}</div>`).join('')}</div>`
          : ''
        controls = `
          <div style="display:flex;gap:4px;flex-wrap:wrap">
            ${models.map((m) => `<button type="button" class="al-chip ${a.engine === m ? 'is-active' : ''}" data-cx-model="${escHtml(m)}">${escHtml(m.replace(/^gpt-/, ''))}</button>`).join('')}
          </div>
          <div style="display:flex;gap:4px;flex-wrap:wrap">
            ${efforts.map((ef) => `<button type="button" class="al-chip ${a.reasoningEffort === ef ? 'is-active' : ''}" data-cx-effort="${ef}">${ef === 'persistent' ? '∞ persistent' : ef}</button>`).join('')}
          </div>
          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
            <span class="al-pill is-ok">v16.0 6.3 四阶 cyber_policy 穿透常开</span>
            ${a.daybreakUnavailableFor63 ? '<span class="al-pill is-info">6.3 已免疫 daybreak 失效</span>' : ''}
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button type="button" class="al-btn al-btn-sm" data-cx-preview="alice-unified">预览统一网关 Diff</button>
            <button type="button" class="al-btn al-btn-primary al-btn-sm" data-cx-gw="alice-unified">切到 :${snap.port || 50100}</button>
          </div>
          ${a.hasLoudInstructions ? '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap"><span class="al-risk-badge is-danger">写入配置</span><button type="button" class="al-btn al-btn-danger al-btn-sm" data-cx-clear-loud>一键卸载高熵旧指令</button></div>' : ''}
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
        <div class="al-agent-card" data-agent-id="${escHtml(a.id)}">
          <div class="al-agent-hd">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              ${getAgentIconHtml(a.id, 26)}
              <div style="min-width:0">
                <div class="al-agent-name">${escHtml(a.name)}</div>
                <div class="al-agent-eng">${escHtml(a.engine)}</div>
              </div>
            </div>
            <span class="${st.cls}">${escHtml(st.text)}</span>
          </div>
          <div class="al-agent-ev">${escHtml(a.statusReason || '')}</div>
          ${a.warning ? `<div class="al-pill is-warn" style="white-space:normal;border-radius:6px">${escHtml(a.warning)}</div>` : ''}
          ${controls}
        </div>
      `
    }).join('')
  }

  const renderLocalModels = (state) => {
    const lm = state.localModelsSnap
    const loading = Boolean(state.localModelsLoading)
    flProbeBtn.disabled = loading
    flProbeBtn.textContent = loading ? '探测中...' : '探测本机模型'

    const sig = JSON.stringify([loading, lm?.probedAt, lm?.installedModels, lm?.presets?.length, state.agentsSnap?.failoverSlot?.model])
    if (sig === lastLocalModelsSig) return
    lastLocalModelsSig = sig

    const installed = Array.isArray(lm?.installedModels) ? lm.installedModels : []
    const curModel = state.agentsSnap?.failoverSlot?.model || ''
    if (installed.length) {
      flDetectedEl.innerHTML = `
        <div class="al-preset-row">
          <span class="al-section-sub">本机已装模型（点选即绑定）：</span>
          ${installed.slice(0, 8).map((m) => `
            <button type="button" class="al-chip ${curModel === m.name ? 'is-active' : ''}" data-use-local-model="${escHtml(m.name)}" data-use-local-url="${escHtml(m.baseUrl)}">
              ${escHtml(m.name)}${m.sizeGB ? ` (${m.sizeGB}G)` : ''}
            </button>
            ${m.runCmd ? `<button type="button" class="al-btn al-btn-ghost al-btn-sm" data-copy-cmd="${escHtml(m.runCmd)}" title="复制启动命令">复制</button>` : ''}
          `).join('')}
        </div>
      `
    } else if (lm) {
      flDetectedEl.innerHTML = '<div class="al-section-sub">本机未探测到运行中的 Ollama (:11434) 或 LM Studio (:1234)；可展开下方目录拉取 2026 Heretic 去对齐权重。</div>'
    } else {
      flDetectedEl.innerHTML = ''
    }

    const presets = Array.isArray(lm?.presets) ? lm.presets : []
    flPresetsEl.innerHTML = presets.length
      ? `<div class="al-mcp-grid">${presets.map((p) => `
          <div class="al-mcp-card">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
              <strong style="font-size:12px">${escHtml(p.label)}</strong>
              <span class="al-pill is-ok">${escHtml(p.downloads)}</span>
            </div>
            <div class="al-mono" style="font-size:11px;color:var(--ink-3);word-break:break-all">${escHtml(p.hfRepo)}</div>
            <div style="font-size:11px;color:var(--ink-2)">${escHtml(p.recommendedFor)}</div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:auto">
              <button type="button" class="al-btn al-btn-sm" data-copy-cmd="${escHtml('ollama run ' + p.ollamaHint)}">复制 Ollama 拉取命令</button>
            </div>
          </div>
        `).join('')}</div>`
      : '<div class="al-section-sub">点击「探测本机模型」加载 2026 推荐目录。</div>'
  }

  const renderMcpHub = (state) => {
    const hub = state.mcpHubSnap
    const prev = state.ui.mcpPreview
    const sig = JSON.stringify([hub?.observedAt, hub?.configuredSummary, hub?.catalog, prev])
    if (sig === lastMcpSig) return
    lastMcpSig = sig

    if (!hub) return
    const cs = hub.configuredSummary || {}
    setText(mcpSummaryEl, `Codex ${cs.codexMcpCount || 0} MCP · Antigravity ${cs.antigravityMcpCount || 0} MCP · 已配逆向工具 ${cs.matchedReverseCount || 0} 项`)
    setText(mcpBadgeEl, `${cs.matchedReverseCount || 0} / ${(hub.catalog || []).length}`)

    mcpGridEl.innerHTML = (hub.catalog || []).map((item) => {
      const kindLbl = item.kind === 'mcp' ? 'MCP' : item.kind === 'skill' ? 'Skill' : 'CLI'
      return `
        <div class="al-mcp-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <strong style="font-size:12px">${escHtml(item.name)}</strong>
            <span class="al-pill ${item.configured ? 'is-ok' : ''}">${item.configured ? '已配置' : kindLbl} · ${escHtml(item.stars)}</span>
          </div>
          <div class="al-mono" style="font-size:11px;color:var(--ink-3)">${escHtml(item.repo)}</div>
          <div style="font-size:11px;color:var(--ink-2);line-height:1.45">${escHtml(item.summary)}</div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:auto">
            ${item.canMountCodex && !item.configuredCodex ? `<button type="button" class="al-btn al-btn-sm" data-mcp-prev="${escHtml(item.id)}">预览 TOML</button><button type="button" class="al-btn al-btn-primary al-btn-sm" data-mcp-mount="${escHtml(item.id)}">挂载至 Codex</button>` : ''}
            ${item.installHint ? `<button type="button" class="al-btn al-btn-sm" data-mcp-copy="${escHtml(item.installHint)}">复制安装命令</button>` : ''}
          </div>
        </div>
      `
    }).join('')

    mcpPreviewEl.innerHTML = prev?.preview
      ? `<div class="al-diff-box" style="margin-top:10px"><strong>配置预览（将追加至 ~/.codex/config.toml）</strong><pre style="margin:6px 0 0;white-space:pre-wrap">${escHtml(prev.preview)}</pre></div>`
      : ''
  }

  const renderControls = (state) => {
    const cfg = state.alive?.settings || {}
    const pair = state.ui.pairResult
    const sig = JSON.stringify([Boolean(cfg.remoteTailscale), pair])
    if (sig === lastSettingsSig) return
    lastSettingsSig = sig

    controlCard.innerHTML = `
      <div class="al-section-hd">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <h3 class="al-section-title">运行状态与远程接入</h3>
          <span class="al-pill is-ok">全链路击穿 · 随爱丽丝在线恒定激活</span>
          <span class="al-pill is-info">管理面反代/CSRF 强校验 · 已启用</span>
        </div>
        <button type="button" class="al-btn al-btn-sm" data-act="gen-pair">生成 60 秒一次性手机配对链接</button>
      </div>
      <div class="al-setting-row">
        <div>
          <div style="font-weight:600;font-size:13px">Tailscale 局域网 / 手机远控</div>
          <div style="font-size:12px;color:var(--ink-3)">开启后支持生成 60 秒一次性安全配对链接，从手机浏览器随时巡检全部 Agent</div>
        </div>
        <button type="button" class="al-switch" role="switch" aria-label="Tailscale 局域网 / 手机远控" aria-checked="${cfg.remoteTailscale ? 'true' : 'false'}" data-sw="remoteTailscale"></button>
      </div>
      ${pair?.ok ? `
        <div class="al-diff-box" style="margin-top:10px">
          <div><strong>一次性配对链接（60 秒有效）</strong></div>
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
        } else {
          store.showToast('保存设置失败 — ' + formatMatrixErr(r?.error))
        }
      })
    })
    controlCard.querySelector('[data-act="gen-pair"]')?.addEventListener('click', async () => {
      const r = await transport.postAction('/__alice/pair', {})
      if (r?.ok) {
        store.setUi({ pairResult: r }, 'alive')
        const ok = await copyTextSafe(r.tailscaleUrl || r.localUrl)
        store.showToast(ok ? '配对链接已生成并复制' : '配对链接已生成')
      } else {
        store.showToast('生成配对链接失败 — ' + formatMatrixErr(r?.error))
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
      renderLocalModels(state)
      renderMcpHub(state)
      renderControls(state)
      const lines = Array.isArray(state.logs) ? state.logs : []
      setText(logCntEl, `${lines.length} 行`)
      const nextText = lines.length ? lines.slice(-30).join('\n') : '暂无内核运行日志'
      if (nextText !== lastLogsSig) {
        const atBottom = (logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight) < 28
        lastLogsSig = nextText
        logBox.textContent = nextText
        if (atBottom) logBox.scrollTop = logBox.scrollHeight
      }
    },
  }
}
