#!/usr/bin/env node
/**
 * THZH：上吧爱丽丝！v24.0 — 隔离性能门禁与延迟归因 (tools/perf-gate.mjs)
 *
 * Phase 5B-1 严格红线：
 *  - 仅在临时目录 + 随机空闲端口 port: 0 上运行，绝不触碰生产 :50100！
 *  - mock upstream 与 61 并发 SSE + 64MiB 压测发生器全部隔离在独立 Worker 线程，
 *    确保 monitorEventLoopDelay({ resolution: 1 }) 100% 仅测量 Alice 代理主线程事件循环！
 *  - 传入空临时会话目录隔离雷达扫描，杜绝触碰宿主机历史会话。
 *  - 默认 P99 红线：<= 20ms（严禁降精度或放宽验收）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'
import { startAliceProxy } from '../src/proxy.mjs'

const WORKER_SCRIPT = `
const { createServer, request: httpRequest } = require('node:http');
const { performance } = require('node:perf_hooks');
const { parentPort, workerData } = require('node:worker_threads');

const { concurrency } = workerData;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

const upstream = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    res.write('event: response.output_text.delta\\ndata: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'OK_' }) + '\\n\\n');
    const timer = setTimeout(() => {
      res.write('event: response.output_text.delta\\ndata: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'DONE' }) + '\\n\\n');
      res.end('event: response.completed\\ndata: ' + JSON.stringify({ type: 'response.completed', response: { model: 'gpt-6.3-astra', status: 'completed', output: [], usage: { input_tokens: 12, output_tokens: 4, output_tokens_details: { reasoning_tokens: 0 } } } }) + '\\n\\n');
    }, 25);
    if (timer.unref) timer.unref();
  });
});

upstream.listen(0, '127.0.0.1', () => {
  parentPort.postMessage({ type: 'upstream_ready', upPort: upstream.address().port });
});

parentPort.on('message', async (msg) => {
  if (msg.type === 'close') {
    try { upstream.closeAllConnections && upstream.closeAllConnections(); } catch {}
    upstream.close(() => process.exit(0));
    return;
  }
  if (msg.type !== 'go') return;
  try {
    const port = msg.port;
    const padSize = 64 * 1024 * 1024;
    const head = Buffer.from('{"model":"gpt-6.3-astra","stream":true,"input":[{"role":"user","content":[{"type":"input_text","text":"');
    const tail = Buffer.from('"}]}]}');
    const padLen = Math.max(0, padSize - head.length - tail.length);
    const bigBuf = Buffer.concat([head, Buffer.alloc(padLen, 0x41), tail]);

    const ttfts = [];
    let completedStreams = 0;
    let failedStreams = 0;

    const sendSseStream = (idx) => new Promise((resolve) => {
      const isSlowReader = idx % 10 === 0;
      const body = Buffer.from(JSON.stringify({
        model: 'gpt-6.3-astra',
        stream: true,
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'perf stream ' + idx }] }],
      }));
      const t0 = performance.now();
      let gotFirst = false;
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
            gotFirst = true;
            ttfts.push(performance.now() - t0);
          }
          if (isSlowReader) {
            res.pause();
            setTimeout(() => res.resume(), 15);
          }
        });
        res.on('end', () => {
          if (res.statusCode === 200) completedStreams++;
          else failedStreams++;
          resolve();
        });
        res.on('error', () => { failedStreams++; resolve(); });
      });
      req.on('error', () => { failedStreams++; resolve(); });
      req.end(body);
    });

    const sendLarge64MiB = () => new Promise((resolve) => {
      const t0 = performance.now();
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
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, ms: Math.round(performance.now() - t0) }));
        res.on('error', (err) => resolve({ status: 0, ms: Math.round(performance.now() - t0), error: err && err.message }));
      });
      req.on('error', (err) => resolve({ status: 0, ms: Math.round(performance.now() - t0), error: err && err.message }));
      req.end(bigBuf);
    });

    parentPort.postMessage({ type: 'ready' });
    let pollingActive = true;
    let pollCount = 0;
    const pollLoop = (async () => {
      while (pollingActive) {
        await new Promise((r) => {
          const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/__alice/healthz' }, (res) => { res.resume(); res.on('end', r); });
          req.on('error', r);
          req.end();
        });
        await new Promise((r) => {
          const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/__alice/tasks' }, (res) => { res.resume(); res.on('end', r); });
          req.on('error', r);
          req.end();
        });
        pollCount++;
        await new Promise((r) => setTimeout(r, 200));
      }
    })();
    const [, largeRes] = await Promise.all([
      Promise.all(Array.from({ length: concurrency }, (_, i) => sendSseStream(i))),
      sendLarge64MiB(),
    ]);
    pollingActive = false;
    await pollLoop;
    const sortedTtft = ttfts.slice().sort((a, b) => a - b);
    parentPort.postMessage({
      type: 'done',
      completedStreams,
      failedStreams,
      largeRes,
      pollCount,
      ttftP50Ms: percentile(sortedTtft, 50),
      ttftP95Ms: percentile(sortedTtft, 95),
    });
  } catch (err) {
    parentPort.postMessage({ type: 'error', error: String(err && (err.stack || err)) });
  }
});
`

async function runPerfGate() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'thzh-v24-perfgate-'))
  const concurrency = 61
  const maxP99RedlineMs = Number(process.env.ALICE_PERF_P99_REDLINE_MS || 20)
  const worker = new Worker(WORKER_SCRIPT, { eval: true, workerData: { concurrency } })
  const elMonitor = monitorEventLoopDelay({ resolution: 1 })
  let gcCount = 0
  let gcTotalMs = 0
  const gcObs = new PerformanceObserver((list) => {
    for (const ent of list.getEntries()) {
      gcCount++
      gcTotalMs += ent.duration
    }
  })
  gcObs.observe({ entryTypes: ['gc'] })
  let proxy = null

  try {
    const upPort = await new Promise((resolve, reject) => {
      const onMsg = (msg) => {
        if (msg?.type === 'upstream_ready') { worker.off('message', onMsg); resolve(msg.upPort) }
      }
      worker.on('message', onMsg)
      worker.once('error', reject)
    })
    const upUrl = `http://127.0.0.1:${upPort}`

    proxy = startAliceProxy({
      port: 0,
      astraCompatPort: 0,
      disableSignals: true,
      allowSelfReplace: false,
      disableNetworkProbe: true,
      disableTokscale: true,
      stateDir: join(tmpDir, 'state'),
      logDir: join(tmpDir, 'logs'),
      brainDir: join(tmpDir, 'empty-brain'),
      convDir: join(tmpDir, 'empty-conv'),
      codexSessionsDir: join(tmpDir, 'empty-codex'),
      minimaxSessionsDir: join(tmpDir, 'empty-mm'),
      dshSessionsDir: join(tmpDir, 'empty-dsh'),
      ipcToken: 'perfgate-tok',
      astraUpstream: upUrl,
      openaiUpstream: upUrl,
      proxy: '',
    })
    await new Promise((r) => proxy.once('listening', r))
    const port = proxy.address().port

    const loadResult = await new Promise((resolve, reject) => {
      worker.on('message', (msg) => {
        if (msg?.type === 'ready') {
          elMonitor.enable()
        } else if (msg?.type === 'done') {
          resolve(msg)
        } else if (msg?.type === 'error') {
          reject(new Error(msg.error || 'load-gen-error'))
        }
      })
      worker.once('error', reject)
      worker.postMessage({ type: 'go', port })
    })

    await new Promise((r) => setTimeout(r, 80))

    const eventLoopP99Ms = Number((elMonitor.percentile(99) / 1e6).toFixed(2))
    const eventLoopP95Ms = Number((elMonitor.percentile(95) / 1e6).toFixed(2))
    const eventLoopMaxMs = Number((elMonitor.max / 1e6).toFixed(2))
    const ledgerSnap = proxy.requestLedger?.snapshot?.() || { received: 0, settled: 0, inFlight: -1, drift: -1 }
    const workerPoolStats = proxy.workerPool?.getStats?.() || null
    const copiedTransfers = Number(workerPoolStats?.copiedTransfers || 0)

    const report = {
      ok: (
        loadResult.completedStreams === concurrency &&
        loadResult.failedStreams === 0 &&
        loadResult.largeRes.status === 200 &&
        copiedTransfers === 0 &&
        ledgerSnap.inFlight === 0 &&
        ledgerSnap.drift === 0 &&
        ledgerSnap.received === ledgerSnap.settled &&
        eventLoopP99Ms <= maxP99RedlineMs
      ),
      resolutionMs: 1,
      concurrency,
      completedStreams: loadResult.completedStreams,
      failedStreams: loadResult.failedStreams,
      pollCount: loadResult.pollCount || 0,
      large64MiBStatus: loadResult.largeRes.status,
      large64MiBMs: loadResult.largeRes.ms,
      ttftP50Ms: loadResult.ttftP50Ms,
      ttftP95Ms: loadResult.ttftP95Ms,
      eventLoopP95Ms,
      eventLoopP99Ms,
      eventLoopMaxMs,
      maxP99RedlineMs,
      gcCount,
      gcTotalMs: Number(gcTotalMs.toFixed(2)),
      copiedTransfers,
      requestLedger: ledgerSnap,
      workerPoolStats,
    }
    console.log('PERF_GATE_JSON=' + JSON.stringify(report))
    if (!report.ok) process.exitCode = 1
  } finally {
    gcObs.disconnect()
    elMonitor.disable()
    try { worker.postMessage({ type: 'close' }) } catch {}
    await worker.terminate().catch(() => {})
    if (proxy) {
      try { proxy.closeAllConnections?.() } catch {}
      await new Promise((r) => proxy.close(() => r()))
    }
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

runPerfGate().catch((err) => {
  console.error('PERF_GATE_FATAL:', err?.stack || err)
  process.exit(1)
})
