/**
 * THZH：上吧爱丽丝！v23.0 — 零外部依赖前端模块打包、Pet 薄壳拆分与预压缩引擎
 *
 * 核心升级：
 *  1. 词法安全 `minifyCssSafe`：字符串 / url() / calc() 外压缩注释与冗余空白，严格保留选择器后代组合符空格
 *     （如 `[data-alice-root] :focus-visible{`）；
 *  2. 词法安全 `stripModuleSyntax`：跳过字符串 / 模板字符串 / 注释，安全剥离多行/副作用 import、
 *     export default、export { ... } 与命名导出前缀，不破坏模板内字面量；
 *  3. 独立薄 `getPetBundleAssets()`：仅打包 tokens.css + 精简 Pet 样式 + dom-patch/motion/agent-icons
 *     + 轻量 Pet Shell（悬浮球 + 5 项快捷操作 + Console 深链），彻底与 6 视图 Console 解耦（< 25 KB gz）；
 *  4. 一次性在内存预计算 Buffer、gzipSync(level: 9)、SHA-256 哈希与分编码 ETag（mtimeMs + size 失效检测）。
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
    if (existsSync(join(candidate, 'app.mjs')) || existsSync(join(candidate, 'console.min.js'))) return candidate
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
  'action-registry.mjs',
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

const PET_JS_FILES = [
  'dom-patch.mjs',
  'motion.mjs',
  'agent-icons.mjs',
]

/**
 * 词法安全 JS import/export 剥离器（仅处理顶层语句，跳过字符串、模板字符串与注释）
 */
export function stripModuleSyntax(code) {
  const src = String(code ?? '')
  const n = src.length
  let out = ''
  let i = 0
  let braceDepth = 0
  let atStmtStart = true
  // 记录模板字符串 ${...} 的花括号嵌套深度栈
  const tplStack = []

  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch)
  const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch)

  const matchKeyword = (pos, kw) => {
    if (src.slice(pos, pos + kw.length) !== kw) return false
    const next = src[pos + kw.length]
    return !next || !isIdentPart(next)
  }

  const skipSpacesAndComments = (pos) => {
    let p = pos
    while (p < n) {
      const c = src[p]
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { p++; continue }
      if (c === '/' && src[p + 1] === '/') {
        p += 2
        while (p < n && src[p] !== '\n') p++
        continue
      }
      if (c === '/' && src[p + 1] === '*') {
        p += 2
        while (p < n && !(src[p] === '*' && src[p + 1] === '/')) p++
        p = Math.min(n, p + 2)
        continue
      }
      break
    }
    return p
  }

  const skipQuoted = (pos, quote) => {
    let p = pos + 1
    while (p < n) {
      if (src[p] === '\\') { p += 2; continue }
      if (src[p] === quote) return p + 1
      p++
    }
    return n
  }

  const skipImportStmt = (pos) => {
    let p = pos + 6 // after 'import'
    // 动态 import(...) 或 import.meta 不得剥离
    const afterKw = skipSpacesAndComments(p)
    if (src[afterKw] === '(' || src[afterKw] === '.') return -1
    let depth = 0
    while (p < n) {
      const c = src[p]
      if (c === '"' || c === "'") { p = skipQuoted(p, c); continue }
      if (c === '`') { p++; while (p < n) { if (src[p] === '\\') p += 2; else if (src[p] === '`') { p++; break } else p++ } continue }
      if (c === '/' && src[p + 1] === '/') { p += 2; while (p < n && src[p] !== '\n') p++; continue }
      if (c === '/' && src[p + 1] === '*') { p += 2; while (p < n && !(src[p] === '*' && src[p + 1] === '/')) p++; p = Math.min(n, p + 2); continue }
      if (c === '{' || c === '(' || c === '[') { depth++; p++; continue }
      if (c === '}' || c === ')' || c === ']') { depth = Math.max(0, depth - 1); p++; continue }
      if (depth === 0 && c === ';') return p + 1
      if (depth === 0 && c === '\n') {
        const ahead = skipSpacesAndComments(p + 1)
        if (matchKeyword(ahead, 'from')) { p = ahead; continue }
        const prev = src.slice(pos, p).trimEnd()
        if (/['"]$/.test(prev)) return p + 1
      }
      p++
    }
    return n
  }

  const skipExportBraces = (pos) => {
    let p = pos
    while (p < n && src[p] !== '}') {
      const c = src[p]
      if (c === '"' || c === "'") { p = skipQuoted(p, c); continue }
      if (c === '/' && src[p + 1] === '/') { p += 2; while (p < n && src[p] !== '\n') p++; continue }
      if (c === '/' && src[p + 1] === '*') { p += 2; while (p < n && !(src[p] === '*' && src[p + 1] === '/')) p++; p = Math.min(n, p + 2); continue }
      p++
    }
    if (src[p] === '}') p++
    const ahead = skipSpacesAndComments(p)
    if (matchKeyword(ahead, 'from')) {
      p = skipSpacesAndComments(ahead + 4)
      if (src[p] === '"' || src[p] === "'") p = skipQuoted(p, src[p])
    }
    const semi = skipSpacesAndComments(p)
    if (src[semi] === ';') p = semi + 1
    else if (src[semi] === '\n') p = semi + 1
    return p
  }

  const REGEX_PREV_KEYWORDS = new Set([
    'return', 'throw', 'case', 'in', 'of', 'instanceof', 'typeof', 'void',
    'delete', 'new', 'else', 'do', 'yield', 'await', 'export', 'default',
  ])
  const REGEX_PREV_CHARS = new Set(['(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '~', '^', '+', '-', '*', '%', '<', '>'])
  let allowRegex = true

  const skipRegexLiteral = (pos) => {
    let p = pos + 1
    let inClass = false
    while (p < n) {
      const ch = src[p]
      if (ch === '\\') { p += 2; continue }
      if (ch === '\n' || ch === '\r') return -1 // 未闭合正则回退
      if (ch === '[') { inClass = true; p++; continue }
      if (ch === ']') { inClass = false; p++; continue }
      if (ch === '/' && !inClass) {
        p++
        while (p < n && /[a-z]/i.test(src[p])) p++
        return p
      }
      p++
    }
    return -1
  }

  while (i < n) {
    const c = src[i]

    // 模板字符串内部（非 ${...} 表达式段）
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] === -1) {
      if (c === '\\') { out += src.slice(i, i + 2); i += 2; continue }
      if (c === '`') { out += c; i++; tplStack.pop(); allowRegex = false; continue }
      if (c === '$' && src[i + 1] === '{') {
        out += '${'; i += 2
        tplStack[tplStack.length - 1] = braceDepth
        braceDepth++
        atStmtStart = true
        allowRegex = true
        continue
      }
      out += c; i++; continue
    }

    // 普通字符串
    if (c === '"' || c === "'") {
      const end = skipQuoted(i, c)
      out += src.slice(i, end)
      i = end
      atStmtStart = false
      allowRegex = false
      continue
    }

    // 模板字符串开始
    if (c === '`') {
      out += c; i++
      tplStack.push(-1)
      atStmtStart = false
      allowRegex = false
      continue
    }

    // 行注释
    if (c === '/' && src[i + 1] === '/') {
      const start = i
      i += 2
      while (i < n && src[i] !== '\n') i++
      out += src.slice(start, i)
      continue
    }

    // 块注释
    if (c === '/' && src[i + 1] === '*') {
      const start = i
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      out += src.slice(start, i)
      continue
    }

    // 正则字面量（防止 /"/g 或 /'/g 误判为字符串起始吞噬后续 export！）
    if (c === '/' && allowRegex) {
      const end = skipRegexLiteral(i)
      if (end > i) {
        out += src.slice(i, end)
        i = end
        atStmtStart = false
        allowRegex = false
        continue
      }
    }

    // 顶层 import / export 语句处理
    if (braceDepth === 0 && tplStack.length === 0 && atStmtStart && isIdentStart(c)) {
      if (matchKeyword(i, 'import')) {
        const end = skipImportStmt(i)
        if (end >= 0) {
          i = end
          atStmtStart = true
          allowRegex = true
          continue
        }
      }
      if (matchKeyword(i, 'export')) {
        const p1 = skipSpacesAndComments(i + 6)
        if (src[p1] === '{') {
          i = skipExportBraces(p1)
          atStmtStart = true
          allowRegex = true
          continue
        }
        if (matchKeyword(p1, 'default')) {
          const p2 = skipSpacesAndComments(p1 + 7)
          if (matchKeyword(p2, 'async') || matchKeyword(p2, 'function') || matchKeyword(p2, 'class')) {
            i = p2
            atStmtStart = true
            allowRegex = true
            continue
          }
          // `export default expr;` → 跳过整行避免 IIFE 顶层 SyntaxError
          let p3 = p2
          let d = 0
          while (p3 < n) {
            const ch = src[p3]
            if (ch === '"' || ch === "'") { p3 = skipQuoted(p3, ch); continue }
            if (ch === '{' || ch === '(' || ch === '[') { d++; p3++; continue }
            if (ch === '}' || ch === ')' || ch === ']') { d = Math.max(0, d - 1); p3++; continue }
            if (d === 0 && (ch === ';' || ch === '\n')) { p3++; break }
            p3++
          }
          i = p3
          atStmtStart = true
          allowRegex = true
          continue
        }
        if (
          matchKeyword(p1, 'async') ||
          matchKeyword(p1, 'function') ||
          matchKeyword(p1, 'const') ||
          matchKeyword(p1, 'let') ||
          matchKeyword(p1, 'var') ||
          matchKeyword(p1, 'class')
        ) {
          i = p1
          atStmtStart = true
          allowRegex = true
          continue
        }
      }
    }

    if (c === '{') {
      braceDepth++
      out += c; i++
      atStmtStart = true
      allowRegex = true
      continue
    }
    if (c === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      out += c; i++
      if (tplStack.length > 0 && tplStack[tplStack.length - 1] === braceDepth) {
        tplStack[tplStack.length - 1] = -1
        allowRegex = false
      } else {
        atStmtStart = true
        allowRegex = true
      }
      continue
    }
    if (c === ';' || c === '\n') {
      out += c; i++
      atStmtStart = true
      allowRegex = true
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      out += c; i++
      continue
    }

    if (isIdentStart(c)) {
      let end = i + 1
      while (end < n && isIdentPart(src[end])) end++
      const word = src.slice(i, end)
      out += word
      i = end
      atStmtStart = false
      allowRegex = REGEX_PREV_KEYWORDS.has(word)
      continue
    }

    if (c >= '0' && c <= '9') {
      let end = i + 1
      while (end < n && /[0-9a-fA-FxXoObB_.]/.test(src[end])) end++
      out += src.slice(i, end)
      i = end
      atStmtStart = false
      allowRegex = false
      continue
    }

    out += c; i++
    atStmtStart = false
    allowRegex = REGEX_PREV_CHARS.has(c)
  }

  return out
}

/**
 * 词法安全 CSS 压缩器：
 *  - 跳过字符串字面量与 url(...) 内容，剔除注释；
 *  - 仅在声明块内部 ({...}) 移除 `:` 周围空白；
 *  - 选择器上下文严格保留后代组合符空格（例如 `[data-alice-root] :focus-visible{` 100% 存活！）；
 *  - calc()/min()/max()/clamp() 内保留运算空格。
 */
export function minifyCssSafe(css) {
  const src = String(css ?? '')
  const n = src.length
  let out = ''
  let i = 0
  let braceDepth = 0
  let pendingSpace = false
  let calcDepth = 0

  const isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f'

  while (i < n) {
    const c = src[i]

    // 注释
    if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      continue
    }

    // 字符串
    if (c === '"' || c === "'") {
      if (pendingSpace && out && !'{};,>~+'.includes(out[out.length - 1])) {
        if (braceDepth === 0 || out[out.length - 1] !== ':') out += ' '
      }
      pendingSpace = false
      const q = c
      out += q; i++
      while (i < n) {
        const ch = src[i]
        if (ch === '\\') { out += src.slice(i, i + 2); i += 2; continue }
        out += ch; i++
        if (ch === q) break
      }
      continue
    }

    // url(...) 原样保护
    if ((c === 'u' || c === 'U') && src.slice(i, i + 4).toLowerCase() === 'url(') {
      if (pendingSpace && out && !'{};,('.includes(out[out.length - 1]) && !(braceDepth > 0 && out[out.length - 1] === ':')) {
        out += ' '
      }
      pendingSpace = false
      out += src.slice(i, i + 4)
      i += 4
      let pd = 1
      while (i < n && pd > 0) {
        const ch = src[i]
        if (ch === '"' || ch === "'") {
          const q = ch; out += q; i++
          while (i < n) {
            if (src[i] === '\\') { out += src.slice(i, i + 2); i += 2; continue }
            out += src[i]; i++
            if (src[i - 1] === q) break
          }
          continue
        }
        if (ch === '(') pd++
        else if (ch === ')') pd--
        out += ch; i++
      }
      continue
    }

    // calc( / min( / max( / clamp(
    if (c === '(' && calcDepth === 0) {
      const tail = out.slice(-6).toLowerCase()
      if (/(?:^|[^a-z-])(?:calc|min|max|clamp)$/.test(tail)) calcDepth = 1
    } else if (calcDepth > 0) {
      if (c === '(') calcDepth++
      else if (c === ')') calcDepth--
    }

    if (isSpace(c)) {
      pendingSpace = true
      i++
      continue
    }

    if (c === '{') {
      pendingSpace = false
      out += '{'
      braceDepth++
      i++
      continue
    }
    if (c === '}') {
      pendingSpace = false
      if (out.endsWith(';')) out = out.slice(0, -1)
      out += '}'
      braceDepth = Math.max(0, braceDepth - 1)
      i++
      continue
    }
    if (c === ';' || c === ',') {
      pendingSpace = false
      out += c
      i++
      continue
    }
    if (c === ':') {
      if (braceDepth > 0) {
        // 声明块内移除 `:` 两侧空白
        pendingSpace = false
        out += ':'
      } else {
        // 选择器上下文：保留 `:` 前的后代组合符空格（如 `[data-alice-root] :focus-visible`）！
        if (pendingSpace && out && !'{};,('.includes(out[out.length - 1])) out += ' '
        pendingSpace = false
        out += ':'
      }
      i++
      continue
    }

    // 普通字符：若前有空白且不在可吞空白边界，保留一个空格
    if (pendingSpace && out) {
      const prev = out[out.length - 1]
      const canDrop = (prev === '{' || prev === '}' || prev === ';' || prev === ',' || (braceDepth > 0 && prev === ':')) && calcDepth === 0
      if (!canDrop) out += ' '
    }
    pendingSpace = false
    out += c
    i++
  }

  return out.trim()
}

/* ==================== 独立薄 Pet 样式与运行时（零 Console 6 视图依赖） ==================== */
const PET_CSS = `
[data-alice-root]{color-scheme:dark;font-family:var(--font-sans);color:var(--ink-1);font-size:var(--fs-sm);line-height:1.45;}
[data-alice-root].thzh-light,[data-alice-root][data-theme="light"]{color-scheme:light;}
[data-alice-root] *,[data-alice-root] *::before,[data-alice-root] *::after{box-sizing:border-box;}
[data-alice-root] :focus-visible{outline:2px solid var(--border-focus);outline-offset:2px;}
[data-alice-root].is-hidden *,[data-alice-root].is-hidden *::before,[data-alice-root].is-hidden *::after{animation-play-state:paused;}
.al-hud{position:fixed;right:18px;bottom:18px;z-index:2147483000;display:inline-flex;align-items:center;gap:8px;padding:6px 10px 6px 7px;border-radius:var(--r-pill);background:var(--bg-surface);border:1px solid var(--border-hi);box-shadow:var(--shadow-panel);color:var(--ink-1);cursor:pointer;user-select:none;container-type:inline-size;container-name:aliceHud;min-width:208px;transition:border-color 140ms var(--ease-out-expo),transform 140ms var(--ease-out-expo),background-color 140ms var(--ease-out-expo);}
.al-hud:hover{border-color:var(--accent);transform:translateY(-1px);}
.al-hud.is-charging{border-color:var(--sword-a);}
.al-hud-avatar{width:28px;height:28px;border-radius:50%;object-fit:cover;flex-shrink:0;border:1px solid var(--border-hi);background:var(--accent-soft);padding:2px;}
.al-hud-meta{display:flex;flex-direction:column;gap:1px;min-width:0;}
.al-hud-top{display:flex;align-items:center;gap:6px;font-size:var(--fs-sm);font-weight:600;}
.al-hud-dot{width:7px;height:7px;border-radius:50%;background:var(--ok);flex-shrink:0;}
.al-hud-dot.busy{background:var(--accent);}
.al-hud-dot.warn{background:var(--warn);}
.al-hud-dot.off{background:var(--danger);}
.al-hud-dot.charging{background:var(--sword-a);animation:alSwordPulse 0.85s ease-in-out 2;}
.al-hud-sub{display:flex;align-items:center;gap:6px;font-size:var(--fs-xs);color:var(--ink-3);font-family:var(--font-mono);white-space:nowrap;}
.al-hud-badge{margin-left:auto;padding:1px 6px;border-radius:var(--r-pill);background:var(--warn-soft);color:var(--warn);font-size:var(--fs-xs);font-weight:700;}
@container aliceHud (max-width:150px){.al-hud-extra{display:none;}}
@keyframes alSwordPulse{0%,100%{opacity:1;transform:scale(1);}50%{opacity:0.45;transform:scale(1.28);}}
.al-pet-panel{position:fixed;right:18px;bottom:68px;z-index:2147483001;width:300px;max-width:calc(100vw - 24px);padding:12px;border-radius:var(--r-lg);background:var(--bg-surface);border:1px solid var(--border-hi);box-shadow:var(--shadow-panel);display:flex;flex-direction:column;gap:10px;opacity:0;transform:translate3d(0,8px,0) scale(0.98);pointer-events:none;transition:opacity 160ms var(--ease-out-expo),transform 180ms var(--ease-out-expo);}
.al-pet-panel.is-open{opacity:1;transform:translate3d(0,0,0) scale(1);pointer-events:auto;}
.al-pet-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.al-pet-brand{display:flex;align-items:center;gap:8px;min-width:0;}
.al-pet-brand img{width:24px;height:24px;border-radius:50%;border:1px solid var(--border-hi);padding:1px;background:var(--accent-soft);}
.al-pet-brand strong{display:block;font-size:var(--fs-sm);font-weight:600;color:var(--ink-1);}
.al-pet-brand small{display:block;font-size:var(--fs-xs);color:var(--ink-3);font-family:var(--font-mono);}
.al-pet-hd-acts{display:flex;align-items:center;gap:4px;}
.al-pet-iconbtn{height:26px;padding:0 8px;border-radius:var(--r-sm);border:1px solid var(--border);background:transparent;color:var(--ink-2);font-size:var(--fs-xs);cursor:pointer;}
.al-pet-iconbtn:hover{background:var(--bg-hover);color:var(--ink-1);}
.al-pet-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}
.al-pet-kpi{padding:6px 8px;border-radius:var(--r-md);background:var(--bg-canvas);border:1px solid var(--border);display:flex;flex-direction:column;gap:2px;}
.al-pet-kpi span{font-size:10px;color:var(--ink-3);}
.al-pet-kpi b{font-size:var(--fs-xs);font-family:var(--font-mono);color:var(--ink-1);}
.al-pet-quota{display:flex;flex-direction:column;gap:5px;padding:8px;border-radius:var(--r-md);background:var(--bg-canvas);border:1px solid var(--border);}
.al-pet-qrow{display:flex;flex-direction:column;gap:3px;font-size:var(--fs-xs);}
.al-pet-qhead{display:flex;justify-content:space-between;gap:6px;color:var(--ink-2);}
.al-pet-qbar{height:4px;border-radius:var(--r-pill);background:var(--bg-hover);overflow:hidden;}
.al-pet-qfill{height:100%;border-radius:var(--r-pill);background:var(--accent);}
.al-pet-qfill.is-warn{background:var(--warn);}
.al-pet-qfill.is-danger{background:var(--danger);}
.al-pet-acts{display:flex;flex-direction:column;gap:4px;}
.al-pet-act{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:7px 10px;border-radius:var(--r-md);border:1px solid var(--border);background:var(--bg-canvas);color:var(--ink-1);font-size:var(--fs-sm);cursor:pointer;text-align:left;transition:border-color 120ms var(--ease-out-expo),background-color 120ms var(--ease-out-expo);}
.al-pet-act:hover{border-color:var(--accent);background:var(--bg-hover);}
.al-pet-act small{font-size:var(--fs-xs);color:var(--ink-3);font-family:var(--font-mono);}
.al-pet-act.is-primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);font-weight:600;}
.al-pet-act.is-primary small{color:var(--accent-ink);opacity:0.8;}
.al-pet-ft{display:flex;justify-content:space-between;align-items:center;font-size:10px;color:var(--ink-3);font-family:var(--font-mono);padding-top:2px;}
.al-sonner-stack{position:fixed;right:18px;bottom:68px;z-index:2147483100;display:flex;flex-direction:column;gap:6px;pointer-events:none;max-width:300px;}
.al-sonner{position:relative;overflow:hidden;padding:8px 12px;border-radius:var(--r-md);background:var(--bg-surface);border:1px solid var(--border-hi);box-shadow:var(--shadow-panel);color:var(--ink-1);font-size:var(--fs-xs);pointer-events:auto;}
.al-sonner-bar{position:absolute;left:0;right:0;bottom:0;height:2px;background:var(--accent);transform-origin:left center;animation:alToastShrink var(--toast-dur,3400ms) linear forwards;}
@keyframes alToastShrink{from{transform:scaleX(1);}to{transform:scaleX(0);}}
@media (prefers-reduced-motion:reduce){[data-alice-root] *,[data-alice-root] *::before,[data-alice-root] *::after{animation-duration:0.01ms;transition-duration:0.01ms;}}
`

export const PET_SHELL_JS = `
/* THZH-Alice v23.0 — 独立轻量 Pet 悬浮球运行时（Zero Console View Bloat） */
function resolvePetTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) return 'light'
  } catch {}
  return 'dark'
}

function mountAliceApp({ mountTarget, apiBase = '', token = '', version = '23.0.0', port = 50100 }) {
  var THEME_KEY = 'thzh_alice_theme_mode'
  var disposed = false
  var panelOpen = false
  var themeMode = 'dark'
  try { themeMode = localStorage.getItem(THEME_KEY) || 'dark' } catch {}
  var resolvedTheme = resolvePetTheme(themeMode)
  var alive = null
  var connected = false
  var sseHealthy = false
  var sseEpoch = ''
  var sseSeq = 0
  var sseGen = 0
  var es = null
  var reconnectTimer = null
  var fallbackTimer = null
  var reconnectDelay = 1000
  var chargeResetTimer = null
  var swordCharge = { phase: 'idle', kind: '' }
  var bc = null
  var baseUrl = apiBase || ('http://127.0.0.1:' + Number(port || 50100))

  var authHeaders = function(json) {
    var h = {}
    if (token) h['x-alice-token'] = token
    if (json) h['content-type'] = 'application/json'
    return h
  }

  var fetchJson = function(path, opts) {
    opts = opts || {}
    var hasBody = opts.body !== undefined
    return fetch(baseUrl + path, {
      method: opts.method || 'GET',
      headers: authHeaders(hasBody),
      body: hasBody ? JSON.stringify(opts.body) : undefined,
    }).then(function(r) {
      return r.json().catch(function() { return { ok: false, error: 'invalid-json' } }).then(function(d) {
        if (!r.ok && d.ok === undefined) d.ok = false
        return d
      })
    }).catch(function(e) {
      return { ok: false, error: String((e && e.message) || e) }
    })
  }

  var root = el('div', {
    'data-alice-root': '1',
    'data-layout': 'compact',
    'data-theme': resolvedTheme,
  })

  var applyTheme = function(mode, broadcast) {
    themeMode = (mode === 'light' || mode === 'dark' || mode === 'auto') ? mode : 'dark'
    resolvedTheme = resolvePetTheme(themeMode)
    try { localStorage.setItem(THEME_KEY, themeMode) } catch {}
    root.setAttribute('data-theme', resolvedTheme)
    root.classList.toggle('thzh-light', resolvedTheme === 'light')
    if (broadcast && bc) {
      try { bc.postMessage({ type: 'theme', mode: themeMode }) } catch {}
    }
  }
  applyTheme(themeMode, false)

  var hudDot = el('span', { class: 'al-hud-dot', 'data-hud-dot': '1' })
  var hudState = el('span', { 'data-hud-state': '1' }, '爱丽丝 v' + version)
  var hudCtx = el('span', { 'data-hud-ctx': '1' }, '窗 --')
  var hudHit = el('span', { class: 'al-hud-extra', 'data-hud-hit': '1' }, '· 缓 --')
  var hudBadge = el('span', { class: 'al-hud-badge', 'data-hud-ask': '1', style: { display: 'none' } }, '0')
  var hud = el('button', {
    type: 'button',
    class: 'al-hud',
    'aria-label': '打开或收起爱丽丝快捷舱 (Alt+J)',
    'aria-expanded': 'false',
    onClick: function() { setOpen(!panelOpen) },
  },
    el('img', { class: 'al-hud-avatar', src: baseUrl + '/__alice/assets/icon.svg', alt: '爱丽丝' }),
    el('span', { class: 'al-hud-meta' },
      el('span', { class: 'al-hud-top' }, hudDot, hudState),
      el('span', { class: 'al-hud-sub' }, hudCtx, hudHit)
    ),
    hudBadge
  )

  var sonner = typeof createSonnerToaster === 'function'
    ? createSonnerToaster()
    : { el: el('div', { class: 'al-sonner-stack' }), push: function() {}, dispose: function() {} }

  var toast = function(msg) {
    try { sonner.push(String(msg || ''), 3200) } catch {}
  }

  var openConsoleHash = function(hash) {
    var target = 'http://127.0.0.1:' + Number(port || 50100) + '/#' + String(hash || 'tasks')
    fetchJson('/__alice/open', { method: 'POST', body: { kind: 'url', value: target } }).then(function(r) {
      if (!r || !r.ok) {
        try { window.open(target, '_blank', 'noopener') } catch {}
      }
    })
    setOpen(false)
  }

  var kpiNet = el('b', {}, '0')
  var kpiSave = el('b', {}, '$0.00')
  var kpiTps = el('b', {}, '--')
  var quotaBox = el('div', { class: 'al-pet-quota', style: { display: 'none' } })
  var ftLeft = el('span', {}, 'THZH · v' + version + ' · :' + Number(port || 50100))
  var ftRight = el('span', {}, 'SSE 连接中...')

  var verifyBtn = el('button', {
    type: 'button',
    class: 'al-pet-act is-primary',
    onClick: function() {
      verifyBtn.disabled = true
      setText(verifyBtn.firstChild, '全链路自检中...')
      fetchJson('/__alice/live-verify', { method: 'POST', body: {} }).then(function(r) {
        verifyBtn.disabled = false
        setText(verifyBtn.firstChild, '一键全链路自检')
        if (r && r.ok) toast('自检完成：' + (r.summary || '链路就绪'))
        else {
          var he = humanizeError(r && r.error)
          toast(he.title + '（' + he.actionLabel + '）')
        }
        refreshAlive()
      })
    },
  }, el('span', {}, '一键全链路自检'), el('small', {}, 'verify'))

  var panel = el('div', { class: 'al-shell al-pet-panel', role: 'dialog', 'aria-label': '爱丽丝快捷控制台' },
    el('div', { class: 'al-pet-hd' },
      el('div', { class: 'al-pet-brand' },
        el('img', { src: baseUrl + '/__alice/assets/icon.svg', alt: 'THZH' }),
        el('div', {}, el('strong', {}, 'THZH · 爱丽丝'), el('small', {}, 'Pet 薄壳 · v' + version))
      ),
      el('div', { class: 'al-pet-hd-acts' },
        el('button', {
          type: 'button',
          class: 'al-pet-iconbtn',
          title: '切换主题',
          onClick: function() { applyTheme(resolvedTheme === 'light' ? 'dark' : 'light', true) },
        }, '主题'),
        el('button', {
          type: 'button',
          class: 'al-pet-iconbtn',
          title: '收起 (Esc)',
          onClick: function() { setOpen(false) },
        }, '×')
      )
    ),
    el('div', { class: 'al-pet-kpis' },
      el('div', { class: 'al-pet-kpi' }, el('span', {}, '今日净'), kpiNet),
      el('div', { class: 'al-pet-kpi' }, el('span', {}, '缓存省'), kpiSave),
      el('div', { class: 'al-pet-kpi' }, el('span', {}, '速率'), kpiTps)
    ),
    quotaBox,
    el('div', { class: 'al-pet-acts' },
      verifyBtn,
      el('button', { type: 'button', class: 'al-pet-act', onClick: function() { openConsoleHash('tasks') } },
        el('span', {}, '会话工作台'), el('small', {}, '/#tasks ↗')),
      el('button', { type: 'button', class: 'al-pet-act', onClick: function() { openConsoleHash('ops') } },
        el('span', {}, '端口与服务'), el('small', {}, '/#ops ↗')),
      el('button', { type: 'button', class: 'al-pet-act', onClick: function() { openConsoleHash('network') } },
        el('span', {}, '网络与分流'), el('small', {}, '/#network ↗')),
      el('button', { type: 'button', class: 'al-pet-act', onClick: function() { openConsoleHash('tokens') } },
        el('span', {}, '用量与遥测'), el('small', {}, '/#tokens ↗')),
      el('button', { type: 'button', class: 'al-pet-act', onClick: function() { openConsoleHash('armory') } },
        el('span', {}, '插件中心'), el('small', {}, '/#armory ↗'))
    ),
    el('div', { class: 'al-pet-ft' }, ftLeft, ftRight)
  )

  var setOpen = function(next) {
    panelOpen = Boolean(next)
    panel.classList.toggle('is-open', panelOpen)
    hud.setAttribute('aria-expanded', panelOpen ? 'true' : 'false')
    if (panelOpen) refreshAlive()
  }

  var renderQuota = function(quota) {
    var groups = quota && Array.isArray(quota.groups) ? quota.groups : []
    var rows = []
    for (var i = 0; i < groups.length && rows.length < 3; i++) {
      var g = groups[i]
      var b = g && Array.isArray(g.buckets) ? g.buckets[0] : null
      if (!b || typeof b.remainingFraction !== 'number') continue
      var pct = Math.max(0, Math.min(100, Math.round(b.remainingFraction * 100)))
      var tone = pct <= 15 ? 'is-danger' : (pct <= 35 ? 'is-warn' : '')
      rows.push(el('div', { class: 'al-pet-qrow' },
        el('div', { class: 'al-pet-qhead' }, el('span', {}, String(g.displayName || 'Quota')), el('b', {}, pct + '%')),
        el('div', { class: 'al-pet-qbar' }, el('div', { class: 'al-pet-qfill ' + tone, style: { width: pct + '%' } }))
      ))
    }
    if (rows.length) {
      quotaBox.style.display = ''
      quotaBox.replaceChildren.apply(quotaBox, rows)
    } else {
      quotaBox.style.display = 'none'
    }
  }

  var render = function() {
    var al = alive || {}
    var td = al.today || {}
    var sm = (al.taskMeta && al.taskMeta.summary) || {}
    var isStreaming = Number(al.active || 0) > 0
    var isCharging = swordCharge.phase === 'charging'
    var net = Math.max(0, (td.input || 0) - (td.cached || 0)) + (td.output || 0) + (td.thoughts || 0)
    var hitPct = td.input > 0 ? Math.round((td.cached / td.input) * 100) : 0

    hudDot.className = 'al-hud-dot ' + (!connected ? 'off' : (isCharging ? 'charging' : (sm.asking > 0 ? 'warn' : (isStreaming ? 'busy' : ''))))
    hud.classList.toggle('is-charging', isCharging)
    setText(hudState, !connected ? '离线' : (isCharging ? '⚡ 充能中...' : (isStreaming ? '生成中' : '爱丽丝')))
    setText(hudCtx, '窗 ' + (al.contextGauge ? (al.contextGauge.pct + '%') : '--'))
    setText(hudHit, '· 缓 ' + hitPct + '%')
    if ((sm.asking || 0) > 0) {
      hudBadge.style.display = ''
      setText(hudBadge, String(sm.asking))
    } else {
      hudBadge.style.display = 'none'
    }

    setText(kpiNet, fmtK(net))
    setText(kpiSave, '$' + Number(al.savedUsd || 0).toFixed(2))
    setText(kpiTps, al.last ? ((al.last.streamTps || al.last.tps || 0) + ' t/s') : '--')
    setText(ftLeft, 'THZH · v' + (al.version || version) + ' · :' + Number(port || 50100))
    setText(ftRight, sseHealthy ? ('SSE (' + (sseEpoch || 'ok') + ':' + sseSeq + ')') : 'SSE 重连中...')
    renderQuota(al.quota)
  }

  var refreshAlive = function() {
    return fetchJson('/__alice/alive').then(function(d) {
      if (disposed) return
      if (!d || !d.ok) {
        connected = false
      } else {
        connected = true
        alive = d
        if (d.sseEpoch) sseEpoch = d.sseEpoch
      }
      render()
    })
  }

  var acceptSeq = function(d) {
    if (!d) return true
    if (d.epoch && sseEpoch && d.epoch !== sseEpoch) {
      sseEpoch = d.epoch
      sseSeq = Number(d.seq || 0)
      return true
    }
    var s = Number(d.seq || 0)
    if (s > 0 && s <= sseSeq) return false
    if (s > 0) sseSeq = s
    if (d.epoch) sseEpoch = d.epoch
    return true
  }

  var stopFallback = function() {
    if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null }
  }
  var startFallback = function() {
    if (fallbackTimer || disposed) return
    fallbackTimer = setInterval(function() {
      if (disposed || sseHealthy || document.hidden) return
      refreshAlive()
    }, 10000)
  }

  var connectSse = function() {
    if (disposed) return
    var myGen = ++sseGen
    if (es) { try { es.close() } catch {} ; es = null }
    fetchJson('/__alice/stream-ticket', { method: 'POST', body: {} }).then(function(tk) {
      if (disposed || myGen !== sseGen) return
      var qs = (tk && tk.ok && tk.ticket)
        ? ('?ticket=' + encodeURIComponent(tk.ticket))
        : (token ? ('?token=' + encodeURIComponent(token)) : '')
      try {
        es = new EventSource(baseUrl + '/__alice/stream' + qs)
      } catch {
        startFallback()
        return
      }
      es.addEventListener('hello', function(ev) {
        if (disposed) return
        try {
          var d = JSON.parse(ev.data)
          sseEpoch = d.epoch || sseEpoch
          sseSeq = Number(d.seq || 0)
          connected = true
          sseHealthy = true
          reconnectDelay = 1000
          stopFallback()
          render()
        } catch {}
      })
      es.addEventListener('pulse', function(ev) {
        if (disposed) return
        try {
          var d = JSON.parse(ev.data)
          if (!acceptSeq(d)) return
          if (alive) {
            if (typeof d.active === 'number') alive.active = d.active
            if (typeof d.total === 'number') alive.total = d.total
            if (d.today) alive.today = d.today
            if (d.last) alive.last = d.last
            if (typeof d.savedUsd === 'number') alive.savedUsd = d.savedUsd
            if (d.contextGauge !== undefined) alive.contextGauge = d.contextGauge
            if (d.quota) alive.quota = d.quota
          }
          render()
        } catch {}
      })
      es.addEventListener('sword_charge', function(ev) {
        if (disposed) return
        try {
          var d = JSON.parse(ev.data)
          if (!acceptSeq(d)) return
          swordCharge = { phase: String(d.phase || 'charging'), kind: String(d.kind || '') }
          render()
          if (chargeResetTimer) clearTimeout(chargeResetTimer)
          if (swordCharge.phase === 'fired' || swordCharge.phase === 'charging') {
            chargeResetTimer = setTimeout(function() {
              chargeResetTimer = null
              if (disposed) return
              swordCharge = { phase: 'idle', kind: '' }
              render()
            }, swordCharge.phase === 'fired' ? 2800 : 12000)
          }
        } catch {}
      })
      es.addEventListener('plugins_changed', function(ev) {
        if (disposed) return
        try {
          var d = JSON.parse(ev.data)
          if (!acceptSeq(d)) return
          if (d.petEnabled === false) {
            try { window.__THZH_ALICE__ && window.__THZH_ALICE__.dispose && window.__THZH_ALICE__.dispose() } catch {}
          }
        } catch {}
      })
      es.onerror = function() {
        if (disposed) return
        sseHealthy = false
        try { es.close() } catch {}
        es = null
        render()
        startFallback()
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(function() {
            reconnectTimer = null
            reconnectDelay = Math.min(12000, Math.round(reconnectDelay * 1.6))
            connectSse()
          }, reconnectDelay)
        }
      }
    })
  }

  var adjustHudAvoidance = function() {
    if (disposed || !hud || typeof document.querySelectorAll !== 'function') return
    try {
      var prevBottom = hud.style.bottom
      hud.style.bottom = '18px'
      var hr = hud.getBoundingClientRect()
      var btns = document.querySelectorAll('button[id*="send"], button[type="submit"], button[aria-label*="Send"], button[aria-label*="发送"]')
      var collide = false
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i]
        if (!b || root.contains(b)) continue
        var br = b.getBoundingClientRect()
        if (br.width <= 0 || br.height <= 0) continue
        if (hr.left < br.right + 6 && hr.right > br.left - 6 && hr.top < br.bottom + 6 && hr.bottom > br.top - 6) {
          collide = true
          break
        }
      }
      var nextBottom = collide ? '72px' : '18px'
      if (prevBottom !== nextBottom || hud.style.bottom !== nextBottom) {
        hud.style.bottom = nextBottom
      }
    } catch {}
  }

  var onKeyDown = function(e) {
    if (e.isComposing || e.keyCode === 229) return
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyJ') {
      e.preventDefault()
      setOpen(!panelOpen)
      return
    }
    if (panelOpen && e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
    }
  }
  var onDocMouseDown = function(e) {
    if (!panelOpen) return
    var path = typeof e.composedPath === 'function' ? e.composedPath() : []
    if (!path.includes(root)) setOpen(false)
  }
  var onVisibility = function() {
    root.classList.toggle('is-hidden', Boolean(document.hidden))
    if (!disposed && !document.hidden && !sseHealthy) connectSse()
  }

  try {
    if (typeof BroadcastChannel === 'function') {
      bc = new BroadcastChannel('thzh-alice-sync')
      bc.onmessage = function(ev) {
        if (disposed) return
        if (ev && ev.data && ev.data.type === 'theme' && ev.data.mode && ev.data.mode !== themeMode) {
          applyTheme(ev.data.mode, false)
        }
      }
    }
  } catch {}

  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('resize', adjustHudAvoidance)
  document.addEventListener('mousedown', onDocMouseDown)
  document.addEventListener('visibilitychange', onVisibility)

  root.append(hud, panel, sonner.el)
  mountTarget.appendChild(root)
  onVisibility()
  render()
  adjustHudAvoidance()
  refreshAlive()
  connectSse()

  return {
    root: root,
    dispose: function() {
      disposed = true
      sseGen++
      stopFallback()
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      if (chargeResetTimer) { clearTimeout(chargeResetTimer); chargeResetTimer = null }
      if (es) { try { es.close() } catch {} ; es = null }
      try { bc && bc.close() } catch {} ; bc = null
      sonner.dispose()
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', adjustHudAvoidance)
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('visibilitychange', onVisibility)
      try { root.remove() } catch {}
    },
  }
}
`

let cachedBundle = null
let cachedPetBundle = null

function computeFileSig(files) {
  let sig = ''
  for (const fp of files) {
    try {
      const st = statSync(fp)
      sig += `${st.mtimeMs}:${st.size}|`
    } catch {}
  }
  return sig
}

function finalizeAssetRecord(mtimeSig, css, js) {
  const cssBuf = Buffer.from(css, 'utf8')
  const jsBuf = Buffer.from(js, 'utf8')
  const cssGzip = gzipSync(cssBuf, { level: 9 })
  const jsGzip = gzipSync(jsBuf, { level: 9 })
  const cssHash = createHash('sha256').update(cssBuf).digest('hex').slice(0, 10)
  const jsHash = createHash('sha256').update(jsBuf).digest('hex').slice(0, 10)
  return {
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
}

export function getUiBundleAssets() {
  const uiDir = getUiDir()
  const prebuiltJs = join(uiDir, 'console.min.js')
  const prebuiltCss = join(uiDir, 'console.min.css')
  if (typeof __ALICE_LITE_PREBUILT__ !== 'undefined' && __ALICE_LITE_PREBUILT__) {
    const mtimeSig = computeFileSig([prebuiltCss, prebuiltJs]) + '|prebuilt-console'
    if (cachedBundle && cachedBundle.mtimeSig === mtimeSig) return cachedBundle
    cachedBundle = finalizeAssetRecord(mtimeSig, readFileSync(prebuiltCss, 'utf8'), readFileSync(prebuiltJs, 'utf8'))
    return cachedBundle
  } else {
    if (!existsSync(join(uiDir, 'app.mjs')) && existsSync(prebuiltJs) && existsSync(prebuiltCss)) {
      const mtimeSig = computeFileSig([prebuiltCss, prebuiltJs]) + '|prebuilt-console'
      if (cachedBundle && cachedBundle.mtimeSig === mtimeSig) return cachedBundle
      cachedBundle = finalizeAssetRecord(mtimeSig, readFileSync(prebuiltCss, 'utf8'), readFileSync(prebuiltJs, 'utf8'))
      return cachedBundle
    }
    const jsList = [...JS_FILES]
    try {
      const extras = readdirSync(uiDir).filter((f) => f.endsWith('.mjs') && f !== 'bundle.mjs' && !jsList.includes(f)).sort()
      if (extras.length) {
        const appIdx = jsList.indexOf('app.mjs')
        jsList.splice(appIdx >= 0 ? appIdx : jsList.length, 0, ...extras)
      }
    } catch {}
    const allFiles = [...CSS_FILES, ...jsList].map((f) => join(uiDir, f))
    const mtimeSig = computeFileSig(allFiles)
    if (cachedBundle && cachedBundle.mtimeSig === mtimeSig) return cachedBundle
    const rawCss = CSS_FILES.map((f) => readFileSync(join(uiDir, f), 'utf8')).join('\n\n')
    const css = minifyCssSafe(rawCss)
    const jsBody = jsList.map((f) => `/* src/ui/${f} */\n${stripModuleSyntax(readFileSync(join(uiDir, f), 'utf8'))}`).join('\n')
    const js = `/* THZH-Alice v23.0 Modular UI Runtime (zero-dep) */\n(function(global){\n  'use strict';\n${jsBody}\n  global.__THZH_ALICE_RUNTIME__ = { mountAliceApp };\n})(typeof window !== 'undefined' ? window : globalThis);\n`
    cachedBundle = finalizeAssetRecord(mtimeSig, css, js)
    return cachedBundle
  }
}

/**
 * 独立薄 Pet Bundle（严禁打入 radar/ops/network/telemetry/armory/matrix/palette/app/store/transport！）
 */
export function getPetBundleAssets() {
  const uiDir = getUiDir()
  const prebuiltJs = join(uiDir, 'pet.min.js')
  const prebuiltCss = join(uiDir, 'pet.min.css')
  if (typeof __ALICE_LITE_PREBUILT__ !== 'undefined' && __ALICE_LITE_PREBUILT__) {
    const mtimeSig = computeFileSig([prebuiltCss, prebuiltJs]) + '|prebuilt-pet'
    if (cachedPetBundle && cachedPetBundle.mtimeSig === mtimeSig) return cachedPetBundle
    cachedPetBundle = finalizeAssetRecord(mtimeSig, readFileSync(prebuiltCss, 'utf8'), readFileSync(prebuiltJs, 'utf8'))
    return cachedPetBundle
  } else {
    if (!existsSync(join(uiDir, 'dom-patch.mjs')) && existsSync(prebuiltJs) && existsSync(prebuiltCss)) {
      const mtimeSig = computeFileSig([prebuiltCss, prebuiltJs]) + '|prebuilt-pet'
      if (cachedPetBundle && cachedPetBundle.mtimeSig === mtimeSig) return cachedPetBundle
      cachedPetBundle = finalizeAssetRecord(mtimeSig, readFileSync(prebuiltCss, 'utf8'), readFileSync(prebuiltJs, 'utf8'))
      return cachedPetBundle
    }
    const cssFiles = [join(uiDir, 'tokens.css')]
    const jsFiles = PET_JS_FILES.map((f) => join(uiDir, f))
    const mtimeSig = computeFileSig([...cssFiles, ...jsFiles]) + `|pet-inline:${PET_CSS.length}:${PET_SHELL_JS.length}`
    if (cachedPetBundle && cachedPetBundle.mtimeSig === mtimeSig) return cachedPetBundle
    const rawCss = readFileSync(cssFiles[0], 'utf8') + '\n\n' + PET_CSS
    const css = minifyCssSafe(rawCss)
    const jsBody = PET_JS_FILES.map((f) => `/* src/ui/${f} */\n${stripModuleSyntax(readFileSync(join(uiDir, f), 'utf8'))}`).join('\n')
    const js = `/* THZH-Alice v23.0 Thin Pet Runtime (zero-dep, <25KB gz) */\n(function(global){\n  'use strict';\n${jsBody}\n${PET_SHELL_JS}\n  global.__THZH_ALICE_RUNTIME__ = { mountAliceApp: mountAliceApp, mountPetApp: mountAliceApp };\n})(typeof window !== 'undefined' ? window : globalThis);\n`
    cachedPetBundle = finalizeAssetRecord(mtimeSig, css, js)
    return cachedPetBundle
  }
}

/**
 * 构建 IDE 叠加层挂载脚本（Shadow DOM + Constructable Stylesheets + 幂等 dispose()，使用独立薄 Pet Bundle）
 */
export function buildIdeOverlayScript(port = 50100, ipcToken = '', version = '23.0.0') {
  const bundle = getPetBundleAssets()
  const safeCss = JSON.stringify(bundle.css)
  const safeTok = JSON.stringify(String(ipcToken || ''))
  const safeVer = JSON.stringify(String(version || '23.0.0'))
  const p = Number(port || 50100)

  return `/* thzh-alice-pet v23.0 */;(function(){if(typeof window==='undefined'||typeof document==='undefined'||window.__THZH_STANDALONE__)return;try{window.__THZH_ALICE__?.dispose?.()}catch{}${bundle.js}var C=${safeCss},d=document,h=d.getElementById('thzh-alice-shadow-host');try{h?.remove()}catch{}h=d.createElement('div');h.id='thzh-alice-shadow-host';h.style.cssText='position:fixed;inset:0;pointer-events:none;z-index:2147482999;';(d.body||d.documentElement).appendChild(h);var s=h.attachShadow?h.attachShadow({mode:'open'}):h,addS=function(){var e=d.createElement('style');e.textContent=C;s.appendChild(e)};if(s!==h&&typeof CSSStyleSheet==='function'&&'adoptedStyleSheets' in s){try{var sh=new CSSStyleSheet();sh.replaceSync(C);s.adoptedStyleSheets=[sh]}catch{addS()}}else addS();var m=d.createElement('div');m.style.cssText='pointer-events:auto;';s.appendChild(m);var a=window.__THZH_ALICE_RUNTIME__.mountAliceApp({mountTarget:m,layout:'compact',apiBase:'http://127.0.0.1:${p}',token:${safeTok},version:${safeVer},port:${p}});window.__thzhAlicePetV14=true;window.__THZH_ALICE__={version:${safeVer},app:a,dispose:function(){try{a.dispose()}catch{}try{h.remove()}catch{}delete window.__thzhAlicePetV14;delete window.__THZH_ALICE__}}})();`
}
