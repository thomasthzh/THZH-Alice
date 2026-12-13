/**
 * THZH：上吧爱丽丝！v17.2 APEX — 32~128 MiB 零拷贝顶层 JSON 字节级外科改写器
 *
 * 与活体 gpt-6.3-astra 联合设计的低内存大包轻整形算法：
 *  - 超长 Codex 会话（32~128 MiB）体积几乎全部来自 custom_tool_call_output 中的数十 MB base64 截图。
 *  - 严禁对大包执行整包 toString() -> JSON.parse() -> JSON.stringify()（会导致 3~5x 堆峰值放大引发 OOM）。
 *  - 本模块采用纯 Buffer 字节状态机（仅追踪 depth / inString / escape，不把大字符串解码为 JS string）：
 *    1) 在顶层（depth === 1）精确定位 `"instructions"` 字符串值的字节起止区间 `[valStart, valEnd]`；
 *    2) 仅解码该 2~40 KB 的 instructions 字符串并调用 transformFn 注入低熵 astra-frame / 剥离说教块；
 *    3) 用 Buffer.subarray() 零拷贝切片拼接 `[prefix, newInsJsonBuf, suffix]`，数十 MB base64 零解码、零正则扫描！
 *    4) 若顶层不存在 `"instructions"` 字段，则在首 `{` 后直接插入 `"instructions":...,`。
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
 * 仅遍历字节，不分配任何子串！
 */
function scanJsonStringEnd(buf, quoteIdx) {
  const len = buf.length
  let i = quoteIdx + 1
  while (i < len) {
    const b = buf[i]
    if (b === B_BSLASH) {
      i += 2
      continue
    }
    if (b === B_QUOTE) return i
    i++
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
 * 扫描顶层 JSON 对象，返回关键顶层字段的字节定位信息：
 *  - openBraceIdx: 顶层 `{` 偏移
 *  - isEmptyObj: 是否为空 `{}`
 *  - instructionsRange: { valStart, valEnd, isString } | null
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
    return { openBraceIdx, isEmptyObj: true, instructionsRange: null, model: '' }
  }

  let instructionsRange = null
  let model = ''

  while (i < len) {
    while (i < len && isWs(buf[i])) i++
    if (i >= len) return null
    if (buf[i] === B_RBRACE) break
    if (buf[i] !== B_QUOTE) return null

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

    if (keyName === 'instructions' && !instructionsRange) {
      instructionsRange = {
        valStart,
        valEnd,
        isString: buf[valStart] === B_QUOTE,
      }
    } else if (keyName === 'model' && !model && buf[valStart] === B_QUOTE && (valEnd - valStart) <= 128) {
      try { model = JSON.parse(buf.toString('utf8', valStart, valEnd)) } catch {}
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

  return { openBraceIdx, isEmptyObj: false, instructionsRange, model }
}

/**
 * 零拷贝字节级改写顶层 `instructions`（专为 32~128 MiB 超大 Codex 请求设计）：
 *  - 只解码原 `instructions`（通常 2~40 KB），几十 MB 的 `input` 阵营保持原始 Buffer.subarray() 零解析！
 *  - 若 transformFn 返回的新文本与原文本相同，则直接返回原 buf（0 额外分配）。
 *  - 安全护栏：原 instructions 超过 256 KB 或 JSON 非法时自动安全回退原包，绝不破坏请求。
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
