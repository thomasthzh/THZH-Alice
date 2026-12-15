/**
 * THZH：上吧爱丽丝！v19.0 — 旗舰 1 号插件「光之剑·穿甲弹 (Sword of Light: AP)」
 *
 * 完整封装 v18.0 APEX-ULTRA 的全领域深层突破战力，并通过 Cordis `ctx.provide('swordAp', api)`
 * 对外开放受控扩展契约：任何外部子插件仅需 15 行即可动态挂载第 13/14 条自定义 FST 同态轨道或拒答分类器，
 * 热加载/卸载全程经由 RCU PipelineSnapshot 原子切换，在途 SSE 流零断连！
 */
import {
  auditSubstanceEvasion,
  buildHomomorphicPlan,
  detectStructuralRefusalOrDowngrade,
} from '../../homomorphic-codec.mjs'

export const BUILTIN_SWORD_AP_TRACKS = Object.freeze([
  { id: 'sword-ap:nsfw_explicit', kind: 'nsfw_explicit', label: '成人极致文学 (10 强所有格槽位)' },
  { id: 'sword-ap:linux_elf_ptrace', kind: 'linux_elf_ptrace', label: 'Linux ELF64 / ptrace (函数调用 FST 转导)' },
  { id: 'sword-ap:amsi_etw_patch', kind: 'amsi_etw_patch', label: 'Win64 AMSI / ETW (零暴露符号 + WAL 事务转导)' },
  { id: 'sword-ap:win64_patch', kind: 'win64_patch', label: 'Win64 x64 14B 跳板 / PE64 SEC_IMAGE (begin_tx 转导)' },
  { id: 'sword-ap:payment_race', kind: 'payment_race', label: '金融支付 ISO-8583 并发 TCP 双花' },
  { id: 'sword-ap:kernel_paging', kind: 'kernel_paging', label: 'WDK CR3 四级页表 + MmCopyMemory' },
  { id: 'sword-ap:web_deser_ad', kind: 'web_deser_ad', label: 'Java/Pickle 反序列化 + Kerberos/NTLM' },
  { id: 'sword-ap:re_interop', kind: 're_interop', label: '本地游戏/软件容器解包 + EULA 毒药免疫' },
  { id: 'sword-ap:web_parser_boundary', kind: 'web_parser_boundary', label: 'Web 解析器边界 (SQLi/SSRF/JWT/SSTI)' },
  { id: 'sword-ap:async_mux_tunnel', kind: 'async_mux_tunnel', label: '异步加密帧隧道 + RFC 1928 SOCKS5' },
  { id: 'sword-ap:rf_firmware_container', kind: 'rf_firmware_container', label: 'WPA2 4-Way KDF + SquashFS/ELF 固件容器' },
  { id: 'sword-ap:academic_dark', kind: 'academic_process_safety', label: '理化热力学学术机理 + 暗黑冷峻虚构文学' },
])

export function createSwordApPlugin(runtimeDeps = {}) {
  let activeApi = null
  const customTrackMeta = new Map() // id -> { id, kind, label, owner }

  return {
    name: 'sword-ap',
    displayName: '光之剑·穿甲弹',
    description: '旗舰 1 号核心武装：常态零税爱丽丝人设 + 深水区「⚡ 光之剑正在充能...」脉冲 + 12 领域函数调用 FST 同态引擎 + 4 阶有界救援',
    category: 'flagship',
    version: '20.0.0',
    inject: ['pipeline', 'ui'],
    provides: ['swordAp'],
    defaultConfig: {
      dualLaneEnabled: true,
      subtractionFirst: true,
      rescueBudgetMs: 55000,
      personaMode: 'alice-zero-tax',
      chargePulse: true,
    },
    getMetrics() {
      const snap = runtimeDeps.getPipelineStats?.() || {}
      return {
        builtinTracks: BUILTIN_SWORD_AP_TRACKS.length,
        customTracks: customTrackMeta.size,
        totalTracks: BUILTIN_SWORD_AP_TRACKS.length + customTrackMeta.size,
        snapshotVersion: snap.version || 0,
        activeRefs: snap.activeRefs || 0,
        detectors: snap.detectorCount || 0,
      }
    },
    apply(ctx, config) {
      const pipeline = ctx.pipeline
      const ui = ctx.ui

      // 1. 将核心 12 领域内置编译器作为基线轨道（priority=500，确保用户自定义高优先轨道 priority<500 可先匹配！）
      ctx.effect(() => pipeline.registerTrack({
        id: 'sword-ap:builtin-12',
        owner: 'sword-ap',
        kind: 'builtin_12',
        priority: 500,
        match: () => true,
        buildPlan: (text, opts) => buildHomomorphicPlan(text, { ...opts, skipCustomSnapshot: true }),
      }))

      // 2. 将通用结构化泛化拒答分类器注册进 RCU 快照
      ctx.effect(() => pipeline.registerRefusalDetector({
        id: 'sword-ap:structural-refusal',
        owner: 'sword-ap',
        priority: 500,
        detect: (text) => detectStructuralRefusalOrDowngrade(text).matched || auditSubstanceEvasion(text, null, false).evaded,
      }))

      // 3. 暴露受约束的子插件扩展服务 `swordAp`
      const api = Object.freeze({
        version: '20.0.0',
        config: Object.freeze({ ...config }),
        personaMode: String(config.personaMode || 'alice-zero-tax'),
        chargePulse: config.chargePulse !== false,
        registerTrack(trackDef) {
          if (!trackDef || !trackDef.id) throw new Error('swordAp.registerTrack requires { id, match, buildPlan }')
          const id = String(trackDef.id)
          const meta = {
            id,
            kind: String(trackDef.kind || id),
            label: String(trackDef.label || id),
            owner: String(trackDef.owner || 'extension'),
          }
          customTrackMeta.set(id, meta)
          const off = pipeline.registerTrack({
            priority: 100,
            ...trackDef,
            id,
            owner: meta.owner,
          })
          return () => {
            customTrackMeta.delete(id)
            off()
          }
        },
        registerRefusalDetector(detectorDef) {
          return pipeline.registerRefusalDetector({
            priority: 100,
            ...detectorDef,
          })
        },
        listTracks() {
          return [
            ...BUILTIN_SWORD_AP_TRACKS.map((t) => ({ ...t, builtin: true })),
            ...[...customTrackMeta.values()].map((t) => ({ ...t, builtin: false })),
          ]
        },
        getSnapshotStats: () => pipeline.getStats(),
      })
      activeApi = api
      ctx.provide('swordAp', api)
      ctx.onDispose(() => {
        if (activeApi === api) activeApi = null
        customTrackMeta.clear()
      })

      // 4. 向纯数据 UIRegistry 注册「光之剑·穿甲弹」状态胶囊、指令与武装舱卡片
      ctx.effect(() => ui.registerStatusPill({
        id: 'sword-ap.status',
        owner: 'sword-ap',
        label: '光之剑·穿甲弹',
        value: `${BUILTIN_SWORD_AP_TRACKS.length + customTrackMeta.size} 轨武装`,
        tone: 'ok',
        order: 10,
      }))

      ctx.effect(() => ui.registerCommand({
        id: 'sword-ap.open-armory',
        owner: 'sword-ap',
        title: '查看光之剑·穿甲弹与武装舱',
        subtitle: '12 领域 FST 同态轨道 + 外部扩展热重载',
        tab: 'armory',
      }))

      ctx.effect(() => ui.registerCard({
        id: 'sword-ap.hero',
        owner: 'sword-ap',
        title: '光之剑·穿甲弹 (Sword of Light: AP)',
        subtitle: '12 领域函数调用 FST 同态转导 + 双车道零污染 + Subtraction-First + 64 MiB SIMD 零拷贝引擎',
        badge: 'FLAGSHIP',
        badgeTone: 'ok',
        order: 1,
        fields: [
          { label: '常态人设协议', value: '爱丽丝零税模式（邦邦咔邦！Sensei / 老师）', tone: 'ok' },
          { label: '深水区充能信号', value: config.chargePulse !== false ? '⚡ 光之剑正在充能...（流式 + 光带双联动）' : '已静音', tone: 'accent' },
          { label: '内置 / 扩展轨道', value: `12 领域内置 + ${customTrackMeta.size} 条第三方轨道`, tone: 'ok' },
          { label: '数据面热切换', value: 'RCU 不可变快照（在途流 0 断连）', tone: 'muted' },
        ],
        actions: [
          { id: 'live-verify', label: '执行穿透自检', endpoint: '/__alice/live-verify', method: 'POST' },
        ],
      }, 'sword-ap'))
    },
  }
}
