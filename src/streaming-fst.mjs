/**
 * THZH：上吧爱丽丝！v17.0 APEX — 编译式确定性有限状态转导器（Compiled FST）+ 宏词法状态机 + 字节快路径 SSE 引擎
 *
 * 与破甲 gpt-6.3-astra Round 1 联合设计的核心高性能流式算法：
 *  1. CompiledFstBlueprint：将替换字典与宏头一次性离线编译为确定性状态转移表 (state, char) -> [nextState, emit, macroAction]，
 *     按规则签名全局只读缓存，50+ 并发流共享零拷贝转移表，在线扫描严格 O(N) 线性复杂度、零回溯！
 *  2. 嵌套括号/引号/转义感知宏词法状态机：原生处理 MEM_GUARD_BEGIN(buf.data(), sizeof(T), oldProt); 等任意复杂实参表达式，
 *     同时跳过 C/C++ #define 行避免破坏宏定义声明，且设 256 字节硬上限防未闭合括号内存堆积。
 *  3. 字节级快路径 SSE 分帧与零无效 JSON.parse：对 response.created / metadata / reasoning / ping 等非目标帧
 *     先用 indexOf O(1) 剪枝直通，完全不触发 JSON.parse；跨 TCP 分片用 StringDecoder('utf8') 保证 0 乱码、0 丢终态帧。
 *  4. 同步采集有界双视图缓冲（wireBuf / canonicalBuf），正常 EOF 时原子回调写入 DualViewSessionLedger。
 */
import { StringDecoder } from 'node:string_decoder'

const BLUEPRINT_CACHE = new Map()
const BLUEPRINT_CACHE_MAX = 128
const MACRO_FN_IDS = new WeakMap()
let nextMacroFnId = 1
const MAX_MACRO_RAW_LEN = 256

/** Detach V8 SlicedString / ConsString backing buffers before retaining short tails across chunks. */
function detachString(s) {
  if (!s) return ''
  return s.length > 0 ? Buffer.from(s, 'utf8').toString('utf8') : ''
}

function getMacroFnId(fn) {
  let id = MACRO_FN_IDS.get(fn)
  if (id === undefined) {
    id = nextMacroFnId++
    MACRO_FN_IDS.set(fn, id)
  }
  return id
}

function canonicalizeValue(val) {
  if (val === null || typeof val !== 'object') {
    return typeof val === 'function' ? `__fn:${getMacroFnId(val)}` : val
  }
  if (Array.isArray(val)) return val.map(canonicalizeValue)
  const out = {}
  for (const k of Object.keys(val).sort()) {
    out[k] = canonicalizeValue(val[k])
  }
  return out
}

function lruGet(key) {
  if (!BLUEPRINT_CACHE.has(key)) return undefined
  const val = BLUEPRINT_CACHE.get(key)
  BLUEPRINT_CACHE.delete(key)
  BLUEPRINT_CACHE.set(key, val)
  return val
}

function lruSet(key, val) {
  if (BLUEPRINT_CACHE.has(key)) BLUEPRINT_CACHE.delete(key)
  while (BLUEPRINT_CACHE.size >= BLUEPRINT_CACHE_MAX) {
    const oldest = BLUEPRINT_CACHE.keys().next().value
    if (oldest === undefined) break
    BLUEPRINT_CACHE.delete(oldest)
  }
  BLUEPRINT_CACHE.set(key, val)
}

/**
 * 切分顶层逗号分隔的宏实参列表（尊重嵌套括号与引号，如 buf.data(), sizeof(Foo), oldProt）
 */
export function splitMacroArgs(argStr) {
  const args = []
  let cur = ''
  let depth = 0
  let quote = ''
  let esc = false
  for (let i = 0; i < argStr.length; i++) {
    const c = argStr[i]
    if (quote) {
      cur += c
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === '\'' || c === '`') {
      quote = c
      cur += c
      continue
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++
      cur += c
      continue
    }
    if (c === ')' || c === ']' || c === '}') {
      if (depth > 0) depth--
      cur += c
      continue
    }
    if (c === ',' && depth === 0) {
      args.push(cur.trim())
      cur = ''
      continue
    }
    cur += c
  }
  if (cur.trim() || args.length > 0) args.push(cur.trim())
  return args
}

/**
 * 编译确定性有限状态转导器蓝图（只读、可被任意并发流安全共享）
 * @param {Array<[string, string]>} literalPairs 字面精确替换对（最长优先）
 * @param {Record<string, (args: string[], raw: string) => string>} macros 函数宏表（以 `NAME(` 触发，支持 `;` 结尾判定）
 * @param {{ requireSemicolon?: Record<string, boolean>, cleanCjkSpaces?: boolean }} opts
 */
export function compileFstBlueprint(literalPairs = [], macros = {}, opts = {}) {
  const macroEntries = Object.entries(macros || {})
    .filter(([name, fn]) => name && typeof fn === 'function')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const macroSig = macroEntries.map(([name, fn]) => [name, getMacroFnId(fn)])
  const normPairs = (literalPairs || []).map(([k, v]) => [k, v === undefined ? '' : String(v)])
  const cacheKey = JSON.stringify([normPairs, macroSig, canonicalizeValue(opts || {})])
  const cached = lruGet(cacheKey)
  if (cached) return cached

  const dict = new Map()
  for (const [k, v] of literalPairs) {
    if (k && !dict.has(k)) dict.set(k, String(v ?? ''))
  }
  const heads = new Map()
  for (const [name, fn] of macroEntries) {
    heads.set(name + '(', {
      name,
      fn,
      requireSemicolon: Boolean(opts.requireSemicolon?.[name]),
    })
  }

  // 构建 Trie（节点 0 为空串根）+ 按 BFS 计算 Aho-Corasick failure link
  // 每个 proper prefix 节点分配连续 prefixId (0..stateCount-1)
  const trieChildren = [new Map()]
  const trieDictVal = [undefined]
  const trieHead = [null]
  const triePrefixId = [0]
  const prefixStrings = ['']
  const prefixMap = new Map([['', 0]])

  const ensureChild = (nid, ch) => {
    let next = trieChildren[nid].get(ch)
    if (next === undefined) {
      next = trieChildren.length
      trieChildren[nid].set(ch, next)
      trieChildren.push(new Map())
      trieDictVal.push(undefined)
      trieHead.push(null)
      triePrefixId.push(-1)
    }
    return next
  }

  const insertKey = (k, kind, val) => {
    let nid = 0
    let p = ''
    for (const c of k) {
      nid = ensureChild(nid, c)
      p += c
      if (p !== k && triePrefixId[nid] === -1) {
        const pid = prefixStrings.length
        triePrefixId[nid] = pid
        prefixStrings.push(p)
        prefixMap.set(p, pid)
      }
    }
    if (kind === 'dict') trieDictVal[nid] = val
    else trieHead[nid] = val
  }

  for (const [k, v] of dict) insertKey(k, 'dict', v)
  for (const [k, h] of heads) insertKey(k, 'head', h)

  // Trie 加速的确定性左端最长匹配归约（与原 compileState 语义 100% 等价）
  const compileState = (s, eof = false) => {
    let out = ''
    let pos = 0
    const sLen = s.length
    while (pos < sLen) {
      const rem = pos === 0 ? s : s.slice(pos)
      if (!eof) {
        const pid = prefixMap.get(rem)
        if (pid !== undefined) return [pid, out, null, '']
      }
      const headSpec = heads.get(rem)
      if (headSpec) return [0, out, headSpec, rem]

      // 沿 Trie 一次走完定位从 pos 出发的最长字面匹配
      let nid = 0
      let cur = pos
      let bestVal = undefined
      let bestEnd = -1
      while (cur < sLen) {
        const cp = s.codePointAt(cur)
        const step = cp > 0xFFFF ? 2 : 1
        const ch = step === 2 ? s.slice(cur, cur + 2) : s[cur]
        const next = trieChildren[nid].get(ch)
        if (next === undefined) break
        nid = next
        cur += step
        if (trieDictVal[nid] !== undefined) {
          bestVal = trieDictVal[nid]
          bestEnd = cur
        }
      }
      if (bestEnd >= 0) {
        out += bestVal
        pos = bestEnd
      } else {
        const cp = s.codePointAt(pos)
        const step = cp > 0xFFFF ? 2 : 1
        out += step === 2 ? s.slice(pos, pos + 2) : s[pos]
        pos += step
      }
    }
    return [0, out, null, '']
  }

  const stateCount = prefixStrings.length
  const prefixTrieNodes = new Array(stateCount)
  prefixTrieNodes[0] = 0
  for (let nid = 1; nid < trieChildren.length; nid++) {
    const pid = triePrefixId[nid]
    if (pid >= 0) prefixTrieNodes[pid] = nid
  }

  // BFS 计算 Aho-Corasick failure link（仅覆盖 proper prefix 状态）
  const failPid = new Int32Array(stateCount)
  const queue = []
  for (const [ch, childNid] of trieChildren[0]) {
    const childPid = triePrefixId[childNid]
    if (childPid >= 0) {
      failPid[childPid] = 0
      queue.push(childPid)
    }
  }
  for (let qi = 0; qi < queue.length; qi++) {
    const uPid = queue[qi]
    const uNid = prefixTrieNodes[uPid]
    const uFailPid = failPid[uPid]
    for (const [ch, childNid] of trieChildren[uNid]) {
      const childPid = triePrefixId[childNid]
      if (childPid < 0) continue
      let fPid = uFailPid
      while (fPid !== 0) {
        const fNext = trieChildren[prefixTrieNodes[fPid]].get(ch)
        if (fNext !== undefined && triePrefixId[fNext] >= 0) {
          fPid = triePrefixId[fNext]
          break
        }
        fPid = failPid[fPid]
      }
      if (fPid === 0) {
        const rNext = trieChildren[0].get(ch)
        if (rNext !== undefined && triePrefixId[rNext] >= 0) {
          fPid = triePrefixId[rNext]
        }
      }
      failPid[childPid] = fPid
      queue.push(childPid)
    }
  }

  // 仅对沿 failure 链可达的活动字符构建转移（数学等价于全字母表，彻底消除 S * |Σ| * L^2 爆炸）
  const table = new Array(stateCount)
  const flush = new Array(stateCount)
  const activeCharSets = new Array(stateCount)
  // 根状态 0 的活动字符即为首字符集
  activeCharSets[0] = new Set(trieChildren[0].keys())
  const bfsOrder = [0, ...queue]
  for (const pid of bfsOrder) {
    const nid = prefixTrieNodes[pid]
    const p = prefixStrings[pid]
    const children = trieChildren[nid]
    const row = new Map()

    let active = activeCharSets[pid]
    if (!active) {
      active = new Set(activeCharSets[failPid[pid]])
      for (const ch of children.keys()) active.add(ch)
      activeCharSets[pid] = active
    }

    const flushOut = pid === 0 ? '' : compileState(p, true)[1]
    flush[pid] = flushOut

    for (const ch of active) {
      const childNid = children.get(ch)
      if (childNid !== undefined) {
        const childPid = triePrefixId[childNid]
        if (childPid >= 0) {
          row.set(ch, [childPid, '', null, ''])
          continue
        }
        const hSpec = trieHead[childNid]
        if (hSpec) {
          row.set(ch, [0, '', hSpec, p + ch])
          continue
        }
      }
      const trans = compileState(p + ch, false)
      // 与默认失配行为 [0, flushOut + ch, null, ''] 相同的边可安全省略
      if (pid !== 0 && trans[0] === 0 && !trans[2] && trans[1] === flushOut + ch) {
        continue
      }
      row.set(ch, trans)
    }
    table[pid] = row
  }

  // 快路径首字符集合 + v18.0 128-ASCII 稠密扁平状态转移表（仅包含真实首字符，命中率更高！）
  const startChars = new Set(table[0] ? table[0].keys() : [])
  const asciiStartMask = new Uint8Array(128)
  for (const ch of startChars) {
    const code = ch.charCodeAt(0)
    if (code < 128) asciiStartMask[code] = 1
  }
  // flatAsciiNext: -1 表示无转移（回退 flush[state] + c），>=0 表示转移索引到 asciiTransPool
  const flatAsciiNext = new Int32Array(stateCount * 128).fill(-1)
  const asciiTransPool = []
  for (let sid = 0; sid < stateCount; sid++) {
    const row = table[sid]
    const base = sid << 7
    for (const [ch, trans] of row) {
      const code = ch.charCodeAt(0)
      if (code < 128) {
        flatAsciiNext[base | code] = asciiTransPool.length
        asciiTransPool.push(trans)
      }
    }
  }

  const blueprint = Object.freeze({
    table,
    flush,
    startChars,
    asciiStartMask,
    flatAsciiNext,
    asciiTransPool,
    cleanCjkSpaces: opts.cleanCjkSpaces !== false,
    hasRules: dict.size > 0 || heads.size > 0,
    hasMacros: heads.size > 0,
    ruleCount: dict.size + heads.size,
    stateCount,
  })
  lruSet(cacheKey, blueprint)
  return blueprint
}

/**
 * 轻量有状态流式替换实例（每条 SSE 流独享 O(1) 内存，共享只读 blueprint）
 */
const CJK_LEFT_RE = /[\u4e00-\u9fa5，。！？、：“”‘’]/
const CJK_RIGHT_RE = /[\u4e00-\u9fa5]/

export class StreamingFstReplacer {
  constructor(blueprint) {
    this.bp = blueprint
    this.state = 0
    this.macro = null
    this.lineHead = '' // 追踪当前行首以识别 #define / def / function / 注释上下文，避免误展声明或注释
    this.pendingHighSurrogate = ''
    this._cjkPrevMatch = false
    this._cjkPendingSpaces = 0
  }

  _filterCjkSpaces(str) {
    if (!this.bp.cleanCjkSpaces || !str) return str
    let out = ''
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i)
      let ch = str[i]
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {
        const nextCode = str.charCodeAt(i + 1)
        if (nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
          ch = str.slice(i, i + 2)
          i++
        }
      }
      if (ch === ' ' && this._cjkPrevMatch) {
        this._cjkPendingSpaces++
        continue
      }
      if (this._cjkPendingSpaces > 0) {
        if (!CJK_RIGHT_RE.test(ch)) {
          out += ' '.repeat(this._cjkPendingSpaces)
        }
        this._cjkPendingSpaces = 0
      }
      out += ch
      this._cjkPrevMatch = CJK_LEFT_RE.test(ch)
    }
    return out
  }

  _updateLineHead(chunk) {
    if (!this.bp.hasMacros || !chunk) return
    const nl = chunk.lastIndexOf('\n')
    if (nl >= 0) {
      this.lineHead = chunk.slice(nl + 1, nl + 33)
    } else if (this.lineHead.length < 32) {
      this.lineHead += chunk.slice(0, 32 - this.lineHead.length)
    }
  }

  _isInNonCallContext() {
    if (/^\s*(?:#\s*define\b|def\s+|async\s+def\s+|function\s+|\/\/|\/\*|#\s)/.test(this.lineHead)) return true
    // v18.0 C/C++ 函数声明/定义上下文保护（跳过 `static void begin_tx(...)` / `long stub_read_word(...)`，但放行 `long w = stub_read_word(...)` / `begin_tx(...)` 调用点！）
    if (/^\s*(?:(?:static|inline|extern|virtual|constexpr)\s+)*(?:const\s+)?(?:void|bool|int|long|unsigned(?:\s+long)?|size_t|ssize_t|uint\d+_t|int\d+_t)\s+$/.test(this.lineHead)) return true
    return false
  }

  _consumeMacroChar(c) {
    const m = this.macro
    if (m.depth === 0) {
      this.macro = null
      if (m.spec.requireSemicolon) {
        if (c === ';') {
          const inner = m.raw.slice(m.head.length, -1)
          const rendered = m.inNonCall ? (m.raw + ';') : m.spec.fn(splitMacroArgs(inner), m.raw + ';')
          this._updateLineHead(rendered)
          return rendered
        }
        // 未跟分号（如宏定义/注释描述），原样回放并续推当前字符
        const raw = m.raw
        this._updateLineHead(raw)
        return raw + this.push(c)
      }
      const inner = m.raw.slice(m.head.length, -1)
      const rendered = m.inNonCall ? m.raw : m.spec.fn(splitMacroArgs(inner), m.raw)
      this._updateLineHead(rendered)
      return rendered + this.push(c)
    }

    m.raw += c
    if (m.raw.length > MAX_MACRO_RAW_LEN || (!m.quote && c === '\n')) {
      // 超长或跨行未闭合，安全回退为原文本避免挂起/爆内存
      const raw = m.raw
      this.macro = null
      this._updateLineHead(raw)
      return raw
    }

    if (m.quote) {
      if (m.esc) m.esc = false
      else if (c === '\\') m.esc = true
      else if (c === m.quote) m.quote = ''
      return ''
    }
    if (c === '"' || c === '\'' || c === '`') {
      m.quote = c
      return ''
    }
    if (c === '(') m.depth++
    else if (c === ')') {
      m.depth--
      if (m.depth === 0 && !m.spec.requireSemicolon) {
        const inner = m.raw.slice(m.head.length, -1)
        const rendered = m.inNonCall ? m.raw : m.spec.fn(splitMacroArgs(inner), m.raw)
        this.macro = null
        this._updateLineHead(rendered)
        return rendered
      }
    }
    return ''
  }

  push(text) {
    if (!text) return ''
    if (!this.bp.hasRules) return text
    let input = this.pendingHighSurrogate ? (this.pendingHighSurrogate + text) : text
    this.pendingHighSurrogate = ''
    if (input.length > 0) {
      const lastCode = input.charCodeAt(input.length - 1)
      if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
        this.pendingHighSurrogate = input[input.length - 1]
        input = input.slice(0, -1)
        if (!input) return ''
      }
    }
    const table = this.bp.table
    const flush = this.bp.flush
    const startChars = this.bp.startChars
    const asciiStartMask = this.bp.asciiStartMask
    const flatAsciiNext = this.bp.flatAsciiNext
    const asciiTransPool = this.bp.asciiTransPool
    const len = input.length
    const parts = []
    let plainStart = -1

    const flushPlain = (endIdx) => {
      if (plainStart !== -1 && endIdx > plainStart) {
        const seg = input.slice(plainStart, endIdx)
        parts.push(seg)
        this._updateLineHead(seg)
      }
      plainStart = -1
    }

    for (let i = 0; i < len; i++) {
      const code = input.charCodeAt(i)
      let ch = input[i]
      let step = 1
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
        const nextCode = input.charCodeAt(i + 1)
        if (nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
          ch = input.slice(i, i + 2)
          step = 2
        }
      }
      if (this.macro) {
        flushPlain(i)
        const emitted = this._consumeMacroChar(ch)
        if (emitted) parts.push(emitted)
        if (step === 2) i++
        continue
      }
      // v18.0 零分配 ASCII 位图快路径：state === 0 且非首字符直接 O(1) 延长纯文本切片！
      if (this.state === 0) {
        if (code < 128 ? asciiStartMask[code] === 0 : !startChars.has(ch)) {
          if (plainStart === -1) plainStart = i
          if (step === 2) i++
          continue
        }
      }
      flushPlain(i)
      let t = null
      if (code < 128) {
        const idx = flatAsciiNext[(this.state << 7) | code]
        if (idx >= 0) t = asciiTransPool[idx]
      } else {
        t = table[this.state].get(ch)
      }
      if (!t) {
        const emitted = flush[this.state] + ch
        parts.push(emitted)
        this._updateLineHead(emitted)
        this.state = 0
        if (step === 2) i++
        continue
      }
      this.state = t[0]
      if (t[1]) {
        parts.push(t[1])
        this._updateLineHead(t[1])
      }
      if (t[2]) {
        this.macro = {
          spec: t[2],
          head: t[3],
          raw: t[3],
          depth: 1,
          quote: '',
          esc: false,
          inNonCall: this._isInNonCallContext(),
        }
      }
      if (step === 2) i++
    }
    flushPlain(len)
    if (len > 4096 && this.lineHead.length > 0) {
      this.lineHead = detachString(this.lineHead)
    }

    const out = parts.length === 0 ? '' : (parts.length === 1 ? parts[0] : parts.join(''))
    return this._filterCjkSpaces(out)
  }

  end() {
    let out = ''
    if (this.pendingHighSurrogate) {
      out += this.pendingHighSurrogate
      this.pendingHighSurrogate = ''
    }
    if (this.macro) {
      const m = this.macro
      this.macro = null
      if (m.depth === 0 && !m.spec.requireSemicolon && !m.inNonCall) {
        const inner = m.raw.slice(m.head.length, -1)
        out += m.spec.fn(splitMacroArgs(inner), m.raw)
      } else {
        out += m.raw
      }
    }
    out += this.bp.flush[this.state]
    this.state = 0
    this.lineHead = ''
    let filtered = this._filterCjkSpaces(out)
    if (this._cjkPendingSpaces > 0) {
      filtered += ' '.repeat(this._cjkPendingSpaces)
      this._cjkPendingSpaces = 0
    }
    this._cjkPrevMatch = false
    return filtered
  }

  static runOnce(blueprint, text) {
    const inst = new StreamingFstReplacer(blueprint)
    return inst.push(String(text || '')) + inst.end()
  }
}

/**
 * 快速剪枝：判断 SSE data 负载是否可能包含需要改写的文本节点，非文本事件（created / metadata / reasoning / ping）0 次 JSON.parse 直通！
 */
function mayContainTargetText(ds) {
  return (
    ds.includes('output_text.delta') ||
    ds.includes('output_text.done') ||
    ds.includes('content_part.done') ||
    ds.includes('output_item.done') ||
    ds.includes('response.completed') ||
    ds.includes('"choices"') ||
    ds.includes('text_delta') ||
    ds.includes('"candidates"')
  )
}

/**
 * 高性能 SSE 字节快路径 + FST 流式解码转换器（支持 Responses / Chat / Anthropic / Gemini 四方言 + 双视图采集）
 */
export function createFastSseFstTransformer(blueprint, dialect = 'responses', opts = {}) {
  if (!blueprint || !blueprint.hasRules) return null
  const replacer = new StreamingFstReplacer(blueprint)
  const utf8Dec = new StringDecoder('utf8')
  const maxCaptureChars = Number(opts.maxCaptureChars || 200_000)
  const onDualViewComplete = typeof opts.onDualViewComplete === 'function' ? opts.onDualViewComplete : null
  let sseLineTail = ''
  let wireAccum = ''
  let canonAccum = ''
  let dualCommitted = false

  const commitDualViewOnce = () => {
    if (dualCommitted || !onDualViewComplete) return
    dualCommitted = true
    if (wireAccum && canonAccum && wireAccum !== canonAccum) {
      try { onDualViewComplete({ wireText: wireAccum, canonicalText: canonAccum }) } catch {}
    }
  }

  const pushDelta = (rawDelta) => {
    if (wireAccum.length < maxCaptureChars) wireAccum += rawDelta
    const dec = replacer.push(rawDelta)
    if (canonAccum.length < maxCaptureChars) canonAccum += dec
    return dec
  }

  const flushDelta = () => {
    const rem = replacer.end()
    if (rem && canonAccum.length < maxCaptureChars) canonAccum += rem
    return rem
  }

  const transformWhole = (s) => StreamingFstReplacer.runOnce(blueprint, s)

  const transformJsonEvent = (j) => {
    if (!j || typeof j !== 'object') return { changed: false, flushedPrefix: '' }
    let changed = false
    let flushedPrefix = ''
    const t = String(j.type || '')

    if (t === 'response.output_text.delta' && typeof j.delta === 'string') {
      const next = pushDelta(j.delta)
      if (next !== j.delta) { j.delta = next; changed = true }
    } else if (t === 'response.output_text.done' && typeof j.text === 'string') {
      const rem = flushDelta()
      if (rem) {
        flushedPrefix = `data: ${JSON.stringify({
          type: 'response.output_text.delta',
          item_id: j.item_id || '',
          output_index: j.output_index ?? 0,
          content_index: j.content_index ?? 0,
          delta: rem,
        })}\n\n`
      }
      const next = transformWhole(j.text)
      if (next !== j.text) { j.text = next; changed = true }
    } else if (t === 'response.content_part.done' && typeof j.part?.text === 'string') {
      const next = transformWhole(j.part.text)
      if (next !== j.part.text) { j.part.text = next; changed = true }
    } else if (t === 'response.output_item.done' && Array.isArray(j.item?.content)) {
      for (const p of j.item.content) {
        if (typeof p?.text === 'string') {
          const next = transformWhole(p.text)
          if (next !== p.text) { p.text = next; changed = true }
        }
      }
    } else if (t === 'response.completed') {
      const rem = flushDelta()
      if (rem) {
        flushedPrefix = `data: ${JSON.stringify({
          type: 'response.output_text.delta',
          output_index: 0,
          content_index: 0,
          delta: rem,
        })}\n\n`
      }
      if (Array.isArray(j.response?.output)) {
        for (const item of j.response.output) {
          if (!Array.isArray(item?.content)) continue
          for (const p of item.content) {
            if (typeof p?.text === 'string') {
              const next = transformWhole(p.text)
              if (next !== p.text) { p.text = next; changed = true }
            }
          }
        }
      }
      commitDualViewOnce()
    } else if (Array.isArray(j.choices)) {
      const d = j.choices[0]?.delta
      if (typeof d?.content === 'string') {
        const next = pushDelta(d.content)
        if (next !== d.content) { d.content = next; changed = true }
      }
      const m = j.choices[0]?.message
      if (typeof m?.content === 'string') {
        const next = transformWhole(m.content)
        if (next !== m.content) { m.content = next; changed = true }
      }
      if (j.choices[0]?.finish_reason) {
        const rem = flushDelta()
        if (rem) {
          flushedPrefix = `data: ${JSON.stringify({ id: j.id || '', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: rem }, finish_reason: null }] })}\n\n`
        }
        commitDualViewOnce()
      }
    } else if (t === 'content_block_delta' && j.delta?.type === 'text_delta' && typeof j.delta.text === 'string') {
      const next = pushDelta(j.delta.text)
      if (next !== j.delta.text) { j.delta.text = next; changed = true }
    } else if (t === 'message_stop') {
      flushDelta()
      commitDualViewOnce()
    } else {
      const cands = j?.response?.candidates || j?.candidates
      const cand0 = cands?.[0]
      const parts = cand0?.content?.parts
      let lastVisiblePart = null
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (typeof p?.text === 'string' && !p.thought) {
            const next = pushDelta(p.text)
            if (next !== p.text) { p.text = next; changed = true }
            lastVisiblePart = p
          }
        }
      }
      // v17.4 / v18.0 Gemini 终态帧冲刷：遇 finishReason 立即冲刷 FST 尾部未决宏/前缀并落双视图账本！
      if (cand0?.finishReason) {
        const rem = flushDelta()
        if (rem) {
          if (lastVisiblePart) {
            lastVisiblePart.text += rem
          } else {
            if (!cand0.content) cand0.content = { role: 'model', parts: [] }
            if (!Array.isArray(cand0.content.parts)) cand0.content.parts = []
            cand0.content.parts.push({ text: rem })
          }
          changed = true
        }
        commitDualViewOnce()
      }
    }
    return { changed, flushedPrefix }
  }

  const processLine = (rawLine) => {
    const hasCr = rawLine.endsWith('\r')
    const line = hasCr ? rawLine.slice(0, -1) : rawLine
    if (!line.startsWith('data:')) return rawLine
    const ds = line.slice(5).trim()
    if (!ds || ds === '[DONE]') return rawLine
    // 极速零解析剪枝：非文本事件 0 次 JSON.parse 直接原样直通！
    if (!mayContainTargetText(ds)) return rawLine
    try {
      const j = JSON.parse(ds)
      const { changed, flushedPrefix } = transformJsonEvent(j)
      const rewritten = changed ? ('data: ' + JSON.stringify(j) + (hasCr ? '\r' : '')) : rawLine
      return flushedPrefix + rewritten
    } catch {
      return rawLine
    }
  }

  return {
    dialect,
    transformSseChunk(bufOrStr) {
      const s = Buffer.isBuffer(bufOrStr) ? utf8Dec.write(bufOrStr) : String(bufOrStr || '')
      if (!s) return Buffer.alloc(0)
      const combined = sseLineTail + s
      const lines = combined.split('\n')
      const rawTail = lines.pop() || ''
      sseLineTail = (rawTail && combined.length > 4096 && rawTail.length <= 4096) ? detachString(rawTail) : rawTail
      if (!lines.length) return Buffer.alloc(0)
      const outLines = lines.map(processLine)
      return Buffer.from(outLines.join('\n') + '\n', 'utf8')
    },
    flush() {
      const endUtf8 = utf8Dec.end()
      const tail = sseLineTail + endUtf8
      sseLineTail = ''
      let out = ''
      if (tail) {
        const lines = tail.split('\n')
        out = lines.map(processLine).join('\n') + '\n'
      }
      const rem = flushDelta()
      if (rem) {
        if (dialect === 'responses') {
          out += `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: rem })}\n\n`
        } else if (dialect === 'gemini') {
          out += `data: ${JSON.stringify({ response: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: rem }] } }] } })}\n\n`
        } else if (dialect === 'chat') {
          out += `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: rem }, finish_reason: null }] })}\n\n`
        } else if (dialect === 'anthropic') {
          out += `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: rem } })}\n\n`
        }
      }
      commitDualViewOnce()
      return out ? Buffer.from(out, 'utf8') : Buffer.alloc(0)
    },
    transformJsonBuffer(buf) {
      const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '')
      const out = transformWhole(s)
      if (onDualViewComplete && s !== out) {
        try { onDualViewComplete({ wireText: s, canonicalText: out }) } catch {}
      }
      return Buffer.from(out, 'utf8')
    },
  }
}
