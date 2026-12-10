/**
 * THZH：上吧爱丽丝！v14 — 零外部依赖前端模块内联打包器
 *
 * 读取 src/ui/ 下真实 .css 与 .mjs 模块，剥离本地相对 import/export 并封装为干净 IIFE，
 * 计算 SHA-256 短内容哈希，供：
 *  1. 独立控制台缓存静态资源：/__alice/assets/alice-ui.<hash>.{css,js}
 *  2. IDE 叠加层 Shadow DOM + Constructable Stylesheets 热挂载脚本：/__alice/client.js
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
function getUiDir() {
  if (process.env.ALICE_ROOT) {
    const candidate = join(resolve(process.env.ALICE_ROOT), 'src', 'ui')
    if (existsSync(join(candidate, 'app.mjs'))) return candidate
  }
  return MODULE_DIR
}

const CSS_FILES = [
  'tokens.css',
  'components.css',
]

const JS_FILES = [
  'dom-patch.mjs',
  'agent-icons.mjs',
  'store.mjs',
  'transport.mjs',
  'views/radar.mjs',
  'views/ops.mjs',
  'views/network.mjs',
  'views/telemetry.mjs',
  'views/matrix.mjs',
  'views/palette.mjs',
  'app.mjs',
]

function stripModuleSyntax(code) {
  return String(code)
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?\s*$/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '')
}

let cachedBundle = null

export function getUiBundleAssets() {
  const uiDir = getUiDir()
  const allFiles = [...CSS_FILES, ...JS_FILES].map((f) => join(uiDir, f))
  let mtimeSig = ''
  for (const fp of allFiles) {
    try { mtimeSig += statSync(fp).mtimeMs + '|' } catch {}
  }
  if (cachedBundle && cachedBundle.mtimeSig === mtimeSig) {
    return cachedBundle
  }

  const css = CSS_FILES.map((f) => readFileSync(join(uiDir, f), 'utf8')).join('\n\n')
  const jsBody = JS_FILES.map((f) => `/* --- src/ui/${f} --- */\n${stripModuleSyntax(readFileSync(join(uiDir, f), 'utf8'))}`).join('\n\n')

  const js = `/* THZH-Alice v14 Modular UI Runtime (zero-dep) */
(function(global){
  'use strict';
${jsBody}
  global.__THZH_ALICE_RUNTIME__ = { mountAliceApp };
})(typeof window !== 'undefined' ? window : globalThis);
`

  const cssHash = createHash('sha256').update(css).digest('hex').slice(0, 10)
  const jsHash = createHash('sha256').update(js).digest('hex').slice(0, 10)
  cachedBundle = { mtimeSig, css, cssHash, js, jsHash }
  return cachedBundle
}

/**
 * 构建 IDE 叠加层挂载脚本（Shadow DOM + Constructable Stylesheets + 幂等 dispose()）
 */
export function buildIdeOverlayScript(port = 50100, ipcToken = '', version = '15.1.0') {
  const bundle = getUiBundleAssets()
  const safeCss = JSON.stringify(bundle.css)
  const safeTok = JSON.stringify(String(ipcToken || ''))
  const safeVer = JSON.stringify(String(version || '15.1.0'))
  const p = Number(port || 50100)

  return `/* thzh-alice-pet v14 */
;(function(){
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.__THZH_STANDALONE__) return;
  try { window.__THZH_ALICE__ && window.__THZH_ALICE__.dispose && window.__THZH_ALICE__.dispose(); } catch {}

  ${bundle.js}

  var CSS_TEXT = ${safeCss};
  var host = document.getElementById('thzh-alice-shadow-host');
  if (host) { try { host.remove(); } catch {} }
  host = document.createElement('div');
  host.id = 'thzh-alice-shadow-host';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147482999;';
  (document.body || document.documentElement).appendChild(host);

  var shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  if (shadow !== host && typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
    try {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS_TEXT);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      var st = document.createElement('style');
      st.textContent = CSS_TEXT;
      shadow.appendChild(st);
    }
  } else {
    var st2 = document.createElement('style');
    st2.textContent = CSS_TEXT;
    shadow.appendChild(st2);
  }

  var mountBox = document.createElement('div');
  mountBox.style.cssText = 'pointer-events:auto;';
  shadow.appendChild(mountBox);

  var app = window.__THZH_ALICE_RUNTIME__.mountAliceApp({
    mountTarget: mountBox,
    layout: 'compact',
    apiBase: 'http://127.0.0.1:${p}',
    token: ${safeTok},
    version: ${safeVer},
    port: ${p},
  });

  window.__thzhAlicePetV14 = true;
  window.__THZH_ALICE__ = {
    version: ${safeVer},
    app: app,
    dispose: function() {
      try { app.dispose(); } catch {}
      try { host.remove(); } catch {}
      delete window.__thzhAlicePetV14;
      delete window.__THZH_ALICE__;
    },
  };
})();
`
}
