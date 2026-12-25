#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — Streaming FST 100,000 次随机 UTF-8 字节边界 Fuzz 门禁
 *
 * 覆盖：ASCII、2B 拉丁/西里尔、3B CJK + 空格折叠、4B 代理对（🚀/𠮷/🧪）、
 * 重叠规则字典（含 astral 键）、嵌套括号/引号宏、#define 非调用保护、SSE 分帧跨字节切分。
 */
import { StringDecoder } from 'node:string_decoder'
import {
  compileFstBlueprint,
  createFastSseFstTransformer,
  StreamingFstReplacer,
} from '../src/streaming-fst.mjs'

function makeRng(seed = 0x2405_B2F1) {
  let x = seed >>> 0
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return x >>> 0
  }
}

const TOKENS = [
  'alpha',
  'alphabet',
  'ab',
  'abc',
  'bc',
  '你好',
  '你好 世界',
  '测试，  开始',
  '🚀',
  '𠮷野',
  '🧪lab',
  'privé',
  'Привет',
  'MEM_GUARD(a, sizeof(int), "x,y")',
  'MEM_GUARD(foo(bar), "\\")", 0)',
  'MEM_GUARD(a, b, c);',
  '#define MEM_GUARD(x, y, z) noop\n',
  'plain ',
  '   ',
  '中  文',
  '字，  词',
  '\n',
  'Z',
]

function runFuzz() {
  const t0 = Date.now()
  const rng = makeRng()
  const bp = compileFstBlueprint(
    [
      ['alphabet', 'ALPHABET'],
      ['alpha', 'ALPHA'],
      ['abc', 'X'],
      ['ab', 'Y'],
      ['你好', 'HELLO'],
      ['🚀', 'ROCKET'],
      ['𠮷野', 'YOSHINO'],
      ['🧪', 'LAB'],
      ['privé', 'PRIVATE'],
      ['Привет', 'HI'],
    ],
    {
      MEM_GUARD: (args) => `GUARD[${args.join('|')}]`,
    },
    { cleanCjkSpaces: true },
  )

  const totalCases = 100_000
  let mismatches = 0
  const sampleFailures = []

  // Pre-build 256 varied UTF-8 corpus buffers and fuzz random split points across 100,000 cases
  const corpus = Array.from({ length: 256 }, (_, idx) => {
    const segCount = 4 + (rng() % 7)
    let text = ''
    for (let s = 0; s < segCount; s++) {
      text += TOKENS[(rng() + idx) % TOKENS.length]
    }
    const buf = Buffer.from(text, 'utf8')
    const expected = StreamingFstReplacer.runOnce(bp, text)
    return { text, buf, expected }
  })

  for (let c = 0; c < totalCases; c++) {
    const item = corpus[c & 255]
    const buf = item.buf
    const len = buf.length
    const splits = 1 + (rng() % Math.min(6, Math.max(1, len)))
    const cuts = []
    for (let s = 0; s < splits; s++) cuts.push(rng() % (len + 1))
    cuts.sort((a, b) => a - b)

    const dec = new StringDecoder('utf8')
    const rep = new StreamingFstReplacer(bp)
    let actual = ''
    let prev = 0
    for (let s = 0; s < cuts.length; s++) {
      const next = cuts[s]
      if (next > prev) {
        actual += rep.push(dec.write(buf.subarray(prev, next)))
        prev = next
      }
    }
    if (prev < len) actual += rep.push(dec.write(buf.subarray(prev)))
    const remUtf8 = dec.end()
    if (remUtf8) actual += rep.push(remUtf8)
    actual += rep.end()

    if (actual !== item.expected) {
      mismatches++
      if (sampleFailures.length < 3) {
        sampleFailures.push({
          case: c,
          cuts,
          text: item.text,
          expected: item.expected,
          actual,
        })
      }
    }
  }

  // SSE fast-path byte-split fuzz (2,000 cases with 4-byte emoji + CJK across chunk boundaries)
  const sseCases = 2_000
  let sseMismatches = 0
  const sseSample = Buffer.from(
    [
      'data: {"type":"response.output_text.delta","delta":"prefix 🚀 "}',
      '',
      'data: {"type":"response.output_text.delta","delta":"𠮷"}',
      '',
      'data: {"type":"response.output_text.delta","delta":"野 你"}',
      '',
      'data: {"type":"response.output_text.delta","delta":"好   世界 alphabet"}',
      '',
      'data: {"type":"response.completed","response":{"status":"completed"}}',
      '',
      '',
    ].join('\n'),
    'utf8',
  )
  const sseRef = createFastSseFstTransformer(bp, 'responses')
  const sseRefOut = sseRef.transformSseChunk(sseSample).toString('utf8') + sseRef.flush().toString('utf8')
  const extractDeltas = (sseText) => {
    let joined = ''
    for (const ln of sseText.split('\n')) {
      if (!ln.startsWith('data:')) continue
      try {
        const j = JSON.parse(ln.slice(5).trim())
        if (typeof j.delta === 'string') joined += j.delta
      } catch {}
    }
    return joined
  }
  const refJoined = extractDeltas(sseRefOut)

  for (let c = 0; c < sseCases; c++) {
    const tr = createFastSseFstTransformer(bp, 'responses')
    let pos = 0
    let out = ''
    while (pos < sseSample.length) {
      const step = 1 + (rng() % 17)
      out += tr.transformSseChunk(sseSample.subarray(pos, Math.min(sseSample.length, pos + step))).toString('utf8')
      pos += step
    }
    out += tr.flush().toString('utf8')
    if (extractDeltas(out) !== refJoined) {
      sseMismatches++
      if (sampleFailures.length < 3) {
        sampleFailures.push({ sseCase: c, expected: refJoined, actual: extractDeltas(out) })
      }
    }
  }

  const elapsedMs = Date.now() - t0
  const ok = mismatches === 0 && sseMismatches === 0
  console.log('FST_FUZZ_JSON=' + JSON.stringify({
    cases: totalCases,
    mismatches,
    sseCases,
    sseMismatches,
    elapsedMs,
    ok,
    ...(sampleFailures.length ? { sampleFailures } : {}),
  }))
  if (!ok) process.exit(1)
}

runFuzz()
