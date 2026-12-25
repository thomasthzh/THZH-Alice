#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — 隔离性能门禁与延迟归因 (tools/perf-gate.mjs)
 *
 * 严格红线：
 *  - 仅在临时目录 + 随机空闲端口 port: 0 上运行，绝不触碰生产 :50100！
 *  - 使用 monitorEventLoopDelay({ resolution: 1 }) 原始 1ms 直方图，严禁降精度美化 P99！
 *  - 压测负载：61 路并发 SSE 流（含 10% 慢读者）+ 1 路 64MiB 大载荷请求。
 */
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { startAliceProxy } from '../src/proxy.mjs'

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(2))
}

async function runPerfGate() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-v24-perfgate-'))
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'OK_' })}\n\n`)
      const timer = setTimeout(() => {
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'DONE' })}\n\n`)
        res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { model: 'gpt-6.3-astra', status: 'completed', output: [], usage: { input_tokens: 12, output_tokens: 4, output_tokens_details: { reasoning_tokens: 0 } } } })}\n\n`)
      }, 25)
      timer.unref?.()
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const upUrl = `http://127.0.0.1:${upPort}`

  const proxy = startAliceProxy({
    port: 0,
    astraCompatPort: 0,
    disableSignals: true,
    allowSelfReplace: false,
    disableNetworkProbe: true,
    disableTokscale: true,
    stateDir: join(tmpDir, 'state'),
    logDir: join(tmpDir, 'logs'),
    ipcToken: 'perfgate-tok',
    astraUpstream: upUrl,
    openaiUpstream: upUrl,
    proxy: '',
  })
  await new Promise((r) => proxy.once('listening', r))
  const port = proxy.address().port

  const elMonitor = monitorEventLoopDelay({ resolution: 1 })
  elMonitor.enable()
  const ttfts = []
  let completedStreams = 0
  let failedStreams = 0
  const maxP99RedlineMs = Number(process.env.ALICE_PERF_P99_REDLINE_MS || 200)

  const sendSseStream = (idx) => new Promise((resolve) => {
    const isSlowReader = idx % 10 === 0
    const body = Buffer.from(JSON.stringify({
      model: 'gpt-6.3-astra',
      stream: true,
      input: [{ role: 'user', content: [{ type: 'input_text', text: `perf stream ${idx}` }] }],
    }))
    const t0 = performance.now()
    let gotFirst = false
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/backend-api/codex/responses',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        accept: 'text/event-stream',
      },
    }, (res) => {
      res.on('data', () => {
        if (!gotFirst) {
          gotFirst = true
          ttfts.push(performance.now() - t0)
        }
        if (isSlowReader) {
          res.pause()
          setTimeout(() => res.resume(), 15)
        }
      })
      res.on('end', () => {
        if (res.statusCode === 200) completedStreams++
        else failedStreams++
        resolve()
      })
      res.on('error', () => { failedStreams++; resolve() })
    })
    req.on('error', () => { failedStreams++; resolve() })
    req.end(body)
  })

  const sendLarge64MiB = () => new Promise((resolve) => {
    const padSize = 64 * 1024 * 1024
    const head = Buffer.from('{"model":"gpt-6.3-astra","stream":true,"input":[{"role":"user","content":[{"type":"input_text","text":"')
    const tail = Buffer.from('"}]}]}')
    const padLen = Math.max(0, padSize - head.length - tail.length)
    const bigBuf = Buffer.concat([head, Buffer.alloc(padLen, 0x41), tail])
    const t0 = performance.now()
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/backend-api/codex/responses',
      headers: {
        'content-type': 'application/json',
        'content-length': bigBuf.length,
        accept: 'text/event-stream',
      },
    }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode, ms: Math.round(performance.now() - t0) }))
      res.on('error', (err) => resolve({ status: 0, ms: Math.round(performance.now() - t0), error: err?.message }))
    })
    req.on('error', (err) => resolve({ status: 0, ms: Math.round(performance.now() - t0), error: err?.message }))
    req.end(bigBuf)
  })

  try {
    const [_, largeRes] = await Promise.all([
      Promise.all(Array.from({ length: 61 }, (_, i) => sendSseStream(i))),
      sendLarge64MiB(),
    ])
    // Allow microtasks / ledger settlement callbacks to flush cleanly
    await new Promise((r) => setTimeout(r, 80))

    const sortedTtft = ttfts.slice().sort((a, b) => a - b)
    const eventLoopP99Ms = Number((elMonitor.percentile(99) / 1e6).toFixed(2))
    const eventLoopP95Ms = Number((elMonitor.percentile(95) / 1e6).toFixed(2))
    const eventLoopMaxMs = Number((elMonitor.max / 1e6).toFixed(2))
    const ledgerSnap = proxy.requestLedger?.snapshot?.() || { received: 0, settled: 0, inFlight: -1, drift: -1 }

    const report = {
      ok: (
        completedStreams === 61 &&
        failedStreams === 0 &&
        largeRes.status === 200 &&
        ledgerSnap.inFlight === 0 &&
        ledgerSnap.drift === 0 &&
        ledgerSnap.received === ledgerSnap.settled &&
        eventLoopP99Ms <= maxP99RedlineMs
      ),
      resolutionMs: 1,
      concurrency: 61,
      completedStreams,
      failedStreams,
      large64MiBStatus: largeRes.status,
      large64MiBMs: largeRes.ms,
      ttftP50Ms: percentile(sortedTtft, 50),
      ttftP95Ms: percentile(sortedTtft, 95),
      eventLoopP95Ms,
      eventLoopP99Ms,
      eventLoopMaxMs,
      maxP99RedlineMs,
      requestLedger: ledgerSnap,
    }
    console.log('PERF_GATE_JSON=' + JSON.stringify(report))
    if (!report.ok) process.exitCode = 1
  } finally {
    elMonitor.disable()
    try { proxy.closeAllConnections?.() } catch {}
    await new Promise((r) => proxy.close(() => r()))
    try { upstream.closeAllConnections?.() } catch {}
    await new Promise((r) => upstream.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

runPerfGate().catch((err) => {
  console.error('PERF_GATE_FATAL:', err?.stack || err)
  process.exit(1)
})
