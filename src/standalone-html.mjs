/**
 * THZH：上吧爱丽丝！v15.2 — 独立桌面级 Web 控制台外壳
 *
 * 相比前代升级：
 *  1. <head> 同步防闪屏脚本：在首帧绘制前即读取并应用已解析主题（Archive Paper / Obsidian Dark），
 *     彻底消灭浅色模式下刷新或启动页跳转时的一帧黑闪。
 *  2. 通过带内容哈希的外部预压缩资产 /__alice/assets/alice-ui.<hash>.{css,js} 强缓存加载，HTML 壳体 < 2KB。
 *  3. 侧边栏、52px 顶栏、五视图画布与 Command Palette 全部运行在单一 mountAliceApp(layout: 'console') 中。
 */
export function buildStandaloneConsoleHtml({ version = '15.2.0', port = 50100, ipcToken = '', cssHash = '', jsHash = '' }) {
  const cssUrl = cssHash ? `/__alice/assets/alice-ui.${cssHash}.css` : '/__alice/assets/alice-ui.css'
  const jsUrl = jsHash ? `/__alice/assets/alice-ui.${jsHash}.js` : '/__alice/assets/alice-ui.js'
  const safeTok = JSON.stringify(String(ipcToken || ''))
  const safeVer = JSON.stringify(String(version || '15.2.0'))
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
<style>html,body{margin:0;padding:0;height:100%;overflow:hidden;background:var(--bg-canvas,#0c0d11);}html[data-theme="light"],html[data-theme="light"] body{background:#f4f2ec;}</style>
</head>
<body>
<div id="alice-console-mount"></div>
<script>window.__THZH_STANDALONE__ = true;</script>
<script src="${jsUrl}"></script>
<script>
(function(){
  if (!window.__THZH_ALICE_RUNTIME__) return;
  window.__THZH_ALICE__ = window.__THZH_ALICE_RUNTIME__.mountAliceApp({
    mountTarget: document.getElementById('alice-console-mount'),
    layout: 'console',
    apiBase: '',
    token: ${safeTok},
    version: ${safeVer},
    port: ${p},
  });
})();
</script>
</body>
</html>`
}
