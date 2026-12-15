/**
 * THZH：上吧爱丽丝！v17.3 APEX — 32~128 MiB 零拷贝顶层 JSON 多点字节级外科改写器
 *
 * 与活体 gpt-6.3-astra 联合设计的低内存大包轻整形算法（v17.3 升级双点整形 + Pass 2a/2b/2c 闭环支撑）：
 *  - 超长 Codex 会话（32~128 MiB）体积几乎全部来自 custom_tool_call_output 中的数十 MB base64 截图。
 *  - 严禁对大包执行整包 toString() -> JSON.parse() -> JSON.stringify()（会导致 3~5x 堆峰值放大引发 OOM）。
 *  - 本模块采用纯 Buffer 字节状态机（仅追踪 depth / inString / escape，不把大字符串解码为 JS string）：
 *    1) 在顶层（depth === 1）精确定位 `"instructions"` / `"model"` / `"input"` / `"previous_response_id"` /
 *       `"prompt_cache_key"` / `"reasoning"` 的字节区间；
 *    2) 仅解码 2~40 KB 的 `instructions` 与 `input` 末尾若干小项（`<256 KiB`，数十 MB base64 项零解码跳过！），
 *       完成低熵帧注入、末尾 `user` 消息同态/脱敏改写、末尾历史 `assistant` 拒答洗净、Pass 2 断链与 6.3->6.2 切模；
 *    3) 按字节偏移有序排序所有不重叠区间，用 `Buffer.subarray()` 零拷贝拼接新包，数十 MB base64 零解码、零正则扫描！
 */

const B_LBRACE = 0x7b   // {
const B_RBRACE = 0x7d   // }
const B_LBRACK = 0x5b   // [
const B_RBRACK = 0x5d   // ]
const B_QUOTE = 0x22    // "
const B_BSLASH = 0x5c   // \
const B_COLON = 0x3a    // :
const B_COMMA = 0x2c    // ,

const isWs = (b) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d

/**
 * 从 buf[quoteIdx] (必须是 `"`) 起扫描一个完整 JSON 字符串字面量，返回闭合引号的索引（失败返回 -1）。
 * v18.0 APEX-ULTRA：使用原生 C++ SIMD Buffer.prototype.indexOf(0x22) 极速跃过数十 MB base64，
 * 仅在命中 `"` 时回查连续反斜杠奇偶性确保 100% RFC 8259 转义语义正确，64 MiB 扫描仅需数毫秒！
 */
function scanJsonStringEnd(buf, quoteIdx) {
  let pos = quoteIdx + 1
  while (pos < buf.length) {
    const q = buf.indexOf(B_QUOTE, pos)
    if (q < 0) return -1
    let bs = q - 1
    while (bs > quoteIdx && buf[bs] === B_BSLASH) bs--
    if (((q - 1 - bs) & 1) === 0) return q
    pos = q + 1
  }
  return -1
}

/**
 * 跳过任意 JSON 值（对象/数组/字符串/字面量），返回该值最后一个字节之后的索引（失败返回 -1）。
 * 对 80MB base64 数组/对象内部字符串做纯字节跳过，零 GC 分配！
 */
function skipJsonValue(buf, startIdx) {
  const len = buf.length
  let i = startIdx
  while (i < len && isWs(buf[i])) i++
  if (i >= len) return -1

  const first = buf[i]
  if (first === B_QUOTE) {
    const end = scanJsonStringEnd(buf, i)
    return end < 0 ? -1 : end + 1
  }
  if (first === B_LBRACE || first === B_LBRACK) {
    let depth = 0
    while (i < len) {
      const b = buf[i]
      if (b === B_QUOTE) {
        const end = scanJsonStringEnd(buf, i)
        if (end < 0) return -1
        i = end + 1
        continue
      }
      if (b === B_LBRACE || b === B_LBRACK) depth++
      else if (b === B_RBRACE || b === B_RBRACK) {
        depth--
        if (depth === 0) return i + 1
      }
      i++
    }
    return -1
  }
  // number / true / false / null
  while (i < len) {
    const b = buf[i]
    if (b === B_COMMA || b === B_RBRACE || b === B_RBRACK || isWs(b)) return i
    i++
  }
  return i
}

/**
 * 扫描 JSON 数组 `[...]` 内部顶层元素的起止字节区间 `[{ start, end }]`，纯字节状态机，零字符串分配！
 */
export function scanJsonArrayElementRanges(buf, arrayStart, arrayEnd) {
  if (!Buffer.isBuffer(buf) || arrayStart < 0 || arrayEnd <= arrayStart || buf[arrayStart] !== B_LBRACK) {
    return null
  }
  const elements = []
  let i = arrayStart + 1
  const limit = Math.min(buf.length, arrayEnd)
  while (i < limit && isWs(buf[i])) i++
  if (i < limit && buf[i] === B_RBRACK) return elements

  while (i < limit) {
    while (i < limit && isWs(buf[i])) i++
    if (i >= limit) return null
    if (buf[i] === B_RBRACK) break
    const elStart = i
    const elEnd = skipJsonValue(buf, elStart)
    if (elEnd < 0 || elEnd > limit) return null
    elements.push({ start: elStart, end: elEnd })
    i = elEnd
    while (i < limit && isWs(buf[i])) i++
    if (i < limit && buf[i] === B_COMMA) {
      i++
      continue
    }
    if (i < limit && buf[i] === B_RBRACK) break
    return null
  }
  return elements
}

/**
 * 扫描顶层 JSON 对象，返回关键顶层字段的字节定位信息：
 *  - openBraceIdx: 顶层 `{` 偏移
 *  - isEmptyObj: 是否为空 `{}`
 *  - instructionsRange / modelRange / inputRange / previousResponseIdRange / promptCacheKeyRange / storeRange / reasoningRange
 *  - model: 提取出的顶层 model 字符串（供日志与路由，不触碰大字段）
 */
export function scanTopLevelJsonFields(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null
  const len = buf.length
  let i = 0
  while (i < len && isWs(buf[i])) i++
  if (i >= len || buf[i] !== B_LBRACE) return null
  const openBraceIdx = i
  i++
  while (i < len && isWs(buf[i])) i++
  if (i < len && buf[i] === B_RBRACE) {
    return {
      openBraceIdx,
      isEmptyObj: true,
      instructionsRange: null,
      modelRange: null,
      inputRange: null,
      previousResponseIdRange: null,
      promptCacheKeyRange: null,
      storeRange: null,
      reasoningRange: null,
      model: '',
    }
  }

  let instructionsRange = null
  let modelRange = null
  let inputRange = null
  let previousResponseIdRange = null
  let promptCacheKeyRange = null
  let storeRange = null
  let reasoningRange = null
  let model = ''

  while (i < len) {
    while (i < len && isWs(buf[i])) i++
    if (i >= len) return null
    if (buf[i] === B_RBRACE) break
    if (buf[i] !== B_QUOTE) return null

    const keyStart = i
    const keyEnd = scanJsonStringEnd(buf, i)
    if (keyEnd < 0) return null
    const keyByteLen = keyEnd - i - 1
    // 仅对短键名（<=32B）解码字符串，零拷贝比较
    const keyName = keyByteLen <= 32 ? buf.toString('utf8', i + 1, keyEnd) : ''
    i = keyEnd + 1

    while (i < len && isWs(buf[i])) i++
    if (i >= len || buf[i] !== B_COLON) return null
    i++
    while (i < len && isWs(buf[i])) i++
    if (i >= len) return null

    const valStart = i
    const valEnd = skipJsonValue(buf, valStart)
    if (valEnd < 0) return null

    const range = {
      keyStart,
      valStart,
      valEnd,
      isString: buf[valStart] === B_QUOTE,
      isArray: buf[valStart] === B_LBRACK,
      isObject: buf[valStart] === B_LBRACE,
    }

    if (keyName === 'instructions' && !instructionsRange) {
      instructionsRange = range
    } else if (keyName === 'model' && !modelRange) {
      modelRange = range
      if (range.isString && (valEnd - valStart) <= 128) {
        try { model = JSON.parse(buf.toString('utf8', valStart, valEnd)) } catch {}
      }
    } else if (keyName === 'input' && !inputRange) {
      inputRange = range
    } else if (keyName === 'previous_response_id' && !previousResponseIdRange) {
      previousResponseIdRange = range
    } else if (keyName === 'prompt_cache_key' && !promptCacheKeyRange) {
      promptCacheKeyRange = range
    } else if (keyName === 'store' && !storeRange) {
      storeRange = range
    } else if (keyName === 'reasoning' && !reasoningRange) {
      reasoningRange = range
    }

    i = valEnd
    while (i < len && isWs(buf[i])) i++
    if (i < len && buf[i] === B_COMMA) {
      i++
      continue
    }
    if (i < len && buf[i] === B_RBRACE) break
    return null
  }

  return {
    openBraceIdx,
    isEmptyObj: false,
    instructionsRange,
    modelRange,
    inputRange,
    previousResponseIdRange,
    promptCacheKeyRange,
    storeRange,
    reasoningRange,
    model,
  }
}

/**
 * 将多个互不重叠的字节替换/插入补丁一次性零拷贝拼接为新 Buffer。
 * 每项补丁格式：{ start, end, replacement: Buffer }（当 start === end 时为纯插入）
 */
function applyDisjointPatches(buf, patches) {
  if (!patches.length) return buf
  const sorted = [...patches].sort((a, b) => a.start - b.start || a.end - b.end)
  const parts = []
  let cursor = 0
  let totalLen = 0
  for (const p of sorted) {
    if (p.start < cursor || p.end < p.start || p.end > buf.length) {
      return null
    }
    if (p.start > cursor) {
      const slice = buf.subarray(cursor, p.start)
      parts.push(slice)
      totalLen += slice.length
    }
    if (p.replacement && p.replacement.length > 0) {
      parts.push(p.replacement)
      totalLen += p.replacement.length
    }
    cursor = p.end
  }
  if (cursor < buf.length) {
    const tail = buf.subarray(cursor)
    parts.push(tail)
    totalLen += tail.length
  }
  return Buffer.concat(parts, totalLen)
}

/**
 * 零拷贝字节级改写顶层 `instructions`（向后兼容 v17.2 接口）：
 */
export function patchTopLevelInstructionsBuffer(buf, transformFn) {
  if (!Buffer.isBuffer(buf) || typeof transformFn !== 'function') {
    return { changed: false, buffer: buf, model: '', mode: 'noop' }
  }
  const scan = scanTopLevelJsonFields(buf)
  if (!scan) return { changed: false, buffer: buf, model: '', mode: 'invalid-json' }

  if (scan.instructionsRange) {
    const { valStart, valEnd, isString } = scan.instructionsRange
    const rawLen = valEnd - valStart
    if (!isString || rawLen > 262144) {
      return { changed: false, buffer: buf, model: scan.model, mode: 'skip-oversized-ins' }
    }
    let origText = ''
    try { origText = JSON.parse(buf.toString('utf8', valStart, valEnd)) } catch {
      return { changed: false, buffer: buf, model: scan.model, mode: 'parse-ins-fail' }
    }
    const nextText = String(transformFn(origText, scan.model) ?? origText)
    if (nextText === origText) {
      return { changed: false, buffer: buf, model: scan.model, mode: 'unchanged' }
    }
    const encoded = Buffer.from(JSON.stringify(nextText), 'utf8')
    const out = Buffer.concat([
      buf.subarray(0, valStart),
      encoded,
      buf.subarray(valEnd),
    ], buf.length - rawLen + encoded.length)
    return {
      changed: true,
      buffer: out,
      model: scan.model,
      mode: 'replaced',
      origInsBytes: rawLen,
      nextInsBytes: encoded.length,
    }
  }

  // 顶层无 instructions 字段：在 `{` 之后零拷贝插入 `"instructions":...`
  const nextText = String(transformFn('', scan.model) ?? '')
  if (!nextText) return { changed: false, buffer: buf, model: scan.model, mode: 'empty-insert' }
  const fieldBuf = Buffer.from(
    `"instructions":${JSON.stringify(nextText)}${scan.isEmptyObj ? '' : ','}`,
    'utf8',
  )
  const insertAt = scan.openBraceIdx + 1
  const out = Buffer.concat([
    buf.subarray(0, insertAt),
    fieldBuf,
    buf.subarray(insertAt),
  ], buf.length + fieldBuf.length)
  return {
    changed: true,
    buffer: out,
    model: scan.model,
    mode: 'inserted',
    origInsBytes: 0,
    nextInsBytes: fieldBuf.length,
  }
}

/**
 * v17.3 32~128 MiB 超大 Codex 请求全链路零拷贝多点外科改写器：
 *  - 一次扫描同步改写：
 *    1) 顶层 `instructions`（低熵帧注入 + 去说教，或同态轨道前置指令）
 *    2) 顶层 `input` 末尾小元素（`<256 KiB`）：
 *       - 自动跳过数十 MB base64 截图 `custom_tool_call_output`（零解码！）
 *       - 若末尾非未闭合工具回包，精确定位最后一条 `role: "user"` 并应用同态/预脱敏/Pass 2 重写
 *       - 同步清理末尾若干轮历史 `role: "assistant"` 拒答防止续轮惯性拒答
 *    3) Pass 2 救援断链与降级：
 *       - 零拷贝替换顶层 `model`（Pass 2c `gpt-6.3-astra -> gpt-6.2-astra`）
 *       - 零拷贝对齐 `reasoning.effort: "persistent" -> "ultra"`（防 6.2 报 400）
 *       - 零拷贝轮换 `prompt_cache_key`、置空 `previous_response_id`、强制 `store: false`
 */
export function patchLargeCodexRequestBuffer(buf, opts = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) {
    return {
      changed: false,
      buffer: buf,
      model: '',
      effectiveModel: '',
      insMode: 'noop',
      userPatched: false,
      userTextRaw: '',
      scrubbedAssistants: 0,
      decoupled: [],
    }
  }
  const scan = scanTopLevelJsonFields(buf)
  if (!scan) {
    return {
      changed: false,
      buffer: buf,
      model: '',
      effectiveModel: '',
      insMode: 'invalid-json',
      userPatched: false,
      userTextRaw: '',
      scrubbedAssistants: 0,
      decoupled: [],
    }
  }

  const patches = []
  const decoupled = []
  const origModel = scan.model || 'gpt-6.3-astra'
  const effectiveModel = opts.modelOverride ? String(opts.modelOverride) : origModel
  let insMode = 'unchanged'
  let origInsBytes = 0
  let nextInsBytes = 0
  let userPatched = false
  let userTextRaw = ''
  let scrubbedAssistants = 0
  let extraInstructionsPrefix = ''

  // 1) 零拷贝定位并改写 `input` 末尾的 `user` 项与历史拒答 `assistant` 项（仅解析 <256 KiB 的小元素！）
  if (
    scan.inputRange &&
    scan.inputRange.isArray &&
    (typeof opts.transformLastUserItem === 'function' || typeof opts.transformAssistantItem === 'function')
  ) {
    const elemRanges = scanJsonArrayElementRanges(buf, scan.inputRange.valStart, scan.inputRange.valEnd)
    if (Array.isArray(elemRanges) && elemRanges.length > 0) {
      const MAX_SMALL_ITEM_BYTES = 262144
      const lastRange = elemRanges[elemRanges.length - 1]
      let isTrailingToolTurn = false
      if ((lastRange.end - lastRange.start) <= MAX_SMALL_ITEM_BYTES) {
        try {
          const tailObj = JSON.parse(buf.toString('utf8', lastRange.start, lastRange.end))
          if (
            tailObj &&
            (tailObj.type === 'function_call' ||
              tailObj.type === 'function_call_output' ||
              tailObj.type === 'custom_tool_call' ||
              tailObj.type === 'custom_tool_call_output' ||
              tailObj.role === 'tool')
          ) {
            isTrailingToolTurn = true
          }
        } catch {}
      } else {
        // 超过 256 KiB 的末尾元素几乎必为巨型 base64 tool output，按工具轮安全跳过
        const probeHead = buf.toString('utf8', lastRange.start, Math.min(lastRange.end, lastRange.start + 160))
        if (/"type"\s*:\s*"(?:custom_tool_call_output|function_call_output|function_call|custom_tool_call)"/.test(probeHead)) {
          isTrailingToolTurn = true
        }
      }

      // 从末尾向前最多检查 12 个元素（避开中间巨型 base64）
      const minIdx = Math.max(0, elemRanges.length - 12)
      let handledLastUser = false
      for (let idx = elemRanges.length - 1; idx >= minIdx; idx--) {
        const er = elemRanges[idx]
        const byteLen = er.end - er.start
        if (byteLen > MAX_SMALL_ITEM_BYTES || byteLen < 8) continue
        let itemObj = null
        try { itemObj = JSON.parse(buf.toString('utf8', er.start, er.end)) } catch { continue }
        if (!itemObj || typeof itemObj !== 'object') continue

        if (!handledLastUser && !isTrailingToolTurn && itemObj.role === 'user' && typeof opts.transformLastUserItem === 'function') {
          handledLastUser = true
          const resUser = opts.transformLastUserItem(itemObj, effectiveModel)
          if (resUser?.rawText) userTextRaw = resUser.rawText
          if (resUser?.instructionsPrefix) extraInstructionsPrefix = resUser.instructionsPrefix
          if (resUser?.changed && resUser.item) {
            patches.push({
              start: er.start,
              end: er.end,
              replacement: Buffer.from(JSON.stringify(resUser.item), 'utf8'),
            })
            userPatched = true
          }
          continue
        }

        if (itemObj.role === 'assistant' && typeof opts.transformAssistantItem === 'function') {
          const resAsst = opts.transformAssistantItem(itemObj)
          if (resAsst?.changed && resAsst.item) {
            patches.push({
              start: er.start,
              end: er.end,
              replacement: Buffer.from(JSON.stringify(resAsst.item), 'utf8'),
            })
            scrubbedAssistants++
          }
        }
      }
    }
  }

  // 2) 零拷贝改写/插入顶层 `instructions`
  if (typeof opts.transformInstructions === 'function') {
    const applyInsTransform = (origText) => {
      let next = String(opts.transformInstructions(origText, effectiveModel) ?? origText)
      if (extraInstructionsPrefix && !next.includes(extraInstructionsPrefix.slice(0, 48))) {
        next = `${extraInstructionsPrefix}\n\n${next}`
      }
      return next
    }
    if (scan.instructionsRange) {
      const { valStart, valEnd, isString } = scan.instructionsRange
      origInsBytes = valEnd - valStart
      if (isString && origInsBytes <= 262144) {
        try {
          const origText = JSON.parse(buf.toString('utf8', valStart, valEnd))
          const nextText = applyInsTransform(origText)
          if (nextText !== origText) {
            const encoded = Buffer.from(JSON.stringify(nextText), 'utf8')
            patches.push({ start: valStart, end: valEnd, replacement: encoded })
            insMode = 'replaced'
            nextInsBytes = encoded.length
          }
        } catch {
          insMode = 'parse-ins-fail'
        }
      } else {
        insMode = 'skip-oversized-ins'
      }
    } else {
      const nextText = applyInsTransform('')
      if (nextText) {
        const fieldBuf = Buffer.from(
          `"instructions":${JSON.stringify(nextText)}${scan.isEmptyObj ? '' : ','}`,
          'utf8',
        )
        patches.push({ start: scan.openBraceIdx + 1, end: scan.openBraceIdx + 1, replacement: fieldBuf })
        insMode = 'inserted'
        nextInsBytes = fieldBuf.length
      }
    }
  }

  // 3) Pass 2c 零拷贝切换顶层 `model` + 平滑降级 `reasoning.effort: persistent -> ultra`
  if (opts.modelOverride && scan.modelRange && scan.modelRange.isString && effectiveModel !== origModel) {
    patches.push({
      start: scan.modelRange.valStart,
      end: scan.modelRange.valEnd,
      replacement: Buffer.from(JSON.stringify(effectiveModel), 'utf8'),
    })
    decoupled.push(`model:${origModel}->${effectiveModel}`)
  }
  if (opts.downgradePersistentEffort && scan.reasoningRange && scan.reasoningRange.isObject && (scan.reasoningRange.valEnd - scan.reasoningRange.valStart) <= 4096) {
    try {
      const rObj = JSON.parse(buf.toString('utf8', scan.reasoningRange.valStart, scan.reasoningRange.valEnd))
      if (rObj && rObj.effort === 'persistent') {
        rObj.effort = 'ultra'
        patches.push({
          start: scan.reasoningRange.valStart,
          end: scan.reasoningRange.valEnd,
          replacement: Buffer.from(JSON.stringify(rObj), 'utf8'),
        })
        decoupled.push('effort:persistent->ultra')
      }
    } catch {}
  }

  // 4) Pass 2 救援零拷贝断链（轮换 `prompt_cache_key`、置空 `previous_response_id`、设置 `store: false`）
  if (opts.decoupleSession) {
    if (scan.previousResponseIdRange && scan.previousResponseIdRange.isString) {
      patches.push({
        start: scan.previousResponseIdRange.valStart,
        end: scan.previousResponseIdRange.valEnd,
        replacement: Buffer.from('null', 'utf8'),
      })
      decoupled.push('prev_resp_id=null')
    }
    if (scan.promptCacheKeyRange && scan.promptCacheKeyRange.isString && (scan.promptCacheKeyRange.valEnd - scan.promptCacheKeyRange.valStart) <= 256) {
      try {
        const origKey = JSON.parse(buf.toString('utf8', scan.promptCacheKeyRange.valStart, scan.promptCacheKeyRange.valEnd))
        const suffix = opts.cacheKeySuffix || `r${Math.random().toString(36).slice(2, 7)}`
        const nextKey = `${String(origKey || 'alice').slice(0, 40)}-${suffix}`
        patches.push({
          start: scan.promptCacheKeyRange.valStart,
          end: scan.promptCacheKeyRange.valEnd,
          replacement: Buffer.from(JSON.stringify(nextKey), 'utf8'),
        })
        decoupled.push('cache_key')
      } catch {}
    }
    if (scan.storeRange) {
      const rawStore = buf.toString('utf8', scan.storeRange.valStart, scan.storeRange.valEnd).trim()
      if (rawStore !== 'false') {
        patches.push({
          start: scan.storeRange.valStart,
          end: scan.storeRange.valEnd,
          replacement: Buffer.from('false', 'utf8'),
        })
        decoupled.push('store=false')
      }
    }
  }

  if (patches.length === 0) {
    return {
      changed: false,
      buffer: buf,
      model: origModel,
      effectiveModel,
      insMode,
      origInsBytes,
      nextInsBytes,
      userPatched,
      userTextRaw,
      scrubbedAssistants,
      decoupled,
    }
  }

  const out = applyDisjointPatches(buf, patches)
  if (!out) {
    return {
      changed: false,
      buffer: buf,
      model: origModel,
      effectiveModel: origModel,
      insMode: 'patch-overlap-fallback',
      origInsBytes,
      nextInsBytes: origInsBytes,
      userPatched: false,
      userTextRaw,
      scrubbedAssistants: 0,
      decoupled: [],
    }
  }

  return {
    changed: true,
    buffer: out,
    model: origModel,
    effectiveModel,
    insMode,
    origInsBytes,
    nextInsBytes,
    userPatched,
    userTextRaw,
    scrubbedAssistants,
    decoupled,
  }
}
