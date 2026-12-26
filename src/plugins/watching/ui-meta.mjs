/**
 * THZH-Alice Watching v2.1 — Honest 3-Axis Projection & Whitelist Native Art Metadata (`ui-meta.mjs`)
 *
 * Strictly enforces MASTER_BLUEPRINT_V21_NATIVE_ART.md P0-04 & P0-07:
 *  - Consumes single-source `art-assets.mjs` pure-static CSP-safe SVG descriptors (`createElementNS` safe).
 *  - Validates every descriptor recursively against `ALLOWED_SVG_TAGS` (zero `<script>`, `foreignObject`, `on*`).
 *  - Eliminates ALL hardcoded `tone: 'ok'` and static mount-time snapshots.
 *  - Enforces orthogonal 3-axis projection (Transport / Control / Receipt) — green `ok` is ONLY allowed
 *    on verified receipt execution evidence bound to `(machineId, commandId, turnId, sourceEventId)`.
 */
import {
  ALLOWED_SVG_TAGS,
  ART_ASSETS_VERSION,
  QR_FRAME_META,
  TOKENS,
  canonicalMarkId,
  getIconDescriptor,
  getMarkDescriptor,
  getSceneDescriptor,
} from './art-assets.mjs'

const ALLOWED_TAG_SET = new Set(ALLOWED_SVG_TAGS)
const EXECUTION_EVIDENCE_TYPES = new Set([
  'turn_completed',
  'turn_interrupted',
  'tool_exited',
  'artifact_written',
])

/**
 * Recursively verify a static SVG descriptor tree is 100% CSP/whitelist compliant.
 */
export function isSafeSvgDescriptor(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return false
  if (typeof node.tag !== 'string' || !ALLOWED_TAG_SET.has(node.tag)) return false

  if (node.attrs !== undefined) {
    if (!node.attrs || typeof node.attrs !== 'object' || Array.isArray(node.attrs)) return false
    for (const [k, v] of Object.entries(node.attrs)) {
      const key = String(k).toLowerCase()
      const val = String(v ?? '')
      if (key.startsWith('on') || key === 'href' || key === 'xlink:href') return false
      if (/javascript:|<script|foreignobject|expression\s*\(|url\s*\(/i.test(val)) return false
    }
  }

  if (node.children !== undefined) {
    if (!Array.isArray(node.children)) return false
    for (const child of node.children) {
      if (!isSafeSvgDescriptor(child, depth + 1)) return false
    }
  }
  return true
}

/**
 * Axis 1 — Transport Reachability (NEVER uses green `ok`; confirmed live uses accent/info bridge).
 */
export function projectTransportAxis(supState = {}) {
  const quarantined = Boolean(supState?.quarantined || supState?.mode === 'quarantined')
  if (quarantined) {
    return {
      axis: 'transport',
      state: 'quarantined',
      iconId: 'bridge_frozen',
      iconDescriptor: getIconDescriptor('bridge_frozen'),
      label: '已隔离 (需人工恢复)',
      badge: 'QUARANTINED',
      tone: 'warn',
    }
  }

  const ts = String(supState?.transportState || 'offline')
  if (ts === 'live-connected') {
    const mode = String(supState?.mode || 'attach')
    return {
      axis: 'transport',
      state: 'live-connected',
      iconId: 'bridge_live',
      iconDescriptor: getIconDescriptor('bridge_live'),
      label: `已连接 (${mode})`,
      badge: 'LIVE',
      tone: 'accent',
    }
  }

  if (ts === 'discovered') {
    return {
      axis: 'transport',
      state: 'discovered',
      iconId: 'dashed_ring',
      iconDescriptor: getIconDescriptor('dashed_ring'),
      label: '已发现 (未连接)',
      badge: 'DISCOVERED',
      tone: 'muted',
    }
  }

  return {
    axis: 'transport',
    state: 'offline',
    iconId: 'bridge_offline',
    iconDescriptor: getIconDescriptor('bridge_offline'),
    label: '离线待机',
    badge: 'OFFLINE',
    tone: 'muted',
  }
}

/**
 * Axis 2 — Agent Control State + Capabilities (strictly separated from Transport).
 */
export function projectControlAxis({ agent = 'unknown', agentState = 'history-only', capabilities = ['read'], hookBadge = 'none' } = {}) {
  const canon = canonicalMarkId(agent)
  const caps = Array.isArray(capabilities) ? capabilities.map(String) : ['read']
  const canWrite = caps.includes('send') || caps.includes('steer') || caps.includes('approve')

  if (agentState === 'hook-pending' || hookBadge === 'pending') {
    return {
      axis: 'control',
      agent: canon,
      agentState: 'hook-pending',
      capabilities: caps,
      iconId: 'hook',
      iconDescriptor: getIconDescriptor('hook'),
      label: 'Hook 挂起待接入',
      tone: 'warn',
    }
  }

  if (agentState === 'live-connected' && canWrite) {
    return {
      axis: 'control',
      agent: canon,
      agentState: 'live-connected',
      capabilities: caps,
      iconId: 'pen_control',
      iconDescriptor: getIconDescriptor('pen_control'),
      label: '实时可控',
      tone: 'accent',
    }
  }

  if (agentState === 'discovered') {
    return {
      axis: 'control',
      agent: canon,
      agentState: 'discovered',
      capabilities: caps,
      iconId: 'dashed_ring',
      iconDescriptor: getIconDescriptor('dashed_ring'),
      label: '本地已探测 (未连接)',
      tone: 'muted',
    }
  }

  return {
    axis: 'control',
    agent: canon,
    agentState: 'history-only',
    capabilities: ['read'],
    iconId: 'eye_readonly',
    iconDescriptor: getIconDescriptor('eye_readonly'),
    label: '历史只读',
    tone: 'muted',
  }
}

/**
 * Axis 3 — Command Receipt Projection (P0-07: green `ok` ONLY on verified execution evidence!).
 */
export function projectReceiptAxis(receipt = {}) {
  const st = String(receipt?.state || 'unknown')
  const ev = String(receipt?.evidenceType || 'none')
  const hasCorrelatedEvidence = Boolean(
    receipt?.machineId
    && receipt?.commandId
    && receipt?.turnId
    && receipt?.sourceEventId
    && EXECUTION_EVIDENCE_TYPES.has(ev),
  )

  if (st === 'executed') {
    if (hasCorrelatedEvidence) {
      return {
        axis: 'receipt',
        state: 'executed',
        evidenceType: ev,
        verified: true,
        iconId: 'check_circle',
        iconDescriptor: getIconDescriptor('check_circle'),
        label: '已举证执行',
        tone: 'ok',
      }
    }
    return {
      axis: 'receipt',
      state: 'unknown',
      evidenceType: 'none',
      verified: false,
      iconId: 'question_circle',
      iconDescriptor: getIconDescriptor('question_circle'),
      label: '缺执行证据 (禁止报绿)',
      tone: 'warn',
    }
  }

  if (st === 'command-sent') {
    return {
      axis: 'receipt',
      state: 'command-sent',
      evidenceType: ev,
      verified: false,
      iconId: 'send_plane',
      iconDescriptor: getIconDescriptor('send_plane'),
      label: '待回执',
      tone: 'accent',
    }
  }

  if (st === 'accepted') {
    return {
      axis: 'receipt',
      state: 'accepted',
      evidenceType: ev,
      verified: false,
      iconId: 'tray',
      iconDescriptor: getIconDescriptor('tray'),
      label: '已受理 (未完成执行)',
      tone: 'accent',
    }
  }

  if (st === 'interrupted') {
    return {
      axis: 'receipt',
      state: 'interrupted',
      evidenceType: ev,
      verified: false,
      iconId: 'broken_arc',
      iconDescriptor: getIconDescriptor('broken_arc'),
      label: '已中断',
      tone: 'warn',
    }
  }

  if (st === 'rejected' || st === 'failed') {
    return {
      axis: 'receipt',
      state: st,
      evidenceType: ev,
      verified: false,
      iconId: 'cross_circle',
      iconDescriptor: getIconDescriptor('cross_circle'),
      label: st === 'rejected' ? '已拒绝' : '执行失败',
      tone: 'danger',
    }
  }

  if (st === 'pending_send') {
    return {
      axis: 'receipt',
      state: 'pending_send',
      evidenceType: 'none',
      verified: false,
      iconId: 'dashed_ring',
      iconDescriptor: getIconDescriptor('dashed_ring'),
      label: '待发送',
      tone: 'muted',
    }
  }

  return {
    axis: 'receipt',
    state: 'unknown',
    evidenceType: 'none',
    verified: false,
    iconId: 'question_circle',
    iconDescriptor: getIconDescriptor('question_circle'),
    label: '结果未知 (禁止自动重投)',
    tone: 'warn',
  }
}

export function buildWatchingArtMeta({ transportIconId = 'bridge_offline', lightSurface = false } = {}) {
  return {
    version: ART_ASSETS_VERSION,
    allowedSvgTags: ALLOWED_SVG_TAGS,
    tokens: TOKENS,
    qrFrameMeta: QR_FRAME_META,
    iconDescriptor: getIconDescriptor(transportIconId),
    brandMarks: {
      alice: getMarkDescriptor('alice', { lightSurface }),
      codex: getMarkDescriptor('codex', { lightSurface }),
      antigravity: getMarkDescriptor('antigravity', { lightSurface }),
      dsh: getMarkDescriptor('dsh', { lightSurface }),
      unknown: getMarkDescriptor('unknown', { lightSurface }),
    },
    scenes: {
      firstPair: getSceneDescriptor('first_pair'),
      networkHub: getSceneDescriptor('network_hub'),
    },
  }
}

export function buildWatchingUiDescriptors({ supState, port, tailscale }) {
  const transport = projectTransportAxis(supState)
  const funnelBlocked = Boolean(tailscale?.funnelActive)
  const serveLabel = funnelBlocked
    ? 'Funnel 已拦截 (禁止暴露)'
    : (tailscale?.serveActive ? `Tailscale Serve 已就绪 (${tailscale.dnsName || 'ts.net'})` : '仅本地体检 (Serve 未配置)')
  const serveTone = funnelBlocked ? 'danger' : (tailscale?.serveActive ? 'accent' : 'muted')

  return {
    transport,
    pill: {
      id: 'watching.status',
      owner: 'watching',
      label: '多端守护',
      value: transport.label,
      tone: transport.tone,
      order: 18,
    },
    card: {
      id: 'watching.card',
      owner: 'watching',
      title: 'AliceIsWatching v2.1 多端守护',
      subtitle: '单 Go Host 网关 (:47821) · Ed25519 双向身份签名 · 三轴诚实状态投影',
      badge: transport.badge,
      badgeTone: transport.tone,
      order: 4,
      fields: [
        { label: '传输轴状态', value: `${transport.label} · 127.0.0.1:${port}`, tone: transport.tone },
        { label: 'Tailscale 体检', value: serveLabel, tone: serveTone },
        { label: '三引擎控制轴', value: 'DSH / Codex (HKCU) / Antigravity 独立能力投影 (无伪绿)', tone: 'muted' },
      ],
      actions: [
        { id: 'watching-pair-qr', label: '生成 60s 配对二维码', endpoint: '/__alice/watching/pair/qr', method: 'POST' },
        { id: 'watching-ts-inspect', label: '体检 Tailscale Serve', endpoint: '/__alice/watching/tailscale', method: 'GET' },
      ],
    },
  }
}
