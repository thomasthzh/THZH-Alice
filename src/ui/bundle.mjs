/**
 * THZH：上吧爱丽丝！v15.2 — 零外部依赖前端模块内联打包与预压缩引擎
 *
 * 升级亮点：
 *  1. 读取 src/ui/ 下真实 .css 与 .mjs 模块，剥离本地 import/export 并做安全空白/注释轻量压缩；
 *  2. 一次性在内存中预计算 Buffer、gzipSync(level: 9) 产物与分编码 ETag，代理层响应零 CPU 重压且原生支持 304；
 *  3. 计算 SHA-256 内容哈希供独立控制台强缓存与 IDE Shadow DOM 热挂载复用。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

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
  'motion.mjs',
  'agent-icons.mjs',
  'store.mjs',
  'transport.mjs',
  'views/radar.mjs',
  'views/ops.mjs',
  'views/network.mjs',
  'views/telemetry.mjs',
  'views/armory.mjs',
  'views/matrix.mjs',
  'views/palette.mjs',
  'app.mjs',
]

function stripModuleSyntax(code) {
  return String(code)
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?\s*$/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '')
}

function minifyCssSafe(css) {
  return String(css)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\r?\n\s*/g, '')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim()
}

let cachedBundle = null

export function getUiBundleAssets() {
  const uiDir = getUiDir()
  // 自动发现 src/ui/ 下新增的辅助模块（排除 bundle.mjs 与已在 JS_FILES 中排序的模块），杜绝跨版本热更缺模块黑屏！
  const jsList = [...JS_FILES]
  try {
    const extras = readdirSync(uiDir)
      .filter((f) => f.endsWith('.mjs') && f !== 'bundle.mjs' && !jsList.includes(f))
      .sort()
    if (extras.length) {
      const appIdx = jsList.indexOf('app.mjs')
      jsList.splice(appIdx >= 0 ? appIdx : jsList.length, 0, ...extras)
    }
  } catch {}
  const allFiles = [...CSS_FILES, ...jsList].map((f) => join(uiDir, f))
  let mtimeSig = ''
  for (const fp of allFiles) {
    try { mtimeSig += statSync(fp).mtimeMs + '|' } catch {}
  }
  if (cachedBundle && cachedBundle.mtimeSig === mtimeSig) {
    return cachedBundle
  }

  const rawCss = CSS_FILES.map((f) => readFileSync(join(uiDir, f), 'utf8')).join('\n\n')
  const css = minifyCssSafe(rawCss)
  const jsBody = jsList.map((f) => `/* src/ui/${f} */\n${stripModuleSyntax(readFileSync(join(uiDir, f), 'utf8'))}`).join('\n')

  const js = `/* THZH-Alice v15.2 Modular UI Runtime (zero-dep) */
(function(global){
  'use strict';
${jsBody}
  global.__THZH_ALICE_RUNTIME__ = { mountAliceApp };
})(typeof window !== 'undefined' ? window : globalThis);
`

  const cssBuf = Buffer.from(css, 'utf8')
  const jsBuf = Buffer.from(js, 'utf8')
  const cssGzip = gzipSync(cssBuf, { level: 9 })
  const jsGzip = gzipSync(jsBuf, { level: 9 })
  const cssHash = createHash('sha256').update(cssBuf).digest('hex').slice(0, 10)
  const jsHash = createHash('sha256').update(jsBuf).digest('hex').slice(0, 10)
  cachedBundle = {
    mtimeSig,
    css,
    cssHash,
    cssBuf,
    cssGzip,
    cssEtag: `W/"css-${cssHash}"`,
    cssGzipEtag: `W/"css-${cssHash}-gz"`,
    js,
    jsHash,
    jsBuf,
    jsGzip,
    jsEtag: `W/"js-${jsHash}"`,
    jsGzipEtag: `W/"js-${jsHash}-gz"`,
  }
  return cachedBundle
}

/**
 * 构建 IDE 叠加层挂载脚本（Shadow DOM + Constructable Stylesheets + 幂等 dispose()）
 */
export function buildIdeOverlayScript(port = 50100, ipcToken = '', version = '15.2.0') {
  const bundle = getUiBundleAssets()
  const safeCss = JSON.stringify(bundle.css)
  const safeTok = JSON.stringify(String(ipcToken || ''))
  const safeVer = JSON.stringify(String(version || '15.2.0'))
  const p = Number(port || 50100)

  return `/* thzh-alice-pet v15.2 */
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
