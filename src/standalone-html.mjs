/**
 * THZH：上吧爱丽丝！独立桌面级 Web 控制台外壳
 * 融合 Clash Verge Rev + Stripe Dashboard + Linear + idea.thomasthzh.top ArchiveDesign 架构：
 * - 左侧 236px 固定导航栏（品牌徽标 / ⌘K 检索 / 01-04 编号导航 / 纸·墨·自动三态主题 / 底部系统状态卡）
 * - 右侧全幅工作区（52px 吸顶上下文顶栏 + 全宽响应内容画布，无缝承载爱丽丝核心引擎）
 */
export function buildStandaloneConsoleHtml({ version, port, rendererScript }) {
  const safeRenderer = String(rendererScript || '').replace(/<\/script/gi, '<\\/script')
  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<link rel="icon" type="image/svg+xml" href="/__alice/assets/icon.svg" />
<title>THZH：上吧爱丽丝！v${version} · 独立控制台</title>
<style>
:root{
  --shell-bg:#0b0c10;
  --shell-side:#101218;
  --shell-surface:#151821;
  --shell-hover:rgba(255,255,255,.05);
  --shell-active:rgba(191,175,255,.12);
  --shell-border:rgba(255,255,255,.08);
  --shell-border-hi:rgba(255,255,255,.15);
  --shell-ink:#f2f3f7;
  --shell-ink-2:#a0a8b8;
  --shell-ink-3:#697284;
  --shell-accent:#bfafff;
  --shell-ok:#34d399;
  --shell-warn:#f2c574;
  --font-sans:"Inter",-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --font-mono:"SF Mono","Cascadia Mono","Consolas",ui-monospace,monospace;
}
html[data-theme="light"]{
  /* 吸收 idea.thomasthzh.top ArchiveDesign 暖纸松烟墨体系：久看不累、建筑细线秩序感 */
  --shell-bg:#f4f3ef;
  --shell-side:#ebe8df;
  --shell-surface:#fdfcfa;
  --shell-hover:rgba(27,26,22,.045);
  --shell-active:rgba(158,42,34,.09);
  --shell-border:#dad6cb;
  --shell-border-hi:#c7c2b4;
  --shell-ink:#1b1a16;
  --shell-ink-2:#4c493f;
  --shell-ink-3:#757164;
  --shell-accent:#9e2a22;
  --shell-ok:#2f6f4e;
  --shell-warn:#b45309;
}
html.is-theme-switching *,html.is-theme-switching *::before,html.is-theme-switching *::after{transition-duration:0s!important}
*{box-sizing:border-box}
html,body{margin:0;padding:0;height:100%;background:var(--shell-bg);color:var(--shell-ink);font:13px/1.5 var(--font-sans);-webkit-font-smoothing:antialiased;overflow:hidden}
.al-app{display:grid;grid-template-columns:236px minmax(0,1fr);height:100vh;width:100vw}
.al-side{background:var(--shell-side);border-right:1px solid var(--shell-border);display:flex;flex-direction:column;padding:14px 12px;gap:12px;min-height:0;user-select:none}
.al-brand{display:flex;align-items:center;gap:10px;padding:4px 6px}
.al-brand img{width:30px;height:30px;border-radius:8px;flex-shrink:0;box-shadow:0 2px 8px rgba(0,0,0,.22)}
.al-brand-t{display:flex;flex-direction:column;min-width:0}
.al-brand-t strong{font-size:13px;font-weight:700;letter-spacing:-.015em;color:var(--shell-ink);line-height:1.25}
.al-brand-t small{font-family:var(--font-mono);font-size:10px;color:var(--shell-ink-3);letter-spacing:.03em}
.al-cmd-btn{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--shell-border);background:var(--shell-surface);color:var(--shell-ink-2);font:12px var(--font-sans);cursor:pointer;transition:.14s}
.al-cmd-btn:hover{border-color:var(--shell-border-hi);color:var(--shell-ink)}
.al-cmd-btn span{display:inline-flex;align-items:center;gap:7px}
.al-cmd-btn kbd{font-family:var(--font-mono);font-size:10px;padding:1px 5px;border-radius:4px;border:1px solid var(--shell-border);color:var(--shell-ink-3)}
.al-nav{display:flex;flex-direction:column;gap:3px}
.al-nav-sec{font-size:10px;font-weight:600;color:var(--shell-ink-3);letter-spacing:.08em;text-transform:uppercase;padding:6px 8px 3px}
.al-nav-item{display:flex;align-items:center;gap:9px;width:100%;padding:8px 10px;border-radius:8px;border:1px solid transparent;background:none;color:var(--shell-ink-2);font:13px/1.3 var(--font-sans);font-weight:500;cursor:pointer;text-align:left;transition:.14s}
.al-nav-item:hover{background:var(--shell-hover);color:var(--shell-ink)}
.al-nav-item.active{background:var(--shell-active);border-color:color-mix(in srgb,var(--shell-accent) 28%,transparent);color:var(--shell-ink);font-weight:600}
.al-nav-no{font-family:var(--font-mono);font-size:10px;color:var(--shell-ink-3);width:16px;flex-shrink:0}
.al-nav-item.active .al-nav-no{color:var(--shell-accent)}
.al-nav-ico{width:15px;height:15px;flex-shrink:0;opacity:.85}
.al-nav-badge{margin-left:auto;font-family:var(--font-mono);font-size:10px;padding:1px 6px;border-radius:999px;background:var(--shell-hover);color:var(--shell-ink-2);font-variant-numeric:tabular-nums}
.al-nav-badge.warn{background:rgba(242,197,116,.18);color:var(--shell-warn);font-weight:700}
.al-theme-seg{display:grid;grid-template-columns:repeat(3,1fr);gap:2px;padding:3px;border-radius:8px;background:var(--shell-hover);border:1px solid var(--shell-border)}
.al-theme-seg button{border:none;background:none;color:var(--shell-ink-3);font:11px var(--font-sans);font-weight:500;padding:4px 0;border-radius:6px;cursor:pointer;transition:.12s}
.al-theme-seg button:hover{color:var(--shell-ink)}
.al-theme-seg button.active{background:var(--shell-surface);color:var(--shell-ink);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.12)}
.al-side-ft{margin-top:auto;display:flex;flex-direction:column;gap:8px;padding-top:10px;border-top:1px solid var(--shell-border)}
.al-sys-card{padding:9px 10px;border-radius:9px;background:var(--shell-surface);border:1px solid var(--shell-border);display:flex;flex-direction:column;gap:5px;font-size:11px;color:var(--shell-ink-2);font-variant-numeric:tabular-nums}
.al-sys-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.al-sys-dot{width:7px;height:7px;border-radius:50%;background:var(--shell-ok);box-shadow:0 0 8px color-mix(in srgb,var(--shell-ok) 65%,transparent);flex-shrink:0}
.al-sys-acts{display:grid;grid-template-columns:1fr 1fr;gap:5px;margin-top:2px}
.al-sys-btn{border:1px solid var(--shell-border);background:var(--shell-hover);color:var(--shell-ink-2);font:11px var(--font-sans);padding:4px 6px;border-radius:6px;cursor:pointer;transition:.12s}
.al-sys-btn:hover{border-color:var(--shell-accent);color:var(--shell-ink)}

.al-main{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--shell-bg)}
.al-header{height:52px;flex-shrink:0;display:flex;align-items:center;justify-content:space-between;gap:14px;padding:0 24px;border-bottom:1px solid var(--shell-border);background:var(--shell-surface)}
.al-h-left{display:flex;align-items:baseline;gap:10px;min-width:0}
.al-h-title{font-size:15px;font-weight:700;letter-spacing:-.02em;color:var(--shell-ink)}
.al-h-sub{font-size:12px;color:var(--shell-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.al-h-kpis{display:flex;align-items:center;gap:14px;font-size:12px;color:var(--shell-ink-2);font-variant-numeric:tabular-nums;flex-shrink:0}
.al-h-kpi b{color:var(--shell-ink);font-weight:600}
.al-h-kpi.save b{color:var(--shell-ok)}
.al-stage{flex:1;min-height:0;position:relative;overflow:hidden;display:flex;justify-content:center}

/* 独立控制台模式：把核心指挥舱无缝融入右侧全幅工作区，彻底摆脱弹窗感 */
#thzh-alice-root,#thzh-alice-tokenbar{display:none!important}
#thzh-alice-panel{
  position:relative!important;inset:auto!important;left:auto!important;right:auto!important;top:auto!important;bottom:auto!important;
  transform:none!important;opacity:1!important;visibility:visible!important;pointer-events:auto!important;
  width:100%!important;max-width:1120px!important;height:100%!important;max-height:none!important;
  border:none!important;border-radius:0!important;box-shadow:none!important;background:transparent!important;backdrop-filter:none!important;
}
#thzh-alice-panel::before,#thzh-alice-panel .al-cmdbar{display:none!important}
#thzh-alice-panel .al-stream-bar{top:0!important}
#thzh-alice-panel .al-body{padding:8px 8px 0!important}
#thzh-alice-panel .al-list.grid-mode{grid-template-columns:repeat(auto-fill,minmax(300px,1fr))!important}
#thzh-alice-panel .tk-grid{grid-template-columns:repeat(3,minmax(0,1fr))!important;gap:12px!important}
#thzh-alice-panel .tk-v{font-size:22px!important;letter-spacing:-.025em!important}
#thzh-alice-panel .al-ft{border-top:1px solid var(--shell-border)!important;background:var(--shell-surface)!important;padding:8px 20px!important}
@media (max-width:780px){
  .al-app{grid-template-columns:1fr}
  .al-side{display:none}
  #thzh-alice-panel .al-cmdbar{display:flex!important}
}
</style>
</head>
<body>
<div class="al-app">
  <aside class="al-side">
    <div class="al-brand">
      <img src="/__alice/assets/icon.svg" alt="THZH Alice" />
      <div class="al-brand-t">
        <strong>THZH · 爱丽丝</strong>
        <small>CORE v${version} · :${port}</small>
      </div>
    </div>

    <button type="button" class="al-cmd-btn" id="sh-cmd-btn">
      <span>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        检索 / 命令
      </span>
      <kbd>Alt+K</kbd>
    </button>

    <nav class="al-nav" aria-label="控制台导航">
      <div class="al-nav-sec">Workspace</div>
      <button type="button" class="al-nav-item" data-sh-tab="tasks">
        <span class="al-nav-no">01</span>
        <svg class="al-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 3v3m0 12v3M3 12h3m12 0h3"/></svg>
        <span>Agent 雷达</span>
        <span class="al-nav-badge" id="sh-badge-tasks">0</span>
      </button>
      <button type="button" class="al-nav-item" data-sh-tab="ops">
        <span class="al-nav-no">02</span>
        <svg class="al-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/></svg>
        <span>Agent 服务栈</span>
        <span class="al-nav-badge" id="sh-badge-ops">:${port}</span>
      </button>
      <button type="button" class="al-nav-item" data-sh-tab="tokens">
        <span class="al-nav-no">03</span>
        <svg class="al-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/></svg>
        <span>Token 遥测</span>
        <span class="al-nav-badge" id="sh-badge-hit">--</span>
      </button>
      <button type="button" class="al-nav-item" data-sh-tab="settings">
        <span class="al-nav-no">04</span>
        <svg class="al-nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
        <span>引擎矩阵与控制</span>
      </button>
    </nav>

    <div class="al-side-ft">
      <div class="al-theme-seg" role="group" aria-label="界面主题">
        <button type="button" data-sh-theme="light" title="浅色暖纸 (Archive Paper)">纸</button>
        <button type="button" data-sh-theme="dark" title="深色松烟墨">墨</button>
        <button type="button" data-sh-theme="auto" title="跟随系统">自动</button>
      </div>
      <div class="al-sys-card">
        <div class="al-sys-row">
          <span style="display:inline-flex;align-items:center;gap:6px"><span class="al-sys-dot"></span><b id="sh-sys-state">代理在线</b></span>
          <span id="sh-sys-pid" style="font-family:var(--font-mono);font-size:10px">PID --</span>
        </div>
        <div class="al-sys-row" style="font-size:10px;color:var(--shell-ink-3)">
          <span id="sh-sys-proxy">upstream: --</span>
          <span id="sh-sys-reqs">0 req</span>
        </div>
        <div class="al-sys-acts">
          <button type="button" class="al-sys-btn" id="sh-copy-codex" title="复制 Astra 6.2 / Codex 接入配置">复制 Codex</button>
          <button type="button" class="al-sys-btn" id="sh-btn-reload" title="热重载规则与代理配置">热重载</button>
        </div>
      </div>
    </div>
  </aside>

  <main class="al-main">
    <header class="al-header">
      <div class="al-h-left">
        <h1 class="al-h-title" id="sh-h-title" style="margin:0">Token 遥测</h1>
        <span class="al-h-sub" id="sh-h-sub">净燃料燃烧率、上游双轨配额倒计时与可审计请求流水</span>
      </div>
      <div class="al-h-kpis">
        <span class="al-h-kpi">今日净 <b id="sh-kpi-net">--</b></span>
        <span class="al-h-kpi save">缓存省 <b id="sh-kpi-save">$0.00</b></span>
        <span class="al-h-kpi">速率 <b id="sh-kpi-tps">--</b></span>
      </div>
    </header>
    <section class="al-stage" id="al-stage"></section>
  </main>
</div>

<script>
window.__THZH_STANDALONE__ = true;
${safeRenderer};
(() => {
  const META = {
    tasks: ['Agent 雷达', '统一聚焦 Antigravity + Codex (Astra 6.2) 24h 活跃会话、Git 脏文件与审批直通'],
    ops: ['Agent 服务栈', 'AI Agent 核心栈与项目预览双分区识别，自动静默 IDE 随机通信端口'],
    tokens: ['Token 遥测', '净燃料燃烧率、KV-Cache 省费核算、双轨配额倒计时与审计流水'],
    settings: ['引擎矩阵与控制', 'Magpie 多 Agent 一屏矩阵、五层破甲跨云互救与 Tailscale 手机配对'],
  };
  const THEME_KEY = 'thzh_alice_theme_mode';
  const applyShellTheme = (mode) => {
    const resolved = mode === 'auto'
      ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
      : mode;
    document.documentElement.classList.add('is-theme-switching');
    document.documentElement.setAttribute('data-theme', resolved);
    const panel = document.getElementById('thzh-alice-panel');
    if (panel) panel.classList.toggle('thzh-light', resolved === 'light');
    document.querySelectorAll('[data-sh-theme]').forEach((b) => b.classList.toggle('active', b.dataset.shTheme === mode));
    try { localStorage.setItem(THEME_KEY, mode); } catch {}
    requestAnimationFrame(() => document.documentElement.classList.remove('is-theme-switching'));
  };

  const mount = () => {
    const stage = document.getElementById('al-stage');
    const panel = document.getElementById('thzh-alice-panel');
    if (stage && panel && panel.parentElement !== stage) stage.appendChild(panel);
    if (panel) panel.classList.add('open');

    let savedMode = 'dark';
    try { savedMode = localStorage.getItem(THEME_KEY) || 'dark'; } catch {}
    applyShellTheme(savedMode);

    const activateTab = (tab) => {
      const target = META[tab] ? tab : 'tokens';
      document.querySelector('#thzh-alice-panel .al-tab[data-tab="' + target + '"]')?.click();
      document.querySelectorAll('[data-sh-tab]').forEach((b) => b.classList.toggle('active', b.dataset.shTab === target));
      document.getElementById('sh-h-title').textContent = META[target][0];
      document.getElementById('sh-h-sub').textContent = META[target][1];
    };

    document.querySelectorAll('[data-sh-tab]').forEach((btn) => {
      btn.onclick = () => activateTab(btn.dataset.shTab);
    });
    document.querySelectorAll('[data-sh-theme]').forEach((btn) => {
      btn.onclick = () => applyShellTheme(btn.dataset.shTheme);
    });
    document.getElementById('sh-cmd-btn').onclick = () => {
      activateTab('tasks');
      const q = document.getElementById('thzh-alice-q');
      if (q) { q.value = '/'; q.focus(); q.dispatchEvent(new Event('input')); }
    };
    document.getElementById('sh-copy-codex').onclick = () => {
      const snippet = '[model_providers.astra-local]\\nname = "THZH-Alice Unified"\\nbase_url = "http://127.0.0.1:${port}/backend-api/codex"\\nwire_api = "responses"';
      try { navigator.clipboard?.writeText(snippet); } catch {}
      const btn = document.getElementById('sh-copy-codex');
      btn.textContent = '已复制 ✓';
      setTimeout(() => { btn.textContent = '复制 Codex'; }, 1600);
    };
    document.getElementById('sh-btn-reload').onclick = () => {
      document.getElementById('thzh-cfg-reload')?.click();
    };

    const h = (location.hash || '').replace('#', '');
    activateTab(META[h] ? h : 'tokens');

    const fmtK = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(n || 0);
    const syncChrome = async () => {
      try {
        const d = await fetch('/__alice/alive').then((r) => r.json());
        if (!d?.ok) return;
        document.getElementById('sh-sys-state').textContent = d.active > 0 ? '流式生成中' : '代理在线';
        document.getElementById('sh-sys-pid').textContent = 'PID ' + (d.pid || '--');
        document.getElementById('sh-sys-proxy').textContent = d.proxyHost || 'direct';
        document.getElementById('sh-sys-reqs').textContent = (d.total || 0) + ' req';
        const td = d.today || {};
        const net = Math.max(0, (td.input || 0) - (td.cached || 0)) + (td.output || 0) + (td.thoughts || 0);
        const hit = td.input > 0 ? Math.round((td.cached / td.input) * 100) : 0;
        document.getElementById('sh-kpi-net').textContent = fmtK(net);
        document.getElementById('sh-kpi-save').textContent = '$' + Number(d.savedUsd || 0).toFixed(2);
        document.getElementById('sh-kpi-tps').textContent = d.last ? (Number(d.last.streamTps || d.last.tps || 0) + ' t/s') : '--';
        document.getElementById('sh-badge-hit').textContent = hit + '%';
        const sm = d.taskMeta?.summary || {};
        const tb = document.getElementById('sh-badge-tasks');
        tb.textContent = sm.asking > 0 ? (sm.asking + ' 待回复') : String(sm.total || 0);
        tb.classList.toggle('warn', (sm.asking || 0) > 0);
      } catch {}
    };
    syncChrome();
    setInterval(syncChrome, 2500);
  };
  setTimeout(mount, 40);
})();
</script>
</body>
</html>`
}
