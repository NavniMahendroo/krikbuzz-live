import assert from 'node:assert/strict'
import http from 'node:http'
import { afterEach, describe, it } from 'node:test'
import { WebSocket } from 'ws'
import { createApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'
import { seedDatabase } from '../src/db/seed.js'
import {
  DEMO_MATCH_ID,
  createDemoSimulator,
  ensureDemoMatch,
} from '../src/services/demoSimulator.js'
import { createMatchEventBus } from '../src/services/matchEventBus.js'
import { recordDelivery, restartDemoMatchCycle } from '../src/services/matchService.js'
import { createMatchWebSocketServer } from '../src/ws/wsServer.js'

const cleanup = []

afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop()
    await fn()
  }
})

async function setupServer() {
  const config = parseEnv({
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    JWT_SECRET: 'compliance-test-jwt-secret-at-least-32-chars',
  })
  const db = openDatabase(':memory:')
  runMigrations(db)
  seedDatabase(db)
  const matchEventBus = createMatchEventBus()
  const app = createApp({
    db,
    config,
    options: {
      matchEventBus,
      attachCommentaryWorker: false,
      auth: { bcryptRounds: 4 },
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
  const baseUrl = `http://127.0.0.1:${port}`
  const wsBase = `ws://127.0.0.1:${port}`

  cleanup.push(async () => {
    await wsServer.close()
    await new Promise((resolve) => server.close(resolve))
    db.close()
  })

  return { db, config, matchEventBus, baseUrl, wsBase }
}

describe('Competition contract compliance: WS ball type, match leaderboard, demo simulator', () => {
  it('emits {"type":"ball","seq":...} for live and replayed balls and keeps type:"event" for non-ball lifecycle events', async () => {
    const { db, matchEventBus, wsBase } = await setupServer()
    const messages = []

    const ws = new WebSocket(`${wsBase}/ws?matchId=${DEMO_MATCH_ID}&since=0`)
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())))
    cleanup.push(async () => ws.close())
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })

    await new Promise((resolve) => {
      const check = () => {
        if (messages.some((m) => m.type === 'replay_complete')) resolve()
        else setTimeout(check, 10)
      }
      check()
    })

    // Emit 2 live ball deliveries
    recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: 4 }, { matchEventBus })
    recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus })

    await new Promise((resolve) => {
      const check = () => {
        if (messages.filter((m) => m.type === 'ball').length >= 2) resolve()
        else setTimeout(check, 10)
      }
      check()
    })

    const liveBalls = messages.filter((m) => m.type === 'ball')
    assert.equal(liveBalls.length, 2)
    assert.deepEqual(
      liveBalls.map((b) => b.seq),
      [1, 2],
    )
    assert.equal(liveBalls[0].eventType, 'ball')
    assert.equal(liveBalls[0].replayed, false)
    assert.equal(liveBalls[0].matchId, DEMO_MATCH_ID)

    // Reconnect from seq=0 and verify replayed balls also use type:"ball"
    const replayed = []
    const ws2 = new WebSocket(`${wsBase}/ws?matchId=${DEMO_MATCH_ID}&since=0`)
    ws2.on('message', (data) => replayed.push(JSON.parse(data.toString())))
    cleanup.push(async () => ws2.close())
    await new Promise((resolve, reject) => {
      ws2.once('open', resolve)
      ws2.once('error', reject)
    })

    await new Promise((resolve) => {
      const check = () => {
        if (replayed.some((m) => m.type === 'replay_complete')) resolve()
        else setTimeout(check, 10)
      }
      check()
    })

    const replayBalls = replayed.filter((m) => m.type === 'ball')
    assert.deepEqual(
      replayBalls.map((b) => b.seq),
      [1, 2],
    )
    assert.equal(replayBalls[0].replayed, true)

    // Trigger restart lifecycle event (non-ball) -> must remain type:"event", eventType:"match_started"
    restartDemoMatchCycle(db, DEMO_MATCH_ID, { matchEventBus })
    await new Promise((resolve) => {
      const check = () => {
        if (messages.some((m) => m.type === 'event' && m.eventType === 'match_started')) resolve()
        else setTimeout(check, 10)
      }
      check()
    })
    const restartEvent = messages.find((m) => m.type === 'event' && m.eventType === 'match_started')
    assert.equal(restartEvent.seq, 3)
    assert.equal(restartEvent.payload.restarted, true)
  })

  it('serves GET /api/matches/:id/leaderboard matching GET /api/leaderboard?matchId=:id and validates errors', async () => {
    const { db, baseUrl, matchEventBus } = await setupServer()

    // Unknown match -> 404
    const notFound = await fetch(`${baseUrl}/api/matches/does-not-exist/leaderboard`)
    assert.equal(notFound.status, 404)

    // Invalid limit -> 400
    const badLimit = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/leaderboard?limit=0`)
    assert.equal(badLimit.status, 400)

    const dupLimit = await fetch(
      `${baseUrl}/api/matches/${DEMO_MATCH_ID}/leaderboard?limit=5&limit=10`,
    )
    assert.equal(dupLimit.status, 400)

    // Empty leaderboard -> 200 with empty entries
    const emptyRes = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/leaderboard`)
    assert.equal(emptyRes.status, 200)
    const emptyBody = await emptyRes.json()
    assert.equal(emptyBody.scope, 'match')
    assert.equal(emptyBody.matchId, DEMO_MATCH_ID)
    assert.deepEqual(emptyBody.entries, [])
    assert.equal(emptyBody.totalEntries, 0)

    // Sign up fan, predict over 1 (6-10), bowl 6x1 run = 6 runs -> exact hit (10 pts)
    const signup = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'lb-alias-fan@example.com',
        name: 'Alias Fan',
        password: 'StrongPassword123!',
      }),
    })
    assert.equal(signup.status, 201)
    const { token } = await signup.json()

    const pred = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    })
    assert.equal(pred.status, 201)

    for (let i = 0; i < 6; i += 1) {
      recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus })
    }

    const matchLbRes = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/leaderboard?limit=10`)
    assert.equal(matchLbRes.status, 200)
    const matchLb = await matchLbRes.json()

    const globalLbRes = await fetch(`${baseUrl}/api/leaderboard?matchId=${DEMO_MATCH_ID}&limit=10`)
    assert.equal(globalLbRes.status, 200)
    const globalLb = await globalLbRes.json()

    assert.deepEqual(matchLb, globalLb)
    assert.equal(matchLb.entries.length, 1)
    assert.equal(matchLb.entries[0].rank, 1)
    assert.equal(matchLb.entries[0].totalPoints, 10)
    assert.equal(matchLb.entries[0].exactCount, 1)
    assert.equal('email' in matchLb.entries[0], false)
  })

  it('never enables demo simulator in NODE_ENV=test and respects config bounds', () => {
    const testCfg = parseEnv({ NODE_ENV: 'test', DEMO_SIMULATOR_ENABLED: 'true' })
    assert.equal(testCfg.demoSimulatorEnabled, false)

    const devCfg = parseEnv({ NODE_ENV: 'development' })
    assert.equal(devCfg.demoSimulatorEnabled, true)
    assert.equal(devCfg.demoSimulatorIntervalMs, 2500)

    const disabledDev = parseEnv({ NODE_ENV: 'development', DEMO_SIMULATOR_ENABLED: 'false' })
    assert.equal(disabledDev.demoSimulatorEnabled, false)

    assert.throws(
      () => parseEnv({ NODE_ENV: 'development', DEMO_SIMULATOR_INTERVAL_MS: '5000' }),
      /DEMO_SIMULATOR_INTERVAL_MS/,
    )
  })

  it('demo simulator ticks cleanly, prevents duplicate starts, restarts completed cycles preserving match_events history, and stops cleanly', async () => {
    const db = openDatabase(':memory:')
    runMigrations(db)
    const matchEventBus = createMatchEventBus()
    cleanup.push(async () => db.close())

    const firstEnsure = ensureDemoMatch(db)
    assert.equal(firstEnsure.created, true)
    const secondEnsure = ensureDemoMatch(db)
    assert.equal(secondEnsure.created, false)

    const demoPlayers = db
      .prepare('SELECT COUNT(*) AS c FROM players WHERE match_id = ?')
      .get(DEMO_MATCH_ID).c
    assert.equal(demoPlayers, 22)

    const emitted = []
    const unsub = matchEventBus.onAny((ev) => emitted.push(ev))
    cleanup.push(async () => unsub())

    const sim = createDemoSimulator({ db, matchEventBus, intervalMs: 2500, rng: () => 0.4 })
    const start1 = sim.start()
    assert.equal(start1.started, true)
    const start2 = sim.start()
    assert.equal(start2.started, false)
    assert.equal(start2.reason, 'already_running')

    // Tick 2 automated deliveries + 1 manual delivery side-by-side
    sim.tick()
    sim.tick()
    recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: 6 }, { matchEventBus })

    const beforeRestartSeq = db
      .prepare('SELECT last_event_seq FROM matches WHERE id = ?')
      .get(DEMO_MATCH_ID).last_event_seq
    assert.equal(beforeRestartSeq, 3)

    // Force match completion state to verify clean looping restart preserves match_events & seq
    db.prepare("UPDATE matches SET status = 'completed' WHERE id = ?").run(DEMO_MATCH_ID)
    sim.tick()

    const afterRestart = db
      .prepare('SELECT status, current_innings, last_event_seq FROM matches WHERE id = ?')
      .get(DEMO_MATCH_ID)
    assert.equal(afterRestart.status, 'live')
    assert.equal(afterRestart.current_innings, 1)
    assert.equal(afterRestart.last_event_seq, 4)

    // Historical match_events rows stay intact (1..4)
    const eventSeqs = db
      .prepare('SELECT seq FROM match_events WHERE match_id = ? ORDER BY seq ASC')
      .all(DEMO_MATCH_ID)
      .map((r) => r.seq)
    assert.deepEqual(eventSeqs, [1, 2, 3, 4])

    // New cycle deliveries continue monotonically (seq 5)
    sim.tick()
    const afterNextBall = db
      .prepare('SELECT last_event_seq FROM matches WHERE id = ?')
      .get(DEMO_MATCH_ID).last_event_seq
    assert.equal(afterNextBall, 5)

    sim.stop()
    assert.equal(sim.getStats().running, false)
    const countAtStop = sim.getStats().ticks
    sim.tick()
    assert.equal(sim.getStats().ticks, countAtStop)
  })

  it('preserves /balls history across demo cycles, allows predicting the same over in a new cycle, and allows >10 signups per 15m', async () => {
    const { baseUrl, db } = await setupServer()

    // 1. Default signup rate limit (100/15m) allows 12 rapid signups cleanly
    let fanToken = null
    for (let i = 1; i <= 12; i++) {
      const r = await fetch(`${baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: `rapid${i}@krikbuzz.test`,
          name: `Rapid Fan ${i}`,
          password: 'Password123!',
        }),
      })
      assert.equal(r.status, 201)
      if (i === 1) fanToken = (await r.json()).token
    }

    // 2. Cycle 1 prediction on Over 1 succeeds; duplicate in same cycle returns 409
    const p1 = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    })
    assert.equal(p1.status, 201)
    const pDup = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
    })
    assert.equal(pDup.status, 409)

    // Record 2 balls in Cycle 1 then restart into Cycle 2
    recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: 4 })
    recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: 6 })
    restartDemoMatchCycle(db, DEMO_MATCH_ID, { tossWinnerSide: 'B', tossDecision: 'bat' })

    // 3. Cycle 2 prediction on Over 1 SUCCEEDS (201) instead of hitting 409!
    const pCycle2 = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '11+' }),
    })
    assert.equal(pCycle2.status, 201)
    assert.equal((await pCycle2.json()).prediction.cycleNumber, 2)

    // Record 1 ball in Cycle 2
    recordDelivery(db, DEMO_MATCH_ID, { mode: 'manual', runsBatter: 1 })

    // 4. Default /balls returns ALL 3 balls across BOTH cycles; ?currentCycle=1 returns only Cycle 2's 1 ball
    const allRes = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/balls?since=0`)
    assert.equal(allRes.status, 200)
    const allBody = await allRes.json()
    assert.equal(allBody.balls.length, 3)
    assert.deepEqual(
      allBody.balls.map((b) => b.cycleNumber),
      [1, 1, 2],
    )

    const curRes = await fetch(`${baseUrl}/api/matches/${DEMO_MATCH_ID}/balls?since=0&currentCycle=1`)
    assert.equal(curRes.status, 200)
    const curBody = await curRes.json()
    assert.equal(curBody.balls.length, 1)
    assert.equal(curBody.balls[0].cycleNumber, 2)
  })
})
