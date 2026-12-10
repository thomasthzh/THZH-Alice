/**
 * THZH：上吧爱丽丝！v14 — 独立桌面级 Web 控制台外壳
 *
 * 相比 v13 的根本性架构飞跃：
 *  1. 不再把 150KB 渲染脚本硬内联进 HTML：通过带内容哈希的外部资产
 *     /__alice/assets/alice-ui.<hash>.css & .js 强缓存加载，HTML 壳体 < 1.5KB！
 *  2. 彻底消灭 32 条 !important 样式覆盖、双状态源脱节、与点击侧边栏导致 mousedown 关死面板的幽灵 Bug。
 *  3. 侧边栏、52px 顶栏、四视图画布与 Command Palette 全部运行在单一 mountAliceApp(layout: 'console') 中。
 */
export function buildStandaloneConsoleHtml({ version = '15.1.0', port = 50100, ipcToken = '', cssHash = '', jsHash = '' }) {
  const cssUrl = cssHash ? `/__alice/assets/alice-ui.${cssHash}.css` : '/__alice/assets/alice-ui.css'
  const jsUrl = jsHash ? `/__alice/assets/alice-ui.${jsHash}.js` : '/__alice/assets/alice-ui.js'
  const safeTok = JSON.stringify(String(ipcToken || ''))
  const safeVer = JSON.stringify(String(version || '15.1.0'))
  const p = Number(port || 50100)

  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<link rel="icon" type="image/svg+xml" href="/__alice/assets/icon.svg" />
<title>THZH：上吧爱丽丝！v${version} · 独立控制台</title>
<link rel="stylesheet" href="${cssUrl}" />
<style>html,body{margin:0;padding:0;height:100%;overflow:hidden;background:var(--bg-canvas,#0c0d11);}</style>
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
