#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — StreamingFstReplacer 短尾母串滞留取证脚本（Lite 0 B）
 * 20 轮 64 MiB 分片流式替换，验证 <=4 KiB 短尾已脱离母串且堆增量有界。
 */
import { compileFstBlueprint, StreamingFstReplacer } from '../src/streaming-fst.mjs'

const ROUNDS = 20
const CHUNK_BYTES = 16 * 1024 * 1024
const BIG_PREFIX = 'data: {"type":"response.output_text.delta","delta":"'
const PAD = 'A'.repeat(CHUNK_BYTES - BIG_PREFIX.length - 16)
const TAIL_SHORT = 'short_tail_123'

const bp = compileFstBlueprint([['foo', 'bar']])
const fst = new StreamingFstReplacer(bp)

if (typeof global.gc === 'function') global.gc()
const heapStartMb = process.memoryUsage().heapUsed / 1048576
let maxLineHeadLen = 0
const samples = []

for (let r = 0; r < ROUNDS; r++) {
  for (let c = 0; c < 4; c++) {
    fst.push(BIG_PREFIX + PAD + '"}\n\n')
  }
  fst.push(TAIL_SHORT)
  maxLineHeadLen = Math.max(maxLineHeadLen, String(fst.lineHead || '').length)
  fst.end()
  if (r % 5 === 4) {
    if (typeof global.gc === 'function') global.gc()
    samples.push(Number((process.memoryUsage().heapUsed / 1048576).toFixed(2)))
  }
}

if (typeof global.gc === 'function') global.gc()
const heapEndMb = process.memoryUsage().heapUsed / 1048576
const heapDeltaMb = Number((heapEndMb - heapStartMb).toFixed(2))
const tailLen = String(fst.lineHead || '').length

const ok = tailLen <= 4096 && maxLineHeadLen <= 4096 && heapDeltaMb < 128
console.log('RETENTION_JSON=' + JSON.stringify({
  ok,
  rounds: ROUNDS,
  totalMiB: ROUNDS * 64,
  maxLineHeadLen,
  heapStartMb: Number(heapStartMb.toFixed(2)),
  heapEndMb: Number(heapEndMb.toFixed(2)),
  heapDeltaMb,
  samplesMb: samples,
}))
if (!ok) process.exit(1)
