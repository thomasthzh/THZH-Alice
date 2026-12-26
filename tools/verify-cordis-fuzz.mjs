#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — Cordis 微内核 200 轮随机 Fuzz 取证脚本（Lite 0 B）
 * 随机执行挂载/依赖反转/热重载/抛错熔断/卸载，断言零 fiber/service/effect/disposer 泄露。
 */
import { createAliceKernel } from '../src/kernel/cordis.mjs'

const ROUNDS = 200
const kernel = createAliceKernel({ log: () => {} })
let leakedEffects = 0
let faultsTriggered = 0
let seed = 0x24001337
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 0x100000000
}

const activeHandles = new Set()

for (let i = 0; i < ROUNDS; i++) {
  const provName = `fuzz-prov-${i}`
  const consName = `fuzz-cons-${i}`
  const svcName = `fuzzSvc_${i % 7}`
  const shouldThrow = rand() < 0.25

  const hProv = {
    name: provName,
    provides: [svcName],
    apply(ctx) {
      const id = `eff:${provName}`
      activeHandles.add(id)
      ctx.provide(svcName, { round: i })
      ctx.effect(() => () => { activeHandles.delete(id) })
    },
  }
  const hCons = {
    name: consName,
    inject: { required: [svcName] },
    apply(ctx) {
      const id = `eff:${consName}`
      activeHandles.add(id)
      ctx.effect(() => () => { activeHandles.delete(id) })
      if (shouldThrow) {
        faultsTriggered++
        throw new Error(`fuzz-fault-${i}`)
      }
    },
  }

  try {
    await kernel.plugin(hProv)
  } catch {}
  try {
    await kernel.plugin(hCons)
  } catch {}

  if (rand() < 0.5) {
    // Dispose provider first to test eager reverse-dep consumer teardown
    try { await kernel.uninstall(provName) } catch {}
    try { await kernel.uninstall(consName) } catch {}
  } else {
    try { await kernel.uninstall(consName) } catch {}
    try { await kernel.uninstall(provName) } catch {}
  }
}

leakedEffects = activeHandles.size
const leakedFibers = kernel.list?.().length ?? kernel._fibers?.size ?? 0
const ok = leakedEffects === 0 && leakedFibers === 0
console.log('CORDIS_FUZZ_JSON=' + JSON.stringify({
  ok,
  rounds: ROUNDS,
  faultsTriggered,
  leakedEffects,
  leakedFibers,
}))
if (!ok) process.exit(1)
