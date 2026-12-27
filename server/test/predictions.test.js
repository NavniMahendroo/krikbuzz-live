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
import { recordDelivery, startMatch } from '../src/services/matchService.js'
import {
  computeStreaks,
  getBucketForRuns,
  scorePrediction,
  settleCompletedOverInTx,
  voidRemainingInningsPredictionsInTx,
} from '../src/services/predictionService.js'
import { createWsTicketService } from '../src/services/wsTicketService.js'
import { createMatchWebSocketServer } from '../src/ws/wsServer.js'

const TEST_JWT_SECRET = 'test-only-predictions-jwt-secret-at-least-32-chars'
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

async function signup(baseUrl, email, password, name) {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, name }),
  })
  assert.equal(res.status, 201)
  return res.json()
}

async function postPrediction(baseUrl, token, matchId, body) {
  const res = await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

function connectWs(url) {
  const messages = []
  const waiters = []
  const ws = new WebSocket(url)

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

  const opened = new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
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
    waitForMessage,
    close() {
      return new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve()
          return
        }
        ws.once('close', () => resolve())
        ws.close()
      })
    },
  }
}

describe('predictionService pure scoring & streak helpers', () => {
  it('maps boundary runs to exact buckets and awards 10 / 3 / 0 points', () => {
    assert.equal(getBucketForRuns(0), '0-5')
    assert.equal(getBucketForRuns(5), '0-5')
    assert.equal(getBucketForRuns(6), '6-10')
    assert.equal(getBucketForRuns(10), '6-10')
    assert.equal(getBucketForRuns(11), '11+')
    assert.equal(getBucketForRuns(24), '11+')
    assert.throws(() => getBucketForRuns(-1))

    assert.deepEqual(scorePrediction('0-5', 5), { actualRuns: 5, actualBucket: '0-5', pointsAwarded: 10 })
    assert.deepEqual(scorePrediction('0-5', 6), { actualRuns: 6, actualBucket: '6-10', pointsAwarded: 3 })
    assert.deepEqual(scorePrediction('0-5', 11), { actualRuns: 11, actualBucket: '11+', pointsAwarded: 0 })
    assert.deepEqual(scorePrediction('6-10', 0), { actualRuns: 0, actualBucket: '0-5', pointsAwarded: 3 })
    assert.deepEqual(scorePrediction('6-10', 10), { actualRuns: 10, actualBucket: '6-10', pointsAwarded: 10 })
    assert.deepEqual(scorePrediction('6-10', 15), { actualRuns: 15, actualBucket: '11+', pointsAwarded: 3 })
    assert.deepEqual(scorePrediction('11+', 4), { actualRuns: 4, actualBucket: '0-5', pointsAwarded: 0 })
    assert.deepEqual(scorePrediction('11+', 8), { actualRuns: 8, actualBucket: '6-10', pointsAwarded: 3 })
    assert.deepEqual(scorePrediction('11+', 11), { actualRuns: 11, actualBucket: '11+', pointsAwarded: 10 })
  })

  it('computes exact-only streaks deterministically and ignores pending, locked, and void rows', () => {
    const rows = [
      // Settled out of array order to verify explicit sorting
      { id: 5, match_id: 'm1', innings_number: 1, over_number: 5, status: 'settled', points_awarded: 10, settled_at: '2026-12-27T01:05:00.000Z' },
      { id: 1, match_id: 'm1', innings_number: 1, over_number: 1, status: 'settled', points_awarded: 10, settled_at: '2026-12-27T01:01:00.000Z' },
      { id: 2, match_id: 'm1', innings_number: 1, over_number: 2, status: 'void', points_awarded: null, settled_at: '2026-12-27T01:01:30.000Z' },
      { id: 3, match_id: 'm1', innings_number: 1, over_number: 3, status: 'settled', points_awarded: 10, settled_at: '2026-12-27T01:02:00.000Z' },
      // Adjacent (3 points) resets currentStreak while preserving bestStreak = 2
      { id: 4, match_id: 'm1', innings_number: 1, over_number: 4, status: 'settled', points_awarded: 3, settled_at: '2026-12-27T01:03:00.000Z' },
      { id: 6, match_id: 'm1', innings_number: 1, over_number: 6, status: 'pending', points_awarded: null, settled_at: null },
      { id: 7, match_id: 'm1', innings_number: 1, over_number: 7, status: 'locked', points_awarded: null, settled_at: null },
    ]
    assert.deepEqual(computeStreaks(rows), { currentStreak: 1, bestStreak: 2 })

    // Miss (0 points) resets currentStreak to 0
    rows.push({
      id: 8,
      match_id: 'm1',
      innings_number: 1,
      over_number: 8,
      status: 'settled',
      points_awarded: 0,
      settled_at: '2026-12-27T01:08:00.000Z',
    })
    assert.deepEqual(computeStreaks(rows), { currentStreak: 0, bestStreak: 2 })

    // Same settled_at across matches uses match_id ASC, innings_number ASC, over_number ASC, id ASC
    const sameTsRows = [
      { id: 20, match_id: 'm-b', innings_number: 1, over_number: 1, status: 'settled', points_awarded: 10, settled_at: '2026-12-27T02:00:00.000Z' },
      { id: 10, match_id: 'm-a', innings_number: 1, over_number: 1, status: 'settled', points_awarded: 0, settled_at: '2026-12-27T02:00:00.000Z' },
    ]
    // m-a (0) then m-b (10) -> currentStreak = 1
    assert.deepEqual(computeStreaks(sameTsRows), { currentStreak: 1, bestStreak: 1 })
  })
})

describe('Predictions, leaderboard, streaks, WS events & atomicity', () => {
  let db
  let server
  let wsServer
  let matchEventBus
  let baseUrl
  let wsUrl
  let adminAuth
  let fanA
  let fanB
  let fanC

  beforeEach(async () => {
    const config = parseEnv({
      NODE_ENV: 'test',
      DATABASE_PATH: ':memory:',
      JWT_SECRET: TEST_JWT_SECRET,
      JWT_EXPIRES_IN: '1h',
      CLIENT_ORIGIN: 'http://localhost:5173',
    })
    db = openDatabase(':memory:')
    runMigrations(db)
    seedDatabase(db)
    await provisionAdmin(
      db,
      { email: 'admin@krikbuzz.test', password: 'AdminPassword123!', name: 'Admin' },
      { bcryptRounds: TEST_BCRYPT_ROUNDS },
    )

    matchEventBus = createMatchEventBus()
    const wsTicketService = createWsTicketService()
    const app = createApp({
      db,
      config,
      options: {
        matchEventBus,
        wsTicketService,
        auth: {
          bcryptRounds: TEST_BCRYPT_ROUNDS,
          rateLimits: {
            signup: { windowMs: 60_000, maxRequests: 100 },
            login: { windowMs: 60_000, maxRequests: 100 },
            wsTicket: { windowMs: 60_000, maxRequests: 100 },
          },
        },
      },
    })

    server = http.createServer(app)
    wsServer = createMatchWebSocketServer({ db, matchEventBus, wsTicketService, config })
    wsServer.attach(server)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    baseUrl = `http://127.0.0.1:${port}`
    wsUrl = `ws://127.0.0.1:${port}/ws`

    adminAuth = await login(baseUrl, 'admin@krikbuzz.test', 'AdminPassword123!')
    fanA = await signup(baseUrl, 'fana@krikbuzz.test', 'FanPassword123!', 'Aarav')
    fanB = await signup(baseUrl, 'fanb@krikbuzz.test', 'FanPassword123!', 'Diya')
    fanC = await signup(baseUrl, 'fanc@krikbuzz.test', 'FanPassword123!', 'Kabir')
  })

  afterEach(async () => {
    if (wsServer) await wsServer.close()
    if (server) await new Promise((resolve) => server.close(resolve))
    if (db) db.close()
  })

  it('enforces validation, authentication, fan-only RBAC, and match state checks', async () => {
    // Unauthenticated -> 401
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/${LIVE_MATCH_ID}/predictions`, { method: 'POST' })).status,
      401,
    )
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/${LIVE_MATCH_ID}/predictions/me`)).status,
      401,
    )
    assert.equal((await fetch(`${baseUrl}/api/leaderboard/me`)).status, 401)

    // Admin -> 403 on fan-only endpoints; allowed on public leaderboard
    assert.equal(
      (await postPrediction(baseUrl, adminAuth.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '0-5' })).status,
      403,
    )
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/${LIVE_MATCH_ID}/predictions/me`, {
        headers: { Authorization: `Bearer ${adminAuth.token}` },
      })).status,
      403,
    )
    assert.equal(
      (await fetch(`${baseUrl}/api/leaderboard/me`, {
        headers: { Authorization: `Bearer ${adminAuth.token}` },
      })).status,
      403,
    )
    assert.equal((await fetch(`${baseUrl}/api/leaderboard`)).status, 200)

    // Invalid payloads -> 400
    for (const badBody of [
      {},
      { innings: 1, over: 1, bucket: '1-5' },
      { innings: 3, over: 1, bucket: '0-5' },
      { innings: 1, over: 0, bucket: '0-5' },
      { innings: 1, over: 21, bucket: '0-5' },
      { innings: 1, over: 1.5, bucket: '0-5' },
      { innings: '1', over: 1, bucket: '0-5' },
      { innings: 1, over: 1, bucket: '0-5', extra: true },
    ]) {
      const res = await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, badBody)
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(badBody)}`)
    }

    // Unknown match -> 404; completed match -> 409
    assert.equal(
      (await postPrediction(baseUrl, fanA.token, 'unknown-match', { innings: 1, over: 1, bucket: '0-5' })).status,
      404,
    )
    assert.equal(
      (await postPrediction(baseUrl, fanA.token, COMPLETED_FIXTURE_MATCH_ID, { innings: 1, over: 1, bucket: '0-5' })).status,
      409,
    )
  })

  it('supports upcoming match predictions including Innings 2 and leaves Over 1 open on startMatch', async () => {
    const p1 = await postPrediction(baseUrl, fanA.token, UPCOMING_MATCH_ID, {
      innings: 1,
      over: 1,
      bucket: '6-10',
    })
    assert.equal(p1.status, 201)
    assert.equal(p1.body.prediction.status, 'pending')

    const p2 = await postPrediction(baseUrl, fanA.token, UPCOMING_MATCH_ID, {
      innings: 2,
      over: 1,
      bucket: '11+',
    })
    assert.equal(p2.status, 201)
    assert.equal(p2.body.prediction.innings, 2)
    assert.equal(p2.body.prediction.status, 'pending')

    // Starting the match must NOT lock Over 1 before the first delivery is bowled
    startMatch(db, UPCOMING_MATCH_ID, { tossWinnerSide: 'B', tossDecision: 'bowl' }, { matchEventBus })
    const afterStart = await (
      await fetch(`${baseUrl}/api/matches/${UPCOMING_MATCH_ID}/predictions/me`, {
        headers: { Authorization: `Bearer ${fanA.token}` },
      })
    ).json()
    assert.deepEqual(
      afterStart.predictions.map((p) => [p.innings, p.over, p.status]),
      [
        [1, 1, 'pending'],
        [2, 1, 'pending'],
      ],
    )

    // First delivery of Over 1 locks only Innings 1 Over 1
    recordDelivery(db, UPCOMING_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus })
    const afterBall1 = await (
      await fetch(`${baseUrl}/api/matches/${UPCOMING_MATCH_ID}/predictions/me`, {
        headers: { Authorization: `Bearer ${fanA.token}` },
      })
    ).json()
    assert.deepEqual(
      afterBall1.predictions.map((p) => [p.innings, p.over, p.status]),
      [
        [1, 1, 'locked'],
        [2, 1, 'pending'],
      ],
    )
  })

  it('rejects duplicate and concurrent duplicate submissions atomically', async () => {
    const first = await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, {
      innings: 1,
      over: 1,
      bucket: '0-5',
    })
    assert.equal(first.status, 201)

    const dup = await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, {
      innings: 1,
      over: 1,
      bucket: '11+',
    })
    assert.equal(dup.status, 409)

    // 10 parallel identical submissions for Over 2 -> exactly one 201, nine 409
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, {
          innings: 1,
          over: 2,
          bucket: '6-10',
        }),
      ),
    )
    const statuses = responses.map((r) => r.status).sort()
    assert.equal(statuses.filter((s) => s === 201).length, 1)
    assert.equal(statuses.filter((s) => s === 409).length, 9)

    const rowCount = db
      .prepare('SELECT COUNT(*) AS count FROM predictions WHERE user_id = ? AND match_id = ? AND innings_number = 1 AND over_number = 2')
      .get(fanA.user.id, LIVE_MATCH_ID).count
    assert.equal(rowCount, 1)
  })

  it('locks on first illegal delivery (wide / no-ball), counts all extras, and settles idempotently on 6 legal balls', async () => {
    // Predict Over 1 before it begins
    assert.equal(
      (await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '6-10' })).status,
      201,
    )
    assert.equal(
      (await postPrediction(baseUrl, fanB.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '0-5' })).status,
      201,
    )
    assert.equal(
      (await postPrediction(baseUrl, fanC.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '11+' })).status,
      201,
    )

    // Wide as delivery 1 of Over 1 locks predictions immediately and blocks late submission
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', extraType: 'wide', runsExtras: 1, runsBatter: 0 }, { matchEventBus })
    assert.equal(
      (await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '0-5' })).status,
      409,
    )
    let predA = db
      .prepare('SELECT status FROM predictions WHERE user_id = ? AND match_id = ? AND innings_number = 1 AND over_number = 1')
      .get(fanA.user.id, LIVE_MATCH_ID)
    assert.equal(predA.status, 'locked')

    // No-ball + 2 (3 runs), bye 1, leg-bye 2, dot, 1, 1, 0 => total 1 + 3 + 1 + 2 + 0 + 1 + 1 + 0 = 9 runs ('6-10')
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', extraType: 'no_ball', runsExtras: 1, runsBatter: 2 }, { matchEventBus })
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', extraType: 'bye', runsExtras: 1, runsBatter: 0 }, { matchEventBus })
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', extraType: 'leg_bye', runsExtras: 2, runsBatter: 0 }, { matchEventBus })
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 0 }, { matchEventBus })
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus })
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus })

    // Still only 5 legal balls -> must remain locked (NOT settled yet)
    predA = db
      .prepare('SELECT status, points_awarded FROM predictions WHERE user_id = ? AND match_id = ? AND innings_number = 1 AND over_number = 1')
      .get(fanA.user.id, LIVE_MATCH_ID)
    assert.equal(predA.status, 'locked')
    assert.equal(predA.points_awarded, null)

    // 6th legal ball settles Over 1 (9 runs -> '6-10')
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 0 }, { matchEventBus })
    const rows = db
      .prepare('SELECT user_id, status, actual_runs, actual_bucket, points_awarded FROM predictions WHERE match_id = ? AND innings_number = 1 AND over_number = 1 ORDER BY user_id ASC')
      .all(LIVE_MATCH_ID)
    assert.deepEqual(rows, [
      { user_id: fanA.user.id, status: 'settled', actual_runs: 9, actual_bucket: '6-10', points_awarded: 10 },
      { user_id: fanB.user.id, status: 'settled', actual_runs: 9, actual_bucket: '6-10', points_awarded: 3 },
      { user_id: fanC.user.id, status: 'settled', actual_runs: 9, actual_bucket: '6-10', points_awarded: 3 },
    ])

    // Predict Over 2 right after Over 1 completes -> allowed, then locked on opening no_ball
    assert.equal(
      (await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 2, bucket: '0-5' })).status,
      201,
    )
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', extraType: 'no_ball', runsExtras: 1, runsBatter: 0 }, { matchEventBus })
    assert.equal(
      (await postPrediction(baseUrl, fanB.token, LIVE_MATCH_ID, { innings: 1, over: 2, bucket: '0-5' })).status,
      409,
    )

    // Settlement idempotency: re-running settleCompletedOverInTx awards 0 extra points
    const repeat = settleCompletedOverInTx(db, {
      matchId: LIVE_MATCH_ID,
      inningsNumber: 1,
      overNumber: 1,
      actualRuns: 99,
      timestamp: new Date().toISOString(),
    })
    assert.equal(repeat.settledCount, 0)
    assert.equal(
      db.prepare('SELECT SUM(points_awarded) AS total FROM predictions WHERE user_id = ?').get(fanA.user.id).total,
      10,
    )
  })

  it('settles completed 6-ball over before voiding partial and unbowled overs on innings and match completion', async () => {
    // Predictions for Innings 1: Over 1 (will complete with 6 wickets = 0 runs), Over 2 (partial 1.4), Over 5 (unbowled)
    // Plus Innings 2: Over 1 (must stay pending on innings_change!)
    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '0-5' })).status, 201)
    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 2, bucket: '0-5' })).status, 201)
    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 5, bucket: '11+' })).status, 201)
    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 2, over: 1, bucket: '0-5' })).status, 201)
    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 2, over: 3, bucket: '6-10' })).status, 201)

    // 10 wickets -> Over 1 (6 legal balls, 0 runs) settled; Over 2 (4 legal balls) & Over 5 voided
    for (let i = 0; i < 10; i++) {
      recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', isWicket: true, wicketKind: 'bowled' }, { matchEventBus })
    }

    const inn1 = db
      .prepare('SELECT over_number, status, actual_runs, actual_bucket, points_awarded FROM predictions WHERE user_id = ? AND match_id = ? AND innings_number = 1 ORDER BY over_number ASC')
      .all(fanA.user.id, LIVE_MATCH_ID)
    assert.deepEqual(inn1, [
      { over_number: 1, status: 'settled', actual_runs: 0, actual_bucket: '0-5', points_awarded: 10 },
      { over_number: 2, status: 'void', actual_runs: null, actual_bucket: null, points_awarded: null },
      { over_number: 5, status: 'void', actual_runs: null, actual_bucket: null, points_awarded: null },
    ])

    // Completed innings rejects new predictions
    assert.equal(
      (await postPrediction(baseUrl, fanB.token, LIVE_MATCH_ID, { innings: 1, over: 10, bucket: '0-5' })).status,
      409,
    )

    // Void idempotency
    const repeatVoid = voidRemainingInningsPredictionsInTx(db, {
      matchId: LIVE_MATCH_ID,
      inningsNumber: 1,
      timestamp: new Date().toISOString(),
    })
    assert.equal(repeatVoid.voidedCount, 0)

    // Innings 2 Over 1 & 3 are still pending; win chase on delivery 1 (target = 1) -> voids both
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus })
    const inn2 = db
      .prepare('SELECT over_number, status, actual_runs, actual_bucket, points_awarded FROM predictions WHERE user_id = ? AND match_id = ? AND innings_number = 2 ORDER BY over_number ASC')
      .all(fanA.user.id, LIVE_MATCH_ID)
    assert.deepEqual(inn2, [
      { over_number: 1, status: 'void', actual_runs: null, actual_bucket: null, points_awarded: null },
      { over_number: 3, status: 'void', actual_runs: null, actual_bucket: null, points_awarded: null },
    ])
  })

  it('settles the final over when a match completes exactly on the 6th legal ball (X.6)', async () => {
    // Score 1 run in innings 1 then 10 wickets (all out) -> target = 2
    recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus })
    for (let i = 0; i < 10; i++) {
      recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', isWicket: true, wicketKind: 'bowled' }, { matchEventBus })
    }

    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 2, over: 1, bucket: '0-5' })).status, 201)
    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 2, over: 2, bucket: '11+' })).status, 201)

    // 5 dots + winning FOUR on ball 1.6 -> Over 1 (4 runs, '0-5') settled; Over 2 voided
    for (let i = 0; i < 5; i++) {
      recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 0 }, { matchEventBus })
    }
    const finalRes = recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 4 }, { matchEventBus })
    assert.equal(finalRes.match.status, 'completed')

    const inn2 = db
      .prepare('SELECT over_number, status, actual_runs, actual_bucket, points_awarded FROM predictions WHERE user_id = ? AND match_id = ? AND innings_number = 2 ORDER BY over_number ASC')
      .all(fanA.user.id, LIVE_MATCH_ID)
    assert.deepEqual(inn2, [
      { over_number: 1, status: 'settled', actual_runs: 4, actual_bucket: '0-5', points_awarded: 10 },
      { over_number: 2, status: 'void', actual_runs: null, actual_bucket: null, points_awarded: null },
    ])
  })

  it('ranks leaderboard deterministically without settledCount tie-breaker, supports matchId & limit, and hides emails', async () => {
    const insertSettled = db.prepare(`
      INSERT INTO predictions (
        user_id, match_id, innings_number, over_number, bucket, status,
        actual_runs, actual_bucket, points_awarded, settled_at
      ) VALUES (?, ?, ?, ?, ?, 'settled', ?, ?, ?, ?)
    `)

    // Tie-break check between fanA (lower userId) and fanB (higher userId):
    // Both have totalPoints=13, exactCount=1, bestStreak=1.
    // fanA has settledCount=3 (10 + 3 + 0 = 13), fanB has settledCount=2 (10 + 3 = 13).
    // With `userId ASC` (and NO `settledCount ASC`), fanA MUST rank ABOVE fanB!
    insertSettled.run(fanA.user.id, LIVE_MATCH_ID, 1, 1, '0-5', 2, '0-5', 10, '2026-12-27T01:01:00.000Z')
    insertSettled.run(fanA.user.id, LIVE_MATCH_ID, 1, 2, '6-10', 2, '0-5', 3, '2026-12-27T01:02:00.000Z')
    insertSettled.run(fanA.user.id, LIVE_MATCH_ID, 1, 3, '11+', 2, '0-5', 0, '2026-12-27T01:03:00.000Z')

    insertSettled.run(fanB.user.id, LIVE_MATCH_ID, 1, 1, '0-5', 2, '0-5', 10, '2026-12-27T01:01:00.000Z')
    insertSettled.run(fanB.user.id, LIVE_MATCH_ID, 1, 2, '6-10', 2, '0-5', 3, '2026-12-27T01:02:00.000Z')

    // fanC has 0 settled in LIVE_MATCH_ID, and 20 pts (2 exact) in UPCOMING_MATCH_ID
    insertSettled.run(fanC.user.id, UPCOMING_MATCH_ID, 1, 1, '6-10', 8, '6-10', 10, '2026-12-27T02:01:00.000Z')
    insertSettled.run(fanC.user.id, UPCOMING_MATCH_ID, 1, 2, '11+', 14, '11+', 10, '2026-12-27T02:02:00.000Z')

    // Add a pending prediction for fanD (0 settled -> must be excluded from public leaderboard, rank=null on /me)
    const fanD = await signup(baseUrl, 'fand@krikbuzz.test', 'FanPassword123!', 'Mira')
    await postPrediction(baseUrl, fanD.token, LIVE_MATCH_ID, { innings: 1, over: 10, bucket: '6-10' })

    // Insert settled admin row directly to verify role='fan' exclusion
    insertSettled.run(adminAuth.user.id, LIVE_MATCH_ID, 1, 1, '0-5', 2, '0-5', 10, '2026-12-27T01:01:00.000Z')

    // Global leaderboard: fanC (20) -> fanA (13, settled=3, lower userId) -> fanB (13, settled=2, higher userId)
    const globalRes = await fetch(`${baseUrl}/api/leaderboard`)
    assert.equal(globalRes.status, 200)
    const globalBody = await globalRes.json()
    assert.equal(globalBody.totalEntries, 3)
    assert.deepEqual(
      globalBody.entries.map((e) => [e.rank, e.userId, e.totalPoints, e.settledCount]),
      [
        [1, fanC.user.id, 20, 2],
        [2, fanA.user.id, 13, 3],
        [3, fanB.user.id, 13, 2],
      ],
    )
    assert.deepEqual(globalBody.methodology.tieBreaker, [
      'totalPoints DESC',
      'exactCount DESC',
      'bestStreak DESC',
      'userId ASC',
    ])
    for (const entry of globalBody.entries) {
      assert.equal('email' in entry, false)
      assert.equal('password_hash' in entry, false)
    }

    // Verify limit assigns ranks first before slicing
    const limited = await (await fetch(`${baseUrl}/api/leaderboard?limit=1`)).json()
    assert.equal(limited.totalEntries, 3)
    assert.equal(limited.entries.length, 1)
    assert.equal(limited.entries[0].userId, fanC.user.id)

    // Match-scoped leaderboard omits fanC (0 settled in LIVE_MATCH_ID)
    const matchLb = await (await fetch(`${baseUrl}/api/leaderboard?matchId=${LIVE_MATCH_ID}`)).json()
    assert.equal(matchLb.scope, 'match')
    assert.deepEqual(
      matchLb.entries.map((e) => e.userId),
      [fanA.user.id, fanB.user.id],
    )

    // /api/leaderboard/me for fanD (0 settled -> rank: null, pendingCount: 1)
    const meD = await (
      await fetch(`${baseUrl}/api/leaderboard/me`, {
        headers: { Authorization: `Bearer ${fanD.token}` },
      })
    ).json()
    assert.equal(meD.rank, null)
    assert.equal(meD.totalPoints, 0)
    assert.equal(meD.pendingCount, 1)

    // Multi-user privacy on /predictions/me
    const predMeB = await (
      await fetch(`${baseUrl}/api/matches/${LIVE_MATCH_ID}/predictions/me`, {
        headers: { Authorization: `Bearer ${fanB.token}` },
      })
    ).json()
    assert.ok(predMeB.predictions.every((p) => p.userId === fanB.user.id))
    assert.equal(predMeB.predictions.length, 2)

    // Invalid query params & unknown matchId
    assert.equal((await fetch(`${baseUrl}/api/leaderboard?limit=0`)).status, 400)
    assert.equal((await fetch(`${baseUrl}/api/leaderboard?limit=101`)).status, 400)
    assert.equal((await fetch(`${baseUrl}/api/leaderboard?limit=1&limit=2`)).status, 400)
    assert.equal((await fetch(`${baseUrl}/api/leaderboard?matchId=missing`)).status, 404)
  })

  it('breaks leaderboard ties by exactCount DESC and bestStreak DESC regardless of userId', async () => {
    const fanD = await signup(baseUrl, 'fand@krikbuzz.test', 'FanPassword123!', 'Mira')
    assert.ok(fanA.user.id < fanB.user.id)
    assert.ok(fanC.user.id < fanD.user.id)

    const insertSettled = db.prepare(`
      INSERT INTO predictions (
        user_id, match_id, innings_number, over_number, bucket, status,
        actual_runs, actual_bucket, points_awarded, settled_at
      ) VALUES (?, ?, ?, ?, ?, 'settled', ?, ?, ?, ?)
    `)

    // Pair A (30 pts): fanA (lower userId) has 10 adjacent (0 exact); fanB (higher userId) has 3 exact.
    // exactCount DESC must place fanB (#1) above fanA (#2).
    for (let over = 1; over <= 10; over++) {
      insertSettled.run(
        fanA.user.id,
        LIVE_MATCH_ID,
        1,
        over,
        '6-10',
        2,
        '0-5',
        3,
        `2026-12-27T01:${String(over).padStart(2, '0')}:00.000Z`,
      )
    }
    for (let over = 1; over <= 3; over++) {
      insertSettled.run(
        fanB.user.id,
        LIVE_MATCH_ID,
        1,
        over,
        '0-5',
        2,
        '0-5',
        10,
        `2026-12-27T01:${String(over).padStart(2, '0')}:00.000Z`,
      )
    }

    // Pair B (20 pts, 2 exact): fanC (lower userId) [10, 0, 10] -> bestStreak 1;
    // fanD (higher userId) [10, 10, 0] -> bestStreak 2.
    // bestStreak DESC must place fanD (#3) above fanC (#4).
    const seqC = [
      ['0-5', 2, '0-5', 10],
      ['11+', 2, '0-5', 0],
      ['0-5', 2, '0-5', 10],
    ]
    const seqD = [
      ['0-5', 2, '0-5', 10],
      ['0-5', 2, '0-5', 10],
      ['11+', 2, '0-5', 0],
    ]
    seqC.forEach(([bucket, actualRuns, actualBucket, pts], idx) => {
      insertSettled.run(
        fanC.user.id,
        LIVE_MATCH_ID,
        1,
        idx + 1,
        bucket,
        actualRuns,
        actualBucket,
        pts,
        `2026-12-27T02:0${idx + 1}:00.000Z`,
      )
    })
    seqD.forEach(([bucket, actualRuns, actualBucket, pts], idx) => {
      insertSettled.run(
        fanD.user.id,
        LIVE_MATCH_ID,
        1,
        idx + 1,
        bucket,
        actualRuns,
        actualBucket,
        pts,
        `2026-12-27T02:0${idx + 1}:00.000Z`,
      )
    })

    const res = await fetch(`${baseUrl}/api/leaderboard`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.totalEntries, 4)
    assert.deepEqual(
      body.entries.map((e) => [e.rank, e.userId, e.totalPoints, e.exactCount, e.bestStreak, e.currentStreak]),
      [
        [1, fanB.user.id, 30, 3, 3, 3],
        [2, fanA.user.id, 30, 0, 0, 0],
        [3, fanD.user.id, 20, 2, 2, 0],
        [4, fanC.user.id, 20, 2, 1, 1],
      ],
    )
  })

  it('persists and broadcasts ordered aggregate prediction WS events with zero PII leakage', async () => {
    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '0-5' })).status, 201)
    assert.equal((await postPrediction(baseUrl, fanB.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '6-10' })).status, 201)
    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 2, bucket: '11+' })).status, 201)

    const wsConn = connectWs(`${wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await wsConn.opened
    await wsConn.waitForMessage((m) => m.type === 'replay_complete')

    // 10 wickets -> Over 1 locks on ball 1, settles on ball 6, innings_change & void on ball 10
    for (let i = 0; i < 10; i++) {
      recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', isWicket: true, wicketKind: 'bowled' }, { matchEventBus })
    }

    await wsConn.waitForMessage((m) => m.type === 'event' && m.eventType === 'predictions_voided')
    const events = wsConn.messages.filter((m) => m.type === 'ball' || m.type === 'event')

    // Strictly increasing seq from 1..N with zero gaps
    for (let i = 0; i < events.length; i++) {
      assert.equal(events[i].seq, i + 1)
    }

    const types = events.map((e) => e.eventType)
    assert.deepEqual(types, [
      'ball',
      'predictions_locked', // ball 1 locked 2 predictions for Over 1
      'ball',
      'ball',
      'ball',
      'ball',
      'ball',
      'over_settled', // ball 6 settled 2 predictions for Over 1
      'ball',
      'predictions_locked', // ball 7 (Over 2 ball 1) locked 1 prediction for Over 2
      'ball',
      'ball',
      'ball',
      'innings_change', // ball 10 ended Innings 1
      'predictions_voided', // Over 2 partial prediction voided
    ])

    const lockEv = events.find((e) => e.eventType === 'predictions_locked')
    const settleEv = events.find((e) => e.eventType === 'over_settled')
    const voidEv = events.find((e) => e.eventType === 'predictions_voided')

    assert.deepEqual(lockEv.payload, { matchId: LIVE_MATCH_ID, inningsNumber: 1, overNumber: 1, lockedCount: 2 })
    assert.deepEqual(settleEv.payload, {
      matchId: LIVE_MATCH_ID,
      inningsNumber: 1,
      overNumber: 1,
      actualRuns: 0,
      actualBucket: '0-5',
      settledCount: 2,
      exactCount: 1,
      adjacentCount: 1,
      missCount: 0,
      leaderboardChanged: true,
    })
    assert.deepEqual(voidEv.payload, { matchId: LIVE_MATCH_ID, inningsNumber: 1, voidedCount: 1 })

    // Ensure no PII or private bucket choice appears in any prediction event
    for (const ev of [lockEv, settleEv, voidEv]) {
      const json = JSON.stringify(ev.payload)
      assert.ok(!json.includes('userId') && !json.includes('bucket') && !json.includes('email') && !json.includes('Aarav'))
    }

    await wsConn.close()
  })

  it('rolls back delivery, prediction changes, match_events, and last_event_seq atomically via SQLite trigger', async () => {
    const emitted = []
    matchEventBus.onAny((ev) => emitted.push(ev))

    assert.equal((await postPrediction(baseUrl, fanA.token, LIVE_MATCH_ID, { innings: 1, over: 1, bucket: '0-5' })).status, 201)

    // Test-only SQLite trigger forces failure right AFTER prediction row UPDATE (no production test hook!)
    db.exec(`
      CREATE TRIGGER test_fail_after_pred_update
      AFTER UPDATE ON predictions
      BEGIN
        SELECT RAISE(ABORT, 'forced_prediction_update_failure');
      END;
    `)

    // 1. Rollback on over-start lock (delivery 1)
    assert.throws(() => {
      recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 4 }, { matchEventBus })
    }, /forced_prediction_update_failure/)

    assert.equal(emitted.length, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM deliveries WHERE match_id = ?').get(LIVE_MATCH_ID).c, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM match_events WHERE match_id = ?').get(LIVE_MATCH_ID).c, 0)
    assert.equal(db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get(LIVE_MATCH_ID).last_event_seq, 0)
    assert.equal(
      db.prepare('SELECT status FROM predictions WHERE user_id = ? AND match_id = ? AND innings_number = 1 AND over_number = 1')
        .get(fanA.user.id, LIVE_MATCH_ID).status,
      'pending',
    )

    // Drop trigger to record 5 legal balls (locks on ball 1 cleanly)
    db.exec('DROP TRIGGER test_fail_after_pred_update;')
    for (let i = 0; i < 5; i++) {
      recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 0 }, { matchEventBus })
    }
    const seqBeforeSettle = db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get(LIVE_MATCH_ID).last_event_seq
    const eventsBeforeSettle = emitted.length

    // 2. Rollback on over-completion settlement (6th legal ball)
    db.exec(`
      CREATE TRIGGER test_fail_after_pred_update
      AFTER UPDATE ON predictions
      BEGIN
        SELECT RAISE(ABORT, 'forced_prediction_settle_failure');
      END;
    `)

    assert.throws(() => {
      recordDelivery(db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus })
    }, /forced_prediction_settle_failure/)

    assert.equal(emitted.length, eventsBeforeSettle)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM deliveries WHERE match_id = ?').get(LIVE_MATCH_ID).c, 5)
    assert.equal(db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get(LIVE_MATCH_ID).last_event_seq, seqBeforeSettle)
    assert.deepEqual(
      db.prepare('SELECT status, actual_runs, actual_bucket, points_awarded, settled_at FROM predictions WHERE user_id = ? AND match_id = ? AND innings_number = 1 AND over_number = 1')
        .get(fanA.user.id, LIVE_MATCH_ID),
      { status: 'locked', actual_runs: null, actual_bucket: null, points_awarded: null, settled_at: null },
    )
  })
})
