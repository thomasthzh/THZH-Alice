/**
 * THZH：上吧爱丽丝！v23.0 — 独立桌面级 Web 控制台外壳（HTML 壳体 < 2KB）
 *
 *  1. <head> 同步防闪屏脚本：首帧绘制前读取并应用已解析主题（Archive Paper / Obsidian Dark）。
 *  2. 带内容哈希的外部预压缩资产 /__alice/assets/alice-ui.<hash>.{css,js} 强缓存加载。
 *  3. 对齐 tokens.css 字体回退栈，保留零黑屏启动兜底与脚本加载错误拦截。
 */
function escAttr(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function buildStandaloneConsoleHtml({ version = '22.1.0', port = 50100, ipcToken = '', cssHash = '', jsHash = '' }) {
  const cssUrl = cssHash ? `/__alice/assets/alice-ui.${cssHash}.css` : '/__alice/assets/alice-ui.css'
  const jsUrl = jsHash ? `/__alice/assets/alice-ui.${jsHash}.js` : '/__alice/assets/alice-ui.js'
  const safeTok = JSON.stringify(String(ipcToken || ''))
  const safeVer = JSON.stringify(String(version || '22.1.0'))
  const safeVerHtml = escAttr(version || '22.1.0')
  const p = Number(port || 50100)

  return `<!doctype html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><link rel="icon" type="image/svg+xml" href="/__alice/assets/icon.svg"/><title>THZH · 爱丽丝 v${safeVerHtml} · 独立控制台</title><script>(function(){try{var q=new URLSearchParams(location.search).get('theme'),m=q||localStorage.getItem('thzh_alice_theme')||localStorage.getItem('thzh_alice_theme_mode')||'dark',l=m==='light'||(m==='auto'&&matchMedia&&matchMedia('(prefers-color-scheme: light)').matches);document.documentElement.dataset.theme=l?'light':'dark';document.documentElement.style.backgroundColor=l?'#fff':'#131314'}catch(_){}})()</script><link rel="stylesheet" href="${cssUrl}"/><style>html,body{margin:0;height:100%;overflow:hidden;background:var(--bg-canvas,#131314);color:var(--ink-1,#e3e3e3);font-family:"Inter","Segoe UI Variable Text","Microsoft YaHei UI","PingFang SC","Noto Sans SC",system-ui,sans-serif}html[data-theme="light"],html[data-theme="light"] body{background:#fff;color:#1f1f1f}.al-boot-err{position:fixed;inset:0;display:grid;place-items:center;padding:24px;z-index:99999}.al-boot-card{max-width:440px;padding:24px;border-radius:16px;background:var(--bg-surface,#1e1f20);border:1px solid var(--border-hi,rgba(255,255,255,.14));text-align:center}.al-boot-card pre{text-align:left;font-size:11px;opacity:.85;white-space:pre-wrap;word-break:break-word;background:rgba(0,0,0,.22);padding:10px;border-radius:12px;max-height:140px;overflow:auto}.al-boot-card button{margin-top:12px;padding:8px 18px;border-radius:999px;border:0;background:var(--accent,#a8c7fa);color:#062e6f;font-weight:600;cursor:pointer}</style></head><body><div id="alice-console-mount"></div><script>window.__THZH_STANDALONE__=1;window.__ALICE_BOOT_FAIL__=function(m){if(document.querySelector('.al-shell')||document.getElementById('al-boot-err'))return;var d=document.createElement('div'),c=document.createElement('div'),h=document.createElement('h3'),p=document.createElement('p'),r=document.createElement('pre'),b=document.createElement('button');d.id='al-boot-err';d.className='al-boot-err';c.className='al-boot-card';h.style.margin='0 0 8px';h.textContent='界面加载异常';p.style.cssText='margin:0 0 10px;font-size:12px;opacity:.8';p.textContent='前后端资源短暂不一致或脚本加载失败，请重试。';r.textContent=String(m||'runtime-unavailable');b.type='button';b.textContent='强制重载';b.onclick=function(){location.replace(location.pathname+'?r='+Date.now()+location.hash)};c.append(h,p,r,b);d.appendChild(c);document.body.appendChild(d)};addEventListener('error',function(e){if(!window.__THZH_ALICE__)__ALICE_BOOT_FAIL__(e&&(e.message||(e.error&&e.error.message)))})</script><script src="${jsUrl}" onerror="window.__ALICE_BOOT_FAIL__('UI 脚本加载失败: ${jsUrl}')"></script><script>(function(){try{if(!window.__THZH_ALICE_RUNTIME__)return __ALICE_BOOT_FAIL__('runtime-unavailable');window.__THZH_ALICE__=__THZH_ALICE_RUNTIME__.mountAliceApp({mountTarget:document.getElementById('alice-console-mount'),layout:'console',apiBase:'',token:${safeTok},version:${safeVer},port:${p}})}catch(e){__ALICE_BOOT_FAIL__(e&&(e.stack||e.message)||String(e))}})()</script></body></html>`
}
