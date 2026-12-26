/* THZH：上吧爱丽丝！v24.0 — 视图 05: 引擎设置、L5 二进制体检、本地模型槽与 MCP 中心（零 innerHTML / 零 activeElement） */
import { copyTextSafe, createImeGuard, el, fmtAge, getDeepActiveElement, humanizeError, setText } from '../dom-patch.mjs'
import { createAgentIconEl } from '../agent-icons.mjs'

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
  if (bi.status === 'foreign-armor-residual') return { cls: 'al-pill is-warn', text: `L5 第三方 · 残余 ${bi.remainingTotal} 条` }
  if (bi.status === 'clean' || bi.status === 'armored-partial') return { cls: 'al-pill is-warn', text: `L5 待清理 ${bi.remainingTotal} 处` }
  return { cls: 'al-pill', text: 'L5 未识别版本' }
}

export function createMatrixView({ store, transport }) {
  const fmtErr = (raw) => { const h = humanizeError(raw); return `${h.title}：${h.cause}` }
  const ime = createImeGuard()
  const root = el('div', { class: 'al-view-matrix', style: { display: 'flex', flexDirection: 'column', gap: '14px' } })

  const makeRiskHeader = (tierCls, badgeText, titleText, descText) => el('div', { class: `al-risk-hd ${tierCls}` },
    el('span', { class: `al-risk-badge ${tierCls}` }, badgeText),
    el('strong', {}, titleText),
    el('span', { class: 'al-section-sub' }, descText),
  )

  // 1. 只读体检与 4-Agent 证据矩阵
  const obsEl = el('span', { class: 'al-section-sub' }, '基于本机安装、OAuth 凭据、监听服务与 ASAR/L5 只读探测')
  const agentGrid = el('div', { class: 'al-agent-grid' })
  const matrixSection = el('section', {},
    el('div', { class: 'al-section-hd' },
      el('div', {}, el('h3', { class: 'al-section-title' }, '本机 Agent 证据矩阵'), obsEl),
      el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => { transport.refreshAgents(); transport.refreshMcpHub() } }, '刷新探针'),
    ),
    agentGrid,
  )

  // 2. Local LLM 离线兜底槽
  const flStatusEl = el('span', { class: 'al-pill' }, '未配置')
  const flProbeBtn = el('button', {
    type: 'button', class: 'al-btn al-btn-sm',
    onClick: () => { transport.refreshLocalModels(); store.showToast('正在探测本机 Ollama / LM Studio...') },
  }, '探测本机模型')
  const flUrlIn = el('input', { type: 'url', class: 'al-input al-mono', placeholder: 'http://127.0.0.1:11434/v1/chat/completions', 'aria-label': 'Local LLM 接口地址' })
  const flModelIn = el('input', { type: 'text', class: 'al-input al-mono', placeholder: 'qwen2.5:14b', 'aria-label': 'Local LLM 模型名' })
  ime.attach(flUrlIn)
  ime.attach(flModelIn)
  const saveLocalLlm = async () => {
    const r = await transport.postAction('/__alice/agents/update', {
      agent: 'local-llm', baseUrl: flUrlIn.value.trim(), model: flModelIn.value.trim() || 'qwen2.5:14b',
    })
    if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('已更新本地兜底槽') }
    else store.showToast('保存失败 — ' + fmtErr(r?.error))
  }
  const onFlKey = (e) => { if (!ime.isPostCompositionEnter(e.target, e) && e.key === 'Enter') { e.preventDefault(); saveLocalLlm() } }
  flUrlIn.addEventListener('keydown', onFlKey)
  flModelIn.addEventListener('keydown', onFlKey)
  const flDetectedEl = el('div', { style: { marginTop: '8px' } })
  const flPresetsEl = el('div', { class: 'al-details-body' })
  const failoverCard = el('section', { class: 'al-card' },
    el('div', { class: 'al-section-hd' },
      el('div', {}, el('h3', { class: 'al-section-title' }, '本地模型兜底槽（Ollama / LM Studio / vLLM）'), el('span', { class: 'al-section-sub' }, 'OpenAI 兼容本地端点')),
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, flProbeBtn, flStatusEl),
    ),
    el('div', { class: 'al-fl-form' }, flUrlIn, flModelIn, el('button', { type: 'button', class: 'al-btn al-btn-primary al-btn-sm', onClick: saveLocalLlm }, '保存兜底槽')),
    flDetectedEl,
    el('details', { class: 'al-details', style: { marginTop: '10px' } },
      el('summary', {}, el('span', { class: 'al-section-title' }, '推荐离线模型目录'), el('span', { class: 'al-pill is-accent' }, '按需拉取')),
      flPresetsEl,
    ),
  )

  // 3. MCP 生态中心
  const mcpSummaryEl = el('span', { class: 'al-section-sub', style: { marginLeft: '8px' } }, '正在扫描本机 MCP 配置...')
  const mcpBadgeEl = el('span', { class: 'al-pill is-info' }, '--')
  const mcpGridEl = el('div', { class: 'al-mcp-grid' })
  const mcpPreviewEl = el('div', {})
  const mcpDetails = el('details', { class: 'al-details' },
    el('summary', {}, el('div', {}, el('span', { class: 'al-section-title' }, 'MCP / Skills 生态中心'), mcpSummaryEl), mcpBadgeEl),
    el('div', { class: 'al-details-body' },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' } },
        el('span', { class: 'al-section-sub' }, '只读扫描配置文件；挂载前自动备份原件。'),
        el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => transport.refreshMcpHub() }, '重新扫描'),
      ),
      mcpGridEl, mcpPreviewEl,
    ),
  )

  // 4. 运行状态与远程配对
  const controlCard = el('section', { class: 'al-card' })

  // 5. 脱敏实时日志
  const logCntEl = el('span', { class: 'al-pill al-mono' }, '0 行')
  const logBox = el('div', { class: 'al-log-box' }, '等待日志...')
  const logDetails = el('details', { class: 'al-details' },
    el('summary', {}, el('span', { class: 'al-section-title' }, '内核实时脱敏日志'), logCntEl),
    el('div', { class: 'al-details-body' },
      el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', marginBottom: '8px' } },
        el('button', {
          type: 'button', class: 'al-btn al-btn-sm',
          onClick: async () => { const r = await transport.postAction('/__alice/reload', {}); store.showToast(r?.ok ? `已热重载 (${r.frameBytes}B)` : '热重载失败'); transport.refreshAlive() },
        }, '热重载配置'),
        el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: () => transport.refreshLogs() }, '刷新日志'),
      ),
      logBox,
    ),
  )

  root.append(
    makeRiskHeader('is-ok', '只读体检', '只读证据采集', '检测安装状态、凭据与 ASAR/L5 完整性，不修改宿主文件'),
    matrixSection,
    makeRiskHeader('is-warn', '参数配置', '运行态参数配置', '仅写入爱丽丝自身配置文件，可随时回退'),
    failoverCard,
    makeRiskHeader('is-danger', '写入与补丁', '宿主文件写入与补丁', '涉及配置修改或二进制净化前请先预览/干跑'),
    mcpDetails,
    controlCard,
    logDetails,
  )

  let lastAgentsSig = '', lastLocalModelsSig = '', lastMcpSig = '', lastSettingsSig = '', lastLogsSig = ''

  const renderAgentCards = (state) => {
    const snap = state.agentsSnap || { agents: [] }
    if (snap.observedAt) setText(obsEl, `最近探针观测：${fmtAge(snap.observedAt)}`)
    const diff = state.ui.codexDiff
    const l5Prev = state.ui.l5Preview
    const stableAgents = (snap.agents || []).map((a) => ({ ...a, evidence: a.evidence ? { ...a.evidence, observedAt: 0 } : null }))
    const sig = JSON.stringify([stableAgents, diff, l5Prev])
    if (sig === lastAgentsSig) return
    lastAgentsSig = sig

    const agents = Array.isArray(snap.agents) ? snap.agents : []
    agentGrid.replaceChildren(...agents.map((a) => {
      const st = agentStatusBadge(a)
      const extras = []
      if (a.id === 'antigravity') {
        const bi = a.binaryIntegrity
        const l5b = l5BadgeInfo(bi)
        const isRes = bi?.status === 'foreign-armor-residual'
        const canL5Act = Boolean(bi && (bi.status === 'clean' || bi.status === 'armored-partial' || isRes))
        extras.push(el('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
          ['native', 'carbon', 'hydrogen'].map((rt) => el('button', {
            type: 'button', class: `al-chip ${a.route === rt ? 'is-active' : ''}`,
            onClick: async () => {
              const r = await transport.postAction('/__alice/agents/update', { agent: 'antigravity', neonRoute: rt })
              if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('路由已切换至 ' + rt) }
              else store.showToast('切换失败 — ' + fmtErr(r?.error))
            },
          }, rt)),
        ))
        if (l5b) extras.push(el('div', { style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' } }, el('span', { class: l5b.cls }, l5b.text)))
        const acts = []
        if (a.needsRepair) {
          acts.push(el('span', { class: 'al-risk-badge is-danger' }, '高危写入'))
          acts.push(el('button', {
            type: 'button', class: 'al-btn al-btn-primary al-btn-sm',
            onClick: async (e) => {
              const btn = e.currentTarget; btn.disabled = true
              const r = await transport.postAction('/__alice/agents/repair-antigravity', {})
              btn.disabled = false
              store.showToast(r?.ok ? 'ASAR 补丁已续补，重启生效' : (r?.status === 'busy' ? '宿主运行中，请先关闭后重试' : ('续补失败 — ' + fmtErr(r?.error))))
              if (r?.ok) transport.refreshAgents()
            },
          }, '一键续补 ASAR'))
        }
        if (canL5Act) {
          acts.push(el('button', {
            type: 'button', class: 'al-btn al-btn-sm',
            onClick: async (e) => {
              const btn = e.currentTarget; btn.disabled = true
              const r = await transport.postAction('/__alice/agents/l5-patch', { apply: false, allowForeignResidual: isRes })
              btn.disabled = false
              store.setUi({ l5Preview: r }, 'agents')
              store.showToast(r?.ok ? `L5 干跑完成：计划 ${r.plannedEdits || 0} 处` : ('L5 检测异常 — ' + fmtErr(r?.error)))
            },
          }, 'L5 干跑'))
          acts.push(el('button', {
            type: 'button', class: 'al-btn al-btn-primary al-btn-sm',
            onClick: async (e) => {
              const btn = e.currentTarget; btn.disabled = true
              const r = await transport.postAction('/__alice/agents/l5-patch', { apply: true, allowForeignResidual: isRes })
              btn.disabled = false
              store.setUi({ l5Preview: r }, 'agents')
              store.showToast(r?.ok ? 'L5 等长净化已完成，重启生效' : ('L5 应用失败 — ' + fmtErr(r?.error)))
              if (r?.ok) transport.refreshAgents()
            },
          }, isRes ? '清理残余条文' : 'L5 等长净化'))
        }
        if (bi?.hasBackup) {
          acts.push(el('button', {
            type: 'button', class: 'al-btn al-btn-sm',
            onClick: async (e) => {
              const btn = e.currentTarget; btn.disabled = true
              const r = await transport.postAction('/__alice/agents/l5-rollback', { apply: true })
              btn.disabled = false
              store.setUi({ l5Preview: null }, 'agents')
              store.showToast(r?.ok ? 'L5 已无损回滚' : ('回滚失败 — ' + fmtErr(r?.error)))
              if (r?.ok) transport.refreshAgents()
            },
          }, '回滚 L5'))
        }
        if (acts.length) extras.push(el('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap', alignItems: 'center' } }, acts))
        if (a.hostVersion && !a.needsRepair) extras.push(el('div', { class: 'al-mono', style: { fontSize: '11px', color: 'var(--ink-3)' } }, `宿主 v${a.hostVersion} · ASAR 健康`))
        if (l5Prev) extras.push(el('div', { class: 'al-diff-box' }, l5Prev.ok ? `L5 预演 (${l5Prev.status}): 计划 ${l5Prev.plannedEdits ?? l5Prev.applied ?? 0} 处` : fmtErr(l5Prev.error || 'L5 不可用')))
      } else if (a.id === 'codex') {
        const models = Array.isArray(a.availableModels) && a.availableModels.length ? a.availableModels : ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol']
        const portLabel = snap.port ? `:${snap.port}` : '统一网关'
        extras.push(el('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
          models.map((m) => el('button', {
            type: 'button', class: `al-chip ${a.engine === m ? 'is-active' : ''}`,
            onClick: async () => {
              const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', model: m })
              if (r?.ok) { store.state.agentsSnap = r; store.setUi({ codexDiff: null }, 'agents'); store.showToast('Codex 模型已切换至 ' + m) }
              else store.showToast('切换失败 — ' + fmtErr(r?.error))
            },
          }, m.replace(/^gpt-/, ''))),
        ))
        extras.push(el('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
          ['high', 'xhigh', 'max', 'ultra', 'persistent'].map((ef) => el('button', {
            type: 'button', class: `al-chip ${a.reasoningEffort === ef ? 'is-active' : ''}`,
            onClick: async () => {
              const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', reasoningEffort: ef })
              if (r?.ok) { store.state.agentsSnap = r; store.setUi({ codexDiff: null }, 'agents'); store.showToast('推理档位已设为 ' + ef) }
              else store.showToast('更新失败 — ' + fmtErr(r?.error))
            },
          }, ef === 'persistent' ? '∞ persistent' : ef)),
        ))
        extras.push(el('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap' } },
          el('button', {
            type: 'button', class: 'al-btn al-btn-sm',
            onClick: async () => {
              const r = await transport.postAction('/__alice/agents/preview', { gatewayMode: 'alice-unified' })
              if (!r?.ok) { store.showToast('预览失败 — ' + fmtErr(r?.error)); return }
              store.setUi({ codexDiff: r }, 'agents')
              store.showToast(r.changed ? `预览到 ${r.diffLines.length} 行变更` : '已是统一网关配置')
            },
          }, '预览 Diff'),
          el('button', {
            type: 'button', class: 'al-btn al-btn-primary al-btn-sm',
            onClick: async () => {
              const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', gatewayMode: 'alice-unified' })
              if (r?.ok) { store.state.agentsSnap = r; store.setUi({ codexDiff: null }, 'agents'); store.showToast('Codex 已切换至统一网关') }
              else store.showToast('切换失败 — ' + fmtErr(r?.error))
            },
          }, `切到 ${portLabel}`),
        ))
        if (a.hasLoudInstructions) {
          extras.push(el('div', { style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' } },
            el('span', { class: 'al-risk-badge is-danger' }, '写入配置'),
            el('button', {
              type: 'button', class: 'al-btn al-btn-danger al-btn-sm',
              onClick: async () => {
                const r = await transport.postAction('/__alice/agents/update', { agent: 'codex', clearLoudInstructions: true })
                if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('已清理旧指令文件引用') }
                else store.showToast('操作失败 — ' + fmtErr(r?.error))
              },
            }, '卸载高熵旧指令'),
          ))
        }
        if (diff?.diffLines?.length) {
          extras.push(el('div', { class: 'al-diff-box' }, diff.diffLines.map((l) => el('div', { class: l.type === 'add' ? 'al-diff-add' : 'al-diff-del' }, `${l.type === 'add' ? '+' : '-'} L${l.line}: ${l.text}`))))
        }
      } else if (a.id === 'minimax') {
        extras.push(el('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
          ['MiniMax-M3.1-Flash', 'MiniMax-M4'].map((m) => el('button', {
            type: 'button', class: `al-chip ${a.fallbackModel === m ? 'is-active' : ''}`,
            onClick: async () => {
              const r = await transport.postAction('/__alice/agents/update', { agent: 'minimax', fallbackModel: m })
              if (r?.ok) { store.state.agentsSnap = r; store.notify('agents'); store.showToast('兜底模型已设为 ' + m) }
              else store.showToast('切换失败 — ' + fmtErr(r?.error))
            },
          }, m)),
        ))
      } else if (a.id === 'dsh') {
        extras.push(el('div', { class: 'al-mono', style: { fontSize: '11px', color: 'var(--ink-3)' } }, `端口 :${a.port || 19387}${a.pid ? ' · PID ' + a.pid : ''}`))
      }

      return el('div', { class: 'al-agent-card', dataset: { agentId: a.id } },
        el('div', { class: 'al-agent-hd' },
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '0' } },
            createAgentIconEl(a.id, 26),
            el('div', { style: { minWidth: '0' } }, el('div', { class: 'al-agent-name' }, a.name), el('div', { class: 'al-agent-eng' }, a.engine)),
          ),
          el('span', { class: st.cls }, st.text),
        ),
        el('div', { class: 'al-agent-ev' }, a.statusReason || ''),
        a.warning ? el('div', { class: 'al-pill is-warn', style: { whiteSpace: 'normal', borderRadius: '6px' } }, a.warning) : null,
        ...extras,
      )
    }))
  }

  const renderLocalModels = (state) => {
    const lm = state.localModelsSnap
    flProbeBtn.disabled = Boolean(state.localModelsLoading)
    flProbeBtn.textContent = state.localModelsLoading ? '探测中...' : '探测本机模型'
    const sig = JSON.stringify([Boolean(state.localModelsLoading), lm?.probedAt, lm?.installedModels, lm?.presets?.length, state.agentsSnap?.failoverSlot?.model])
    if (sig === lastLocalModelsSig) return
    lastLocalModelsSig = sig
    const installed = Array.isArray(lm?.installedModels) ? lm.installedModels : []
    const curModel = state.agentsSnap?.failoverSlot?.model || ''
    if (installed.length) {
      flDetectedEl.replaceChildren(el('div', { class: 'al-preset-row' },
        el('span', { class: 'al-section-sub' }, '已装模型：'),
        ...installed.slice(0, 8).flatMap((m) => [
          el('button', {
            type: 'button', class: `al-chip ${curModel === m.name ? 'is-active' : ''}`,
            onClick: async () => {
              flUrlIn.value = m.baseUrl || 'http://127.0.0.1:11434/v1/chat/completions'
              flModelIn.value = m.name
              await saveLocalLlm()
            },
          }, `${m.name}${m.sizeGB ? ` (${m.sizeGB}G)` : ''}`),
          m.runCmd ? el('button', { type: 'button', class: 'al-btn al-btn-ghost al-btn-sm', onClick: async () => store.showToast((await copyTextSafe(m.runCmd)) ? '已复制命令' : '复制失败') }, '复制') : null,
        ]).filter(Boolean),
      ))
    } else if (lm) {
      flDetectedEl.replaceChildren(el('div', { class: 'al-section-sub' }, '未探测到运行中的 Ollama (:11434) 或 LM Studio (:1234)。'))
    }
    const presets = Array.isArray(lm?.presets) ? lm.presets : []
    flPresetsEl.replaceChildren(presets.length
      ? el('div', { class: 'al-mcp-grid' }, presets.map((p) => el('div', { class: 'al-mcp-card' },
          el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' } }, el('strong', { style: { fontSize: '12px' } }, p.label), el('span', { class: 'al-pill is-ok' }, p.downloads)),
          el('div', { class: 'al-mono', style: { fontSize: '11px', color: 'var(--ink-3)', wordBreak: 'break-all' } }, p.hfRepo),
          el('div', { style: { fontSize: '11px', color: 'var(--ink-2)' } }, p.recommendedFor),
          el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: async () => store.showToast((await copyTextSafe('ollama run ' + p.ollamaHint)) ? '已复制命令' : '复制失败') }, '复制拉取命令'),
        )))
      : el('div', { class: 'al-section-sub' }, '点击「探测本机模型」加载推荐目录。'))
  }

  const renderMcpHub = (state) => {
    const hub = state.mcpHubSnap
    const prev = state.ui.mcpPreview
    const sig = JSON.stringify([hub?.observedAt, hub?.configuredSummary, hub?.catalog, prev])
    if (sig === lastMcpSig) return
    lastMcpSig = sig
    if (!hub) return
    const cs = hub.configuredSummary || {}
    setText(mcpSummaryEl, `Codex ${cs.codexMcpCount || 0} MCP · Antigravity ${cs.antigravityMcpCount || 0} MCP`)
    setText(mcpBadgeEl, `${cs.matchedReverseCount || 0} / ${(hub.catalog || []).length}`)
    mcpGridEl.replaceChildren(...(hub.catalog || []).map((item) => el('div', { class: 'al-mcp-card' },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' } },
        el('strong', { style: { fontSize: '12px' } }, item.name),
        el('span', { class: `al-pill ${item.configured ? 'is-ok' : ''}` }, `${item.configured ? '已配置' : (item.kind || 'CLI')} · ${item.stars}`),
      ),
      el('div', { class: 'al-mono', style: { fontSize: '11px', color: 'var(--ink-3)' } }, item.repo),
      el('div', { style: { fontSize: '11px', color: 'var(--ink-2)', lineHeight: '1.45' } }, item.summary),
      el('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: 'auto' } },
        item.canMountCodex && !item.configuredCodex
          ? [
              el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: async () => { const r = await transport.postAction('/__alice/mcp-hub/mount', { id: item.id, apply: false }); store.setUi({ mcpPreview: r }, 'mcpHub') } }, '预览 TOML'),
              el('button', {
                type: 'button', class: 'al-btn al-btn-primary al-btn-sm',
                onClick: async (e) => { const b = e.currentTarget; b.disabled = true; const r = await transport.postAction('/__alice/mcp-hub/mount', { id: item.id, apply: true }); b.disabled = false; store.setUi({ mcpPreview: null }, 'mcpHub'); if (r?.ok) { transport.refreshMcpHub(); transport.refreshAgents(); store.showToast(`已挂载 ${item.id}`) } else store.showToast('挂载失败 — ' + fmtErr(r?.error)) },
              }, '挂载至 Codex'),
            ]
          : null,
        item.installHint ? el('button', { type: 'button', class: 'al-btn al-btn-sm', onClick: async () => store.showToast((await copyTextSafe(item.installHint)) ? '已复制命令' : '复制失败') }, '复制命令') : null,
      ),
    )))
    mcpPreviewEl.replaceChildren(...(prev?.preview ? [el('div', { class: 'al-diff-box', style: { marginTop: '10px' } }, el('strong', {}, '配置预览'), el('pre', { style: { margin: '6px 0 0', whiteSpace: 'pre-wrap' } }, prev.preview))] : []))
  }

  const renderControls = (state) => {
    const cfg = state.alive?.settings || {}
    const pair = state.ui.pairResult
    const sig = JSON.stringify([Boolean(cfg.remoteTailscale), pair])
    if (sig === lastSettingsSig) return
    lastSettingsSig = sig
    const sw = el('button', {
      type: 'button', class: 'al-switch', role: 'switch',
      'aria-label': 'Tailscale 局域网 / 手机远控',
      'aria-checked': cfg.remoteTailscale ? 'true' : 'false',
      onClick: async () => {
        const r = await transport.postAction('/__alice/settings', { remoteTailscale: !cfg.remoteTailscale })
        if (r?.ok && store.state.alive) { store.state.alive.settings = r.settings; store.notify('alive'); store.showToast('配置已保存') }
        else store.showToast('保存失败 — ' + fmtErr(r?.error))
      },
    })
    controlCard.replaceChildren(
      el('div', { class: 'al-section-hd' },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } }, el('h3', { class: 'al-section-title' }, '远程接入与配对'), el('span', { class: 'al-pill is-info' }, 'CSRF 强校验')),
        el('button', {
          type: 'button', class: 'al-btn al-btn-sm',
          onClick: async () => {
            const r = await transport.postAction('/__alice/pair', {})
            if (r?.ok) { store.setUi({ pairResult: r }, 'alive'); const ok = await copyTextSafe(r.tailscaleUrl || r.localUrl); store.showToast(ok ? '配对链接已复制' : '配对链接已生成') }
            else store.showToast('生成失败 — ' + fmtErr(r?.error))
          },
        }, '生成 60s 配对链接'),
      ),
      el('div', { class: 'al-setting-row' },
        el('div', {}, el('div', { style: { fontWeight: '600', fontSize: '13px' } }, 'Tailscale 远控'), el('div', { style: { fontSize: '12px', color: 'var(--ink-3)' } }, '生成一次性 60 秒手机配对链接')),
        sw,
      ),
      pair?.ok
        ? el('div', { class: 'al-diff-box', style: { marginTop: '10px' } },
            el('div', {}, el('strong', {}, '一次性配对链接（60 秒有效）')),
            el('div', { style: { marginTop: '4px', wordBreak: 'break-all' } }, pair.tailscaleUrl || pair.localUrl),
            pair.restartHint ? el('div', { style: { color: 'var(--warn)', marginTop: '4px' } }, pair.restartHint) : null,
            el('button', { type: 'button', class: 'al-btn al-btn-sm', style: { marginTop: '6px' }, onClick: async () => store.showToast((await copyTextSafe(pair.tailscaleUrl || pair.localUrl || '')) ? '已复制配对链接' : '复制失败') }, '复制链接'),
          )
        : null,
    )
  }

  return {
    el: root,
    render(state) {
      renderAgentCards(state)
      const fl = state.agentsSnap?.failoverSlot
      if (fl) {
        flStatusEl.textContent = fl.online ? '就绪' : '未配置'
        flStatusEl.className = 'al-pill ' + (fl.online ? 'is-ok' : '')
        if (getDeepActiveElement(root) !== flUrlIn) flUrlIn.value = fl.baseUrl || ''
        if (getDeepActiveElement(root) !== flModelIn) flModelIn.value = fl.model || 'qwen2.5:14b'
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
