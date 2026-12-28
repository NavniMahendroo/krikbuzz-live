import assert from 'node:assert/strict'
import http from 'node:http'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { WebSocket } from 'ws'
import { createApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'
import { seedDatabase } from '../src/db/seed.js'
import { COMPLETED_FIXTURE_MATCH_ID } from '../src/db/seedFixtures.js'
import { provisionAdmin } from '../src/services/adminProvisioner.js'
import { createMatchEventBus } from '../src/services/matchEventBus.js'
import { recordDelivery } from '../src/services/matchService.js'
import { createWsTicketService } from '../src/services/wsTicketService.js'
import { createMatchWebSocketServer } from '../src/ws/wsServer.js'

const TEST_JWT_SECRET = 'test-only-ws-jwt-secret-at-least-32-chars'
const TEST_BCRYPT_ROUNDS = 4
const LIVE_MATCH_ID = 'ind-vs-aus-t20-live'
const UPCOMING_MATCH_ID = 'eng-vs-sa-t20-upcoming'

async function login(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

async function signup(baseUrl, email, password, name = 'WS Fan') {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, name }),
  })
  assert.equal(res.status, 201)
  return res.json()
}

async function issueTicket(baseUrl, token, body = {}) {
  const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

function connectWs(url, headers = {}) {
  const messages = []
  const waiters = []
  let closeInfo = null
  let closeResolve
  const closed = new Promise((resolve) => {
    closeResolve = resolve
  })

  const ws = new WebSocket(url, { headers })

  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString())
    messages.push(parsed)
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].predicate(parsed, messages)) {
        const w = waiters.splice(i, 1)[0]
        w.resolve(parsed)
      }
    }
  })

  ws.on('close', (code, reason) => {
    closeInfo = { code, reason: reason.toString() }
    closeResolve(closeInfo)
  })

  const opened = new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws))
    ws.once('unexpected-response', (_req, res) => {
      let body = ''
      res.on('data', (chunk) => {
        body += chunk.toString()
      })
      res.on('end', () => {
        const err = new Error(`WS upgrade rejected with HTTP ${res.statusCode}`)
        err.statusCode = res.statusCode
        err.body = body
        reject(err)
      })
    })
    ws.once('error', (err) => reject(err))
  })

  function waitForMessage(predicate, timeoutMs = 4000) {
    const existing = messages.find((m) => predicate(m, messages))
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for WS message. Received: ${messages.length}`))
      }, timeoutMs)
      waiters.push({
        predicate,
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg)
        },
      })
    })
  }

  return {
    ws,
    messages,
    opened,
    closed,
    getCloseInfo: () => closeInfo,
    waitForMessage,
    close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close()
      }
      return closed
    },
  }
}

async function createWsHarness({ envOverrides = {}, wsOptions = {}, rateLimits, clock } = {}) {
  const config = parseEnv({
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    JWT_SECRET: TEST_JWT_SECRET,
    JWT_EXPIRES_IN: '1h',
    CLIENT_ORIGIN: 'http://localhost:5173',
    ...envOverrides,
  })
  const db = openDatabase(':memory:')
  runMigrations(db)
  seedDatabase(db)
  await provisionAdmin(
    db,
    { email: 'admin@krikbuzz.test', password: 'AdminPassword123!', name: 'Admin' },
    { bcryptRounds: TEST_BCRYPT_ROUNDS },
  )

  const matchEventBus = createMatchEventBus()
  const wsTicketService = createWsTicketService(clock ? { now: clock } : {})

  const app = createApp({
    db,
    config,
    options: {
      matchEventBus,
      wsTicketService,
      auth: {
        bcryptRounds: TEST_BCRYPT_ROUNDS,
        rateLimits: rateLimits ?? {
          signup: { windowMs: 60_000, maxRequests: 100 },
          login: { windowMs: 60_000, maxRequests: 100 },
          wsTicket: { windowMs: 60_000, maxRequests: 100 },
        },
      },
    },
  })

  const server = http.createServer(app)
  const wsServer = createMatchWebSocketServer({
    db,
    matchEventBus,
    wsTicketService,
    config,
    options: wsOptions,
  })
  wsServer.attach(server)

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  return {
    db,
    config,
    server,
    wsServer,
    matchEventBus,
    wsTicketService,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    async close() {
      await wsServer.close()
      await new Promise((resolve) => server.close(resolve))
      db.close()
    },
  }
}

describe('wsTicketService unit tests', () => {
  it('issues opaque single-use tickets with 30s expiry and optional match scoping', () => {
    let fakeNow = 1_000_000
    const svc = createWsTicketService({ now: () => fakeNow })

    const t1 = svc.issueTicket({ userId: 1, matchId: LIVE_MATCH_ID })
    assert.equal(t1.expiresInSeconds, 30)
    assert.ok(!t1.ticket.includes('.')) // not a JWT
    assert.equal(svc.getActiveCount(), 1)

    // Mismatched matchId consumes and rejects
    const mismatch = svc.consumeTicket(t1.ticket, { matchId: UPCOMING_MATCH_ID })
    assert.deepEqual(mismatch, { ok: false, reason: 'match_mismatch' })
    assert.equal(svc.getActiveCount(), 0)

    // Single-use: reuse fails
    assert.deepEqual(svc.consumeTicket(t1.ticket, { matchId: LIVE_MATCH_ID }), {
      ok: false,
      reason: 'invalid_ticket',
    })

    // Expiry
    const t2 = svc.issueTicket({ userId: 1 })
    fakeNow += 30_001
    assert.deepEqual(svc.consumeTicket(t2.ticket), { ok: false, reason: 'invalid_ticket' })
    assert.equal(svc.getActiveCount(), 0)

    // Valid consume
    const t3 = svc.issueTicket({ userId: 42, matchId: LIVE_MATCH_ID })
    assert.deepEqual(svc.consumeTicket(t3.ticket, { matchId: LIVE_MATCH_ID }), {
      ok: true,
      userId: 42,
      matchId: LIVE_MATCH_ID,
    })
    assert.equal(svc.consumeTicket(t3.ticket, { matchId: LIVE_MATCH_ID }).ok, false)
  })
})

describe('WebSocket authentication, Origin validation & input checks', () => {
  let harness
  let adminAuth
  let fanAuth

  beforeEach(async () => {
    harness = await createWsHarness()
    adminAuth = await login(harness.baseUrl, 'admin@krikbuzz.test', 'AdminPassword123!')
    fanAuth = await signup(harness.baseUrl, 'fan@krikbuzz.test', 'FanPassword123!')
  })

  afterEach(async () => {
    if (harness) await harness.close()
  })

  it('POST /api/auth/ws-ticket requires auth, validates matchId, and issues short-lived tickets', async () => {
    const unauth = await fetch(`${harness.baseUrl}/api/auth/ws-ticket`, { method: 'POST' })
    assert.equal(unauth.status, 401)

    const badMatch = await issueTicket(harness.baseUrl, fanAuth.token, { matchId: 'missing' })
    assert.equal(badMatch.status, 404)

    const ok = await issueTicket(harness.baseUrl, fanAuth.token, { matchId: LIVE_MATCH_ID })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.expiresInSeconds, 30)
    assert.ok(typeof ok.body.ticket === 'string' && ok.body.ticket.length >= 32)
    assert.notEqual(ok.body.ticket, fanAuth.token)
  })

  it('allows anonymous read-only viewing and blocks client writes with READ_ONLY_STREAM', async () => {
    const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await conn.opened
    await conn.waitForMessage((m) => m.type === 'replay_complete')

    conn.ws.send(JSON.stringify({ type: 'chat', text: 'hello' }))
    const errMsg = await conn.waitForMessage((m) => m.type === 'error' && m.code === 'READ_ONLY_STREAM')
    assert.equal(errMsg.code, 'READ_ONLY_STREAM')

    recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 4 }, { matchEventBus: harness.matchEventBus })
    const liveMsg = await conn.waitForMessage((m) => m.type === 'ball' && m.seq === 1)
    assert.equal(liveMsg.eventType, 'ball')
    assert.equal(liveMsg.replayed, false)
    assert.equal(liveMsg.payload.delivery.runsBatter, 4)

    // Exceeding read-only inbound frame limit closes socket with 1008 (stops error-frame amplification)
    for (let i = 0; i < 6; i++) {
      conn.ws.send(JSON.stringify({ type: 'spam', i }))
    }
    const closeInfo = await conn.closed
    assert.equal(closeInfo.code, 1008)
    assert.equal(conn.messages.filter((m) => m.code === 'READ_ONLY_STREAM').length, 5)
  })

  it('enforces single-use ticket, rejects invalid/reused/expired/mismatched/deleted-user tickets', async () => {
    const issued = await issueTicket(harness.baseUrl, fanAuth.token, { matchId: LIVE_MATCH_ID })

    // First use succeeds
    const valid = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0&ticket=${issued.body.ticket}`)
    await valid.opened
    await valid.waitForMessage((m) => m.type === 'replay_complete')
    await valid.close()

    // Reuse fails with 401
    await assert.rejects(
      () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0&ticket=${issued.body.ticket}`).opened,
      (err) => err.statusCode === 401,
    )

    // Invalid and empty ticket fail with 401
    for (const badTicket of ['bogus-ticket', '']) {
      await assert.rejects(
        () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0&ticket=${badTicket}`).opened,
        (err) => err.statusCode === 401,
      )
    }

    // Mismatched matchId fails with 403
    const scoped = await issueTicket(harness.baseUrl, fanAuth.token, { matchId: LIVE_MATCH_ID })
    await assert.rejects(
      () => connectWs(`${harness.wsUrl}?matchId=${UPCOMING_MATCH_ID}&since=0&ticket=${scoped.body.ticket}`).opened,
      (err) => err.statusCode === 403,
    )

    // Deleted user fails with 401
    const delTicket = await issueTicket(harness.baseUrl, fanAuth.token, { matchId: LIVE_MATCH_ID })
    harness.db.prepare('DELETE FROM users WHERE id = ?').run(fanAuth.user.id)
    await assert.rejects(
      () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0&ticket=${delTicket.body.ticket}`).opened,
      (err) => err.statusCode === 401,
    )
  })

  it('rejects expired tickets cleanly and uses live DB role on upgrade', async () => {
    await harness.close()
    let fakeNow = 10_000
    let observedUserRole = null
    harness = await createWsHarness({
      clock: () => fakeNow,
      wsOptions: {
        onBeforeFlushHook: ({ client }) => {
          observedUserRole = client.user?.role ?? null
        },
      },
    })
    adminAuth = await login(harness.baseUrl, 'admin@krikbuzz.test', 'AdminPassword123!')

    const expTicket = await issueTicket(harness.baseUrl, adminAuth.token, { matchId: LIVE_MATCH_ID })
    fakeNow += 31_000
    await assert.rejects(
      () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0&ticket=${expTicket.body.ticket}`).opened,
      (err) => err.statusCode === 401,
    )

    // Demote admin AFTER issuing ticket -> live role must be 'fan'
    const roleTicket = await issueTicket(harness.baseUrl, adminAuth.token, { matchId: LIVE_MATCH_ID })
    harness.db.prepare("UPDATE users SET role = 'fan' WHERE id = ?").run(adminAuth.user.id)
    const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0&ticket=${roleTicket.body.ticket}`)
    await conn.opened
    await conn.waitForMessage((m) => m.type === 'replay_complete')
    assert.equal(observedUserRole, 'fan')
    await conn.close()
  })

  it('validates Origin header in dev and production modes and rejects invalid match/cursor params', async () => {
    // Dev rejects disallowed Origin and 'null', allows configured CLIENT_ORIGIN
    await assert.rejects(
      () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}`, { Origin: 'https://evil.example.com' }).opened,
      (err) => err.statusCode === 403,
    )
    await assert.rejects(
      () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}`, { Origin: 'null' }).opened,
      (err) => err.statusCode === 403,
    )
    const okOrigin = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}`, { Origin: 'http://localhost:5173' })
    await okOrigin.opened
    await okOrigin.waitForMessage((m) => m.type === 'replay_complete')
    await okOrigin.close()

    // Invalid matchId / since / repeated params
    await assert.rejects(() => connectWs(`${harness.wsUrl}?since=0`).opened, (err) => err.statusCode === 400)
    await assert.rejects(() => connectWs(`${harness.wsUrl}?matchId=missing&since=0`).opened, (err) => err.statusCode === 404)
    for (const badSince of ['-1', 'abc', '1.5']) {
      await assert.rejects(
        () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=${badSince}`).opened,
        (err) => err.statusCode === 400,
      )
    }
    await assert.rejects(
      () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0&since=1`).opened,
      (err) => err.statusCode === 400,
    )

    // Production accepts missing Origin (non-browser CLI/test clients) while rejecting arbitrary/evil Origins
    await harness.close()
    harness = await createWsHarness({
      envOverrides: {
        NODE_ENV: 'production',
        DATABASE_PATH: '/var/data/ignored-in-mem.sqlite',
        CLIENT_ORIGIN: 'https://krikbuzz.example.com/, https://admin.example.com',
      },
    })
    const noOriginOk = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}`)
    await noOriginOk.opened
    await noOriginOk.waitForMessage((m) => m.type === 'replay_complete')
    await noOriginOk.close()
    await assert.rejects(
      () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}`, { Origin: 'https://attacker.example.com' }).opened,
      (err) => err.statusCode === 403,
    )
    for (const allowedOrigin of ['https://krikbuzz.example.com', 'https://admin.example.com']) {
      const corsRes = await fetch(`${harness.baseUrl}/api/health`, {
        headers: { Origin: allowedOrigin },
      })
      assert.equal(corsRes.headers.get('access-control-allow-origin'), allowedOrigin)

      const prodOk = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}`, { Origin: allowedOrigin })
      await prodOk.opened
      await prodOk.waitForMessage((m) => m.type === 'replay_complete')
      await prodOk.close()
    }
    const deniedCors = await fetch(`${harness.baseUrl}/api/health`, {
      headers: { Origin: 'https://attacker.example.com' },
    })
    assert.equal(deniedCors.headers.get('access-control-allow-origin'), null)
  })

  it('sends resync_required when since is ahead of server head and when a live gap occurs', async () => {
    const ahead = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=99`)
    await ahead.opened
    const resyncAhead = await ahead.waitForMessage((m) => m.type === 'resync_required')
    assert.equal(resyncAhead.reason, 'cursor_ahead_of_head')
    assert.equal(resyncAhead.serverLastEventSeq, 0)
    await ahead.closed

    const live = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await live.opened
    await live.waitForMessage((m) => m.type === 'replay_complete')
    // Inject out-of-sequence live event (seq=2 when cursor=0)
    harness.matchEventBus.emitMatchEvent({
      matchId: LIVE_MATCH_ID,
      seq: 2,
      eventType: 'ball',
      payload: {},
      createdAt: new Date().toISOString(),
    })
    const gapMsg = await live.waitForMessage((m) => m.type === 'resync_required')
    assert.equal(gapMsg.reason, 'gap_detected')
    assert.equal(gapMsg.expectedSeq, 1)
    assert.equal(gapMsg.receivedSeq, 2)
    await live.closed
  })
})

describe('WebSocket replay, deterministic race safety, fanout, backpressure & shutdown', () => {
  it('replays all 238 ordered events of the completed fixture including transition events', async () => {
    const harness = await createWsHarness({ wsOptions: { replayBatchSize: 50 } })
    try {
      const conn = connectWs(`${harness.wsUrl}?matchId=${COMPLETED_FIXTURE_MATCH_ID}&since=0`)
      await conn.opened
      const complete = await conn.waitForMessage((m) => m.type === 'replay_complete', 5000)
      assert.equal(complete.lastEventSeq, 238)

      const startMsg = conn.messages.find((m) => m.type === 'replay_start')
      assert.equal(startMsg.since, 0)
      assert.equal(startMsg.highWaterMark, 238)

      const events = conn.messages.filter((m) => m.type === 'ball' || m.type === 'event')
      assert.equal(events.length, 238)
      assert.equal(events[0].eventType, 'match_started')
      assert.equal(events[124].eventType, 'innings_change')
      assert.equal(events[124].seq, 125)
      assert.equal(events[237].eventType, 'match_completed')
      assert.equal(events[237].seq, 238)
      assert.ok(events.every((e) => e.replayed === true))
      for (let i = 0; i < events.length; i++) {
        assert.equal(events[i].seq, i + 1)
      }
      await conn.close()
    } finally {
      await harness.close()
    }
  })

  it('reconnects without missing or duplicate events and handles live transition events', async () => {
    const harness = await createWsHarness()
    try {
      const c1 = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      await c1.opened
      await c1.waitForMessage((m) => m.type === 'replay_complete')

      for (let i = 0; i < 3; i++) {
        recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', isWicket: true, wicketKind: 'bowled' }, { matchEventBus: harness.matchEventBus })
      }
      await c1.waitForMessage((m) => m.type === 'ball' && m.seq === 3)
      await c1.close()

      // 3 deliveries while disconnected
      for (let i = 0; i < 3; i++) {
        recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', isWicket: true, wicketKind: 'bowled' }, { matchEventBus: harness.matchEventBus })
      }

      const c2 = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=3`)
      await c2.opened
      await c2.waitForMessage((m) => m.type === 'replay_complete')

      // Deliver wickets 7..10 -> triggers ball(seq 10) + innings_change(seq 11)
      for (let i = 0; i < 4; i++) {
        recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', isWicket: true, wicketKind: 'bowled' }, { matchEventBus: harness.matchEventBus })
      }
      await c2.waitForMessage((m) => (m.type === 'ball' || m.type === 'event') && m.seq === 11)

      const events = c2.messages.filter((m) => m.type === 'ball' || m.type === 'event')
      assert.deepEqual(events.map((e) => e.seq), [4, 5, 6, 7, 8, 9, 10, 11])
      assert.deepEqual(events.slice(0, 7).map((e) => e.type), ['ball', 'ball', 'ball', 'ball', 'ball', 'ball', 'ball'])
      assert.equal(events[7].type, 'event')
      assert.deepEqual(events.slice(0, 3).map((e) => e.replayed), [true, true, true])
      assert.deepEqual(events.slice(3).map((e) => e.replayed), [false, false, false, false, false])
      assert.equal(events[7].eventType, 'innings_change')
      await c2.close()
    } finally {
      await harness.close()
    }
  })

  it('deterministically handles events arriving DURING replay AND DURING buffer flush with zero gaps/duplicates', async () => {
    let injectedDuringReplay = false
    let injectedBeforeFlush = false
    let injectedMidFlush = false

    let harness
    harness = await createWsHarness({
      wsOptions: {
        replayBatchSize: 2,
        onReplayBatchHook: ({ pageCursor }) => {
          if (!injectedDuringReplay && pageCursor === 2) {
            injectedDuringReplay = true
            // Inject duplicate of already-replayed seq=2 (must be suppressed!)
            harness.matchEventBus.emitMatchEvent({
              matchId: LIVE_MATCH_ID,
              seq: 2,
              eventType: 'ball',
              payload: {},
              createdAt: new Date().toISOString(),
            })
            // Commit real live delivery seq=5 and seq=6 mid-replay
            recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus: harness.matchEventBus })
            recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 2 }, { matchEventBus: harness.matchEventBus })
          }
        },
        onBeforeFlushHook: () => {
          if (!injectedBeforeFlush) {
            injectedBeforeFlush = true
            // Commit seq=7 right before flush starts
            recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 4 }, { matchEventBus: harness.matchEventBus })
          }
        },
        onFlushItemHook: ({ seq }) => {
          if (!injectedMidFlush && seq === 5) {
            injectedMidFlush = true
            // Commit seq=8 WHILE flushing seq=5!
            recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 6 }, { matchEventBus: harness.matchEventBus })
          }
        },
      },
    })

    try {
      // Seed 4 historical deliveries (seq 1..4)
      for (let i = 0; i < 4; i++) {
        recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 0 }, { matchEventBus: harness.matchEventBus })
      }

      const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      await conn.opened
      const done = await conn.waitForMessage((m) => m.type === 'replay_complete')

      assert.equal(injectedDuringReplay, true)
      assert.equal(injectedBeforeFlush, true)
      assert.equal(injectedMidFlush, true)
      assert.equal(done.lastEventSeq, 8)

      // Deliver live seq=9 after entering LIVE
      recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus: harness.matchEventBus })
      await conn.waitForMessage((m) => m.type === 'ball' && m.seq === 9)

      const events = conn.messages.filter((m) => m.type === 'ball' || m.type === 'event')
      assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9])
      assert.ok(events.every((e) => e.type === 'ball'))
      await conn.close()
    } finally {
      await harness.close()
    }
  })

  it('fans out to multiple clients, isolates rooms, disconnects slow consumers safely, and cleans up rooms', async () => {
    let slowClientRef = null
    let simulateSlow = false

    const harness = await createWsHarness({
      wsOptions: {
        hardBufferedAmount: 100,
        getBufferedAmount: (_ws, client) => (simulateSlow && client === slowClientRef ? 500 : 0),
        onBeforeFlushHook: ({ client }) => {
          if (!slowClientRef) slowClientRef = client
        },
      },
    })
    try {
      const slow = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      await slow.opened
      await slow.waitForMessage((m) => m.type === 'replay_complete')

      const healthy1 = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      const healthy2 = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      const otherRoom = connectWs(`${harness.wsUrl}?matchId=${UPCOMING_MATCH_ID}&since=0`)
      await Promise.all([healthy1.opened, healthy2.opened, otherRoom.opened])
      await Promise.all([
        healthy1.waitForMessage((m) => m.type === 'replay_complete'),
        healthy2.waitForMessage((m) => m.type === 'replay_complete'),
        otherRoom.waitForMessage((m) => m.type === 'replay_complete'),
      ])

      assert.equal(harness.wsServer.getStats().totalClients, 4)
      assert.equal(harness.wsServer.getStats().roomCount, 2)

      // Trigger slow consumer condition on `slow` only — terminates immediately without queuing extra frames
      const warns = []
      const origWarn = console.warn
      console.warn = (m) => warns.push(String(m))
      try {
        simulateSlow = true
        recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 4 }, { matchEventBus: harness.matchEventBus })
        await slow.closed
      } finally {
        console.warn = origWarn
      }
      assert.equal(slow.messages.filter((m) => m.type === 'error' && m.code === 'SLOW_CONSUMER').length, 0)
      assert.ok(warns.some((w) => w.includes('ws_slow_consumer_terminated')))

      // Healthy peers still receive seq 1 & seq 2 cleanly; otherRoom receives 0
      recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 6 }, { matchEventBus: harness.matchEventBus })
      await Promise.all([
        healthy1.waitForMessage((m) => m.type === 'ball' && m.seq === 2),
        healthy2.waitForMessage((m) => m.type === 'ball' && m.seq === 2),
      ])
      assert.deepEqual(healthy1.messages.filter((m) => m.type === 'ball').map((e) => e.seq), [1, 2])
      assert.deepEqual(healthy2.messages.filter((m) => m.type === 'ball').map((e) => e.seq), [1, 2])
      assert.equal(otherRoom.messages.filter((m) => m.type === 'ball' || m.type === 'event').length, 0)

      await Promise.all([healthy1.close(), healthy2.close(), otherRoom.close()])
      // Wait for server-side TCP close callbacks to finish (client close can fire first)
      for (let i = 0; i < 50 && harness.wsServer.getStats().totalClients > 0; i++) {
        await new Promise((r) => setTimeout(r, 10))
      }
      // Verify cleanup: 0 clients, 0 empty rooms, single bus subscription still intact
      const stats = harness.wsServer.getStats()
      assert.equal(stats.totalClients, 0)
      assert.equal(stats.roomCount, 0)
      assert.equal(stats.busSubscribed, true)
    } finally {
      await harness.close()
    }
  })

  it('sends resync_required on replay buffer overflow (healthy socket) and cleans up mid-replay disconnect', async () => {
    // 1. Replay buffer overflow with healthy socket drain -> graceful close 1013 + resync_required
    let harness = await createWsHarness({
      wsOptions: {
        replayBatchSize: 1,
        maxBufferSize: 1,
        onReplayBatchHook: ({ pageCursor }) => {
          if (pageCursor === 1) {
            recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus: harness.matchEventBus })
            recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 2 }, { matchEventBus: harness.matchEventBus })
          }
        },
      },
    })
    try {
      recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 0 }, { matchEventBus: harness.matchEventBus })
      recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 0 }, { matchEventBus: harness.matchEventBus })

      const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      await conn.opened
      const resync = await conn.waitForMessage((m) => m.type === 'resync_required')
      assert.equal(resync.reason, 'buffer_overflow')
      const closeInfo = await conn.closed
      assert.equal(closeInfo.code, 1013)
    } finally {
      await harness.close()
    }

    // 2. Client disconnecting mid-replay cleans up room membership with no unhandled rejection
    let disconnected = false
    harness = await createWsHarness({
      wsOptions: {
        replayBatchSize: 2,
        onReplayBatchHook: async ({ pageCursor, client }) => {
          if (!disconnected && pageCursor === 2) {
            disconnected = true
            client.ws.close()
            for (let i = 0; i < 50 && !client.closing; i++) {
              await new Promise((r) => setTimeout(r, 5))
            }
          }
        },
      },
    })
    try {
      const conn = connectWs(`${harness.wsUrl}?matchId=${COMPLETED_FIXTURE_MATCH_ID}&since=0`)
      await conn.opened
      await conn.closed
      for (let i = 0; i < 50 && harness.wsServer.getStats().totalClients > 0; i++) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(harness.wsServer.getStats().totalClients, 0)
      assert.equal(harness.wsServer.getStats().roomCount, 0)
    } finally {
      await harness.close()
    }
  })

  it('terminates a hung client ignoring close frames after shutdownGraceMs via wss.clients', async () => {
    const harness = await createWsHarness({
      wsOptions: { shutdownGraceMs: 80 },
    })
    try {
      const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      await conn.opened
      await conn.waitForMessage((m) => m.type === 'replay_complete')

      // Simulate a client/socket that fails to complete the close handshake
      const serverWs = Array.from(harness.wsServer.wss.clients)[0]
      assert.ok(serverWs)
      serverWs.close = () => {
        // Intentionally ignore graceful close frame to keep socket in wss.clients
      }

      const startMs = Date.now()
      await harness.wsServer.close()
      const elapsedMs = Date.now() - startMs

      await conn.closed
      assert.ok(elapsedMs >= 60 && elapsedMs < 2000, `Unexpected shutdown duration: ${elapsedMs}ms`)
      assert.equal(harness.wsServer.getStats().openSockets, 0)
      assert.equal(harness.wsServer.getStats().totalClients, 0)
    } finally {
      await harness.close()
    }
  })

  it('forceClose terminates open sockets even after room removal', async () => {
    const harness = await createWsHarness()
    try {
      const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      await conn.opened
      await conn.waitForMessage((m) => m.type === 'replay_complete')

      // Verify socket exists in wss.clients
      assert.equal(harness.wsServer.getStats().openSockets, 1)
      const serverWs = Array.from(harness.wsServer.wss.clients)[0]
      serverWs.close = () => {}

      // Start close (empties clientsByMatch immediately) then call forceClose
      const closingPromise = harness.wsServer.close()
      assert.equal(harness.wsServer.getStats().totalClients, 0)
      assert.equal(harness.wsServer.getStats().openSockets, 1)

      harness.wsServer.forceClose()
      await closingPromise
      await conn.closed
      assert.equal(harness.wsServer.getStats().openSockets, 0)
    } finally {
      await harness.close()
    }
  })

  it('closes connected clients with code 1001 on graceful shutdown and preserves /api/health & /api/ready', async () => {
    const harness = await createWsHarness()
    try {
      const healthRes = await fetch(`${harness.baseUrl}/api/health`)
      assert.equal(healthRes.status, 200)
      assert.equal(await healthRes.text(), '{"status":"ok"}')

      const readyRes = await fetch(`${harness.baseUrl}/api/ready`)
      assert.equal(readyRes.status, 200)
      assert.equal((await readyRes.json()).status, 'ready')

      const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
      await conn.opened
      await conn.waitForMessage((m) => m.type === 'replay_complete')

      await harness.wsServer.close()
      const closeInfo = await conn.closed
      assert.equal(closeInfo.code, 1001)
      assert.equal(harness.wsServer.getStats().busSubscribed, false)

      // Rejects new upgrades while shutting down (503)
      await assert.rejects(
        () => connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`).opened,
        (err) => err.statusCode === 503,
      )
    } finally {
      await harness.close()
    }
  })
})
