/**
 * THZH：上吧爱丽丝！v14 — IDE 渲染器薄适配层（由 src/ui/ 模块化零依赖引擎驱动）
 * 保留既有导出契约：ALICE_MARK / buildPetRendererScript / buildMicroBootstrapScript
 */
import { buildIdeOverlayScript, getUiBundleAssets } from './ui/bundle.mjs'

export const ALICE_MARK = '/* thzh-alice-pet v14 */'
export { getUiBundleAssets }

/**
 * 构建完整 IDE 注入渲染脚本（Shadow DOM + Constructable Stylesheets + Keyed DOM Diff）
 */
export function buildPetRendererScript(port = 50100, ipcToken = '', version = '14.0.0') {
  return buildIdeOverlayScript(port, ipcToken, version)
}

/**
 * 构建 <1.5KB 极简 Micro-Bootstrap（写入 IDE workbench 入口，运行时向本地代理热拉取最新 UI）
 */
export function buildMicroBootstrapScript(port = 50100) {
  const p = Number(port || 50100)
  return `${ALICE_MARK}
;(function(){
  if (window.__THZH_ALICE_BOOT__) return;
  window.__THZH_ALICE_BOOT__ = 1;
  var tries = 0;
  function load(){
    var s = document.createElement('script');
    s.src = 'http://127.0.0.1:${p}/__alice/client.js?v=' + Date.now();
    s.async = true;
    s.onerror = function(){
      try { s.remove(); } catch {}
      if (++tries < 8) setTimeout(load, Math.min(8000, tries * 1200));
    };
    (document.head || document.documentElement).appendChild(s);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load, { once: true });
  else load();
})();
`
}
