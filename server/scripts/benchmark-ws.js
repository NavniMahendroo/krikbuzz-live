import assert from 'node:assert/strict'
import http from 'node:http'
import { performance } from 'node:perf_hooks'
import { WebSocket } from 'ws'
import { createApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'
import { DEMO_MATCH_ID, ensureDemoMatch } from '../src/services/demoSimulator.js'
import { createMatchEventBus } from '../src/services/matchEventBus.js'
import { recordDelivery } from '../src/services/matchService.js'
import { createMatchWebSocketServer } from '../src/ws/wsServer.js'

const CLIENT_COUNT = 50
const EVENT_COUNT = 20
const DISCONNECT_COUNT = 10
const DISCONNECT_AFTER_SEQ = 10
const LATENCY_SLA_MS = 1000

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

function connectClient(wsUrl) {
  const received = []
  let resolveReady
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve
    setTimeout(() => reject(new Error('WS ready timeout')), 5000)
  })

  const ws = new WebSocket(wsUrl)
  ws.on('message', (data) => {
    const now = performance.now()
    const msg = JSON.parse(data.toString())
    if (msg.type === 'replay_complete') {
      resolveReady()
      return
    }
    if (msg.type === 'ball') {
      received.push({ seq: msg.seq, replayed: msg.replayed, receivedAt: now })
    }
  })

  return { ws, received, ready }
}

async function runBenchmark() {
  const config = parseEnv({
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    JWT_SECRET: 'benchmark-only-jwt-secret-at-least-32-chars',
  })
  const db = openDatabase(':memory:')
  runMigrations(db)
  ensureDemoMatch(db)

  const matchEventBus = createMatchEventBus()
  const app = createApp({
    db,
    config,
    options: {
      matchEventBus,
      attachCommentaryWorker: false,
    },
  })
  const server = http.createServer(app)
  const wsServer = createMatchWebSocketServer({
    db,
    matchEventBus,
    wsTicketService: app.locals.wsTicketService,
    config,
  })
  wsServer.attach(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const wsBase = `ws://127.0.0.1:${port}`

  const emitTimes = new Map()
  const clients = []

  try {
    // 1. Connect 50 concurrent clients
    for (let i = 0; i < CLIENT_COUNT; i += 1) {
      clients.push(connectClient(`${wsBase}/ws?matchId=${DEMO_MATCH_ID}&since=0`))
    }
    await Promise.all(clients.map((c) => c.ready))

    // 2. Emit first 10 live deliveries to all 50 clients
    for (let seq = 1; seq <= DISCONNECT_AFTER_SEQ; seq += 1) {
      emitTimes.set(seq, performance.now())
      recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: seq % 2 === 0 ? 4 : 1 }, { matchEventBus })
      await new Promise((r) => setTimeout(r, 40))
    }

    // 3. Disconnect 10 clients mid-match to test reconnect replay
    const reconnectingClients = clients.slice(0, DISCONNECT_COUNT)
    for (const c of reconnectingClients) {
      c.ws.close()
    }
    await new Promise((r) => setTimeout(r, 80))

    // 4. Emit remaining 10 deliveries while 40 clients stay live
    for (let seq = DISCONNECT_AFTER_SEQ + 1; seq <= EVENT_COUNT; seq += 1) {
      emitTimes.set(seq, performance.now())
      recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: seq % 3 === 0 ? 6 : 2 }, { matchEventBus })
      await new Promise((r) => setTimeout(r, 40))
    }

    // Wait briefly for in-flight live frames to settle
    await new Promise((r) => setTimeout(r, 150))

    // 5. Reconnect the 10 disconnected clients with since=10
    const reconnected = []
    for (let i = 0; i < DISCONNECT_COUNT; i += 1) {
      const c = connectClient(`${wsBase}/ws?matchId=${DEMO_MATCH_ID}&since=${DISCONNECT_AFTER_SEQ}`)
      reconnected.push(c)
    }
    await Promise.all(reconnected.map((c) => c.ready))

    // 6. Verify sequence integrity & calculate live fanout latencies
    const liveClients = clients.slice(DISCONNECT_COUNT)
    const latencies = []
    let gaps = 0
    let duplicates = 0
    let missing = 0

    const expectedAll = Array.from({ length: EVENT_COUNT }, (_, i) => i + 1)
    for (const c of liveClients) {
      const seqs = c.received.map((r) => r.seq)
      if (seqs.length !== expectedAll.length) missing += Math.max(0, expectedAll.length - seqs.length)
      const seen = new Set()
      for (let i = 0; i < seqs.length; i += 1) {
        if (seen.has(seqs[i])) duplicates += 1
        seen.add(seqs[i])
        if (i > 0 && seqs[i] !== seqs[i - 1] + 1) gaps += 1
      }
      assert.deepEqual(seqs, expectedAll)
      for (const item of c.received) {
        const emitAt = emitTimes.get(item.seq)
        latencies.push(item.receivedAt - emitAt)
      }
    }

    const expectedReplay = Array.from(
      { length: EVENT_COUNT - DISCONNECT_AFTER_SEQ },
      (_, i) => DISCONNECT_AFTER_SEQ + 1 + i,
    )
    for (const c of reconnected) {
      const seqs = c.received.map((r) => r.seq)
      assert.deepEqual(seqs, expectedReplay)
      assert.ok(c.received.every((r) => r.replayed === true))
    }

    latencies.sort((a, b) => a - b)
    const avg = latencies.reduce((sum, v) => sum + v, 0) / latencies.length
    const max = latencies[latencies.length - 1]
    const p50 = percentile(latencies, 50)
    const p95 = percentile(latencies, 95)
    const p99 = percentile(latencies, 99)
    const passedSla = max < LATENCY_SLA_MS && gaps === 0 && duplicates === 0 && missing === 0

    console.log(
      JSON.stringify(
        {
          clientsTotal: CLIENT_COUNT,
          clientsContinuousLive: liveClients.length,
          clientsReconnected: reconnected.length,
          eventsEmitted: EVENT_COUNT,
          liveFramesMeasured: latencies.length,
          replayedFramesVerified: reconnected.length * expectedReplay.length,
          gaps,
          duplicates,
          missing,
          latencyMs: {
            min: Number(latencies[0].toFixed(2)),
            avg: Number(avg.toFixed(2)),
            p50: Number(p50.toFixed(2)),
            p95: Number(p95.toFixed(2)),
            p99: Number(p99.toFixed(2)),
            max: Number(max.toFixed(2)),
          },
          slaLimitMs: LATENCY_SLA_MS,
          passed: passedSla,
        },
        null,
        2,
      ),
    )

    assert.equal(passedSla, true)

    for (const c of [...liveClients, ...reconnected]) {
      c.ws.close()
    }
  } finally {
    await wsServer.close()
    await new Promise((resolve) => server.close(resolve))
    db.close()
  }
}

runBenchmark().catch((err) => {
  console.error('BENCHMARK_FAILED:', err)
  process.exit(1)
})
