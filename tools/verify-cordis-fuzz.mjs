#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.1 — Cordis 微内核 200 轮随机 Fuzz 取证脚本（真实 API，零假绿）
 * 随机执行挂载/依赖反转/热重载/抛错熔断/卸载，断言零 fiber/service/effect/rootCallback 泄露。
 */
import { createAliceKernel } from '../src/kernel/cordis.mjs'

const ROUNDS = 200
const kernel = createAliceKernel({ log: () => {} })
const rootCleanups0 = kernel.root.cleanupCount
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
  const shouldRejectAsync = !shouldThrow && rand() < 0.15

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
      if (shouldRejectAsync) {
        faultsTriggered++
        return Promise.reject(new Error(`fuzz-async-${i}`))
      }
    },
  }

  const fProv = kernel.root.plugin(hProv, {}, { id: provName })
  kernel.trackFork(fProv)
  const fCons = kernel.root.plugin(hCons, {}, { id: consName })
  kernel.trackFork(fCons)
  kernel.flush()
  await Promise.resolve()

  if (rand() < 0.5) {
    fProv.dispose()
    kernel.untrackFork(provName)
    kernel.flush()
    fCons.dispose()
    kernel.untrackFork(consName)
  } else {
    fCons.dispose()
    kernel.untrackFork(consName)
    fProv.dispose()
    kernel.untrackFork(provName)
  }
  kernel.flush()
}
await new Promise((r) => setTimeout(r, 10))
kernel.flush()

const stats = kernel.getStats()
const leakedEffects = activeHandles.size
const leakedFibers = stats.fibers
const leakedRootCleanups = stats.rootCleanups - rootCleanups0
const ok = faultsTriggered > 0
  && leakedEffects === 0
  && leakedFibers === 0
  && stats.dirtyFibers === 0
  && stats.forks === 0
  && stats.services === 0
  && leakedRootCleanups === 0

console.log('CORDIS_FUZZ_JSON=' + JSON.stringify({
  ok,
  rounds: ROUNDS,
  faultsTriggered,
  leakedEffects,
  leakedFibers,
  leakedDirtyFibers: stats.dirtyFibers,
  leakedForks: stats.forks,
  leakedServices: stats.services,
  leakedRootCleanups,
}))
if (!ok) process.exit(1)
