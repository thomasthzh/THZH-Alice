/**
 * THZH-Alice Watching v2.0 — Single-Gateway Go Host Supervisor (Attach / Supervise Dual Mode)
 *
 * Strictly enforces MASTER_BLUEPRINT_V2.md §1.1 & P0-07:
 *  - Go Host v2.0 is the SINGLE gateway & identity writer (`127.0.0.1:47821`).
 *  - This supervisor NEVER runs a second JS gateway and NEVER writes `identity.json` or `devices.json`.
 *  - Mode selection:
 *      * `attach`: External Go Host is already healthy on loopback -> attach read/control IPC ONLY.
 *        On `stop()`, NEVER kill or signal the external Go Host!
 *      * `supervise`: No external Host running AND verified `hostBinary` exists AND `autoSpawn` is true ->
 *        spawn Go Host child (`windowsHide: true`, loopback-only args). On `stop()`, terminate ONLY own child
 *        and await its `exit` before resolving `closed`.
 *      * `standby`: Neither external Host nor spawnable binary -> honest `offline` state (zero fake green lights).
 *  - Strict P0-07 lifecycle:
 *      * Monotonic `generation` incremented on start & sealed synchronously on stop.
 *      * Checked after EVERY `await`.
 *      * Fault quarantine after 3 consecutive child crashes within 60s -> requires explicit `recover()` call!
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createWatchingIpcClient } from './ipc-client.mjs'

const QUARANTINE_WINDOW_MS = 60_000
const QUARANTINE_THRESHOLD = 3

export function createHostSupervisor({
  host = '127.0.0.1',
  port = 47821,
  hostBinary = '',
  hostArgs = [],
  autoSpawn = false,
  pollIntervalMs = 5000,
  probeTimeoutMs = 1500,
  spawnImpl = spawn,
  requestImpl = undefined,
  getAuth = null,
  watchingDataDir = '',
  onStateChange = () => {},
  log = () => {},
} = {}) {
  let generation = 0
  let running = false
  let closedPromise = Promise.resolve()
  let resolveClosed = null

  let mode = 'standby' // 'standby' | 'attach' | 'supervise' | 'quarantined'
  let transportState = 'offline' // 'discovered' | 'offline' | 'live-connected'
  let ownedChild = null
  let ownedPid = 0
  let pollTimer = null
  let ipc = null
  let lastHealthAt = 0
  let lastErrorCode = ''
  const crashTimestamps = []

  const emitState = () => {
    try {
      onStateChange(getState())
    } catch {}
  }

  const getState = () => ({
    mode,
    transportState,
    running,
    generation,
    port: Number(port) || 47821,
    ownedPid,
    quarantined: mode === 'quarantined',
    lastHealthAt,
    lastErrorCode,
    activeTimers: pollTimer ? 1 : 0,
    inflightRequests: ipc ? ipc.getInflightCount() : 0,
    hasOwnedChild: Boolean(ownedChild),
  })

  const clearPollTimer = () => {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  const terminateOwnedChild = (childProc) => {
    if (!childProc) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        if (killTimer) clearTimeout(killTimer)
        resolve()
      }
      if (childProc.exitCode !== null || childProc.killed) {
        return done()
      }
      childProc.once('exit', done)
      childProc.once('close', done)
      const killTimer = setTimeout(() => {
        if (process.platform === 'win32' && Number.isInteger(childProc.pid) && childProc.pid > 0) {
          try {
            execFile('taskkill', ['/PID', String(childProc.pid), '/T', '/F'], { windowsHide: true, timeout: 2500 }, () => done())
            return
          } catch {}
        }
        try { childProc.kill('SIGKILL') } catch {}
        done()
      }, 1500)
      killTimer.unref?.()

      try {
        childProc.kill('SIGTERM')
      } catch {
        try { childProc.kill() } catch {}
      }
    })
  }

  const recordCrash = (nowMs = Date.now()) => {
    crashTimestamps.push(nowMs)
    while (crashTimestamps.length > 0 && nowMs - crashTimestamps[0] > QUARANTINE_WINDOW_MS) {
      crashTimestamps.shift()
    }
    if (crashTimestamps.length >= QUARANTINE_THRESHOLD) {
      mode = 'quarantined'
      transportState = 'offline'
      lastErrorCode = 'supervisor_quarantined'
      clearPollTimer()
      log(`WATCHING-SUPERVISOR-QUARANTINED crashes=${crashTimestamps.length}`)
      emitState()
      return true
    }
    return false
  }

  const probeOnce = async (expectedGen) => {
    if (!running || generation !== expectedGen || !ipc) return
    const res = await ipc.probeHealth()
    // P0-07: ALWAYS verify generation after every await!
    if (!running || generation !== expectedGen) return

    if (res.ok) {
      lastHealthAt = Date.now()
      lastErrorCode = ''
      if (ownedChild) {
        mode = 'supervise'
      } else {
        mode = 'attach'
      }
      transportState = 'live-connected'
      emitState()
      return
    }

    lastErrorCode = res.error || 'host_unreachable'
    if (mode === 'quarantined') return

    // If external host went away in attach mode, downgrade honestly to offline
    if (!ownedChild) {
      transportState = 'offline'
      if (autoSpawn && hostBinary && existsSync(hostBinary)) {
        spawnSupervisedChild(expectedGen)
      } else {
        mode = 'standby'
      }
      emitState()
    }
  }

  const spawnSupervisedChild = (expectedGen) => {
    if (!running || generation !== expectedGen || ownedChild || mode === 'quarantined') return
    if (!hostBinary || !existsSync(hostBinary)) return

    try {
      const child = spawnImpl(hostBinary, [...hostArgs], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      ownedChild = child
      ownedPid = Number(child?.pid || 0)
      mode = 'supervise'
      transportState = 'discovered'
      lastErrorCode = ''
      log(`WATCHING-SUPERVISOR-SPAWN pid=${ownedPid} gen=${expectedGen}`)

      child.once('error', () => {
        if (ownedChild === child) {
          ownedChild = null
          ownedPid = 0
        }
        if (generation !== expectedGen || !running) return
        lastErrorCode = 'child_spawn_error'
        transportState = 'offline'
        recordCrash()
        emitState()
      })

      child.once('exit', (code) => {
        if (ownedChild === child) {
          ownedChild = null
          ownedPid = 0
        }
        if (generation !== expectedGen || !running) return
        transportState = 'offline'
        lastErrorCode = `child_exit_${code ?? -1}`
        if (!recordCrash()) {
          mode = 'standby'
        }
        emitState()
      })
    } catch {
      ownedChild = null
      ownedPid = 0
      lastErrorCode = 'child_spawn_throw'
      transportState = 'offline'
      recordCrash()
      emitState()
    }
  }

  const start = async () => {
    await closedPromise
    if (running) return getState()

    const myGen = ++generation
    running = true
    closedPromise = new Promise((r) => { resolveClosed = r })

    ipc = createWatchingIpcClient({
      host,
      port,
      timeoutMs: probeTimeoutMs,
      getAuth,
      watchingDataDir,
      requestImpl,
    })

    if (mode !== 'quarantined') {
      mode = 'standby'
      transportState = 'offline'
    }

    if (pollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        if (generation !== myGen || !running || mode === 'quarantined') return
        void probeOnce(myGen)
      }, Math.max(100, Number(pollIntervalMs) || 5000))
      pollTimer.unref?.()
    }

    await probeOnce(myGen)
    return getState()
  }

  /**
   * Synchronous generation seal + timer/socket abort, followed by async owned-child drain.
   * NEVER kills an externally started Go Host (attach mode)!
   */
  const stop = async () => {
    // Seal generation synchronously BEFORE any await!
    generation++
    running = false
    clearPollTimer()

    const activeIpc = ipc
    ipc = null
    if (activeIpc) activeIpc.close()

    const childToKill = ownedChild
    ownedChild = null
    ownedPid = 0

    if (childToKill) {
      await terminateOwnedChild(childToKill)
    }

    if (mode !== 'quarantined') {
      mode = 'standby'
    }
    transportState = 'offline'
    emitState()

    if (resolveClosed) {
      const fn = resolveClosed
      resolveClosed = null
      fn()
    }
    return getState()
  }

  /** Explicit manual recovery from fault quarantine (P0-07 forbids silent auto-unquarantine). */
  const recover = async () => {
    crashTimestamps.length = 0
    if (mode === 'quarantined') {
      mode = 'standby'
      lastErrorCode = ''
    }
    if (running) {
      const myGen = generation
      clearPollTimer()
      if (pollIntervalMs > 0) {
        pollTimer = setInterval(() => {
          if (generation !== myGen || !running || mode === 'quarantined') return
          void probeOnce(myGen)
        }, Math.max(100, Number(pollIntervalMs) || 5000))
        pollTimer.unref?.()
      }
      await probeOnce(myGen)
    }
    emitState()
    return getState()
  }

  return {
    start,
    stop,
    recover,
    getState,
    getIpc: () => ipc,
    whenClosed: () => closedPromise,
    // Test hook to inspect generation monotonicity
    getGeneration: () => generation,
  }
}
