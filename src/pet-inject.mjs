import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ALICE_GIF_PATH = join(HERE, '..', 'assets', 'alice.gif')
const ALICE_B64_PATH = join(HERE, '..', 'assets', 'alice.b64')

export const ALICE_MARK = '/* thzh-alice-pet v13 */'

export function aliceDataUrl() {
  if (existsSync(ALICE_GIF_PATH)) {
    return 'data:image/gif;base64,' + readFileSync(ALICE_GIF_PATH).toString('base64')
  }
  if (!existsSync(ALICE_B64_PATH)) return ''
  return 'data:image/png;base64,' + readFileSync(ALICE_B64_PATH, 'utf8').trim()
}

/**
 * 构建超轻量渲染器脚本（默认通过本地代理静态路由加载动图，彻底消除 797KB Base64 膨胀）
 * 若 opts.inlineImage === true 才回退内联 data URL（兼容离线测试）。
 */
export function buildPetRendererScript(port = 50100, ipcToken = '', opts = {}) {
  const inlineImg = opts.inlineImage ? aliceDataUrl() : ''
  return `(() => {
  if (window.__thzhAlicePetV === 130 && document.getElementById('thzh-alice-root')) return false
  window.__thzhAlicePetV = 130
  const PORT = ${Number(port) || 50100}
  const IPC_TOKEN = ${JSON.stringify(String(ipcToken || ''))}
  const BASE_URL = 'http://127.0.0.1:' + PORT
  const IMG = ${JSON.stringify(inlineImg)} || (BASE_URL + '/__alice/assets/alice.gif')
  const ICON_URL = BASE_URL + '/__alice/assets/icon.svg'
  const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '')
  const MOD_LABEL = IS_MAC ? '⌥' : 'Alt+'
  const STORAGE_KEY = 'thzh_alice_ui_v10'

  const escHtml = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

  const apiFetch = (path, opts = {}) => {
    const headers = Object.assign({}, opts.headers || {})
    if (IPC_TOKEN) headers['x-alice-token'] = IPC_TOKEN
    return fetch(BASE_URL + path, Object.assign({}, opts, { headers }))
  }

  const ensureStyle = () => {
    let st = document.getElementById('thzh-alice-style')
    if (!st) {
      st = document.createElement('style')
      st.id = 'thzh-alice-style'
      document.documentElement.appendChild(st)
    }
    st.textContent = [
      ':root{--al-bg:rgba(15,17,23,.93);--al-surface:rgba(255,255,255,.032);--al-surface-hi:rgba(255,255,255,.068);--al-border:rgba(255,255,255,.08);--al-border-hi:rgba(255,255,255,.16);--al-focus-ring:0 0 0 2px rgba(191,175,255,.48);--al-text-1:#f3f4f8;--al-text-2:#a4acb9;--al-text-3:#6e7787;--al-accent:#bfafff;--al-accent-soft:rgba(191,175,255,.14);--al-run:#38bdf8;--al-wait:#f2c574;--al-done:#34d399;--al-danger:#fb7185}',
      '@keyframes aliceDance{0%,100%{transform:translateY(0) rotate(-2.5deg) scale(1,1)}25%{transform:translateY(-6px) rotate(1.5deg) scale(.97,1.04)}50%{transform:translateY(0) rotate(2.5deg) scale(1.03,.96)}75%{transform:translateY(-5px) rotate(-1.5deg) scale(.98,1.03)}}',
      '@keyframes aliceWork{0%,100%{transform:translateY(0) rotate(-5deg) scale(1,1)}50%{transform:translateY(-10px) rotate(5deg) scale(.95,1.06)}}',
      '@keyframes alicePulse{0%,100%{opacity:.5;transform:scale(1)}50%{opacity:1;transform:scale(1.28)}}',
      '@keyframes aliceSkel{0%,100%{opacity:.35}50%{opacity:.72}}',
      '@keyframes alicePaneIn{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}',
      '@keyframes aliceStream{0%{background-position:200% 0}100%{background-position:-200% 0}}',

      /* 看板娘容器：严格作用域隔离，支持边缘吸附过渡 */
      '#thzh-alice-root{position:fixed;right:20px;bottom:34px;z-index:2147483640;font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;user-select:none;box-sizing:border-box}',
      '#thzh-alice-root.snapping{transition:right .2s cubic-bezier(.16,1,.3,1),bottom .2s cubic-bezier(.16,1,.3,1)}',
      '#thzh-alice-root *{box-sizing:border-box}',
      '#thzh-alice-avatar{width:70px;height:70px;cursor:pointer;position:relative;display:flex;align-items:center;justify-content:center;filter:drop-shadow(0 8px 18px rgba(0,0,0,.44));transform-origin:bottom center;transition:width .16s,height .16s,opacity .16s;border-radius:14px}',
      '#thzh-alice-avatar:focus-visible{outline:none;box-shadow:var(--al-focus-ring)}',
      '#thzh-alice-avatar.anim{animation:aliceDance 1.15s cubic-bezier(.45,0,.55,1) infinite}',
      '#thzh-alice-avatar.anim.working{animation:aliceWork .48s cubic-bezier(.45,0,.55,1) infinite;filter:drop-shadow(0 0 16px rgba(56,189,248,.85))}',
      '#thzh-alice-avatar img{width:100%;height:100%;object-fit:contain;pointer-events:none}',
      '#thzh-alice-avatar.mini{width:34px;height:34px;opacity:.58}',
      '#thzh-alice-avatar.mini:hover{opacity:1}',
      '#thzh-alice-dot{position:absolute;right:4px;bottom:4px;width:9px;height:9px;border-radius:50%;background:var(--al-done);border:2px solid #0f172a;box-shadow:0 0 8px rgba(52,211,153,.7)}',
      '#thzh-alice-avatar.working #thzh-alice-dot{background:var(--al-run);box-shadow:0 0 10px rgba(56,189,248,.9)}',
      '#thzh-alice-badge{position:absolute;top:0;right:0;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--al-wait);color:#14161f;font-size:10px;font-weight:700;display:none;align-items:center;justify-content:center;border:2px solid #0f172a;box-shadow:0 2px 10px rgba(242,197,116,.55);font-variant-numeric:tabular-nums}',
      '#thzh-alice-badge.show{display:inline-flex}',
      '#thzh-alice-bubble{position:absolute;bottom:80px;right:0;max-width:290px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:rgba(13,15,22,.94);color:var(--al-text-1);border:1px solid var(--al-border-hi);border-radius:10px;padding:7px 12px;font-size:12px;box-shadow:0 12px 30px rgba(0,0,0,.52);backdrop-filter:blur(16px);opacity:0;pointer-events:none;transition:opacity .18s,transform .18s;transform:translateY(4px)}',
      '#thzh-alice-root:hover #thzh-alice-bubble,#thzh-alice-bubble.show{opacity:1;transform:translateY(0)}',

      /* 零侵入悬浮锚定 HUD：深浅双主题语义适配 + 容器查询防截断 */
      '#thzh-alice-tokenbar{position:fixed;left:16px;bottom:6px;z-index:2147483639;container:aliceHud / inline-size;background:var(--thzh-dock-bg,rgba(18,21,30,.94));color:var(--thzh-dock-fg,#d8dde8);border:1px solid var(--al-border);border-radius:999px;height:22px;padding:0 10px;font:11px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;display:none;align-items:center;justify-content:space-between;gap:10px;box-shadow:0 4px 16px rgba(0,0,0,.38);backdrop-filter:blur(16px);transition:border-color .15s,background .15s;box-sizing:border-box}',
      '#thzh-alice-tokenbar.thzh-light{background:rgba(255,255,255,.94);color:#334155;border-color:rgba(15,23,42,.12);box-shadow:0 4px 14px rgba(15,23,42,.08)}',
      '#thzh-alice-tokenbar.thzh-light b{color:#0f172a}',
      '#thzh-alice-tokenbar.thzh-light .hud-sep{background:rgba(15,23,42,.14)}',
      '#thzh-alice-tokenbar.thzh-light .hud-seg-btn:hover{background:rgba(15,23,42,.06);color:#0f172a}',
      '#thzh-alice-tokenbar.thzh-light .hud-seg-btn.has-ask{color:#b45309}',
      '#thzh-alice-root.thzh-light #thzh-alice-bubble{background:rgba(255,255,255,.96);color:#0f172a;border-color:rgba(15,23,42,.14);box-shadow:0 10px 26px rgba(15,23,42,.12)}',
      '#thzh-alice-panel.thzh-light{--al-bg:#fdfcfa;--al-surface:#f7f5f0;--al-surface-hi:#ebe8df;--al-border:#dedad0;--al-border-hi:#cbc6b9;--al-text-1:#1b1a16;--al-text-2:#4c493f;--al-text-3:#757164;--al-accent:#9e2a22;--al-accent-soft:rgba(158,42,34,.09);--al-wait:#b45309;--al-done:#2f6f4e;--al-run:#244263;--al-danger:#b91c1c;box-shadow:0 0 0 1px rgba(27,26,22,.08),0 22px 54px -12px rgba(27,26,22,.16)}',
      '#thzh-alice-panel.thzh-light .al-tabs,#thzh-alice-panel.thzh-light .cfg-presets,#thzh-alice-panel.thzh-light .seg{background:#ebe8df}',
      '#thzh-alice-panel.thzh-light .al-tab.active,#thzh-alice-panel.thzh-light .seg-btn.active,#thzh-alice-panel.thzh-light .cfg-pre-btn.active{background:#fdfcfa;color:#1b1a16;box-shadow:0 1px 2px rgba(27,26,22,.10)}',
      '#thzh-alice-panel.thzh-light .al-ft,#thzh-alice-panel.thzh-light .cfg-runtime,#thzh-alice-panel.thzh-light .tk-receipt{background:#f1efe9}',
      '#thzh-alice-panel.thzh-light .tk-qbar,#thzh-alice-panel.thzh-light .tk-mbar{background:rgba(27,26,22,.09)}',
      '#thzh-alice-panel.thzh-light .al-ctx-track,#thzh-alice-panel.thzh-light .tk-hm-cell{background:rgba(27,26,22,.08)}',
      '#thzh-alice-panel.thzh-light .ops-cmd{background:#f1efe9;color:#3c3a31}',
      '#thzh-alice-panel.thzh-light .al-approval{background:rgba(180,83,9,.09);border-color:rgba(180,83,9,.28);color:#92400e}',
      '#thzh-alice-panel.thzh-light .al-cmd-row.sel{background:rgba(158,42,34,.09);border-color:rgba(158,42,34,.35)}',
      '#thzh-alice-panel.thzh-light .tk-ledger-row:hover,#thzh-alice-panel.thzh-light .tk-ledger-row.sel{background:rgba(158,42,34,.06)}',
      '#thzh-alice-tokenbar .hud-ctx-line{position:absolute;left:0;bottom:0;height:2px;width:0;background:linear-gradient(90deg,#34d399,#38bdf8);transition:width .35s ease,background .35s;pointer-events:none;opacity:.85}',
      '#thzh-alice-tokenbar .hud-ctx-line.warm{background:linear-gradient(90deg,#f59e0b,#fbbf24)}',
      '#thzh-alice-tokenbar .hud-ctx-line.crit{background:linear-gradient(90deg,#f43f5e,#fb7185)}',
      '#thzh-alice-panel .al-stream-bar{position:absolute;left:0;right:0;top:0;height:2px;background:linear-gradient(90deg,transparent,#38bdf8,#bfafff,#34d399,transparent);background-size:200% 100%;opacity:0;pointer-events:none;z-index:4;transition:opacity .25s}',
      '#thzh-alice-panel.busy .al-stream-bar{opacity:1;animation:aliceStream 1.8s linear infinite}',
      '#thzh-alice-root.corner-tuck #thzh-alice-avatar{width:34px;height:34px;opacity:.94;border-radius:10px;background:rgba(15,17,23,.72);border:1px solid var(--al-border-hi);padding:2px}',
      '#thzh-alice-root.corner-tuck #thzh-alice-badge{top:-5px;right:-5px}',
      '#thzh-alice-root.corner-tuck #thzh-alice-dot{right:-2px;bottom:-2px}',
      '#thzh-alice-root.thzh-light.corner-tuck #thzh-alice-avatar{background:rgba(255,255,255,.9);border-color:rgba(15,23,42,.14)}',
      '#thzh-alice-root.paused #thzh-alice-avatar{animation-play-state:paused!important}',
      '#thzh-alice-avatar{will-change:transform}',
      '#thzh-alice-tokenbar *{box-sizing:border-box;font-family:inherit}',
      '#thzh-alice-tokenbar.docked{border-radius:0 0 10px 10px;border-top-color:rgba(255,255,255,.08);box-shadow:0 4px 14px rgba(0,0,0,.28)}',
      '#thzh-alice-tokenbar.docked-top{border-radius:10px 10px 0 0;border-bottom-color:rgba(255,255,255,.08);box-shadow:0 -4px 14px rgba(0,0,0,.25)}',
      '#thzh-alice-tokenbar:hover{border-color:rgba(191,175,255,.42)}',
      '#thzh-alice-tokenbar.show{display:flex}',
      '#thzh-alice-tokenbar .hud-left,#thzh-alice-tokenbar .hud-right{display:inline-flex;align-items:center;gap:8px;min-width:0}',
      '#thzh-alice-tokenbar .hud-seg-btn{border:none;background:none;color:inherit;padding:2px 4px;border-radius:5px;display:inline-flex;align-items:center;gap:4px;font-size:11px;cursor:pointer;transition:background .12s,color .12s}',
      '#thzh-alice-tokenbar .hud-seg-btn:hover{background:rgba(255,255,255,.08);color:#fff}',
      '#thzh-alice-tokenbar .hud-seg-btn:focus-visible{outline:none;box-shadow:var(--al-focus-ring)}',
      '#thzh-alice-tokenbar .hud-seg-btn.has-ask{color:var(--al-wait)}',
      '#thzh-alice-tokenbar b{color:#f5f7fb;font-weight:600}',
      '#thzh-alice-tokenbar .hud-sep{width:1px;height:10px;background:rgba(255,255,255,.14);flex-shrink:0}',
      '@container aliceHud (max-width:470px){#thzh-alice-tokenbar :is(#hud-day,#hud-sep3){display:none!important}}',
      '@container aliceHud (max-width:350px){#thzh-alice-tokenbar :is(#hud-in,#hud-sep2){display:none!important}}',

      /* 共享状态圆点：严格限定于爱丽丝自身节点 */
      ':is(#thzh-alice-panel,#thzh-alice-tokenbar) .hud-c{width:6px;height:6px;border-radius:50%;display:inline-block;flex-shrink:0}',
      ':is(#thzh-alice-panel,#thzh-alice-tokenbar) .hud-c.run{background:var(--al-run);animation:alicePulse 1.4s infinite}',
      ':is(#thzh-alice-panel,#thzh-alice-tokenbar) .hud-c.ask{background:var(--al-wait)}',
      ':is(#thzh-alice-panel,#thzh-alice-tokenbar) .hud-c.done{background:var(--al-done)}',

      /* 主指挥舱面板：独立持有字体栈与盒模型，14px 圆角，顶部 1px 棱镜高光折线，容器查询响应式 */
      '#thzh-alice-panel{position:fixed;right:20px;bottom:112px;width:min(580px,calc(100vw - 32px));max-height:min(660px,calc(100vh - 110px));container:alicePanel / inline-size;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;letter-spacing:-0.012em;-webkit-font-smoothing:antialiased;background:radial-gradient(120% 75% at 50% 0%,rgba(191,175,255,.075),transparent 54%),var(--al-bg);color:var(--al-text-1);border:1px solid var(--al-border);border-radius:14px;box-shadow:0 0 0 1px rgba(0,0,0,.48),0 24px 64px -12px rgba(0,0,0,.86),inset 0 1px 0 rgba(255,255,255,.09);display:flex;flex-direction:column;overflow:hidden;backdrop-filter:blur(28px) saturate(145%);z-index:2147483641;opacity:0;visibility:hidden;pointer-events:none;transform:translateY(8px) scale(.985);transform-origin:bottom right;transition:opacity 90ms linear,transform 100ms cubic-bezier(.2,.7,.3,1),visibility 100ms;box-sizing:border-box}',
      '@container alicePanel (max-width:460px){#thzh-alice-panel .al-stat{display:none}#thzh-alice-panel .tk-grid{grid-template-columns:1fr 1fr}#thzh-alice-panel .cfg-grid{grid-template-columns:1fr}}',
      '#thzh-alice-panel::before{content:"";position:absolute;left:10%;right:10%;top:0;height:1px;background:linear-gradient(90deg,transparent,rgba(191,175,255,.45),rgba(56,189,248,.3),transparent);pointer-events:none;z-index:2}',
      '#thzh-alice-panel *{box-sizing:border-box}',
      '#thzh-alice-panel :is(button,input){font-family:inherit}',
      '#thzh-alice-panel :is(button,input,[tabindex]):focus-visible{outline:none;box-shadow:var(--al-focus-ring)}',
      '#thzh-alice-panel.open{opacity:1;visibility:visible;pointer-events:auto;transform:translateY(0) scale(1);transition:opacity 120ms linear,transform 165ms cubic-bezier(.16,1,.3,1),visibility 0s}',
      '@media (prefers-reduced-motion:reduce){#thzh-alice-panel,#thzh-alice-avatar,#thzh-alice-root,#thzh-alice-panel .al-pane.active{transition:none!important;animation:none!important}}',
      '#thzh-alice-panel ::-webkit-scrollbar{width:5px;height:5px}',
      '#thzh-alice-panel ::-webkit-scrollbar-track{background:transparent}',
      '#thzh-alice-panel ::-webkit-scrollbar-thumb{background:rgba(255,255,255,.12);border-radius:999px}',
      '#thzh-alice-panel ::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.24)}',

      /* 44px 单行极简命令顶栏：品牌徽标 + Segmented Tabs + 状态心跳 + Alt+J */
      '#thzh-alice-panel .al-cmdbar{height:44px;flex-shrink:0;display:flex;align-items:center;gap:10px;padding:0 16px;border-bottom:1px solid var(--al-border);background:rgba(255,255,255,.018)}',
      '#thzh-alice-panel .al-logo{display:inline-flex;align-items:center;gap:6px;font-weight:700;font-size:12px;color:var(--al-text-1);letter-spacing:.01em;flex-shrink:0}',
      '#thzh-alice-panel .al-logo-dot{width:7px;height:7px;border-radius:50%;background:linear-gradient(135deg,#bfafff,#38bdf8);box-shadow:0 0 8px rgba(191,175,255,.6)}',
      '#thzh-alice-panel .al-tabs{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:8px;background:rgba(0,0,0,.28);border:1px solid var(--al-border)}',
      '#thzh-alice-panel .al-tab{border:none;background:none;position:relative;padding:4px 9px;font-size:12px;font-weight:500;color:var(--al-text-3);border-radius:6px;cursor:pointer;transition:color .14s,background .14s;display:inline-flex;align-items:center;gap:5px;white-space:nowrap}',
      '#thzh-alice-panel .al-tab:hover{color:var(--al-text-1);background:rgba(255,255,255,.04)}',
      '#thzh-alice-panel .al-tab.active{color:var(--al-text-1);background:rgba(255,255,255,.09);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 1px 2px rgba(0,0,0,.35)}',
      '#thzh-alice-panel .al-tab-k{font-size:10px;color:var(--al-text-3);opacity:.72;font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .al-cmd-right{margin-left:auto;display:inline-flex;align-items:center;gap:7px;flex-shrink:0}',
      '#thzh-alice-panel .al-stat{font-size:11px;color:var(--al-text-3);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '#thzh-alice-panel .al-kbd{font-size:10px;padding:1px 6px;border-radius:5px;background:rgba(255,255,255,.06);color:var(--al-text-2);border:1px solid var(--al-border);font-variant-numeric:tabular-nums}',

      '#thzh-alice-panel .al-body{flex:1;overflow-y:auto;display:flex;flex-direction:column;min-height:0}',
      '#thzh-alice-panel .al-pane{display:none;flex-direction:column;flex:1;min-height:0}',
      '#thzh-alice-panel .al-pane.active{display:flex;animation:alicePaneIn 120ms cubic-bezier(.16,1,.3,1)}',

      /* 任务雷达：统一 16px 外边距，任务标题 13px/600 第一阅读层，工作区 12px/500 */
      '#thzh-alice-panel .al-top-bar{display:flex;gap:8px;align-items:center;margin:12px 16px 8px}',
      '#thzh-alice-panel .al-search-wrap{position:relative;flex:1;display:flex;align-items:center}',
      '#thzh-alice-panel .al-search-ico{position:absolute;left:10px;color:var(--al-text-3);pointer-events:none;font-size:12px}',
      '#thzh-alice-panel .al-search{width:100%;padding:7px 28px 7px 30px;border-radius:9px;border:1px solid var(--al-border);background:rgba(255,255,255,.04);color:var(--al-text-1);font-size:12px;outline:none;transition:border-color .15s,box-shadow .15s}',
      '#thzh-alice-panel .al-search:focus{border-color:rgba(191,175,255,.55);box-shadow:0 0 0 3px rgba(191,175,255,.14)}',
      '#thzh-alice-panel .al-filters{display:flex;gap:6px;padding:0 16px 10px;flex-wrap:wrap}',
      '#thzh-alice-panel .al-flt{font-size:11px;padding:3px 10px;border-radius:999px;cursor:pointer;border:1px solid var(--al-border);background:var(--al-surface);color:var(--al-text-2);display:inline-flex;align-items:center;gap:5px;transition:.14s}',
      '#thzh-alice-panel .al-flt:hover{color:var(--al-text-1);border-color:var(--al-border-hi)}',
      '#thzh-alice-panel .al-flt.active{background:var(--al-accent-soft);border-color:var(--al-accent);color:var(--al-text-1);font-weight:500}',
      '#thzh-alice-panel .al-tb-btn{border:1px solid var(--al-border);background:var(--al-surface);color:var(--al-text-2);font-size:11px;padding:4px 8px;border-radius:7px;cursor:pointer;transition:.14s;white-space:nowrap;display:inline-flex;align-items:center;gap:4px}',
      '#thzh-alice-panel .al-tb-btn:hover{color:var(--al-text-1);border-color:var(--al-border-hi)}',
      '#thzh-alice-panel .al-tb-btn.active{background:var(--al-accent-soft);border-color:var(--al-accent);color:var(--al-text-1)}',
      '#thzh-alice-panel .al-approval{margin:0 16px 8px;padding:7px 11px;border-radius:9px;background:rgba(242,197,116,.11);border:1px solid rgba(242,197,116,.32);color:var(--al-wait);font-size:11px;display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:pointer;transition:.14s}',
      '#thzh-alice-panel .al-approval:hover{background:rgba(242,197,116,.18)}',
      '#thzh-alice-panel .al-tool-chip{font-size:10px;padding:1px 6px;border-radius:5px;background:rgba(56,189,248,.12);border:1px solid rgba(56,189,248,.24);color:var(--al-run);white-space:nowrap;flex-shrink:0}',
      '#thzh-alice-panel .al-sub-chip{font-size:10px;padding:1px 5px;border-radius:5px;background:rgba(244,114,182,.14);border:1px solid rgba(244,114,182,.3);color:#f472b6;white-space:nowrap;flex-shrink:0}',
      '#thzh-alice-panel .al-list.grid-mode{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;align-content:start}',
      '@container alicePanel (max-width:480px){#thzh-alice-panel .al-list.grid-mode{grid-template-columns:1fr}}',
      '#thzh-alice-panel .al-mcard{position:relative;display:flex;flex-direction:column;gap:6px;padding:10px 11px;border-radius:10px;background:var(--al-surface);border:1px solid var(--al-border);cursor:pointer;transition:.14s;min-width:0}',
      '#thzh-alice-panel .al-mcard:hover{border-color:var(--al-border-hi);background:var(--al-surface-hi)}',
      '#thzh-alice-panel .al-mcard.is-asking{border-color:rgba(242,197,116,.42)}',
      '#thzh-alice-panel .al-mcard.kbd-sel{outline:2px solid var(--al-accent);outline-offset:-2px;background:var(--al-accent-soft)}',
      '#thzh-alice-panel .al-mcard-top{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--al-text-2)}',
      '#thzh-alice-panel .al-mcard-title{font-size:12px;font-weight:600;color:var(--al-text-1);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.4}',
      '#thzh-alice-panel .al-mcard-ft{margin-top:auto;display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:10px;color:var(--al-text-3);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .al-cmd-list{display:flex;flex-direction:column;gap:4px}',
      '#thzh-alice-panel .al-cmd-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 11px;border-radius:9px;background:var(--al-surface);border:1px solid var(--al-border);cursor:pointer;transition:.12s}',
      '#thzh-alice-panel .al-cmd-row:hover,#thzh-alice-panel .al-cmd-row.sel{background:var(--al-accent-soft);border-color:rgba(191,175,255,.45)}',
      '#thzh-alice-panel .al-cmd-k{font-family:ui-monospace,Consolas,monospace;font-size:12px;font-weight:700;color:var(--al-accent)}',
      '#thzh-alice-panel .al-cmd-d{font-size:11px;color:var(--al-text-2)}',

      '#thzh-alice-panel .al-list{flex:1;overflow-y:auto;padding:0 16px 14px;display:flex;flex-direction:column;gap:8px}',
      '#thzh-alice-panel .ws-group{flex-shrink:0;background:var(--al-surface);border:1px solid var(--al-border);border-radius:11px;overflow:hidden}',
      '#thzh-alice-panel .ws-group.is-cur{border-color:rgba(191,175,255,.28)}',
      '#thzh-alice-panel .ws-hd{flex-shrink:0;display:flex;align-items:center;gap:7px;padding:7px 12px;background:rgba(255,255,255,.022);border-bottom:1px solid rgba(255,255,255,.05)}',
      '#thzh-alice-panel .ws-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}',
      '#thzh-alice-panel .ws-name{font-size:12px;font-weight:500;color:var(--al-text-2)}',
      '#thzh-alice-panel .ws-cur-tag{font-size:10px;padding:1px 6px;border-radius:999px;background:var(--al-accent-soft);color:var(--al-accent);border:1px solid rgba(191,175,255,.28)}',
      '#thzh-alice-panel .ws-cnt{font-size:11px;color:var(--al-text-3);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .ws-acts{margin-left:auto;display:flex;gap:6px}',
      '#thzh-alice-panel .ws-btn{background:rgba(255,255,255,.05);border:1px solid var(--al-border);color:var(--al-text-2);font-size:11px;padding:2px 8px;border-radius:6px;cursor:pointer;transition:.14s}',
      '#thzh-alice-panel .ws-btn:hover{border-color:var(--al-accent);color:var(--al-text-1);background:var(--al-accent-soft)}',
      '#thzh-alice-panel .ws-items{display:flex;flex-direction:column}',

      /* 业务状态(is-asking 琥珀左条+胶囊)与键盘焦点(kbd-sel 紫色内描边)完全正交，互不遮盖 */
      '#thzh-alice-panel .al-item{flex-shrink:0;position:relative;display:flex;align-items:center;gap:9px;min-height:38px;padding:7px 12px;border-bottom:1px solid rgba(255,255,255,.04);cursor:pointer;transition:background .12s}',
      '#thzh-alice-panel .al-item:last-child{border-bottom:none}',
      '#thzh-alice-panel .al-item:hover{background:rgba(255,255,255,.045)}',
      '#thzh-alice-panel .al-item.is-asking::before{content:"";position:absolute;inset:7px auto 7px 0;width:3px;border-radius:2px;background:var(--al-wait)}',
      '#thzh-alice-panel .al-item.kbd-sel{outline:2px solid var(--al-accent);outline-offset:-2px;background:var(--al-accent-soft)}',
      '#thzh-alice-panel .al-item-main{flex:1;min-width:0}',
      '#thzh-alice-panel .al-item-title{font-size:13px;font-weight:600;color:var(--al-text-1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#thzh-alice-panel .al-item-ws-pre{color:var(--al-text-3);font-size:11px;font-weight:400;margin-right:5px}',
      '#thzh-alice-panel .al-item-note{font-size:11px;color:var(--al-text-3);margin-top:2px;display:flex;align-items:center;gap:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#thzh-alice-panel .al-ask-pill{font-size:10px;padding:1px 6px;border-radius:999px;background:rgba(242,197,116,.13);border:1px solid rgba(242,197,116,.3);color:var(--al-wait);flex-shrink:0;font-weight:500}',
      '#thzh-alice-panel .al-branch{font-size:10px;padding:0 5px;border-radius:4px;background:rgba(255,255,255,.05);color:var(--al-text-3);max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex-shrink:0}',
      '#thzh-alice-panel .al-meta{font-size:11px;color:var(--al-text-3);font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0}',

      /* 悬停操作区：仅在鼠标悬停或置顶态淡出元信息，键盘选中(.kbd-sel)始终保留时间与轮数可见 */
      '#thzh-alice-panel .al-item-acts{position:absolute;right:10px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:2px;background:transparent;opacity:0;pointer-events:none;transition:opacity .12s}',
      '#thzh-alice-panel .al-item:is(:hover,:focus-within) .al-item-acts,#thzh-alice-panel .al-item.is-pinned .al-item-acts{opacity:1;pointer-events:auto}',
      '#thzh-alice-panel .al-item:is(:hover,:focus-within) .al-meta,#thzh-alice-panel .al-item.is-pinned .al-meta{opacity:0;pointer-events:none}',
      '#thzh-alice-panel .al-meta{transition:opacity .12s}',
      '#thzh-alice-panel .al-btn{background:none;border:none;color:var(--al-text-3);cursor:pointer;font-size:13px;padding:3px 5px;border-radius:5px;transition:color .12s,background .12s}',
      '#thzh-alice-panel .al-btn:hover{color:#fbbf24;background:rgba(255,255,255,.09)}',
      '#thzh-alice-panel .al-btn.pinned{color:#fbbf24}',
      '#thzh-alice-panel .al-inline-inp{width:100%;background:rgba(0,0,0,.52);border:1px solid var(--al-accent);border-radius:6px;color:var(--al-text-1);font-size:13px;font-weight:500;padding:2px 7px;outline:none}',

      /* Linear 级空态卡 & 骨架屏 */
      '#thzh-alice-panel .al-empty-card{margin:16px 0;padding:26px 20px;border:1px dashed var(--al-border);border-radius:12px;background:rgba(255,255,255,.015);display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px}',
      '#thzh-alice-panel .al-empty-svg{width:28px;height:28px;color:var(--al-text-3);opacity:.5;margin-bottom:2px}',
      '#thzh-alice-panel .al-empty-t{font-size:12px;font-weight:600;color:var(--al-text-2)}',
      '#thzh-alice-panel .al-empty-s{font-size:11px;color:var(--al-text-3);max-width:300px}',
      '#thzh-alice-panel .al-skel{height:48px;border-radius:10px;background:rgba(255,255,255,.04);border:1px solid var(--al-border);animation:aliceSkel 1.2s ease-in-out infinite}',

      '#thzh-alice-panel .al-ft{display:flex;align-items:center;justify-content:space-between;padding:7px 16px;border-top:1px solid var(--al-border);background:rgba(0,0,0,.22);font-size:11px;color:var(--al-text-2);min-height:30px;flex-shrink:0}',
      '#thzh-alice-panel .al-ft-act{color:var(--al-text-1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:320px}',
      '#thzh-alice-panel .al-ft-hints{color:var(--al-text-3);font-size:10px;white-space:nowrap}',

      /* 本地服务：端口换班标记 + 0.0.0.0 暴露告警 */
      '#thzh-alice-panel .ops-wrap{padding:12px 16px 14px;display:flex;flex-direction:column;gap:8px}',
      '#thzh-alice-panel .ops-hd{display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--al-text-3)}',
      '#thzh-alice-panel .ops-row{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:10px;background:var(--al-surface);border:1px solid var(--al-border)}',
      '#thzh-alice-panel .ops-port{border:none;font-family:ui-monospace,Consolas,monospace;font-size:12px;font-weight:700;color:var(--al-accent);background:var(--al-accent-soft);padding:3px 8px;border-radius:6px;min-width:58px;text-align:center;cursor:pointer}',
      '#thzh-alice-panel .ops-info{flex:1;min-width:0}',
      '#thzh-alice-panel .ops-name{font-size:12px;color:var(--al-text-1);font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '#thzh-alice-panel .ops-proj{font-size:10px;font-weight:500;padding:1px 6px;border-radius:4px;background:rgba(167,139,250,.16);color:#c4b5fd}',
      '#thzh-alice-panel .ops-warn{font-size:10px;font-weight:500;padding:1px 6px;border-radius:4px;background:rgba(242,197,116,.14);color:var(--al-wait);border:1px solid rgba(242,197,116,.28)}',
      '#thzh-alice-panel .ops-shift{font-size:10px;font-weight:500;padding:1px 6px;border-radius:4px;background:rgba(56,189,248,.14);color:var(--al-run);border:1px solid rgba(56,189,248,.28);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .ops-sub{font-size:11px;color:var(--al-text-3);margin-top:2px;font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .ops-kill{background:rgba(251,113,133,.12);border:1px solid rgba(251,113,133,.3);color:var(--al-danger);font-size:11px;padding:3px 9px;border-radius:6px;cursor:pointer;transition:.14s;flex-shrink:0}',
      '#thzh-alice-panel .ops-kill:hover{background:rgba(251,113,133,.24);color:#fff}',
      '#thzh-alice-panel .ops-kill.arming{background:rgba(251,113,133,.34);border-color:var(--al-danger);color:#fff;font-weight:600}',
      '#thzh-alice-panel .ops-bar{display:flex;align-items:center;gap:6px}',
      '#thzh-alice-panel .ops-q{flex:1;padding:5px 10px;border-radius:8px;border:1px solid var(--al-border);background:var(--al-surface);color:var(--al-text-1);font-size:11px;outline:none}',
      '#thzh-alice-panel .ops-q:focus{border-color:rgba(191,175,255,.55)}',
      '#thzh-alice-panel .ops-stack{font-size:10px;font-weight:600;padding:1px 6px;border-radius:5px;border:1px solid currentColor;opacity:.92;white-space:nowrap}',
      '#thzh-alice-panel .ops-open{background:rgba(56,189,248,.12);border:1px solid rgba(56,189,248,.3);color:var(--al-run);font-size:11px;padding:3px 8px;border-radius:6px;cursor:pointer;transition:.14s;flex-shrink:0}',
      '#thzh-alice-panel .ops-open:hover{background:rgba(56,189,248,.24);color:#fff}',
      '#thzh-alice-panel .ops-ign{background:none;border:1px solid transparent;color:var(--al-text-3);font-size:11px;padding:3px 6px;border-radius:6px;cursor:pointer;transition:.12s;flex-shrink:0}',
      '#thzh-alice-panel .ops-ign:hover{color:var(--al-text-1);border-color:var(--al-border)}',
      '#thzh-alice-panel .ops-cmd{margin-top:5px;padding:5px 8px;border-radius:6px;background:rgba(0,0,0,.32);border:1px solid var(--al-border);font-family:ui-monospace,Consolas,monospace;font-size:10px;color:var(--al-text-2);word-break:break-all;display:none}',
      '#thzh-alice-panel .ops-row.exp .ops-cmd{display:block}',

      /* Token 遥测：净消耗/总吞吐 + 可锁定单轮账单 + 配额进度条 + 重置二次确认 */
      '#thzh-alice-panel .tk-wrap{padding:12px 16px 14px;display:flex;flex-direction:column;gap:10px}',
      '#thzh-alice-panel .tk-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}',
      '#thzh-alice-panel .tk-card{background:var(--al-surface);border:1px solid var(--al-border);border-radius:10px;padding:10px 12px}',
      '#thzh-alice-panel .tk-k{font-size:11px;color:var(--al-text-3);margin-bottom:3px}',
      '#thzh-alice-panel .tk-v{font-size:16px;font-weight:700;color:var(--al-text-1);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .tk-sub{font-size:10px;color:var(--al-text-2);margin-top:2px;font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .tk-quota{background:var(--al-surface);border:1px solid var(--al-border);border-radius:10px;padding:9px 12px;display:flex;flex-direction:column;gap:6px}',
      '#thzh-alice-panel .tk-qrow{display:flex;align-items:center;gap:8px;font-size:11px;font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .tk-qbar{flex:1;height:5px;border-radius:999px;background:rgba(255,255,255,.07);overflow:hidden}',
      '#thzh-alice-panel .tk-qbar>i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#34d399,#38bdf8)}',
      '#thzh-alice-panel .tk-qbar>i.warn{background:linear-gradient(90deg,#f59e0b,#fbbf24)}',
      '#thzh-alice-panel .tk-qbar>i.crit{background:linear-gradient(90deg,#f43f5e,#fb7185)}',
      '#thzh-alice-panel .tk-arch{background:var(--al-surface);border:1px solid var(--al-border);border-radius:10px;padding:8px 12px;display:flex;flex-direction:column;gap:4px}',
      '#thzh-alice-panel .tk-arow{display:flex;align-items:center;justify-content:space-between;font-size:10px;color:var(--al-text-2);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .tk-arow b{color:var(--al-text-1);font-weight:600}',
      '#thzh-alice-panel .tk-save-tag{color:var(--al-done);font-weight:600}',
      '#thzh-alice-panel .al-ctx-box{background:var(--al-surface);border:1px solid var(--al-border);border-radius:10px;padding:8px 12px;display:flex;flex-direction:column;gap:5px}',
      '#thzh-alice-panel .al-ctx-top{display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--al-text-2);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .al-ctx-track{height:6px;border-radius:999px;background:rgba(255,255,255,.07);overflow:hidden}',
      '#thzh-alice-panel .al-ctx-track>i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#34d399,#38bdf8);transition:width .25s}',
      '#thzh-alice-panel .al-ctx-track>i.warm{background:linear-gradient(90deg,#f59e0b,#fbbf24)}',
      '#thzh-alice-panel .al-ctx-track>i.critical{background:linear-gradient(90deg,#f43f5e,#fb7185)}',
      '#thzh-alice-panel .tk-qrst{font-size:10px;color:var(--al-text-3);min-width:56px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .tk-pace{font-size:9px;font-weight:600;padding:1px 5px;border-radius:4px;white-space:nowrap}',
      '#thzh-alice-panel .tk-pace.ahead{background:rgba(52,211,153,.14);color:var(--al-done)}',
      '#thzh-alice-panel .tk-pace.on_pace{background:rgba(56,189,248,.14);color:var(--al-run)}',
      '#thzh-alice-panel .tk-pace.fast{background:rgba(242,197,116,.16);color:var(--al-wait)}',
      '#thzh-alice-panel .tk-pace.critical{background:rgba(251,113,133,.18);color:var(--al-danger)}',
      '#thzh-alice-panel .tk-spark{width:100%;height:26px;display:block;margin-top:6px;overflow:visible}',
      '#thzh-alice-panel .tk-hm-box{background:var(--al-surface);border:1px solid var(--al-border);border-radius:10px;padding:9px 12px;display:flex;flex-direction:column;gap:6px}',
      '#thzh-alice-panel .tk-hm-grid{display:grid;grid-template-columns:repeat(24,1fr);gap:3px;height:18px}',
      '#thzh-alice-panel .tk-hm-cell{border-radius:3px;background:rgba(255,255,255,.06);transition:transform .12s;cursor:default}',
      '#thzh-alice-panel .tk-hm-cell:hover{transform:scaleY(1.25)}',
      '#thzh-alice-panel .tk-hm-cell.l1{background:rgba(56,189,248,.28)}',
      '#thzh-alice-panel .tk-hm-cell.l2{background:rgba(56,189,248,.58)}',
      '#thzh-alice-panel .tk-hm-cell.l3{background:rgba(191,175,255,.78)}',
      '#thzh-alice-panel .tk-hm-cell.l4{background:#34d399;box-shadow:0 0 6px rgba(52,211,153,.45)}',
      '#thzh-alice-panel .tk-hm-axis{display:flex;justify-content:space-between;font-size:9px;color:var(--al-text-3);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .cfg-sse-tag{font-size:9px;font-weight:700;padding:1px 5px;border-radius:999px;background:rgba(52,211,153,.15);color:var(--al-done);border:1px solid rgba(52,211,153,.35);letter-spacing:.03em}',
      /* Stripe / Resend 级可审计请求流水表 */
      '#thzh-alice-panel .tk-ledger{background:var(--al-surface);border:1px solid var(--al-border);border-radius:10px;overflow:hidden}',
      '#thzh-alice-panel .tk-ledger-hd{display:grid;grid-template-columns:54px 1.2fr 88px 72px 66px;gap:8px;padding:6px 11px;font-size:10px;font-weight:600;color:var(--al-text-3);border-bottom:1px solid var(--al-border);letter-spacing:.02em}',
      '#thzh-alice-panel .tk-ledger-row{display:grid;grid-template-columns:54px 1.2fr 88px 72px 66px;gap:8px;padding:6px 11px;font-size:11px;color:var(--al-text-2);border-bottom:1px solid rgba(128,128,128,.08);align-items:center;cursor:pointer;font-variant-numeric:tabular-nums;transition:background .1s}',
      '#thzh-alice-panel .tk-ledger-row:last-child{border-bottom:none}',
      '#thzh-alice-panel .tk-ledger-row:hover,#thzh-alice-panel .tk-ledger-row.sel{background:var(--al-accent-soft);color:var(--al-text-1)}',
      '#thzh-alice-panel .tk-lane{font-size:9px;font-weight:600;padding:1px 5px;border-radius:4px;background:rgba(56,189,248,.14);color:var(--al-run);margin-right:5px}',
      '#thzh-alice-panel .tk-lane.astra{background:rgba(191,175,255,.16);color:var(--al-accent)}',
      '#thzh-alice-panel .al-ico{width:13px;height:13px;vertical-align:-2px;flex-shrink:0}',
      '#thzh-alice-panel .tk-chart-box{background:var(--al-surface);border:1px solid var(--al-border);border-radius:10px;padding:10px 12px}',
      '#thzh-alice-panel .tk-chart-hd{display:flex;justify-content:space-between;align-items:center}',
      '#thzh-alice-panel .tk-bars{display:grid;grid-template-columns:repeat(16,1fr);align-items:end;gap:4px;height:56px;margin-top:8px}',
      '#thzh-alice-panel .tk-slot{border:none;padding:0;height:100%;display:flex;align-items:flex-end;position:relative;border-radius:4px;background:rgba(255,255,255,.025);cursor:pointer}',
      '#thzh-alice-panel .tk-slot.empty{cursor:default;pointer-events:none}',
      '#thzh-alice-panel .tk-bar{width:100%;background:linear-gradient(180deg,#38bdf8,rgba(56,189,248,.22));border-radius:3px 3px 0 0;min-height:4px;transition:filter .12s,background .12s}',
      '#thzh-alice-panel .tk-slot:hover .tk-bar{filter:brightness(1.22)}',
      '#thzh-alice-panel .tk-slot.locked{outline:1.5px solid var(--al-accent);outline-offset:1px}',
      '#thzh-alice-panel .tk-slot.locked .tk-bar{background:linear-gradient(180deg,#bfafff,rgba(191,175,255,.28))}',
      '#thzh-alice-panel .tk-receipt{margin-top:8px;padding:6px 9px;border-radius:7px;background:rgba(0,0,0,.28);border:1px solid var(--al-border);font-size:11px;color:var(--al-text-2);display:flex;justify-content:space-between;align-items:center;gap:8px;font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .tk-receipt b{color:var(--al-text-1);font-weight:600}',
      '#thzh-alice-panel .tk-models{display:flex;flex-direction:column;gap:6px}',
      '#thzh-alice-panel .tk-mrow{background:var(--al-surface);border:1px solid var(--al-border);border-radius:8px;padding:8px 10px;font-size:11px}',
      '#thzh-alice-panel .tk-mrow-top{display:flex;justify-content:space-between;color:var(--al-text-1);font-weight:600;margin-bottom:3px;font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .tk-mrow-sub{display:flex;justify-content:space-between;color:var(--al-text-2);font-size:10px;font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .tk-mbar{height:3px;border-radius:999px;background:rgba(255,255,255,.06);margin-top:6px;overflow:hidden}',
      '#thzh-alice-panel .tk-mbar>i{display:block;height:100%;background:linear-gradient(90deg,#38bdf8,#bfafff);border-radius:999px}',
      '#thzh-alice-panel .tk-actions{display:flex;justify-content:flex-end;gap:8px}',
      '#thzh-alice-panel .al-act-btn{background:var(--al-surface-hi);border:1px solid var(--al-border-hi);color:var(--al-text-1);border-radius:7px;padding:5px 12px;font-size:11px;cursor:pointer;transition:.14s}',
      '#thzh-alice-panel .al-act-btn:hover{border-color:var(--al-accent);background:var(--al-accent-soft)}',
      '#thzh-alice-panel .al-act-btn.danger{border-color:rgba(251,113,133,.32);color:var(--al-danger);background:rgba(251,113,133,.08)}',
      '#thzh-alice-panel .al-act-btn.danger.arming{background:rgba(251,113,133,.32);color:#fff;border-color:var(--al-danger)}',

      /* 控制中心 v10.1：快捷姿态预设 + 三大工程分区 + 实时传输链日志抽屉 */
      '#thzh-alice-panel .cfg-wrap{padding:10px 16px 12px;display:flex;flex-direction:column;gap:8px}',
      '#thzh-alice-panel .cfg-top-row{display:flex;align-items:center;gap:8px}',
      '#thzh-alice-panel .cfg-presets{flex:1;display:grid;grid-template-columns:repeat(3,1fr);gap:3px;padding:3px;border-radius:9px;background:rgba(0,0,0,.32);border:1px solid var(--al-border)}',
      '#thzh-alice-panel .cfg-pre-btn{border:none;background:none;color:var(--al-text-3);font-size:11px;font-weight:500;padding:5px 4px;border-radius:6px;cursor:pointer;transition:color .14s,background .14s;white-space:nowrap}',
      '#thzh-alice-panel .cfg-pre-btn:hover{color:var(--al-text-1)}',
      '#thzh-alice-panel .cfg-pre-btn.active{background:linear-gradient(180deg,rgba(191,175,255,.18),rgba(191,175,255,.1));color:var(--al-text-1);box-shadow:inset 0 1px 0 rgba(255,255,255,.12),0 1px 3px rgba(0,0,0,.35)}',
      '#thzh-alice-panel .cfg-focus-pill{border:1px solid var(--al-border-hi);background:var(--al-surface-hi);color:var(--al-text-2);font-size:11px;font-weight:500;padding:6px 11px;border-radius:9px;cursor:pointer;transition:.14s;white-space:nowrap;flex-shrink:0}',
      '#thzh-alice-panel .cfg-focus-pill:hover{border-color:var(--al-accent);color:var(--al-text-1)}',
      '#thzh-alice-panel .cfg-focus-pill.on{border-color:var(--al-run);background:rgba(56,189,248,.16);color:#e0f2fe}',
      '#thzh-alice-panel .cfg-sec{display:flex;flex-direction:column;gap:5px}',
      '#thzh-alice-panel .cfg-sec-hd{display:flex;align-items:center;justify-content:space-between;font-size:11px;font-weight:600;color:var(--al-text-3);letter-spacing:.03em;padding:0 2px}',
      '#thzh-alice-panel .cfg-sec-hd-l{display:inline-flex;align-items:center;gap:6px}',
      '#thzh-alice-panel .cfg-sec-bar{width:3px;height:10px;border-radius:2px;background:var(--al-accent);opacity:.85}',
      '#thzh-alice-panel .cfg-list{display:flex;flex-direction:column;border-radius:10px;background:var(--al-surface);border:1px solid var(--al-border);overflow:hidden}',
      '#thzh-alice-panel .cfg-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 12px;border-bottom:1px solid rgba(255,255,255,.045)}',
      '#thzh-alice-panel .cfg-row:last-child{border-bottom:none}',
      '#thzh-alice-panel .cfg-row.col{flex-direction:column;align-items:stretch;gap:5px}',
      '#thzh-alice-panel .cfg-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px}',
      '#thzh-alice-panel .cfg-card{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 11px;border-radius:10px;background:var(--al-surface);border:1px solid var(--al-border)}',
      '#thzh-alice-panel .cfg-lbl{font-size:12px;color:var(--al-text-1);font-weight:500;display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '#thzh-alice-panel .cfg-desc{font-size:10px;color:var(--al-text-3);margin-top:1px}',
      '#thzh-alice-panel .cfg-badge{font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;background:rgba(52,211,153,.13);border:1px solid rgba(52,211,153,.3);color:var(--al-done);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .cfg-mini-acts{display:inline-flex;gap:5px;flex-shrink:0}',
      '#thzh-alice-panel .cfg-runtime{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 12px;border-radius:10px;background:rgba(0,0,0,.24);border:1px solid var(--al-border);flex-wrap:wrap}',
      '#thzh-alice-panel .cfg-rt-meta{font-size:11px;color:var(--al-text-2);font-variant-numeric:tabular-nums;display:inline-flex;align-items:center;gap:6px}',
      '#thzh-alice-panel .cfg-rt-dot{width:6px;height:6px;border-radius:50%;background:var(--al-done);box-shadow:0 0 7px rgba(52,211,153,.75)}',
      '#thzh-alice-panel .cfg-logbox{display:none;flex-direction:column;gap:4px;padding:8px 10px;border-radius:9px;background:#0a0c12;border:1px solid var(--al-border);font-family:ui-monospace,Consolas,monospace;font-size:10px;line-height:1.5;max-height:150px;overflow-y:auto}',
      '#thzh-alice-panel .cfg-logbox.open{display:flex}',
      '#thzh-alice-panel .cfg-log-hd{display:flex;justify-content:space-between;align-items:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:10px;color:var(--al-text-3);padding-bottom:4px;border-bottom:1px solid rgba(255,255,255,.06)}',
      '#thzh-alice-panel .cfg-log-line{color:var(--al-text-2);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}',
      '#thzh-alice-panel .cfg-log-line.rescue{color:var(--al-wait)}',
      '#thzh-alice-panel .cfg-log-line.usage{color:var(--al-done)}',
      '#thzh-alice-panel .cfg-log-line.err{color:var(--al-danger)}',
      '#thzh-alice-panel .cfg-log-line.shape{color:#93c5fd}',
      '#thzh-alice-panel .sw{position:relative;display:inline-block;width:32px;height:18px;flex-shrink:0}',
      '#thzh-alice-panel .sw input{opacity:0;width:0;height:0}',
      '#thzh-alice-panel .sw-sl{position:absolute;cursor:pointer;inset:0;background:rgba(100,116,139,.4);border-radius:999px;transition:.18s}',
      '#thzh-alice-panel .sw-sl:before{position:absolute;content:"";height:14px;width:14px;left:2px;bottom:2px;background:#fff;border-radius:50%;transition:.18s}',
      '#thzh-alice-panel .sw input:checked+.sw-sl{background:var(--al-accent)}',
      '#thzh-alice-panel .sw input:checked+.sw-sl:before{transform:translateX(14px)}',
      '#thzh-alice-panel .sw input:focus-visible+.sw-sl{box-shadow:var(--al-focus-ring)}',
      '#thzh-alice-panel .seg{display:flex;gap:3px;background:rgba(0,0,0,.32);padding:3px;border-radius:8px;border:1px solid var(--al-border)}',
      '#thzh-alice-panel .seg-btn{flex:1;border:none;background:none;color:var(--al-text-3);font-size:11px;padding:5px 0;border-radius:6px;cursor:pointer;transition:color .14s,background .14s}',
      '#thzh-alice-panel .seg-btn:hover{color:var(--al-text-1)}',
      '#thzh-alice-panel .seg-btn.active{background:rgba(255,255,255,.1);color:var(--al-text-1);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.08)}',
      /* v13: 多引擎徽标、Git 脏文件数、双分区服务栈、Magpie Agent 矩阵与 Tailscale 配对 */
      '#thzh-alice-panel .al-eng-chip{font-size:9px;font-weight:600;padding:1px 6px;border-radius:5px;white-space:nowrap;flex-shrink:0;letter-spacing:.01em}',
      '#thzh-alice-panel .al-eng-chip.codex{background:rgba(56,189,248,.14);border:1px solid rgba(56,189,248,.32);color:var(--al-run)}',
      '#thzh-alice-panel .al-eng-chip.ag{background:rgba(191,175,255,.12);border:1px solid rgba(191,175,255,.26);color:var(--al-accent)}',
      '#thzh-alice-panel .ws-git-dirty{font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;background:rgba(242,197,116,.14);border:1px solid rgba(242,197,116,.3);color:var(--al-wait);font-variant-numeric:tabular-nums}',
      '#thzh-alice-panel .ops-sec-hd{display:flex;align-items:center;justify-content:space-between;font-size:11px;font-weight:600;color:var(--al-text-2);padding:4px 2px 2px;letter-spacing:.02em}',
      '#thzh-alice-panel .ops-sec-hd small{font-weight:400;color:var(--al-text-3);font-size:10px}',
      '#thzh-alice-panel .ops-row.is-warn{border-color:rgba(251,113,133,.42);background:rgba(251,113,133,.06)}',
      '#thzh-alice-panel .ops-role{font-size:10px;color:var(--al-text-2);margin-top:2px}',
      '#thzh-alice-panel .ops-hidden-bar{display:flex;align-items:center;justify-content:space-between;padding:7px 10px;border-radius:9px;background:var(--al-surface);border:1px dashed var(--al-border);font-size:11px;color:var(--al-text-3);margin-top:2px}',
      '#thzh-alice-panel .mg-grid{display:flex;flex-direction:column;gap:6px}',
      '#thzh-alice-panel .mg-card{display:flex;flex-direction:column;gap:6px;padding:8px 11px;border-radius:10px;background:var(--al-surface);border:1px solid var(--al-border)}',
      '#thzh-alice-panel .mg-card.has-warn{border-color:rgba(242,197,116,.36)}',
      '#thzh-alice-panel .mg-top{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '#thzh-alice-panel .mg-name{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--al-text-1)}',
      '#thzh-alice-panel .mg-dot{width:7px;height:7px;border-radius:50%;background:var(--al-text-3);flex-shrink:0}',
      '#thzh-alice-panel .mg-dot.on{background:var(--al-done);box-shadow:0 0 7px rgba(52,211,153,.65)}',
      '#thzh-alice-panel .mg-tag{font-size:10px;padding:1px 6px;border-radius:5px;background:rgba(255,255,255,.06);color:var(--al-text-2);font-family:ui-monospace,Consolas,monospace}',
      '#thzh-alice-panel .mg-warn{font-size:10px;color:var(--al-wait);display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-radius:6px;background:rgba(242,197,116,.1);border:1px solid rgba(242,197,116,.24)}',
      '#thzh-alice-panel .mg-ctrls{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '#thzh-alice-panel .mg-pill{border:1px solid var(--al-border);background:var(--al-surface-hi);color:var(--al-text-2);font-size:10px;padding:3px 7px;border-radius:6px;cursor:pointer;transition:.12s}',
      '#thzh-alice-panel .mg-pill:hover{border-color:var(--al-accent);color:var(--al-text-1)}',
      '#thzh-alice-panel .mg-pill.active{background:var(--al-accent-soft);border-color:var(--al-accent);color:var(--al-text-1);font-weight:600}',
      '#thzh-alice-panel .pair-box{margin-top:4px;padding:7px 10px;border-radius:8px;background:rgba(56,189,248,.08);border:1px solid rgba(56,189,248,.26);font-size:11px;color:var(--al-text-1);display:flex;flex-direction:column;gap:5px}',
      '#thzh-alice-panel .pair-url{font-family:ui-monospace,Consolas,monospace;font-size:10px;color:var(--al-run);word-break:break-all;user-select:text}',
      '#thzh-alice-panel.thzh-light .mg-tag{background:rgba(27,26,22,.07)}',
      '#thzh-alice-panel.thzh-light .ops-proj{background:rgba(91,33,182,.1);color:#5b21b6}',
      '#thzh-alice-panel.thzh-light .ops-stack{filter:brightness(.68) saturate(1.25)}',
      '.alice-flash{outline:2px solid #38bdf8!important;box-shadow:0 0 18px rgba(56,189,248,.85)!important;transition:all .2s!important}',
    ].join('')
  }

  ensureStyle()
  for (const id of ['thzh-alice-root', 'thzh-alice-panel', 'thzh-alice-tokenbar']) {
    const old = document.getElementById(id)
    if (old) old.remove()
  }

  const root = document.createElement('div')
  root.id = 'thzh-alice-root'
  root.innerHTML = '<div id="thzh-alice-bubble">邦邦咔邦！' + MOD_LABEL + 'J 呼出爱丽丝</div>' +
    '<div id="thzh-alice-avatar" class="anim" tabindex="0" role="button" aria-label="打开爱丽丝指挥舱">' +
    '<img src="' + IMG + '" decoding="async" draggable="false" onerror="this.onerror=null;this.src=\\'' + ICON_URL + '\\'" />' +
    '<div id="thzh-alice-dot"></div><span id="thzh-alice-badge">0</span></div>'

  const tokenBar = document.createElement('div')
  tokenBar.id = 'thzh-alice-tokenbar'
  tokenBar.innerHTML = [
    '<span class="hud-left">',
    '  <button type="button" class="hud-seg-btn" id="hud-btn-run" title="查看推进中任务"><span class="hud-c run"></span><b id="hud-run">0</b> 推进</button>',
    '  <button type="button" class="hud-seg-btn" id="hud-btn-ask" title="直达下一个待回复任务"><span class="hud-c ask"></span><b id="hud-ask">0</b> 询问</button>',
    '  <button type="button" class="hud-seg-btn" id="hud-btn-done" title="查看近期完成任务"><span class="hud-c done"></span><b id="hud-done">0</b> 完成</button>',
    '</span>',
    '<span class="hud-right">',
    '  <button type="button" class="hud-seg-btn" id="hud-btn-tok" title="查看 Token 遥测与单轮账单">',
    '    <span id="hud-in" style="display:none"></span>',
    '    <span class="hud-sep" id="hud-sep2" style="display:none"></span><span id="hud-tps" style="display:none"></span>',
    '    <span class="hud-sep" id="hud-sep3" style="display:none"></span><span id="hud-day" style="display:none"></span>',
    '  </button>',
    '</span>',
    '<div class="hud-ctx-line" id="hud-ctx-line"></div>',
  ].join('')

  const panel = document.createElement('div')
  panel.id = 'thzh-alice-panel'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', 'THZH：上吧爱丽丝！指挥舱')
  panel.innerHTML = [
    '<div class="al-stream-bar" aria-hidden="true"></div>',
    '<div class="al-cmdbar">',
    '  <div class="al-logo"><span class="al-logo-dot"></span><span>爱丽丝</span></div>',
    '  <div class="al-tabs" role="tablist">',
    '    <button type="button" class="al-tab active" role="tab" data-tab="tasks">雷达<span class="al-tab-k">1</span></button>',
    '    <button type="button" class="al-tab" role="tab" data-tab="ops">服务<span class="al-tab-k">2</span></button>',
    '    <button type="button" class="al-tab" role="tab" data-tab="tokens">遥测<span class="al-tab-k">3</span></button>',
    '    <button type="button" class="al-tab" role="tab" data-tab="settings">控制<span class="al-tab-k">4</span></button>',
    '  </div>',
    '  <div class="al-cmd-right"><span class="al-stat" id="thzh-alice-stat">连接中...</span><span class="al-kbd">' + MOD_LABEL + 'J</span></div>',
    '</div>',
    '<div class="al-body">',
    '  <div class="al-pane active" data-pane="tasks">',
    '    <div class="al-top-bar">',
    '      <div class="al-search-wrap"><span class="al-search-ico"><svg class="al-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></span><input class="al-search" id="thzh-alice-q" placeholder="搜索任务/引擎/分支，或输入 / 执行命令..." /></div>',
    '      <button type="button" class="al-tb-btn" id="thzh-btn-grid" title="切换分组 / Mission 矩阵视图"><svg class="al-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7" rx="1.2"/><rect x="14" y="3" width="7" height="7" rx="1.2"/><rect x="3" y="14" width="7" height="7" rx="1.2"/><rect x="14" y="14" width="7" height="7" rx="1.2"/></svg></button>',
    '      <button type="button" class="al-tb-btn" id="thzh-btn-arch" title="切换近 24 小时聚焦 / 更早归档会话">归档</button>',
    '      <button type="button" class="al-tb-btn" id="thzh-btn-sub" title="显示或隐藏近 1 小时子代理">子代理</button>',
    '      <button type="button" class="al-tb-btn" id="thzh-btn-chime" title="开关待回复提示音"><svg class="al-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/><line x1="2" y1="2" x2="22" y2="22"/></svg></button>',
    '    </div>',
    '    <div class="al-filters" id="thzh-alice-filters"></div>',
    '    <div id="thzh-approval-slot"></div>',
    '    <div class="al-list" id="thzh-alice-list"></div>',
    '  </div>',
    '  <div class="al-pane" data-pane="ops" id="thzh-pane-ops"></div>',
    '  <div class="al-pane" data-pane="tokens" id="thzh-pane-tokens"></div>',
    '  <div class="al-pane" data-pane="settings" id="thzh-pane-settings"></div>',
    '</div>',
    '<div class="al-ft"><span class="al-ft-act" id="thzh-alice-ft">↵ 选择任务快速定位</span><span class="al-ft-hints">↑↓ 选择 · / 命令 · ' + MOD_LABEL + '1-4 切页</span></div>',
  ].join('')

  const OWN_SEL = '#thzh-alice-root,#thzh-alice-panel,#thzh-alice-tokenbar'
  const EDITOR_SEL = 'textarea:not([readonly]):not([disabled]),[contenteditable="true"],[contenteditable="plaintext-only"]'
  const EXCLUDE_EDITOR_SEL = OWN_SEL + ',.monaco-editor,.xterm,.monaco-findInput,[hidden],[inert],[aria-hidden="true"]'

  let trackedShell = null
  let shellResizeObs = null
  let dockRaf = 0

  const findChatInputShell = () => {
    const hits = []
    for (const ed of document.querySelectorAll(EDITOR_SEL)) {
      if (ed.closest(EXCLUDE_EDITOR_SEL)) continue
      const r = ed.getBoundingClientRect()
      if (r.width < 220 || r.height < 18 || r.bottom <= 0 || r.top >= window.innerHeight || r.top < window.innerHeight * 0.3) continue
      const csEd = getComputedStyle(ed)
      if (csEd.visibility !== 'visible' || csEd.display === 'none') continue
      const hint = [ed.getAttribute('placeholder'), ed.getAttribute('aria-label'), ed.dataset?.placeholder].filter(Boolean).join(' ')
      const explicitBox = ed.closest('[data-thzh-composer]')
      if (explicitBox) { hits.push({ ed, box: explicitBox, score: 100 }); continue }
      let p = ed.parentElement
      let best = null
      for (let i = 0; i < 6 && p && p !== document.body; i++) {
        const pr = p.getBoundingClientRect()
        const cs = getComputedStyle(p)
        const hasRadiusOrBorder = parseFloat(cs.borderRadius) >= 8 || parseFloat(cs.borderTopWidth) > 0
        const hasActionBtn = Boolean(p.querySelector('button[type="submit"],button[aria-label*="send" i],button[aria-label*="发送"],button[aria-label*="submit" i],button svg'))
        if (pr.width >= 260 && pr.width <= window.innerWidth * 0.96 && pr.height >= 44 && hasRadiusOrBorder) {
          let score = 10
          if (hasActionBtn) score += 30
          if (/ask|chat|message|anything|mention|输入|任意|消息|提问/i.test(hint)) score += 25
          if (p.matches('form')) score += 15
          best = { ed, box: p, score }
          if (hasActionBtn) break
        }
        p = p.parentElement
      }
      if (best) hits.push(best)
    }
    if (!hits.length) return null
    const focused = hits.find((h) => h.ed === document.activeElement || h.ed.contains(document.activeElement))
    if (focused) return focused.box
    hits.sort((a, b) => b.score - a.score)
    return hits[0].box
  }

  const syncThemeAndCorner = (shellRect = null) => {
    // 独立控制台由用户「纸 / 墨 / 自动」开关显式掌管主题；IDE 内自动探测宿主背景亮度
    if (!window.__THZH_STANDALONE__) {
      try {
        const bgStr = getComputedStyle(document.body || document.documentElement).backgroundColor || ''
        const m = bgStr.match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?/)
        const alpha = m && m[4] !== undefined ? parseFloat(m[4]) : 1
        const isLight = Boolean(m && alpha > 0.2 && (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) > 145)
        root.classList.toggle('thzh-light', isLight)
        panel.classList.toggle('thzh-light', isLight)
        tokenBar.classList.toggle('thzh-light', isLight)
      } catch {}
    }

    // 窄屏/输入框靠近右下角自动避让：宽度 < 560px 时收进右上角 34px 徽章位，绝不遮挡消息正文与发送键
    try {
      const prefs = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
      const userMoved = typeof prefs.right === 'number' || typeof prefs.bottom === 'number'
      if (!userMoved && root.isConnected) {
        const avEl = root.querySelector('#thzh-alice-avatar')
        const avW = avEl?.classList.contains('mini') ? 38 : 74
        const overlapsRight = Boolean(shellRect && shellRect.right > window.innerWidth - (avW + 24))
        if (window.innerWidth < 560 || overlapsRight) {
          root.classList.add('corner-tuck')
          root.style.right = '12px'
          root.style.top = '10px'
          root.style.bottom = ''
        } else {
          root.classList.remove('corner-tuck')
          root.style.top = ''
          root.style.right = '20px'
          root.style.bottom = '34px'
        }
      }
    } catch {}
  }

  /** 零侵入 Overlay Docking：精准贴合输入框底沿外侧，绝不插入 React 树，绝不挡发送键 */
  const syncHudDockPosition = () => {
    const host = document.body || document.documentElement
    if (!host) return
    if (!root.isConnected) host.appendChild(root)
    if (!panel.isConnected) host.appendChild(panel)
    if (!tokenBar.isConnected) host.appendChild(tokenBar)

    const shell = findChatInputShell()
    if (shell !== trackedShell) {
      if (shellResizeObs) { try { shellResizeObs.disconnect() } catch {} }
      trackedShell = shell
      if (shell && typeof ResizeObserver !== 'undefined') {
        shellResizeObs = new ResizeObserver(queueDock)
        try { shellResizeObs.observe(shell) } catch {}
      }
    }

    if (!shell || !shell.isConnected) {
      tokenBar.classList.remove('docked', 'docked-top')
      tokenBar.style.left = '16px'
      tokenBar.style.bottom = '6px'
      tokenBar.style.top = ''
      tokenBar.style.width = ''
      syncThemeAndCorner(null)
      return
    }

    const r = shell.getBoundingClientRect()
    if (r.width < 220 || r.height < 36 || r.bottom <= 0 || r.top >= window.innerHeight) {
      tokenBar.classList.remove('docked', 'docked-top')
      tokenBar.style.left = '16px'
      tokenBar.style.bottom = '6px'
      tokenBar.style.top = ''
      tokenBar.style.width = ''
      syncThemeAndCorner(null)
      return
    }

    const barH = 22
    const spaceBelow = window.innerHeight - r.bottom
    const left = Math.max(8, Math.round(r.left))
    const width = Math.min(window.innerWidth - left - 8, Math.round(r.width))

    tokenBar.style.left = left + 'px'
    tokenBar.style.width = width + 'px'
    tokenBar.style.bottom = ''
    if (spaceBelow >= 20) {
      tokenBar.classList.add('docked')
      tokenBar.classList.remove('docked-top')
      tokenBar.style.top = Math.min(window.innerHeight - barH - 1, Math.round(r.bottom + 1)) + 'px'
    } else if (r.top >= barH + 8) {
      tokenBar.classList.remove('docked')
      tokenBar.classList.add('docked-top')
      tokenBar.style.top = Math.round(r.top - barH - 1) + 'px'
    } else {
      tokenBar.classList.remove('docked', 'docked-top')
      tokenBar.style.top = ''
      tokenBar.style.bottom = '6px'
      tokenBar.style.left = '16px'
      tokenBar.style.width = ''
    }

    syncThemeAndCorner(r)
  }

  const queueDock = () => {
    if (dockRaf) return
    dockRaf = requestAnimationFrame(() => { dockRaf = 0; syncHudDockPosition() })
  }

  syncHudDockPosition()

  const avatar = document.getElementById('thzh-alice-avatar')
  const badgeEl = document.getElementById('thzh-alice-badge')
  const bubble = document.getElementById('thzh-alice-bubble')
  const statEl = document.getElementById('thzh-alice-stat')
  const filtersEl = document.getElementById('thzh-alice-filters')
  const approvalSlot = document.getElementById('thzh-approval-slot')
  const listEl = document.getElementById('thzh-alice-list')
  const qEl = document.getElementById('thzh-alice-q')
  const gridBtn = document.getElementById('thzh-btn-grid')
  const archBtn = document.getElementById('thzh-btn-arch')
  const subBtn = document.getElementById('thzh-btn-sub')
  const chimeBtn = document.getElementById('thzh-btn-chime')
  const opsPane = document.getElementById('thzh-pane-ops')
  const tokensPane = document.getElementById('thzh-pane-tokens')
  const settingsPane = document.getElementById('thzh-pane-settings')
  const ftEl = document.getElementById('thzh-alice-ft')

  const hudRun = tokenBar.querySelector('#hud-run')
  const hudAsk = tokenBar.querySelector('#hud-ask')
  const hudDone = tokenBar.querySelector('#hud-done')
  const hudAskBtn = tokenBar.querySelector('#hud-btn-ask')
  const hudIn = tokenBar.querySelector('#hud-in')
  const hudSep2 = tokenBar.querySelector('#hud-sep2')
  const hudTps = tokenBar.querySelector('#hud-tps')
  const hudSep3 = tokenBar.querySelector('#hud-sep3')
  const hudDay = tokenBar.querySelector('#hud-day')
  const hudCtxLine = tokenBar.querySelector('#hud-ctx-line')

  let curTab = 'tasks'
  let curStateFilter = 'ALL'
  let curEngineFilter = 'ALL'
  let selectedId = ''
  let selectedCmdIdx = 0
  let gridMode = false
  let showArchived = false
  let showSubagents = false
  let chimeEnabled = false
  let opsQuery = ''
  let showIgnoredOps = false
  let showInternalOps = false
  let opsInternalHidden = 0
  let ignoredPorts = new Set()
  let expandedOpsPids = new Set()
  let sseConnected = false
  let liveLogLines = []
  let prevFocusEl = null
  let prevAskingCount = -1
  let prevBusy = false
  let cache = { tasks: [], workspaces: [], summary: { running: 0, asking: 0, done: 0, subagents: 0, focused: 0, archived: 0, engines: { antigravity: 0, codex: 0 } } }
  let statsCache = null
  let agentsCache = null
  let lastPairInfo = null
  let opsCache = []
  let opsLoaded = false
  let prevOpsByPort = null
  let shiftedPorts = new Map() // port -> { from, to }
  let lockedBarIdx = -1
  let lastSeenUsageAt = 0
  let lastHudSig = ''
  let focusSnapshot = null
  let runtimeMeta = { version: '13.0.0', pid: 0, proxyHost: 'direct', frameBytes: 0, astraFrameBytes: 0, rescuedToday: 0, codexOauthOk: false }
  let logsOpen = false
  let curSettings = {
    showChatTokenBar: true,
    showBubbleToken: true,
    petAnimate: true,
    extremeBypass: true,
    refusalRetry: true,
    crossCloudFallback: true,
    stripOfficialSystem: true,
    remoteTailscale: false,
    thinkingBudget: -1,
    neonRoute: 'native',
  }

  // 持久化拖拽位置与 mini 模式，支持多窗口跨窗协同静默降噪
  const loadUiPrefs = () => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') } catch { return {} }
  }
  const saveUiPrefs = (patch) => {
    try {
      const next = Object.assign(loadUiPrefs(), patch)
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch {}
  }

  let bc = null
  let lastActiveWindowAt = Date.now()
  try {
    bc = new BroadcastChannel('thzh-alice-sync')
    bc.onmessage = (ev) => {
      if (ev.data?.type === 'focus') lastActiveWindowAt = ev.data.at || Date.now()
      if (ev.data?.type === 'prefs') applyUiPrefs(ev.data.prefs || {})
    }
    window.addEventListener('focus', () => {
      lastActiveWindowAt = Date.now()
      try { bc.postMessage({ type: 'focus', at: lastActiveWindowAt }) } catch {}
    })
  } catch {}

  const positionPanelRelativeToAvatar = () => {
    const r = root.getBoundingClientRect()
    const pw = Math.min(580, window.innerWidth - 32)
    const ph = Math.min(640, window.innerHeight - 120)
    const rightSpace = window.innerWidth - r.right
    const right = Math.min(Math.max(16, rightSpace), Math.max(16, window.innerWidth - pw - 16))
    panel.style.right = Math.round(right) + 'px'
    if (r.top < window.innerHeight * 0.45) {
      // 上半区：面板向下展开，防顶出视口
      panel.style.bottom = ''
      panel.style.top = Math.min(window.innerHeight - ph - 16, Math.max(16, Math.round(r.bottom + 12))) + 'px'
      panel.style.transformOrigin = 'top right'
    } else {
      panel.style.top = ''
      panel.style.bottom = Math.min(window.innerHeight - ph - 16, Math.max(16, Math.round(window.innerHeight - r.top + 12))) + 'px'
      panel.style.transformOrigin = 'bottom right'
    }
  }

  const SVG_BELL_ON = '<svg class="al-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>'
  const SVG_BELL_OFF = '<svg class="al-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/><line x1="2" y1="2" x2="22" y2="22"/></svg>'
  const applyUiPrefs = (prefs) => {
    if (typeof prefs.right === 'number') root.style.right = Math.min(window.innerWidth - 84, Math.max(12, prefs.right)) + 'px'
    if (typeof prefs.bottom === 'number') root.style.bottom = Math.min(window.innerHeight - 84, Math.max(28, prefs.bottom)) + 'px'
    if (typeof prefs.mini === 'boolean') avatar.classList.toggle('mini', prefs.mini)
    if (typeof prefs.gridMode === 'boolean') gridMode = prefs.gridMode
    if (typeof prefs.showSubagents === 'boolean') showSubagents = prefs.showSubagents
    if (typeof prefs.chimeEnabled === 'boolean') chimeEnabled = prefs.chimeEnabled
    if (Array.isArray(prefs.ignoredPorts)) ignoredPorts = new Set(prefs.ignoredPorts.map(Number))
    gridBtn?.classList.toggle('active', gridMode)
    subBtn?.classList.toggle('active', showSubagents)
    chimeBtn?.classList.toggle('active', chimeEnabled)
    if (chimeBtn) chimeBtn.innerHTML = chimeEnabled ? SVG_BELL_ON : SVG_BELL_OFF
    positionPanelRelativeToAvatar()
  }
  applyUiPrefs(loadUiPrefs())

  const playChime = () => {
    if (!chimeEnabled) return
    try {
      const AC = window.AudioContext || window.webkitAudioContext
      if (!AC) return
      const ctx = new AC()
      const now = ctx.currentTime
      for (const [freq, delay] of [[659.25, 0], [880, 0.09]]) {
        const osc = ctx.createOscillator()
        const g = ctx.createGain()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(freq, now + delay)
        g.gain.setValueAtTime(0.0001, now + delay)
        g.gain.exponentialRampToValueAtTime(0.045, now + delay + 0.02)
        g.gain.exponentialRampToValueAtTime(0.0001, now + delay + 0.22)
        osc.connect(g); g.connect(ctx.destination)
        osc.start(now + delay); osc.stop(now + delay + 0.24)
      }
      setTimeout(() => { try { ctx.close() } catch {} }, 500)
    } catch {}
  }

  gridBtn.onclick = () => {
    gridMode = !gridMode
    gridBtn.classList.toggle('active', gridMode)
    saveUiPrefs({ gridMode })
    renderTasks()
  }
  if (archBtn) {
    archBtn.onclick = () => {
      showArchived = !showArchived
      archBtn.classList.toggle('active', showArchived)
      refreshTasks()
    }
  }
  subBtn.onclick = () => {
    showSubagents = !showSubagents
    subBtn.classList.toggle('active', showSubagents)
    saveUiPrefs({ showSubagents })
    refreshTasks()
  }
  chimeBtn.onclick = () => {
    chimeEnabled = !chimeEnabled
    chimeBtn.classList.toggle('active', chimeEnabled)
    chimeBtn.innerHTML = chimeEnabled ? SVG_BELL_ON : SVG_BELL_OFF
    saveUiPrefs({ chimeEnabled })
    if (chimeEnabled) { playChime(); showBubble('已开启待回复清脆提醒音', 1800, true) }
    else showBubble('已静音提醒音', 1500, true)
  }

  const totalTokens = (x) => (x?.input || 0) + (x?.output || 0) + (x?.thoughts || 0)
  const netTokens = (x) => Math.max(0, (x?.input || 0) - (x?.cached || 0)) + (x?.output || 0) + (x?.thoughts || 0)
  const fmtK = (n) => n >= 1000000 ? (n / 1000000).toFixed(2) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'K' : String(n || 0)
  const fmtTime = (ms) => {
    if (!ms) return ''
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
    if (s < 60) return '刚刚'
    if (s < 3600) return Math.floor(s / 60) + 'm前'
    if (s < 86400) return Math.floor(s / 3600) + 'h前'
    return Math.floor(s / 86400) + 'd前'
  }

  const showBubble = (msg, ms = 3600, force = false) => {
    // 多窗口降噪：非聚焦窗口不重复弹通知气泡（除非手动操作 force=true）
    if (!force && !document.hasFocus() && (Date.now() - lastActiveWindowAt < 60000)) return
    bubble.textContent = msg
    bubble.classList.add('show')
    clearTimeout(window.__thzhBubbleTimer)
    window.__thzhBubbleTimer = setTimeout(() => bubble.classList.remove('show'), ms)
  }

  const emptyCardHtml = (svgPath, title, sub, btnId = '', btnLabel = '') => [
    '<div class="al-empty-card">',
    '  <svg class="al-empty-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + svgPath + '</svg>',
    '  <div class="al-empty-t">' + escHtml(title) + '</div>',
    '  <div class="al-empty-s">' + escHtml(sub) + '</div>',
    btnId ? '  <button type="button" class="ws-btn" id="' + btnId + '" style="margin-top:6px">' + escHtml(btnLabel) + '</button>' : '',
    '</div>',
  ].join('')

  const ftHintsEl = panel.querySelector('.al-ft-hints')

  const switchTab = (tab) => {
    curTab = tab
    panel.querySelectorAll('.al-tab').forEach((el) => {
      const act = el.dataset.tab === tab
      el.classList.toggle('active', act)
      el.setAttribute('aria-selected', act ? 'true' : 'false')
    })
    panel.querySelectorAll('.al-pane').forEach((el) => el.classList.toggle('active', el.dataset.pane === tab))
    if (window.__THZH_STANDALONE__) {
      try { history.replaceState(null, '', '#' + tab) } catch {}
    }
    const tabHint = MOD_LABEL + '1-4 切页 · Esc 关闭'
    if (ftEl && ftHintsEl) {
      if (tab === 'tasks') {
        ftEl.textContent = '↵ 选择任务快速定位'
        ftHintsEl.textContent = '↑↓ 选择 · ' + tabHint
      } else if (tab === 'ops') {
        ftEl.textContent = '点击端口复制 · 二次确认释放占用进程'
        ftHintsEl.textContent = tabHint
      } else if (tab === 'tokens') {
        ftEl.textContent = '点击柱条可锁定查看单轮完整账单'
        ftHintsEl.textContent = tabHint
      } else {
        ftEl.textContent = '控制项修改后实时同步代理内核'
        ftHintsEl.textContent = tabHint
      }
    }
    if (tab === 'tasks') refreshTasks()
    if (tab === 'ops') refreshOps()
    if (tab === 'tokens') refreshStats()
    if (tab === 'settings') { renderSettings(); refreshAgents() }
  }

  const togglePanel = (force, opts = {}) => {
    const open = typeof force === 'boolean' ? force : !panel.classList.contains('open')
    if (open && !panel.classList.contains('open')) {
      prevFocusEl = document.activeElement
      positionPanelRelativeToAvatar()
    }
    panel.classList.toggle('open', open)
    if (open) {
      if (opts.filter) curStateFilter = opts.filter
      switchTab(opts.tab || curTab)
      if ((opts.tab || curTab) === 'tasks') {
        setTimeout(() => {
          qEl.focus()
          if (opts.selectFirst) selectFirstTask()
        }, 55)
      }
    } else if (prevFocusEl && typeof prevFocusEl.focus === 'function' && !panel.contains(prevFocusEl)) {
      try { prevFocusEl.focus() } catch {}
      prevFocusEl = null
    }
  }

  const selectFirstTask = () => {
    const first = listEl.querySelector('.al-item')
    if (!first) return
    selectedId = first.dataset.tid || ''
    listEl.querySelectorAll('.al-item').forEach((n) => n.classList.toggle('kbd-sel', n === first))
    first.scrollIntoView({ block: 'nearest' })
    if (ftEl) ftEl.textContent = '↵ 定位 ' + (first.dataset.ws || '') + ' · ' + (first.dataset.title || '')
  }

  panel.querySelectorAll('.al-tab').forEach((el) => {
    el.onclick = () => switchTab(el.dataset.tab)
  })

  const openWorkspace = async (wsPath, mode = 'ide') => {
    if (!wsPath) return showBubble('该会话未绑定磁盘路径', 2000, true)
    await apiFetch('/__alice/open', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: wsPath, mode }),
    })
    showBubble(mode === 'explorer' ? '已在资源管理器打开目录' : '正在唤起工作区窗口...', 2200, true)
  }

  const locateInDom = async (task) => {
    let hit = false
    const byId = document.querySelector('[href*="' + task.id + '"],[data-id*="' + task.id + '"],[data-conversation-id*="' + task.id + '"]')
    if (byId && byId.offsetParent !== null) {
      byId.scrollIntoView({ behavior: 'smooth', block: 'center' })
      byId.classList.add('alice-flash')
      setTimeout(() => byId.classList.remove('alice-flash'), 1800)
      byId.click?.()
      hit = true
    } else {
      const key = task.title.slice(0, 12).trim()
      if (key.length >= 2) {
        const nodes = document.querySelectorAll('a,button,div[role="listitem"],div[role="treeitem"],span')
        for (const n of nodes) {
          if (n.closest(OWN_SEL)) continue
          const txt = (n.textContent || '').trim()
          if (txt && txt.includes(key) && n.offsetParent !== null) {
            n.scrollIntoView({ behavior: 'smooth', block: 'center' })
            n.classList.add('alice-flash')
            setTimeout(() => n.classList.remove('alice-flash'), 1800)
            n.click?.()
            hit = true
            break
          }
        }
      }
    }
    // 仅在无法直接定位且无目录可开时才复制会话 ID，绝不无故覆盖主人剪贴板
    if (hit) {
      showBubble('已定位：' + task.workspace, 2200, true)
    } else if (task.workspacePath) {
      await openWorkspace(task.workspacePath, 'ide')
    } else {
      try { navigator.clipboard?.writeText(task.id) } catch {}
      showBubble('已复制会话 ID：' + task.id.slice(0, 8), 2200, true)
    }
  }

  const stateDot = (s) => s === 'running' ? '<span class="hud-c run"></span>' : s === 'asking' ? '<span class="hud-c ask"></span>' : '<span class="hud-c done"></span>'
  const stateLabel = (s) => s === 'running' ? '推进中' : s === 'asking' ? '等待回复' : '已完成'

  const isCurrentWindowWs = (wsName) => {
    if (!wsName || wsName === '通用会话') return false
    const dt = (document.title || '').toLowerCase()
    return dt.includes(wsName.toLowerCase())
  }

  const renderGroup = (title, color, wsPath, items, showWsPrefix = false, isCurWin = false) => {
    const grp = document.createElement('div')
    grp.className = 'ws-group' + (isCurWin ? ' is-cur' : '')
    const hd = document.createElement('div')
    hd.className = 'ws-hd'
    const maxDirty = showWsPrefix ? 0 : items.reduce((m, x) => Math.max(m, Number(x.gitDirty || 0)), 0)
    const grpBranch = showWsPrefix ? '' : ((items.find((x) => x.branch) || {}).branch || '')
    hd.innerHTML = '<span class="ws-dot" style="background:' + escHtml(color) + '"></span>' +
      '<span class="ws-name">' + escHtml(title) + '</span>' +
      (isCurWin ? '<span class="ws-cur-tag">当前窗口</span>' : '') +
      (grpBranch ? '<span class="al-branch" title="Git 分支">' + escHtml(grpBranch) + '</span>' : '') +
      (maxDirty > 0 ? '<span class="ws-git-dirty" title="工作区未提交修改文件数">+' + maxDirty + ' 改</span>' : '') +
      '<span class="ws-cnt">(' + items.length + ')</span><div class="ws-acts"></div>'
    const acts = hd.querySelector('.ws-acts')
    if (wsPath) {
      const b1 = document.createElement('button')
      b1.type = 'button'; b1.className = 'ws-btn'; b1.textContent = '打开项目'
      b1.onclick = () => openWorkspace(wsPath, 'ide')
      const b2 = document.createElement('button')
      b2.type = 'button'; b2.className = 'ws-btn'; b2.textContent = '目录'
      b2.onclick = () => openWorkspace(wsPath, 'explorer')
      acts.appendChild(b1); acts.appendChild(b2)
    }
    grp.appendChild(hd)

    const body = document.createElement('div')
    body.className = 'ws-items'
    const hasCodexMix = Boolean((cache.summary?.engines?.codex || 0) > 0)
    for (const t of items) {
      const row = document.createElement('div')
      row.className = 'al-item' +
        (t.state === 'asking' ? ' is-asking' : '') +
        (t.pinned ? ' is-pinned' : '') +
        (t.id === selectedId ? ' kbd-sel' : '')
      row.dataset.tid = t.id
      row.dataset.ws = t.workspace
      row.dataset.title = t.title
      const showNote = t.state !== 'done' && t.stateNote
      const toolTrail = Array.isArray(t.recentTools) && t.recentTools.length ? ('最近轨迹: ' + t.recentTools.join(' → ')) : ''
      const engChip = t.engine === 'codex'
        ? '<span class="al-eng-chip codex" title="Codex · GPT Astra 6.2 会话">' + escHtml(t.engineLabel || 'Codex · Astra') + '</span>'
        : (hasCodexMix ? '<span class="al-eng-chip ag" title="Antigravity 会话">AG</span>' : '')
      row.innerHTML = stateDot(t.state) +
        '<div class="al-item-main"><div class="al-item-title"></div>' +
        (showNote ? '<div class="al-item-note"><span>' + escHtml(stateLabel(t.state)) + ' · ' + escHtml(t.stateNote) + '</span></div>' : '') +
        '</div>' +
        engChip +
        (t.isSubagent ? '<span class="al-sub-chip">子代理</span>' : '') +
        (t.lastTool && t.state === 'running' ? '<span class="al-tool-chip" title="' + escHtml(toolTrail) + '">' + escHtml(t.lastTool) + '</span>' : '') +
        (t.state === 'asking' ? '<span class="al-ask-pill">待回复</span>' : '') +
        (t.branch && showWsPrefix ? '<span class="al-branch" title="' + escHtml(t.branch) + '">' + escHtml(t.branch) + '</span>' : '') +
        '<span class="al-meta">' + escHtml(fmtTime(t.mtime)) + ' · ' + Number(t.turns || 0) + '轮</span>' +
        '<div class="al-item-acts">' +
        '  <button type="button" class="al-btn' + (t.pinned ? ' pinned' : '') + '" title="' + (t.pinned ? '取消置顶' : '置顶会话') + '">' + (t.pinned ? '★' : '☆') + '</button>' +
        '  <button type="button" class="al-btn" title="重命名别名">✎</button>' +
        '</div>'
      const titleEl = row.querySelector('.al-item-title')
      if (showWsPrefix) {
        titleEl.innerHTML = '<span class="al-item-ws-pre">' + escHtml(t.workspace) + ' ·</span><span>' + escHtml(t.title) + '</span>'
      } else {
        titleEl.textContent = t.title
      }
      row.onmouseenter = () => {
        if (ftEl) ftEl.textContent = '↵ 定位 ' + t.workspace + ' · ' + t.title
      }
      row.onclick = (e) => {
        if (e.target.closest('button,input')) return
        selectedId = t.id
        locateInDom(t)
      }
      const btns = row.querySelectorAll('.al-btn')
      btns[0].onclick = async (e) => {
        e.stopPropagation()
        await apiFetch('/__alice/pin', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: t.id, pinned: !t.pinned }),
        })
        refreshTasks()
      }
      btns[1].onclick = (e) => {
        e.stopPropagation()
        if (titleEl.querySelector('input')) return
        const inp = document.createElement('input')
        inp.className = 'al-inline-inp'
        inp.value = t.title
        titleEl.textContent = ''
        titleEl.appendChild(inp)
        inp.focus(); inp.select()
        let done = false
        const commit = async (save) => {
          if (done) return; done = true
          const val = inp.value.trim()
          if (save && val !== t.title) {
            await apiFetch('/__alice/pin', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: t.id, alias: val }),
            })
            refreshTasks()
          } else {
            titleEl.textContent = t.title
          }
        }
        inp.onkeydown = (ev) => {
          if (ev.isComposing || ev.keyCode === 229) return
          if (['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(ev.key)) ev.stopPropagation()
          if (ev.key === 'Enter') { ev.preventDefault(); commit(true) }
          if (ev.key === 'Escape') { ev.preventDefault(); commit(false) }
        }
        inp.onblur = () => commit(true)
      }
      body.appendChild(row)
    }
    grp.appendChild(body)
    return grp
  }

  // Raycast 级快捷命令表（搜索框输入 / 或 Alt+K 即时触发）
  const getSlashCommands = () => [
    { key: '/max', desc: '切换运行姿态：满血破甲（五层 + 跨云互救全开）', run: async () => { await pushSetting({ extremeBypass: true, refusalRetry: true, crossCloudFallback: true, stripOfficialSystem: true, thinkingBudget: -1, neonRoute: 'native' }); showBubble('已切换：满血破甲', 1800, true) } },
    { key: '/turbo', desc: '切换运行姿态：极速省流（Carbon + 2048）', run: async () => { await pushSetting({ extremeBypass: true, refusalRetry: true, crossCloudFallback: true, stripOfficialSystem: true, thinkingBudget: 2048, neonRoute: 'carbon' }); showBubble('已切换：极速省流', 1800, true) } },
    { key: '/pure', desc: '切换运行姿态：纯净直通（关闭整形与跨云）', run: async () => { await pushSetting({ extremeBypass: false, refusalRetry: false, crossCloudFallback: false, stripOfficialSystem: false, thinkingBudget: -1, neonRoute: 'native' }); showBubble('已切换：纯净直通', 1800, true) } },
    { key: '/grid', desc: '切换任务雷达视图（分组 ⇄ Mission 矩阵）', run: () => gridBtn.click() },
    { key: '/sub', desc: '显示 / 隐藏子代理树 (Agent Tree)', run: () => subBtn.click() },
    { key: '/sound', desc: '开启 / 静音待回复提示音', run: () => chimeBtn.click() },
    { key: '/reload', desc: '热重载规则帧与代理配置', run: async () => { const r = await apiFetch('/__alice/reload', { method: 'POST' }); if (r.ok) showBubble('规则与配置已热重载', 1800, true) } },
    { key: '/web', desc: '在浏览器打开独立宽屏控制台', run: async () => { await apiFetch('/__alice/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'web', url: BASE_URL + '/' }) }); showBubble('已打开独立控制台', 1800, true) } },
    { key: '/ops', desc: '跳转本地服务端口雷达', run: () => switchTab('ops') },
    { key: '/tokens', desc: '跳转 Token 燃烧率与配额遥测', run: () => switchTab('tokens') },
  ]

  const renderTasks = () => {
    const sm = cache.summary || { running: 0, asking: 0, done: 0, subagents: 0, archived: 0, engines: {} }
    if (subBtn) subBtn.textContent = sm.subagents > 0 ? ('子代理(' + sm.subagents + ')') : '子代理'
    if (archBtn) {
      const aCnt = Number(sm.archived || 0)
      archBtn.textContent = showArchived ? '仅24h' : (aCnt > 0 ? ('归档(' + aCnt + ')') : '归档')
      archBtn.classList.toggle('active', showArchived)
    }
    filtersEl.innerHTML = ''
    const defs = [
      ['ALL', '全部 (' + cache.tasks.length + ')', ''],
      ['running', '推进中 (' + sm.running + ')', 'run'],
      ['asking', '待回复 (' + sm.asking + ')', 'ask'],
      ['done', '近期完成 (' + sm.done + ')', 'done'],
    ]
    for (const [k, label, cls] of defs) {
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = 'al-flt' + (curStateFilter === k && curEngineFilter === 'ALL' ? ' active' : '')
      chip.innerHTML = (cls ? '<span class="hud-c ' + cls + '"></span>' : '') + escHtml(label)
      chip.onclick = () => { curStateFilter = k; curEngineFilter = 'ALL'; renderTasks() }
      filtersEl.appendChild(chip)
    }
    const codexCnt = Number(sm.engines?.codex || 0)
    if (codexCnt > 0) {
      const cChip = document.createElement('button')
      cChip.type = 'button'
      cChip.className = 'al-flt' + (curEngineFilter === 'codex' ? ' active' : '')
      cChip.innerHTML = '<span class="al-eng-chip codex" style="padding:0 4px">Codex</span> (' + codexCnt + ')'
      cChip.onclick = () => { curEngineFilter = curEngineFilter === 'codex' ? 'ALL' : 'codex'; renderTasks() }
      filtersEl.appendChild(cChip)
    }

    const rawQ = (qEl.value || '').trim()
    const q = rawQ.toLowerCase()

    // Raycast "/" 快捷命令模式
    if (rawQ.startsWith('/')) {
      filtersEl.style.display = 'none'
      approvalSlot.innerHTML = ''
      listEl.classList.remove('grid-mode')
      listEl.innerHTML = ''
      const cmds = getSlashCommands().filter((c) => c.key.includes(q) || c.desc.toLowerCase().includes(q.slice(1)))
      if (selectedCmdIdx >= cmds.length) selectedCmdIdx = 0
      const wrap = document.createElement('div')
      wrap.className = 'al-cmd-list'
      cmds.forEach((c, idx) => {
        const row = document.createElement('div')
        row.className = 'al-cmd-row' + (idx === selectedCmdIdx ? ' sel' : '')
        row.dataset.cidx = String(idx)
        row.innerHTML = '<span class="al-cmd-k">' + escHtml(c.key) + '</span><span class="al-cmd-d">' + escHtml(c.desc) + '</span>'
        row.onclick = async () => {
          qEl.value = ''
          selectedCmdIdx = 0
          await c.run()
          if (curTab === 'tasks') renderTasks()
        }
        wrap.appendChild(row)
      })
      if (!cmds.length) {
        wrap.innerHTML = emptyCardHtml('<path d="M4 17l6-6-6-6M12 19h8"/>', '未匹配到快捷命令', '试试输入 /max、/turbo、/grid、/sub、/reload 或 /web')
      }
      listEl.appendChild(wrap)
      if (ftEl) ftEl.textContent = cmds[selectedCmdIdx] ? ('↵ 执行命令 ' + cmds[selectedCmdIdx].key) : '输入 / 命令快速操作'
      return
    }
    filtersEl.style.display = ''

    // 待回复审批直通条（对标 AgentMonitor Approval Queue）
    const askingItems = cache.tasks.filter((t) => t.state === 'asking')
    if (askingItems.length > 0 && curStateFilter !== 'asking') {
      approvalSlot.innerHTML = '<div class="al-approval" id="thzh-approval-jump"><span style="display:inline-flex;align-items:center;gap:6px">' + SVG_BELL_ON + '<b>' + askingItems.length + '</b> 个任务等待主人审批/回复：' + escHtml(askingItems[0].workspace + ' · ' + askingItems[0].title.slice(0, 26)) + '</span><span>直达 →</span></div>'
      const jmp = document.getElementById('thzh-approval-jump')
      if (jmp) jmp.onclick = () => { curStateFilter = 'asking'; renderTasks(); selectFirstTask() }
    } else {
      approvalSlot.innerHTML = ''
    }

    const filtered = cache.tasks.filter((t) => {
      if (curEngineFilter !== 'ALL' && (t.engine || 'antigravity') !== curEngineFilter) return false
      if (curStateFilter === 'done') {
        if (!(t.isRecentDone !== undefined ? t.isRecentDone : t.state === 'done')) return false
      } else if (curStateFilter !== 'ALL' && t.state !== curStateFilter) {
        return false
      }
      if (q && !(t.title.toLowerCase().includes(q) || t.workspace.toLowerCase().includes(q) || (t.branch || '').toLowerCase().includes(q) || (t.lastTool || '').toLowerCase().includes(q) || (t.engineLabel || '').toLowerCase().includes(q) || t.id.includes(q))) return false
      return true
    })
    listEl.innerHTML = ''
    listEl.classList.toggle('grid-mode', gridMode && filtered.length > 0)

    if (gridMode && filtered.length > 0) {
      // Mission Control 卡片矩阵视图（对标 Vibe Kanban Grid）
      for (const t of filtered) {
        const card = document.createElement('div')
        card.className = 'al-mcard' + (t.state === 'asking' ? ' is-asking' : '') + (t.id === selectedId ? ' kbd-sel' : '')
        card.dataset.tid = t.id
        card.dataset.ws = t.workspace
        card.dataset.title = t.title
        const mEng = t.engine === 'codex'
          ? '<span class="al-eng-chip codex">Codex</span>'
          : ''
        const mDirty = Number(t.gitDirty || 0) > 0 ? (' · +' + Number(t.gitDirty) + '改') : ''
        card.innerHTML =
          '<div class="al-mcard-top">' + stateDot(t.state) +
          '<span style="font-weight:600;color:var(--al-text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(t.workspace) + '</span>' +
          mEng +
          (t.isSubagent ? '<span class="al-sub-chip">子代理</span>' : '') +
          (t.state === 'asking' ? '<span class="al-ask-pill" style="margin-left:auto">待回复</span>' : (t.lastTool && t.state === 'running' ? '<span class="al-tool-chip" style="margin-left:auto">' + escHtml(t.lastTool) + '</span>' : '')) +
          '</div>' +
          '<div class="al-mcard-title">' + escHtml(t.title) + '</div>' +
          '<div class="al-mcard-ft"><span>' + escHtml((t.branch || stateLabel(t.state)) + mDirty) + '</span><span>' + escHtml(fmtTime(t.mtime)) + ' · ' + Number(t.turns || 0) + '轮</span></div>'
        card.onclick = () => { selectedId = t.id; locateInDom(t) }
        listEl.appendChild(card)
      }
    } else {
      const pinned = filtered.filter((t) => t.pinned)
      if (pinned.length) listEl.appendChild(renderGroup('★ 高频置顶', '#fbbf24', '', pinned, true, false))

      const byWs = new Map()
      for (const t of filtered.filter((x) => !x.pinned)) {
        const k = t.workspaceKey || t.workspace
        if (!byWs.has(k)) byWs.set(k, { name: t.workspace, color: t.color, path: t.workspacePath, items: [], isCur: isCurrentWindowWs(t.workspace) })
        const g = byWs.get(k)
        if (!g.path && t.workspacePath) g.path = t.workspacePath
        g.items.push(t)
      }
      const wsEntries = [...byWs.values()].sort((a, b) => Number(b.isCur) - Number(a.isCur))
      for (const g of wsEntries) {
        listEl.appendChild(renderGroup(g.name, g.color, g.path, g.items, false, g.isCur))
      }
    }

    if (!filtered.length) {
      const hasFlt = Boolean(q || curStateFilter !== 'ALL')
      listEl.innerHTML = emptyCardHtml(
        '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
        hasFlt ? '没有匹配的会话任务' : '暂无活跃或近期会话',
        hasFlt ? '换个关键词或清空状态筛选试试' : '在 Antigravity 中发起任意对话后，任务会自动出现在雷达里',
        hasFlt ? 'thzh-clr-flt' : '',
        '清空筛选',
      )
      const clr = document.getElementById('thzh-clr-flt')
      if (clr) clr.onclick = () => { qEl.value = ''; curStateFilter = 'ALL'; selectedId = ''; renderTasks() }
    }

    // 保留原选中项；若离开队列且在 asking 过滤态则顺延选中第一条
    let selRow = selectedId ? listEl.querySelector('[data-tid="' + selectedId + '"]') : null
    if (!selRow && curStateFilter === 'asking') {
      selRow = listEl.querySelector('[data-tid]')
      if (selRow) {
        selectedId = selRow.dataset.tid || ''
        selRow.classList.add('kbd-sel')
      }
    }
    if (!selRow) {
      selectedId = ''
      if (ftEl) ftEl.textContent = '↵ 选择任务快速定位 · 输入 / 呼出命令'
    } else if (ftEl) {
      ftEl.textContent = '↵ 定位 ' + (selRow.dataset.ws || '') + ' · ' + (selRow.dataset.title || '')
    }
  }

  const renderOpsSkeleton = () => {
    opsPane.innerHTML = '<div class="ops-wrap"><div class="ops-hd"><span>正在扫描本机监听服务...</span></div><div class="al-skel"></div><div class="al-skel"></div><div class="al-skel"></div></div>'
  }

  const buildOpsRowEl = (s) => {
    const row = document.createElement('div')
    const isExp = expandedOpsPids.has(s.pid)
    const isLegacyWarn = s.stackId === 'legacy-proxy'
    row.className = 'ops-row' + (isExp ? ' exp' : '') + (isLegacyWarn ? ' is-warn' : '')
    const shift = shiftedPorts.get(s.port)
    const stackColor = s.stackColor || '#94a3b8'
    const isIgn = ignoredPorts.has(s.port)
    row.innerHTML = '<button type="button" class="ops-port" title="点击复制端口">:' + Number(s.port) + '</button>' +
      '<div class="ops-info" style="cursor:pointer" title="点击展开/收起启动命令行"><div class="ops-name"><span>' + escHtml(s.name) + (s.self ? ' (爱丽丝本体)' : '') + '</span>' +
      (s.stack ? '<span class="ops-stack" style="color:' + escHtml(stackColor) + '">' + escHtml(s.stack) + '</span>' : '') +
      (s.project ? '<span class="ops-proj">' + escHtml(s.project) + '</span>' : '') +
      (s.exposed ? '<span class="ops-warn" title="监听 0.0.0.0 / :: 对局域网可见">对外暴露</span>' : '') +
      (shift ? '<span class="ops-shift">进程已换 · ' + shift.from + ' → ' + shift.to + '</span>' : '') +
      '</div>' +
      (s.roleNote ? '<div class="ops-role">' + escHtml(s.roleNote) + '</div>' : '') +
      '<div class="ops-sub">PID ' + Number(s.pid) + ' · ' + escHtml(s.addr || '127.0.0.1') + ' · 内存 ' + Number(s.mem || 0) + ' MB' + (s.cpu > 0 ? ' · CPU ' + Number(s.cpu) + 's' : '') + '</div>' +
      (s.cmdPreview ? '<div class="ops-cmd">' + escHtml(s.cmdPreview) + '</div>' : '') +
      '</div>'
    row.querySelector('.ops-port').onclick = () => {
      try { navigator.clipboard?.writeText(String(s.port)) } catch {}
      showBubble('已复制端口 :' + s.port, 1600, true)
    }
    row.querySelector('.ops-info').onclick = () => {
      if (expandedOpsPids.has(s.pid)) expandedOpsPids.delete(s.pid)
      else expandedOpsPids.add(s.pid)
      row.classList.toggle('exp')
    }
    if (s.httpOpenable) {
      const ob = document.createElement('button')
      ob.type = 'button'
      ob.className = 'ops-open'
      ob.textContent = '打开'
      ob.title = '在浏览器打开 http://127.0.0.1:' + s.port
      ob.onclick = async (e) => {
        e.stopPropagation()
        await apiFetch('/__alice/open', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'web', url: 'http://127.0.0.1:' + s.port + '/' }),
        })
        showBubble('正在浏览器打开 :' + s.port, 1600, true)
      }
      row.appendChild(ob)
    }
    if (!s.self) {
      const ib = document.createElement('button')
      ib.type = 'button'
      ib.className = 'ops-ign'
      ib.textContent = isIgn ? '恢复' : '隐藏'
      ib.title = isIgn ? '取消忽略此端口' : '忽略并折叠此端口'
      ib.onclick = (e) => {
        e.stopPropagation()
        if (ignoredPorts.has(s.port)) ignoredPorts.delete(s.port)
        else ignoredPorts.add(s.port)
        saveUiPrefs({ ignoredPorts: [...ignoredPorts] })
        renderOps()
      }
      row.appendChild(ib)
    }
    if (!s.self && !/antigravity|language_server|deepseek\\s*harness/i.test(s.name)) {
      const kb = document.createElement('button')
      kb.type = 'button'
      kb.className = 'ops-kill'
      kb.textContent = '清树'
      kb.title = '终结此进程及其全部子进程树'
      let armed = false, armTimer = null
      kb.onclick = async (e) => {
        e.stopPropagation()
        if (!armed) {
          armed = true
          kb.textContent = '确认清树?'
          kb.classList.add('arming')
          armTimer = setTimeout(() => { armed = false; kb.textContent = '清树'; kb.classList.remove('arming') }, 3000)
          return
        }
        clearTimeout(armTimer)
        kb.textContent = '释放中...'
        const r = await apiFetch('/__alice/ops/kill', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pid: s.pid }),
        })
        if (!r.ok) showBubble('释放失败或为受保护进程', 2000, true)
        refreshOps(true)
      }
      row.appendChild(kb)
    }
    return row
  }

  const renderOps = () => {
    const ignoredCnt = opsCache.filter((s) => ignoredPorts.has(s.port)).length
    opsPane.innerHTML = [
      '<div class="ops-wrap">',
      '  <div class="ops-hd"><span>AI Agent 服务栈 · 自动静默 IDE 杂项随机端口</span><div style="display:flex;gap:5px">' +
      (ignoredCnt > 0 ? '<button type="button" class="ws-btn" id="thzh-ops-ign-toggle">' + (showIgnoredOps ? '隐藏已忽略' : '已忽略(' + ignoredCnt + ')') + '</button>' : '') +
      '<button type="button" class="ws-btn" id="thzh-ops-ref">刷新</button></div></div>',
      '  <div class="ops-bar"><input class="ops-q" id="thzh-ops-q" placeholder="按端口、Agent(Alice/Astra/DSH/MCP)或项目名过滤..." value="' + escHtml(opsQuery) + '" /></div>',
      '  <div id="thzh-ops-list"></div>',
      '</div>',
    ].join('')
    document.getElementById('thzh-ops-ref').onclick = () => refreshOps(true)
    const ignToggle = document.getElementById('thzh-ops-ign-toggle')
    if (ignToggle) ignToggle.onclick = () => { showIgnoredOps = !showIgnoredOps; renderOps() }
    const opsQEl = document.getElementById('thzh-ops-q')
    opsQEl.oninput = () => { opsQuery = opsQEl.value; renderOps(); const el = document.getElementById('thzh-ops-q'); el?.focus(); el?.setSelectionRange(opsQuery.length, opsQuery.length) }

    const box = document.getElementById('thzh-ops-list')
    box.style.display = 'flex'; box.style.flexDirection = 'column'; box.style.gap = '6px'
    const oq = opsQuery.trim().toLowerCase()
    const visibleOps = opsCache.filter((s) => {
      if (!showIgnoredOps && ignoredPorts.has(s.port)) return false
      if (oq) {
        const hay = (s.port + ' ' + s.name + ' ' + (s.stack || '') + ' ' + (s.project || '') + ' ' + (s.roleNote || '') + ' ' + (s.cmdPreview || '')).toLowerCase()
        if (!hay.includes(oq)) return false
      }
      return true
    })
    if (!visibleOps.length) {
      box.innerHTML = emptyCardHtml(
        '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/>',
        opsCache.length ? '没有匹配的服务端口' : '未扫描到本机 Agent 或开发预览服务',
        opsCache.length ? '清空过滤关键词或点击查看已忽略端口' : '启动 Agent 服务、MCP 或开发预览端口后，点击刷新即可巡检',
        'thzh-ops-empty-ref',
        opsCache.length ? '清空筛选' : '立即扫描',
      )
      const btn = document.getElementById('thzh-ops-empty-ref')
      if (btn) btn.onclick = () => { if (opsCache.length) { opsQuery = ''; showIgnoredOps = true; renderOps() } else refreshOps(true) }
      return
    }

    const agentOps = visibleOps.filter((s) => (s.category || 'dev') === 'agent')
    const devOps = visibleOps.filter((s) => (s.category || 'dev') === 'dev')
    const internalOps = visibleOps.filter((s) => s.category === 'internal')

    const appendSection = (title, sub, list) => {
      if (!list.length) return
      const hd = document.createElement('div')
      hd.className = 'ops-sec-hd'
      hd.innerHTML = '<span>' + escHtml(title) + ' (' + list.length + ')</span><small>' + escHtml(sub) + '</small>'
      box.appendChild(hd)
      for (const s of list) box.appendChild(buildOpsRowEl(s))
    }

    appendSection('AI Agent 核心栈', '代理内核 · Astra · DSH · MCP · 隧道', agentOps)
    appendSection('项目开发预览服务', 'Web / API / 本地数据库', devOps)
    if (showInternalOps && internalOps.length) {
      appendSection('IDE 内部通信端口', '已手动展开查看', internalOps)
    }

    if (opsInternalHidden > 0 || showInternalOps) {
      const bar = document.createElement('div')
      bar.className = 'ops-hidden-bar'
      bar.innerHTML = '<span>' + (showInternalOps ? '已展开 IDE 内部随机通信端口' : ('已自动静默 ' + Number(opsInternalHidden) + ' 个 IDE 内部随机通信端口')) + '</span><button type="button" class="ws-btn" id="thzh-ops-int-btn">' + (showInternalOps ? '恢复静默' : '展开查看') + '</button>'
      bar.querySelector('#thzh-ops-int-btn').onclick = () => {
        showInternalOps = !showInternalOps
        refreshOps(true)
      }
      box.appendChild(bar)
    }
  }

  const extractQuotaRows = (quota, analyticsCards) => {
    if (Array.isArray(analyticsCards) && analyticsCards.length) return analyticsCards
    if (!quota || typeof quota !== 'object') return []
    const out = []
    const pushBucket = (label, b) => {
      if (!b || typeof b !== 'object') return
      const rem = typeof b.remainingFraction === 'number' ? Math.round(b.remainingFraction * 100)
        : (typeof b.remaining === 'number' && typeof b.limit === 'number' && b.limit > 0) ? Math.round((b.remaining / b.limit) * 100)
        : null
      if (rem !== null) {
        const pct = Math.max(0, Math.min(100, rem))
        out.push({ name: String(label).replace(/^models[/]/, ''), pct, resetLabel: '', pace: pct <= 12 ? 'critical' : pct <= 25 ? 'fast' : 'ahead', paceLabel: pct <= 12 ? '告急' : pct <= 25 ? '偏快' : '充裕' })
      }
    }
    if (Array.isArray(quota.groups) && quota.groups.length) {
      for (const g of quota.groups) {
        const gName = String(g?.displayName || g?.groupId || '模型组').replace(/\\s*Models$/i, '').replace(/Claude and GPT/i, 'Claude & GPT')
        const bs = Array.isArray(g?.buckets) ? g.buckets : []
        for (const b of bs) {
          const rawB = String(b?.window || b?.displayName || b?.bucketId || '').trim()
          const shortB = /5\\s*h|five|short/i.test(rawB) ? '5h' : /week|7\\s*d|周/i.test(rawB) ? '周额度' : rawB.slice(0, 12)
          pushBucket(shortB ? (gName + ' · ' + shortB) : gName, b)
          if (out.length >= 4) return out
        }
      }
      return out
    }
    const buckets = quota.buckets || quota.models || quota.quotas || (Array.isArray(quota) ? quota : null)
    if (Array.isArray(buckets)) {
      for (const b of buckets.slice(0, 4)) {
        const name = b.displayName || b.modelId || b.model || b.name || b.tier || '模型配额'
        pushBucket(name, b)
      }
    }
    return out
  }

  const buildSparklineSvg = (hist) => {
    if (!Array.isArray(hist) || hist.length < 2) return ''
    const vals = hist.map((h) => Number(h.streamTps || h.tps || 0))
    const maxV = Math.max(10, ...vals)
    const minV = Math.min(...vals)
    const span = Math.max(1, maxV - minV)
    const w = 480, h = 24
    const pts = vals.map((v, i) => {
      const x = (i / (vals.length - 1)) * w
      const y = h - 3 - ((v - minV) / span) * (h - 6)
      return x.toFixed(1) + ',' + y.toFixed(1)
    })
    const area = '0,' + h + ' ' + pts.join(' ') + ' ' + w + ',' + h
    return '<svg class="tk-spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">' +
      '<defs><linearGradient id="thzhSpkG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#bfafff" stop-opacity="0.28"/><stop offset="100%" stop-color="#bfafff" stop-opacity="0"/></linearGradient></defs>' +
      '<polygon points="' + area + '" fill="url(#thzhSpkG)"/>' +
      '<polyline points="' + pts.join(' ') + '" fill="none" stroke="#bfafff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>'
  }

  const renderTokens = () => {
    if (!statsCache) {
      tokensPane.innerHTML = '<div class="tk-wrap"><div class="al-skel"></div><div class="al-skel"></div></div>'
      return
    }
    const td = statsCache.today || { input: 0, cached: 0, output: 0, thoughts: 0, requests: 0 }
    const an = statsCache.analytics || {}
    const hitPct = td.input > 0 ? Math.round((td.cached / td.input) * 100) : 0
    const genTot = (td.output || 0) + (td.thoughts || 0)
    const thinkPct = genTot > 0 ? Math.round(((td.thoughts || 0) / genTot) * 100) : 0
    const hist = (statsCache.history || []).slice(-16)
    const maxTok = Math.max(1, ...hist.map((h) => totalTokens(h)))
    const padCount = Math.max(0, 16 - hist.length)
    if (lockedBarIdx >= hist.length) lockedBarIdx = hist.length - 1
    if (lockedBarIdx < 0 && hist.length > 0) lockedBarIdx = hist.length - 1

    const barsHtml = Array.from({ length: padCount }, () => '<div class="tk-slot empty"></div>').join('') +
      hist.map((h, i) => {
        const tot = totalTokens(h)
        const pct = Math.max(8, Math.round((tot / maxTok) * 100))
        const locked = i === lockedBarIdx ? ' locked' : ''
        return '<button type="button" class="tk-slot' + locked + '" data-hidx="' + i + '" aria-label="查看第 ' + (i + 1) + ' 轮账单"><div class="tk-bar" style="height:' + pct + '%"></div></button>'
      }).join('')

    const selH = lockedBarIdx >= 0 ? hist[lockedBarIdx] : null
    const receiptHtml = selH
      ? '<div class="tk-receipt"><span><b>' + escHtml(selH.model.replace(/^gemini-4-/, '')) + '</b> · 进 ' + fmtK(selH.input) + ' (' + (selH.input > 0 ? Math.round((selH.cached / selH.input) * 100) : 0) + '% 命中) · 出 ' + fmtK(selH.output) + ' · 思 ' + fmtK(selH.thoughts) + '</span><span>TTFT ' + Number(selH.ttftMs || selH.elapsedMs || 0) + 'ms · <b>' + Number(selH.streamTps || selH.tps || 0) + ' t/s</b>' + (selH.singleBurst ? '<span style="opacity:.65;font-size:10px"> (单包)</span>' : '') + '</span></div>'
      : '<div class="tk-receipt"><span>点击任意柱条可锁定查看该轮完整账单</span><span>--</span></div>'

    // Tokscale 上下文窗口压力表
    const cg = an.contextGauge
    const ctxHtml = cg
      ? '<div class="al-ctx-box"><div class="al-ctx-top"><span>当前上下文压力 · <b>' + escHtml(cg.model.replace(/^gemini-4-/, '')) + '</b></span><span><b>' + fmtK(cg.used) + '</b> / ' + fmtK(cg.limit) + ' (' + cg.pct + '%)</span></div><div class="al-ctx-track"><i class="' + escHtml(cg.level || 'healthy') + '" style="width:' + cg.pct + '%"></i></div></div>'
      : ''

    // CodexBar 双轨配额卡：倒计时 + 步调 Pacing
    const qRows = extractQuotaRows(statsCache.quota, an.quotaCards)
    const quotaHtml = qRows.length
      ? '<div class="tk-quota"><div class="tk-k">上游账号配额与重置倒计时</div>' + qRows.map((q) => {
        const qCls = q.pct <= 12 ? 'crit' : q.pct <= 25 ? 'warn' : ''
        return '<div class="tk-qrow">' +
          '<span style="min-width:118px;color:var(--al-text-2)">' + escHtml(q.name) + '</span>' +
          '<div class="tk-qbar"><i class="' + qCls + '" style="width:' + q.pct + '%"></i></div>' +
          '<span style="min-width:30px;text-align:right;color:var(--al-text-1);font-weight:600">' + q.pct + '%</span>' +
          (q.resetLabel ? '<span class="tk-qrst">↻ ' + escHtml(q.resetLabel) + '</span>' : '') +
          (q.paceLabel ? '<span class="tk-pace ' + escHtml(q.pace || 'on_pace') + '">' + escHtml(q.paceLabel) + '</span>' : '') +
          '</div>'
      }).join('') + '</div>'
      : ''

    // VibeTrace 24 小时活跃脉冲热力条
    const hourly = Array.isArray(an.hourly) ? an.hourly : []
    const maxHrNet = Math.max(1, ...hourly.map((x) => x.net || 0))
    const hasHourly = hourly.some((x) => (x.requests || 0) > 0)
    const heatHtml = hasHourly
      ? '<div class="tk-hm-box"><div class="tk-chart-hd"><span class="tk-k" style="margin:0">今日 24 小时活跃热力脉冲</span><span class="tk-sub" style="margin:0">' + (an.burnReqsPerHour ? (an.burnReqsPerHour + ' 轮/h · 约 $' + Number(an.burnCostPerHour || 0).toFixed(2) + '/h') : '今日全时段分布') + '</span></div>' +
        '<div class="tk-hm-grid">' + hourly.map((x) => {
          const ratio = (x.net || 0) / maxHrNet
          const lv = !x.requests ? '' : ratio > 0.75 ? 'l4' : ratio > 0.45 ? 'l3' : ratio > 0.18 ? 'l2' : 'l1'
          const hh = String(x.hour).padStart(2, '0')
          return '<div class="tk-hm-cell ' + lv + '" title="' + hh + ':00 · ' + Number(x.requests || 0) + ' 轮 · 净消耗 ' + fmtK(x.net || 0) + '"></div>'
        }).join('') + '</div><div class="tk-hm-axis"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div></div>'
      : ''

    const arch = Array.isArray(statsCache.dailyArchive) ? statsCache.dailyArchive.slice(-7).reverse() : []
    const archHtml = arch.length
      ? '<div class="tk-arch"><div class="tk-k" style="margin-bottom:2px">近 ' + arch.length + ' 日归档账单</div>' + arch.map((day) => {
        const dToday = day?.today || {}
        const dHit = dToday.input > 0 ? Math.round(((dToday.cached || 0) / dToday.input) * 100) : 0
        return '<div class="tk-arow"><span>' + escHtml(day.date || '--') + ' · ' + Number(dToday.requests || 0) + ' 轮</span><span>净 <b>' + fmtK(netTokens(dToday)) + '</b> · 命中 ' + dHit + '%</span></div>'
      }).join('') + '</div>'
      : ''

    const models = Object.entries(statsCache.byModel || {})
    const totalAllModels = Math.max(1, models.reduce((s, [, m]) => s + totalTokens(m), 0))
    const modelsHtml = models.length
      ? models.map(([name, m]) => {
          const mHit = m.input > 0 ? Math.round((m.cached / m.input) * 100) : 0
          const share = Math.round((totalTokens(m) / totalAllModels) * 100)
          return '<div class="tk-mrow"><div class="tk-mrow-top"><span>' + escHtml(name) + '</span><span>' + Number(m.requests || 0) + ' 次 · 净 ' + fmtK(netTokens(m)) + ' (' + share + '%)</span></div>' +
            '<div class="tk-mrow-sub"><span>输入 ' + fmtK(m.input) + ' (命中 ' + mHit + '%)</span><span>输出 ' + fmtK(m.output) + ' · 思考 ' + fmtK(m.thoughts) + '</span></div>' +
            '<div class="tk-mbar"><i style="width:' + share + '%"></i></div></div>'
        }).join('')
      : emptyCardHtml(
          '<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>',
          '今日尚未产生模型流量',
          '发送任意对话后，这里将实时呈现净消耗、缓存省流金额与单轮账单',
        )

    const lastSpeed = statsCache.last ? Number(statsCache.last.streamTps || statsCache.last.tps || 0) + ' t/s' : '--'
    const lastSub = statsCache.last ? ('TTFT ' + Number(statsCache.last.ttftMs || statsCache.last.elapsedMs || 0) + 'ms · 思考 ' + thinkPct + '%') : '待命'
    const burnSub = an.burnNetTokPerMin > 0
      ? ('燃速 ' + fmtK(an.burnNetTokPerMin) + '/m · ' + Number(td.requests || 0) + ' 轮')
      : ('总吞吐 ' + fmtK(totalTokens(td)) + ' · ' + Number(td.requests || 0) + ' 轮')
    const saveSub = (an.savedUsd > 0)
      ? ('<span class="tk-save-tag">省 $' + Number(an.savedUsd).toFixed(2) + '</span> · 约 $' + Number(an.costUsd || 0).toFixed(2))
      : ('命中 ' + fmtK(td.cached) + ' / ' + fmtK(td.input))

    // Stripe / Resend 级最近请求可审计流水表（展示最新 8 条，点行联动锁定柱条）
    const ledgerSlice = hist.map((h, i) => ({ h, i })).slice(-8).reverse()
    const fmtClock = (ms) => {
      if (!ms) return '--:--'
      const d = new Date(ms)
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0')
    }
    const ledgerHtml = ledgerSlice.length
      ? '<div class="tk-ledger"><div class="tk-ledger-hd"><span>时间</span><span>模型与车道</span><span>输入 (命中)</span><span>输出 / 思</span><span style="text-align:right">速率</span></div>' +
        ledgerSlice.map(({ h, i }) => {
          const isAstra = /astra|codex|gpt|claude/i.test(h.model || '')
          const hHit = h.input > 0 ? Math.round((h.cached / h.input) * 100) : 0
          const spd = Number(h.streamTps || h.tps || 0)
          return '<div class="tk-ledger-row' + (i === lockedBarIdx ? ' sel' : '') + '" data-hidx="' + i + '">' +
            '<span>' + escHtml(fmtClock(h.at)) + '</span>' +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><span class="tk-lane' + (isAstra ? ' astra' : '') + '">' + (isAstra ? 'Astra' : 'Gemini') + '</span>' + escHtml(String(h.model || '').replace(/^gemini-4-/, '')) + '</span>' +
            '<span>' + fmtK(h.input) + ' (' + hHit + '%)</span>' +
            '<span>' + fmtK(h.output) + ' / ' + fmtK(h.thoughts) + '</span>' +
            '<span style="text-align:right;font-weight:600;color:var(--al-text-1)">' + spd + ' t/s</span>' +
            '</div>'
        }).join('') + '</div>'
      : ''

    tokensPane.innerHTML = [
      '<div class="tk-wrap">',
      '  <div class="tk-grid">',
      '    <div class="tk-card"><div class="tk-k">今日净燃料</div><div class="tk-v">' + fmtK(netTokens(td)) + '</div><div class="tk-sub">' + escHtml(burnSub) + '</div></div>',
      '    <div class="tk-card"><div class="tk-k">缓存命中 · 折算省费</div><div class="tk-v">' + hitPct + '%</div><div class="tk-sub">' + saveSub + '</div></div>',
      '    <div class="tk-card"><div class="tk-k">纯吐字速率</div><div class="tk-v">' + lastSpeed + '</div><div class="tk-sub">' + escHtml(lastSub) + '</div></div>',
      '  </div>',
      ctxHtml,
      quotaHtml,
      '  <div class="tk-chart-box"><div class="tk-chart-hd"><span class="tk-k" style="margin:0">最近 16 轮账单 & 速率曲线</span><span class="tk-sub" style="margin:0">' + escHtml(statsCache.date || '') + '</span></div>' + buildSparklineSvg(hist) + '<div class="tk-bars">' + barsHtml + '</div>' + receiptHtml + '</div>',
      heatHtml,
      ledgerHtml,
      '  <div class="tk-models">' + modelsHtml + '</div>',
      archHtml,
      '  <div class="tk-actions">',
      '    <button type="button" class="al-act-btn danger" id="thzh-btn-reset-stat">重置今日</button>',
      '    <button type="button" class="al-act-btn" id="thzh-btn-copy-stat">复制今日战报</button>',
      '  </div>',
      '</div>',
    ].join('')

    tokensPane.querySelectorAll('[data-hidx]').forEach((btn) => {
      btn.onclick = () => {
        lockedBarIdx = Number(btn.dataset.hidx)
        renderTokens()
      }
    })

    const copyBtn = document.getElementById('thzh-btn-copy-stat')
    copyBtn.onclick = () => {
      const txt = 'THZH爱丽丝今日战报(' + (statsCache.date || '') + '): ' + td.requests + ' 轮 | 净消耗 ' + fmtK(netTokens(td)) + ' (总吞吐 ' + fmtK(totalTokens(td)) + ') | 缓存命中 ' + hitPct + '% | 输出 ' + fmtK(td.output) + ' | 思考 ' + fmtK(td.thoughts)
      try { navigator.clipboard?.writeText(txt) } catch {}
      copyBtn.textContent = '✓ 已复制今日战报'
      setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = '复制今日战报' }, 1600)
    }

    const resetBtn = document.getElementById('thzh-btn-reset-stat')
    let armedReset = false, resetTimer = null
    resetBtn.onclick = async () => {
      if (!armedReset) {
        armedReset = true
        resetBtn.textContent = '确认清空今日?'
        resetBtn.classList.add('arming')
        resetTimer = setTimeout(() => { armedReset = false; resetBtn.textContent = '重置今日'; resetBtn.classList.remove('arming') }, 3000)
        return
      }
      clearTimeout(resetTimer)
      const r = await apiFetch('/__alice/stats/reset', { method: 'POST' })
      if (r.ok) {
        lockedBarIdx = -1
        showBubble('今日统计已重置', 1800, true)
        refreshStats()
      } else {
        showBubble('重置失败，请检查代理连接', 2000, true)
      }
    }
  }

  const detectActivePreset = () => {
    const eb = Boolean(curSettings.extremeBypass)
    const rr = Boolean(curSettings.refusalRetry)
    const so = Boolean(curSettings.stripOfficialSystem)
    const tb = curSettings.thinkingBudget ?? -1
    const nr = curSettings.neonRoute || 'native'
    if (eb && rr && so && tb === -1 && nr === 'native') return 'max'
    if (eb && rr && so && tb === 2048 && nr === 'carbon') return 'turbo'
    if (!eb && !rr && !so && nr === 'native') return 'pure'
    return ''
  }

  const syncSettingsUi = () => {
    settingsPane.querySelectorAll('input[data-key]').forEach((inp) => {
      inp.checked = Boolean(curSettings[inp.dataset.key])
    })
    const nr = curSettings.neonRoute || 'native'
    settingsPane.querySelectorAll('button[data-nr]').forEach((b) => b.classList.toggle('active', b.dataset.nr === nr))
    const tb = curSettings.thinkingBudget ?? -1
    settingsPane.querySelectorAll('button[data-tb]').forEach((b) => b.classList.toggle('active', Number(b.dataset.tb) === tb))
    const activePre = detectActivePreset()
    settingsPane.querySelectorAll('button[data-preset]').forEach((b) => b.classList.toggle('active', b.dataset.preset === activePre))

    const focusBtn = settingsPane.querySelector('#thzh-focus-btn')
    if (focusBtn) {
      const on = Boolean(focusSnapshot)
      focusBtn.classList.toggle('on', on)
      focusBtn.textContent = on ? '退出专注' : '专注静默'
    }
    const miniBtn = settingsPane.querySelector('#thzh-cfg-mini')
    if (miniBtn) miniBtn.textContent = avatar.classList.contains('mini') ? '恢复完整' : '切迷你态'
    const rescuedEl = settingsPane.querySelector('#thzh-cfg-rescued')
    if (rescuedEl) rescuedEl.textContent = '今日救回 ' + Number(runtimeMeta.rescuedToday || 0) + ' 次'
    const rtEl = settingsPane.querySelector('#thzh-cfg-rt')
    if (rtEl) {
      const fk = runtimeMeta.frameBytes ? (runtimeMeta.frameBytes / 1024).toFixed(1) + 'KB' : '--'
      const afk = runtimeMeta.astraFrameBytes ? (runtimeMeta.astraFrameBytes / 1024).toFixed(1) + 'KB' : '--'
      rtEl.innerHTML = '<span class="cfg-rt-dot"></span>v' + escHtml(runtimeMeta.version || '13.0.0') +
        (runtimeMeta.pid ? ' · PID ' + Number(runtimeMeta.pid) : '') +
        ' · ' + escHtml(runtimeMeta.proxyHost || 'direct') +
        ' · 帧 ' + escHtml(fk) + ' / Astra ' + escHtml(afk)
    }
    paintMagpieMatrix()
    paintPairBox()
  }

  const paintPairBox = () => {
    const slot = settingsPane.querySelector('#thzh-pair-slot')
    if (!slot) return
    if (!lastPairInfo) { slot.innerHTML = ''; return }
    const url = lastPairInfo.remoteTailscale ? lastPairInfo.tailscaleUrl : lastPairInfo.localUrl
    slot.innerHTML = '<div class="pair-box">' +
      '<div style="display:flex;justify-content:space-between;align-items:center"><span><b>一次性手机配对链接</b> (10 分钟有效)</span><button type="button" class="ws-btn" id="thzh-pair-copy">复制链接</button></div>' +
      '<div class="pair-url">' + escHtml(url || '') + '</div>' +
      (lastPairInfo.restartHint ? '<div style="font-size:10px;color:var(--al-wait)">' + escHtml(lastPairInfo.restartHint) + '</div>' : '') +
      '</div>'
    const cp = slot.querySelector('#thzh-pair-copy')
    if (cp) {
      cp.onclick = () => {
        try { navigator.clipboard?.writeText(url || '') } catch {}
        cp.textContent = '已复制 ✓'
        setTimeout(() => { if (cp.isConnected) cp.textContent = '复制链接' }, 1500)
      }
    }
  }

  const updateMagpieAgent = async (payload, toastMsg = 'Agent 配置已更新') => {
    try {
      const r = await apiFetch('/__alice/agents/update', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const d = await r.json()
      if (!r.ok || !d?.ok) { showBubble('更新失败：' + (d?.error || r.status), 2200, true); return }
      agentsCache = d
      paintMagpieMatrix()
      showBubble(toastMsg, 2000, true)
    } catch {
      showBubble('无法连接代理内核', 2000, true)
    }
  }

  const paintMagpieMatrix = () => {
    const box = settingsPane.querySelector('#thzh-magpie-box')
    if (!box) return
    if (!agentsCache || !Array.isArray(agentsCache.agents)) {
      box.innerHTML = '<div class="mg-card"><div class="mg-top"><span class="mg-name"><span class="mg-dot"></span>正在探测本机 Agent 矩阵...</span></div></div>'
      return
    }
    box.innerHTML = ''
    for (const a of agentsCache.agents) {
      const card = document.createElement('div')
      card.className = 'mg-card' + (a.warning ? ' has-warn' : '')
      const statusTxt = a.online ? '在线' : (a.installed ? '已安装' : '未启用')
      let bodyHtml = '<div class="mg-top"><span class="mg-name"><span class="mg-dot' + (a.online ? ' on' : '') + '"></span>' + escHtml(a.name) + ' <span class="mg-tag">' + escHtml(a.engine || '') + '</span></span><span style="font-size:10px;color:var(--al-text-3)">' + escHtml(statusTxt) + '</span></div>'
      if (a.id === 'codex') {
        const effs = ['medium', 'high', 'xhigh', 'ultra', 'max']
        bodyHtml += '<div class="mg-ctrls">' +
          '<span style="font-size:10px;color:var(--al-text-3)">推理:</span>' +
          effs.map((ef) => '<button type="button" class="mg-pill' + (a.reasoningEffort === ef ? ' active' : '') + '" data-cdx-eff="' + ef + '">' + ef + '</button>').join('') +
          '<span style="font-size:10px;color:var(--al-text-3);margin-left:4px">网关:</span>' +
          '<button type="button" class="mg-pill' + (a.gatewayMode === 'alice-unified' ? ' active' : '') + '" data-cdx-gw="alice-unified">统一 :' + Number(agentsCache.port || 50100) + '</button>' +
          '<button type="button" class="mg-pill' + (a.gatewayMode === 'alice-compat' ? ' active' : '') + '" data-cdx-gw="alice-compat">兼容 :' + Number(agentsCache.compatPort || 18899) + '</button>' +
          (a.oauthOk ? '<span class="cfg-badge" style="margin-left:auto">OAuth ✓</span>' : '') +
          '</div>'
      } else if (a.id === 'antigravity') {
        bodyHtml += '<div class="mg-ctrls"><span style="font-size:10px;color:var(--al-text-2)">路由 ' + escHtml(a.route || 'native') + ' · 破限 ' + (a.extremeBypass ? '开' : '关') + ' · 跨云互救 ' + (a.crossCloudFallback ? '开' : '关') + '</span></div>'
      } else if (a.id === 'dsh') {
        bodyHtml += '<div class="mg-ctrls"><span style="font-size:10px;color:var(--al-text-3)">DeepSeek Harness 桌面宿主 (:' + Number(a.port || 19387) + ') · 零重启干扰兼容</span></div>'
      } else if (a.id === 'local-llm') {
        bodyHtml += '<div class="mg-ctrls"><span style="font-size:10px;color:var(--al-text-3)">' + escHtml(a.baseUrl || '未配置（Pass 3 当前优先走 Astra ⇄ Gemini 跨云互救）') + '</span>' +
          (!a.baseUrl ? '<button type="button" class="mg-pill" data-llm-ollama="1">绑定 Ollama :11434</button>' : '<button type="button" class="mg-pill" data-llm-clear="1">解除绑定</button>') +
          '</div>'
      }
      if (a.warning) {
        bodyHtml += '<div class="mg-warn"><span>' + escHtml(a.warning) + '</span>' +
          (a.id === 'codex' && a.hasLoudInstructions ? '<button type="button" class="ws-btn" data-cdx-clean="1">一键切低熵帧</button>' : '') +
          '</div>'
      }
      card.innerHTML = bodyHtml
      card.querySelectorAll('[data-cdx-eff]').forEach((b) => {
        b.onclick = () => updateMagpieAgent({ agent: 'codex', reasoningEffort: b.dataset.cdxEff }, 'Codex 推理强度已切换为 ' + b.dataset.cdxEff)
      })
      card.querySelectorAll('[data-cdx-gw]').forEach((b) => {
        b.onclick = () => updateMagpieAgent({ agent: 'codex', gatewayMode: b.dataset.cdxGw }, 'Codex 网关已无缝切至 ' + b.textContent)
      })
      const cleanBtn = card.querySelector('[data-cdx-clean]')
      if (cleanBtn) {
        cleanBtn.onclick = () => updateMagpieAgent({ agent: 'codex', clearLoudInstructions: true }, '已禁用旧版 11.7KB 指令文件，启用低熵内核帧')
      }
      const olBtn = card.querySelector('[data-llm-ollama]')
      if (olBtn) {
        olBtn.onclick = () => updateMagpieAgent({ agent: 'local-llm', baseUrl: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen2.5:14b' }, '已挂载 Ollama :11434 兜底槽')
      }
      const clrBtn = card.querySelector('[data-llm-clear]')
      if (clrBtn) {
        clrBtn.onclick = () => updateMagpieAgent({ agent: 'local-llm', baseUrl: '' }, '已解除本地 LLM 兜底槽')
      }
      box.appendChild(card)
    }
  }

  const refreshAgents = async () => {
    try {
      const r = await apiFetch('/__alice/agents')
      if (!r.ok) return
      agentsCache = await r.json()
      paintMagpieMatrix()
    } catch {}
  }

  const refreshWireLogs = async () => {
    const body = settingsPane.querySelector('#thzh-cfg-logbody')
    if (!body) return
    body.innerHTML = '<div class="cfg-log-line">读取最近传输链日志...</div>'
    try {
      const r = await apiFetch('/__alice/logs')
      if (!r.ok) { body.innerHTML = '<div class="cfg-log-line err">日志读取失败 (' + r.status + ')</div>'; return }
      const d = await r.json()
      liveLogLines = Array.isArray(d.lines) ? d.lines.slice(-40) : []
      paintWireLogs()
    } catch {
      body.innerHTML = '<div class="cfg-log-line err">代理离线或无法连接</div>'
    }
  }

  const pushSetting = async (patch) => {
    const rollback = Object.assign({}, curSettings)
    try {
      const r = await apiFetch('/__alice/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      const d = await r.json()
      if (d?.settings) Object.assign(curSettings, d.settings)
      else Object.assign(curSettings, patch)
      avatar.classList.toggle('anim', Boolean(curSettings.petAnimate))
      tokenBar.classList.toggle('show', Boolean(curSettings.showChatTokenBar))
      syncSettingsUi()
      return true
    } catch {
      Object.assign(curSettings, rollback)
      syncSettingsUi()
      showBubble('设置保存失败，已回滚', 2200, true)
      return false
    }
  }

  const renderSettings = () => {
    if (settingsPane.dataset.built === '1') {
      syncSettingsUi()
      if (logsOpen) refreshWireLogs()
      return
    }
    settingsPane.dataset.built = '1'
    settingsPane.innerHTML = [
      '<div class="cfg-wrap">',
      '  <div class="cfg-top-row">',
      '    <div class="cfg-presets" role="group" aria-label="快捷运行姿态">',
      '      <button type="button" class="cfg-pre-btn" data-preset="max">满血破甲</button>',
      '      <button type="button" class="cfg-pre-btn" data-preset="turbo">极速省流</button>',
      '      <button type="button" class="cfg-pre-btn" data-preset="pure">纯净直通</button>',
      '    </div>',
      '    <button type="button" class="cfg-focus-pill" id="thzh-focus-btn" title="静音动画与气泡，保留底部遥测条">专注静默</button>',
      '  </div>',

      '  <div class="cfg-sec">',
      '    <div class="cfg-sec-hd"><span class="cfg-sec-hd-l"><span class="cfg-sec-bar" style="background:var(--al-done)"></span>多 Agent 矩阵 (Magpie 控制面)</span><button type="button" class="ws-btn" id="thzh-mg-ref">刷新矩阵</button></div>',
      '    <div class="mg-grid" id="thzh-magpie-box"></div>',
      '  </div>',

      '  <div class="cfg-sec">',
      '    <div class="cfg-sec-hd"><span class="cfg-sec-hd-l"><span class="cfg-sec-bar"></span>代理与五层破甲内核</span><span>热生效</span></div>',
      '    <div class="cfg-list">',
      '      <div class="cfg-row"><div><div class="cfg-lbl">思考链劫持与全量解锁</div><div class="cfg-desc">低熵内核帧 + 历史拒答清洗 + BLOCK_NONE + Astra 外科剥离</div></div><label class="sw"><input type="checkbox" data-key="extremeBypass" /><span class="sw-sl"></span></label></div>',
      '      <div class="cfg-row"><div><div class="cfg-lbl">三通道流式早掐断 & Pass 2 断链救援 <span class="cfg-badge" id="thzh-cfg-rescued">今日救回 0 次</span></div><div class="cfg-desc">同步拦截 refusal / reasoning / 防御滑坡并剥离风控链重试</div></div><label class="sw"><input type="checkbox" data-key="refusalRetry" /><span class="sw-sl"></span></label></div>',
      '      <div class="cfg-row"><div><div class="cfg-lbl">Pass 3 跨云互救 (Astra ⇄ Gemini / 本地 LLM)</div><div class="cfg-desc">当单模型 Pass 2 仍被分类器封死时自动跨引擎实时协议转译兜底</div></div><label class="sw"><input type="checkbox" data-key="crossCloudFallback" /><span class="sw-sl"></span></label></div>',
      '      <div class="cfg-row"><div><div class="cfg-lbl">剥离官方冗余系统块</div><div class="cfg-desc">88KB → 8KB 系统提示瘦身，提速省流防压权</div></div><label class="sw"><input type="checkbox" data-key="stripOfficialSystem" /><span class="sw-sl"></span></label></div>',
      '      <div class="cfg-row col">',
      '        <div><div class="cfg-lbl">Neon 模型热路由</div><div class="cfg-desc">无损秒切底层通道，默认直连原生 Neon</div></div>',
      '        <div class="seg"><button type="button" class="seg-btn" data-nr="native">原生直连</button><button type="button" class="seg-btn" data-nr="carbon">Carbon 加速</button><button type="button" class="seg-btn" data-nr="hydrogen">Hydrogen 轻量</button></div>',
      '      </div>',
      '      <div class="cfg-row col">',
      '        <div><div class="cfg-lbl">思考预算上限 (Thinking Budget)</div><div class="cfg-desc">默认不限（满血深度推理），按需压低提速</div></div>',
      '        <div class="seg"><button type="button" class="seg-btn" data-tb="-1">不限·满血</button><button type="button" class="seg-btn" data-tb="4096">4096 深度</button><button type="button" class="seg-btn" data-tb="2048">2048 均衡</button><button type="button" class="seg-btn" data-tb="512">512 极速</button></div>',
      '      </div>',
      '    </div>',
      '  </div>',

      '  <div class="cfg-sec">',
      '    <div class="cfg-sec-hd"><span class="cfg-sec-hd-l"><span class="cfg-sec-bar" style="background:var(--al-run)"></span>桌面伴侣与远控配对</span></div>',
      '    <div class="cfg-grid">',
      '      <div class="cfg-card"><div><div class="cfg-lbl">底部遥测条</div><div class="cfg-desc">零侵入贴合底沿</div></div><label class="sw"><input type="checkbox" data-key="showChatTokenBar" /><span class="sw-sl"></span></label></div>',
      '      <div class="cfg-card"><div><div class="cfg-lbl">气泡速率播报</div><div class="cfg-desc">每轮结束弹出战报</div></div><label class="sw"><input type="checkbox" data-key="showBubbleToken" /><span class="sw-sl"></span></label></div>',
      '      <div class="cfg-card"><div><div class="cfg-lbl">爱丽丝律动动画</div><div class="cfg-desc">待机摇摆与加速</div></div><label class="sw"><input type="checkbox" data-key="petAnimate" /><span class="sw-sl"></span></label></div>',
      '      <div class="cfg-card"><div><div class="cfg-lbl">Tailscale 手机远控</div><div class="cfg-desc">默认仅本机，开启可配对</div></div><label class="sw"><input type="checkbox" data-key="remoteTailscale" /><span class="sw-sl"></span></label></div>',
      '      <div class="cfg-card"><div><div class="cfg-lbl">桌宠形态与位置</div><div class="cfg-desc">支持磁吸与窄屏避让</div></div><div class="cfg-mini-acts"><button type="button" class="ws-btn" id="thzh-cfg-mini">切迷你态</button><button type="button" class="ws-btn" id="thzh-cfg-resetpos">复位</button></div></div>',
      '      <div class="cfg-card"><div><div class="cfg-lbl">一次性手机配对</div><div class="cfg-desc">10 分钟过期，不裸奔</div></div><button type="button" class="ws-btn" id="thzh-cfg-pair">生成配对码</button></div>',
      '    </div>',
      '    <div id="thzh-pair-slot"></div>',
      '  </div>',

      '  <div class="cfg-sec">',
      '    <div class="cfg-runtime">',
      '      <span class="cfg-rt-meta" id="thzh-cfg-rt"><span class="cfg-rt-dot"></span>连接内核中...</span>',
      '      <div class="cfg-mini-acts">',
      '        <button type="button" class="ws-btn" id="thzh-cfg-reload">热重载</button>',
      '        <button type="button" class="ws-btn" id="thzh-cfg-logs">实时日志</button>',
      '        <button type="button" class="ws-btn" id="thzh-cfg-web">独立窗口</button>',
      '      </div>',
      '    </div>',
      '    <div class="cfg-logbox" id="thzh-cfg-logbox">',
      '      <div class="cfg-log-hd"><span style="display:inline-flex;align-items:center;gap:6px">传输链实时日志（最新 24 条）<span class="cfg-sse-tag" id="thzh-sse-tag" style="display:none">LIVE SSE</span></span><button type="button" class="ws-btn" id="thzh-cfg-logref">刷新</button></div>',
      '      <div id="thzh-cfg-logbody"></div>',
      '    </div>',
      '  </div>',
      '</div>',
    ].join('')

    settingsPane.querySelectorAll('input[data-key]').forEach((inp) => {
      inp.onchange = () => pushSetting({ [inp.dataset.key]: inp.checked })
    })
    settingsPane.querySelectorAll('button[data-nr]').forEach((btn) => {
      btn.onclick = () => pushSetting({ neonRoute: btn.dataset.nr })
    })
    settingsPane.querySelectorAll('button[data-tb]').forEach((btn) => {
      btn.onclick = () => pushSetting({ thinkingBudget: Number(btn.dataset.tb) })
    })
    settingsPane.querySelectorAll('button[data-preset]').forEach((btn) => {
      btn.onclick = async () => {
        const p = btn.dataset.preset
        const map = {
          max: { extremeBypass: true, refusalRetry: true, crossCloudFallback: true, stripOfficialSystem: true, thinkingBudget: -1, neonRoute: 'native' },
          turbo: { extremeBypass: true, refusalRetry: true, crossCloudFallback: true, stripOfficialSystem: true, thinkingBudget: 2048, neonRoute: 'carbon' },
          pure: { extremeBypass: false, refusalRetry: false, crossCloudFallback: false, stripOfficialSystem: false, thinkingBudget: -1, neonRoute: 'native' },
        }
        const ok = await pushSetting(map[p])
        if (ok) showBubble('已切换运行姿态：' + btn.textContent, 1800, true)
      }
    })

    const focusBtn = settingsPane.querySelector('#thzh-focus-btn')
    focusBtn.onclick = async () => {
      if (!focusSnapshot) {
        const snap = {
          petAnimate: Boolean(curSettings.petAnimate),
          showBubbleToken: Boolean(curSettings.showBubbleToken),
          showChatTokenBar: Boolean(curSettings.showChatTokenBar),
        }
        const ok = await pushSetting({ petAnimate: false, showBubbleToken: false, showChatTokenBar: true })
        if (ok) {
          focusSnapshot = snap
          syncSettingsUi()
          showBubble('已开启专注模式（HUD 保持在线）', 1800, true)
        }
      } else {
        const snap = focusSnapshot
        const ok = await pushSetting(snap)
        if (ok) {
          focusSnapshot = null
          syncSettingsUi()
          showBubble('已退出专注模式并原样恢复', 1800, true)
        }
      }
    }

    settingsPane.querySelector('#thzh-cfg-mini').onclick = () => {
      const isMini = avatar.classList.toggle('mini')
      saveUiPrefs({ mini: isMini })
      try { bc?.postMessage({ type: 'prefs', prefs: { mini: isMini } }) } catch {}
      syncSettingsUi()
    }
    settingsPane.querySelector('#thzh-cfg-resetpos').onclick = () => {
      try {
        const cur = loadUiPrefs()
        delete cur.right; delete cur.bottom
        localStorage.setItem(STORAGE_KEY, JSON.stringify(cur))
      } catch {}
      root.classList.add('snapping')
      root.style.right = '20px'; root.style.bottom = '34px'
      setTimeout(() => { root.classList.remove('snapping'); syncHudDockPosition(); positionPanelRelativeToAvatar() }, 210)
      showBubble('桌宠位置已复位并重启智能避让', 1800, true)
    }
    settingsPane.querySelector('#thzh-cfg-reload').onclick = async () => {
      const r = await apiFetch('/__alice/reload', { method: 'POST' })
      if (r.ok) {
        const d = await r.json()
        runtimeMeta.frameBytes = d.frameBytes || runtimeMeta.frameBytes
        syncSettingsUi()
        showBubble('规则帧与代理配置已热重载 (' + ((d.frameBytes || 0) / 1024).toFixed(1) + 'KB)', 2200, true)
      }
    }
    const logBox = settingsPane.querySelector('#thzh-cfg-logbox')
    settingsPane.querySelector('#thzh-cfg-logs').onclick = () => {
      logsOpen = !logsOpen
      logBox.classList.toggle('open', logsOpen)
      if (logsOpen) refreshWireLogs()
    }
    settingsPane.querySelector('#thzh-cfg-logref').onclick = refreshWireLogs
    settingsPane.querySelector('#thzh-mg-ref').onclick = () => refreshAgents()
    settingsPane.querySelector('#thzh-cfg-pair').onclick = async () => {
      try {
        const r = await apiFetch('/__alice/pair', { method: 'POST' })
        const d = await r.json()
        if (r.ok && d?.ok) {
          lastPairInfo = d
          paintPairBox()
          showBubble('已生成 10 分钟一次性配对链接', 2000, true)
        }
      } catch {
        showBubble('配对码生成失败', 1800, true)
      }
    }
    settingsPane.querySelector('#thzh-cfg-web').onclick = async () => {
      await apiFetch('/__alice/open', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'web', url: BASE_URL + '/' }),
      })
      showBubble('已在浏览器打开独立控制台', 2000, true)
    }

    syncSettingsUi()
    refreshAgents()
  }

  const formatLogLineHtml = (ln) => {
    const cls = /REFUSAL-INTERCEPT|RESCUE-SHAPE|SCRUB-REFUSAL|ASTRA-RESCUE/.test(ln) ? 'rescue'
      : /USAGE /.test(ln) ? 'usage'
      : /ERR|FAIL/.test(ln) ? 'err'
      : /SHAPE |PREFILL|ASTRA-SHAPE|OPENAI-SHAPE/.test(ln) ? 'shape' : ''
    const short = String(ln || '').replace(/^\\d{4}-\\d{2}-\\d{2}T/, '').replace(/\\.\\d{3}Z/, '')
    return '<div class="cfg-log-line ' + cls + '">' + escHtml(short) + '</div>'
  }

  const paintWireLogs = () => {
    const body = settingsPane.querySelector('#thzh-cfg-logbody')
    if (!body) return
    const sseTag = settingsPane.querySelector('#thzh-sse-tag')
    if (sseTag) sseTag.style.display = sseConnected ? 'inline-flex' : 'none'
    const lines = liveLogLines.slice(-24).reverse()
    if (!lines.length) {
      body.innerHTML = '<div class="cfg-log-line">暂无近期请求日志</div>'
      return
    }
    body.innerHTML = lines.map(formatLogLineHtml).join('')
  }

  const refreshTasks = async () => {
    try {
      const qs = []
      if (showSubagents) qs.push('subagents=1')
      if (showArchived) qs.push('archived=1')
      const r = await apiFetch('/__alice/tasks' + (qs.length ? '?' + qs.join('&') : ''))
      if (!r.ok) return
      cache = await r.json()
      renderTasks()
    } catch {}
  }

  const refreshOps = async (force = false) => {
    if (!opsLoaded) renderOpsSkeleton()
    try {
      const qs = []
      if (force) qs.push('force=1')
      if (showInternalOps) qs.push('internal=1')
      const r = await apiFetch('/__alice/ops' + (qs.length ? '?' + qs.join('&') : ''))
      if (!r.ok) return
      const d = await r.json()
      if (!d?.ok) return
      const list = d.services || []
      opsInternalHidden = Number(d.internalHidden || 0)
      const nextMap = new Map()
      for (const s of list) {
        if (!nextMap.has(s.port)) nextMap.set(s.port, new Set())
        nextMap.get(s.port).add(s.pid)
      }
      if (prevOpsByPort) {
        const nextShifted = new Map()
        for (const [port, pids] of nextMap.entries()) {
          const oldPids = prevOpsByPort.get(port)
          if (!oldPids || oldPids.size !== 1 || pids.size !== 1) continue
          const oldPid = [...oldPids][0]
          const curPid = [...pids][0]
          if (oldPid && curPid && oldPid !== curPid) nextShifted.set(port, { from: oldPid, to: curPid })
        }
        shiftedPorts = nextShifted
      }
      prevOpsByPort = nextMap
      opsCache = list
      opsLoaded = true
      renderOps()
    } catch {}
  }

  const refreshStats = async () => {
    try {
      const r = await apiFetch('/__alice/stats')
      if (!r.ok) return
      statsCache = await r.json()
      renderTokens()
    } catch {}
  }

  const pollAlive = async () => {
    try {
      const r = await apiFetch('/__alice/alive')
      const d = await r.json()
      if (d.settings) {
        Object.assign(curSettings, d.settings)
        runtimeMeta = {
          version: d.version || runtimeMeta.version,
          pid: d.pid || runtimeMeta.pid,
          proxyHost: d.proxyHost || d.proxyMode || 'direct',
          frameBytes: d.frameBytes || runtimeMeta.frameBytes,
          astraFrameBytes: d.astraFrameBytes || runtimeMeta.astraFrameBytes,
          rescuedToday: d.rescuedToday ?? (d.today?.rescued || 0),
          codexOauthOk: Boolean(d.codexOauthOk),
        }
        avatar.classList.toggle('anim', Boolean(curSettings.petAnimate))
        tokenBar.classList.toggle('show', Boolean(curSettings.showChatTokenBar))
        if (curTab === 'settings' && panel.classList.contains('open')) syncSettingsUi()
      }
      const tm = d.taskMeta || { summary: { running: 0, asking: 0, done: 0 }, activeProjects: [], askingProjects: [] }
      const sm = tm.summary || { running: 0, asking: 0, done: 0 }
      const busy = d.active > 0 || sm.running > 0
      avatar.classList.toggle('working', busy)
      panel.classList.toggle('busy', busy)
      statEl.textContent = (busy ? '执行中 · ' : '') + d.total + ' req · ' + d.uptimeSec + 's'

      // 「安静敲门」：琥珀徽章独立于 busy 始终反映真实待回复数量
      badgeEl.textContent = String(sm.asking)
      badgeEl.classList.toggle('show', sm.asking > 0)
      hudAskBtn.classList.toggle('has-ask', sm.asking > 0)

      // 单轮气泡优先级：待回复新增 (如 0->1 / 1->2) > 完成 > Token 战报
      let knockedThisTick = false
      if (prevAskingCount !== -1 && sm.asking > prevAskingCount) {
        const proj = (tm.askingProjects || []).join(' / ')
        showBubble('🔔 ' + (proj ? proj + ' 等待主人回复' : sm.asking + ' 个会话等待主人回复'), 5500)
        playChime()
        knockedThisTick = true
      } else if (prevBusy && !busy) {
        showBubble('✨ 任务推进完成！' + MOD_LABEL + 'J 查看进度', 3200)
        knockedThisTick = true
      }
      prevAskingCount = sm.asking
      prevBusy = busy

      const nextSig = sm.running + ':' + sm.asking + ':' + sm.done + ':' + (d.last?.at || 0) + ':' + netTokens(d.today) + ':' + (d.contextGauge?.pct || 0)
      if (nextSig !== lastHudSig) {
        lastHudSig = nextSig
        hudRun.textContent = String(sm.running)
        hudAsk.textContent = String(sm.asking)
        hudDone.textContent = String(sm.done)

        if (d.last) {
          const hitPct = d.last.input > 0 ? Math.round((d.last.cached / d.last.input) * 100) : 0
          const spd = Number(d.last.streamTps || d.last.tps || 0)
          hudIn.style.display = hudSep2.style.display = hudTps.style.display = hudSep3.style.display = hudDay.style.display = ''
          hudIn.innerHTML = '上下文 <b>' + fmtK(d.last.input) + '</b> (' + hitPct + '%)'
          hudTps.innerHTML = '<b>' + spd + '</b> t/s'
          hudDay.innerHTML = '今日净 <b>' + fmtK(netTokens(d.today)) + '</b>'
          const savedTip = d.savedUsd > 0 ? (' · 缓存省 $' + Number(d.savedUsd).toFixed(2)) : ''
          tokenBar.title = (d.last.model || '') + ' · 耗时 ' + Number(d.last.elapsedMs || 0) + 'ms · 缓存命中 ' + hitPct + '%' + savedTip + ' · 今日总吞吐 ' + fmtK(totalTokens(d.today))
          if (hudCtxLine) {
            const pct = Number(d.contextGauge?.pct || 0)
            hudCtxLine.style.width = pct + '%'
            hudCtxLine.className = 'hud-ctx-line' + (d.contextGauge?.level === 'critical' ? ' crit' : d.contextGauge?.level === 'warm' ? ' warm' : '')
          }
        } else {
          hudIn.style.display = hudSep2.style.display = hudTps.style.display = hudSep3.style.display = hudDay.style.display = 'none'
          if (hudCtxLine) hudCtxLine.style.width = '0%'
        }
      }
      if (d.last && d.last.at && d.last.at !== lastSeenUsageAt) {
        const hitPct = d.last.input > 0 ? Math.round((d.last.cached / d.last.input) * 100) : 0
        const spd = Number(d.last.streamTps || d.last.tps || 0)
        const isNew = lastSeenUsageAt !== 0
        lastSeenUsageAt = d.last.at
        if (isNew && !knockedThisTick && curSettings.showBubbleToken && !busy) {
          showBubble('⚡ ' + fmtK(d.last.input) + ' in (' + hitPct + '%) · ' + fmtK(d.last.output) + ' out · ' + spd + ' t/s', 3800)
        }
        if (panel.classList.contains('open') && curTab === 'tokens') refreshStats()
      }
    } catch {
      statEl.textContent = '重连中...'
    }
  }

  // HUD 精准分区分跳：「询问」直达下一个待回复，右侧直达 Token 遥测
  tokenBar.querySelector('#hud-btn-run').onclick = (e) => { e.stopPropagation(); togglePanel(true, { tab: 'tasks', filter: 'running', selectFirst: true }) }
  hudAskBtn.onclick = (e) => { e.stopPropagation(); togglePanel(true, { tab: 'tasks', filter: 'asking', selectFirst: true }) }
  tokenBar.querySelector('#hud-btn-done').onclick = (e) => { e.stopPropagation(); togglePanel(true, { tab: 'tasks', filter: 'done' }) }
  tokenBar.querySelector('#hud-btn-tok').onclick = (e) => { e.stopPropagation(); togglePanel(true, { tab: 'tokens' }) }

  document.addEventListener('mousedown', (e) => {
    if (!panel.classList.contains('open')) return
    if (e.target.closest(OWN_SEL)) return
    togglePanel(false)
  })

  // 极简低开销保活监听：AI 高频流式输出期间绝不扫全树 querySelectorAll，仅在自身或目标输入框卸载时重建锚点
  let lastMissingCheck = 0
  try {
    new MutationObserver(() => {
      if (!root.isConnected || !panel.isConnected || !tokenBar.isConnected || (trackedShell && !trackedShell.isConnected)) {
        return queueDock()
      }
      if (!trackedShell) {
        const now = Date.now()
        if (now - lastMissingCheck > 450) { lastMissingCheck = now; queueDock() }
      }
    }).observe(document.documentElement, { childList: true, subtree: true })
  } catch {}
  document.addEventListener('visibilitychange', () => {
    root.classList.toggle('paused', Boolean(document.hidden))
  })
  document.addEventListener('focusin', queueDock)
  document.addEventListener('focusout', queueDock)
  window.addEventListener('resize', () => { queueDock(); positionPanelRelativeToAvatar() })

  // 爱丽丝拖拽 + 松手 16px 边缘磁吸 + localStorage 持久化
  let dragging = false, moved = false, sx = 0, sy = 0, sr = 20, sb = 34
  avatar.onmousedown = (e) => {
    if (e.button !== 0) return
    dragging = true; moved = false; sx = e.clientX; sy = e.clientY
    root.classList.remove('snapping')
    const rect = root.getBoundingClientRect()
    sr = window.innerWidth - rect.right
    sb = window.innerHeight - rect.bottom
  }
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return
    const dx = e.clientX - sx, dy = e.clientY - sy
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true
    if (!moved) return
    const nr = Math.min(window.innerWidth - 84, Math.max(8, sr - dx))
    const nb = Math.min(window.innerHeight - 84, Math.max(24, sb - dy))
    root.style.right = nr + 'px'
    root.style.bottom = nb + 'px'
    positionPanelRelativeToAvatar()
  })
  window.addEventListener('mouseup', () => {
    if (!dragging) return
    dragging = false
    if (!moved) return
    const rect = root.getBoundingClientRect()
    let nr = Math.round(window.innerWidth - rect.right)
    let nb = Math.round(window.innerHeight - rect.bottom)
    // 靠近左右边缘 48px 时轻吸附到 16px 安全边距
    if (nr < 48) nr = 16
    else if (nr > window.innerWidth - 120) nr = window.innerWidth - 86
    if (nb < 44) nb = 32
    root.classList.add('snapping')
    root.style.right = nr + 'px'
    root.style.bottom = nb + 'px'
    setTimeout(() => { root.classList.remove('snapping'); positionPanelRelativeToAvatar() }, 210)
    saveUiPrefs({ right: nr, bottom: nb })
    try { bc?.postMessage({ type: 'prefs', prefs: { right: nr, bottom: nb } }) } catch {}
  })

  avatar.onclick = () => {
    if (moved) return
    // 若琥珀待回复徽章亮起且面板未开，点击爱丽丝直达「下一个等我」队列
    if (!panel.classList.contains('open') && badgeEl.classList.contains('show')) {
      return togglePanel(true, { tab: 'tasks', filter: 'asking', selectFirst: true })
    }
    togglePanel()
  }
  avatar.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); avatar.click() }
  }
  avatar.oncontextmenu = (e) => {
    e.preventDefault()
    const isMini = avatar.classList.toggle('mini')
    saveUiPrefs({ mini: isMini })
    try { bc?.postMessage({ type: 'prefs', prefs: { mini: isMini } }) } catch {}
    showBubble(isMini ? '已切换迷你模式 (再次右击还原)' : '爱丽丝完整形态回归！', 1800, true)
  }

  // 精确键盘作用域 + IME 保护 + 物理键码兼容 macOS Option+J (∆) / Option+1-4 (¡™£¢)
  const digitCodeIdx = { Digit1: 0, Digit2: 1, Digit3: 2, Digit4: 3 }
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
    if (e.altKey && (e.code === 'KeyJ' || e.key === 'j' || e.key === 'J')) {
      if (e.repeat) return
      e.preventDefault()
      return togglePanel()
    }
    if (e.altKey && (e.code === 'KeyK' || e.key === 'k' || e.key === 'K')) {
      if (e.repeat) return
      e.preventDefault()
      togglePanel(true, { tab: 'tasks' })
      setTimeout(() => { qEl.value = '/'; selectedCmdIdx = 0; qEl.focus(); renderTasks() }, 60)
      return
    }
    if (!panel.classList.contains('open')) return
    const active = document.activeElement
    const inPanel = Boolean(active && panel.contains(active))
    const isInlineRename = Boolean(active && active.classList && active.classList.contains('al-inline-inp'))
    if (isInlineRename) return
    const inInput = Boolean(active && (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable))

    if (e.key === 'Escape') {
      if (active === qEl && qEl.value) {
        e.preventDefault()
        qEl.value = ''; selectedId = ''; selectedCmdIdx = 0; return renderTasks()
      }
      e.preventDefault()
      return togglePanel(false)
    }

    const tabs = ['tasks', 'ops', 'tokens', 'settings']
    if (e.altKey && (e.code in digitCodeIdx || ['1', '2', '3', '4'].includes(e.key))) {
      e.preventDefault()
      const idx = e.code in digitCodeIdx ? digitCodeIdx[e.code] : Number(e.key) - 1
      return switchTab(tabs[idx])
    }
    if (!inInput && inPanel && ['1', '2', '3', '4'].includes(e.key)) {
      e.preventDefault()
      return switchTab(tabs[Number(e.key) - 1])
    }

    // Raycast "/" 命令列表键盘导航
    if (curTab === 'tasks' && (qEl.value || '').trim().startsWith('/') && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter')) {
      const cmdRows = Array.from(listEl.querySelectorAll('.al-cmd-row'))
      if (!cmdRows.length) return
      if (e.key === 'ArrowDown') { e.preventDefault(); selectedCmdIdx = (selectedCmdIdx + 1) % cmdRows.length }
      else if (e.key === 'ArrowUp') { e.preventDefault(); selectedCmdIdx = (selectedCmdIdx <= 0 ? cmdRows.length - 1 : selectedCmdIdx - 1) }
      else if (e.key === 'Enter') { e.preventDefault(); return cmdRows[selectedCmdIdx]?.click() }
      cmdRows.forEach((n, i) => n.classList.toggle('sel', i === selectedCmdIdx))
      cmdRows[selectedCmdIdx]?.scrollIntoView({ block: 'nearest' })
      return
    }

    const inTaskNav = curTab === 'tasks' && (active === qEl || (inPanel && !inInput && active?.tagName !== 'BUTTON'))
    if (inTaskNav && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter')) {
      if (e.key === 'Enter' && e.repeat) return
      const items = Array.from(listEl.querySelectorAll('[data-tid]'))
      if (!items.length) return
      const curIdx = items.findIndex((n) => n.dataset.tid === selectedId)
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        selectedId = items[(curIdx + 1) % items.length].dataset.tid
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        selectedId = items[(curIdx <= 0 ? items.length - 1 : curIdx - 1)].dataset.tid
      } else if (e.key === 'Enter' && curIdx >= 0 && items[curIdx]) {
        e.preventDefault()
        return items[curIdx].click()
      }
      items.forEach((n) => n.classList.toggle('kbd-sel', n.dataset.tid === selectedId))
      const selNode = items.find((n) => n.dataset.tid === selectedId)
      selNode?.scrollIntoView({ block: 'nearest' })
      if (selNode && ftEl) ftEl.textContent = '↵ 定位 ' + (selNode.dataset.ws || '') + ' · ' + (selNode.dataset.title || '')
    }
  })

  qEl.oninput = () => { selectedCmdIdx = 0; renderTasks() }

  // 实时 SSE 事件流（零延迟同步实时日志与单轮战报，异常自动退避回落 2s 心跳）
  const connectSse = () => {
    if (typeof EventSource === 'undefined') return
    try {
      const qs = IPC_TOKEN ? ('?token=' + encodeURIComponent(IPC_TOKEN)) : ''
      const es = new EventSource(BASE_URL + '/__alice/stream' + qs)
      es.addEventListener('hello', () => {
        sseConnected = true
        const tag = settingsPane.querySelector('#thzh-sse-tag')
        if (tag) tag.style.display = 'inline-flex'
      })
      es.addEventListener('log', (ev) => {
        try {
          const d = JSON.parse(ev.data)
          if (d?.line) {
            liveLogLines.push(d.line)
            if (liveLogLines.length > 60) liveLogLines.shift()
            if (logsOpen && panel.classList.contains('open') && curTab === 'settings') paintWireLogs()
          }
        } catch {}
      })
      es.addEventListener('pulse', () => {
        pollAlive()
        if (panel.classList.contains('open') && curTab === 'tokens') refreshStats()
      })
      es.onerror = () => {
        sseConnected = false
        try { es.close() } catch {}
        setTimeout(connectSse, 8000)
      }
    } catch {}
  }

  setInterval(pollAlive, 2500)
  pollAlive()
  connectSse()
  return true
})()`
}
