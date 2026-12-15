/**
 * THZH：上吧爱丽丝！v15.2 — 独立桌面级 Web 控制台外壳
 *
 * 相比前代升级：
 *  1. <head> 同步防闪屏脚本：在首帧绘制前即读取并应用已解析主题（Archive Paper / Obsidian Dark），
 *     彻底消灭浅色模式下刷新或启动页跳转时的一帧黑闪。
 *  2. 通过带内容哈希的外部预压缩资产 /__alice/assets/alice-ui.<hash>.{css,js} 强缓存加载，HTML 壳体 < 2KB。
 *  3. 侧边栏、52px 顶栏、五视图画布与 Command Palette 全部运行在单一 mountAliceApp(layout: 'console') 中。
 */
export function buildStandaloneConsoleHtml({ version = '21.0.1', port = 50100, ipcToken = '', cssHash = '', jsHash = '' }) {
  const cssUrl = cssHash ? `/__alice/assets/alice-ui.${cssHash}.css` : '/__alice/assets/alice-ui.css'
  const jsUrl = jsHash ? `/__alice/assets/alice-ui.${jsHash}.js` : '/__alice/assets/alice-ui.js'
  const safeTok = JSON.stringify(String(ipcToken || ''))
  const safeVer = JSON.stringify(String(version || '21.0.1'))
  const p = Number(port || 50100)

  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<link rel="icon" type="image/svg+xml" href="/__alice/assets/icon.svg" />
<title>THZH：上吧爱丽丝！v${version} · 独立控制台</title>
<script>(function(){try{var q=new URLSearchParams(location.search).get('theme');var m=q||localStorage.getItem('thzh_alice_theme')||localStorage.getItem('thzh_alice_theme_mode')||'dark';var l=m==='light'||(m==='auto'&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches);document.documentElement.setAttribute('data-theme',l?'light':'dark');document.documentElement.style.backgroundColor=l?'#f4f2ec':'#0c0d11';}catch(_){}})();</script>
<link rel="stylesheet" href="${cssUrl}" />
<style>html,body{margin:0;padding:0;height:100%;overflow:hidden;background:var(--bg-canvas,#0c0d11);color:var(--ink-1,#f2f4f8);font-family:"Segoe UI","PingFang SC",system-ui,sans-serif;}html[data-theme="light"],html[data-theme="light"] body{background:#f4f2ec;color:#1c1a16;}.al-boot-err{position:fixed;inset:0;display:grid;place-items:center;padding:24px;z-index:99999;}.al-boot-card{max-width:460px;padding:24px;border-radius:14px;background:var(--bg-surface,#161922);border:1px solid var(--border-hi,rgba(255,255,255,.14));text-align:center;}.al-boot-card pre{text-align:left;font-size:11px;opacity:.85;white-space:pre-wrap;word-break:break-word;background:rgba(0,0,0,.22);padding:10px;border-radius:8px;max-height:140px;overflow:auto;}.al-boot-card button{margin-top:12px;padding:7px 14px;border-radius:8px;border:1px solid var(--border-hi,#444);background:var(--accent,#5eead4);color:#0b0d12;font-weight:600;cursor:pointer;}</style>
</head>
<body>
<div id="alice-console-mount"></div>
<script>window.__THZH_STANDALONE__ = true;
window.__ALICE_BOOT_FAIL__ = function(msg){
  if (document.querySelector('.al-shell') || document.getElementById('al-boot-err')) return;
  var d = document.createElement('div'); d.id = 'al-boot-err'; d.className = 'al-boot-err';
  var c = document.createElement('div'); c.className = 'al-boot-card';
  var h = document.createElement('h3'); h.style.margin = '0 0 8px'; h.textContent = '爱丽丝界面加载异常（已拦截黑屏）';
  var p = document.createElement('p'); p.style.cssText = 'margin:0 0 10px;font-size:12px;opacity:.8'; p.textContent = '检测到前后端资源版本短暂不一致或脚本加载失败，请点击重试或重启本地内核。';
  var pre = document.createElement('pre'); pre.textContent = String(msg || 'runtime-unavailable');
  var b = document.createElement('button'); b.type = 'button'; b.textContent = '强制重载控制台';
  b.onclick = function(){ location.replace(location.pathname + '?r=' + Date.now() + location.hash); };
  c.append(h, p, pre, b); d.appendChild(c); document.body.appendChild(d);
};
window.addEventListener('error', function(e){ if (!window.__THZH_ALICE__) window.__ALICE_BOOT_FAIL__(e && (e.message || (e.error && e.error.message))); });
</script>
<script src="${jsUrl}" onerror="window.__ALICE_BOOT_FAIL__('UI 脚本加载失败: ${jsUrl}')"></script>
<script>
(function(){
  try {
    if (!window.__THZH_ALICE_RUNTIME__) { window.__ALICE_BOOT_FAIL__('__THZH_ALICE_RUNTIME__ 未就绪'); return; }
    window.__THZH_ALICE__ = window.__THZH_ALICE_RUNTIME__.mountAliceApp({
      mountTarget: document.getElementById('alice-console-mount'),
      layout: 'console',
      apiBase: '',
      token: ${safeTok},
      version: ${safeVer},
      port: ${p},
    });
  } catch (err) {
    window.__ALICE_BOOT_FAIL__(err && (err.stack || err.message) || String(err));
  }
})();
</script>
</body>
</html>`
}
