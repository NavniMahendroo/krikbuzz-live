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
import {
  METHODOLOGY_VERSION,
  computeMatchMomentum,
  computeWinProbability,
} from '../src/services/analyticsService.js'
import { createMatchEventBus } from '../src/services/matchEventBus.js'
import { recordDelivery } from '../src/services/matchService.js'
import { createWsTicketService } from '../src/services/wsTicketService.js'
import { createMatchWebSocketServer } from '../src/ws/wsServer.js'

const TEST_JWT_SECRET = 'test-only-analytics-jwt-secret-at-least-32-chars'
const LIVE_MATCH_ID = 'ind-vs-aus-t20-live'
const UPCOMING_MATCH_ID = 'eng-vs-sa-t20-upcoming'

function baseMatch(overrides = {}) {
  return {
    id: 'test-match',
    total_overs: 20,
    status: 'live',
    current_innings: 1,
    winner_side: null,
    team_a_short: 'IND',
    team_b_short: 'AUS',
    ...overrides,
  }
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

async function createAnalyticsHarness({ wsOptions = {} } = {}) {
  const config = parseEnv({
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    JWT_SECRET: TEST_JWT_SECRET,
    JWT_EXPIRES_IN: '1h',
    CLIENT_ORIGIN: 'http://localhost:5173',
  })
  const db = openDatabase(':memory:')
  runMigrations(db)
  seedDatabase(db)

  const matchEventBus = createMatchEventBus()
  const wsTicketService = createWsTicketService()

  const app = createApp({
    db,
    config,
    options: { matchEventBus, wsTicketService },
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
    server,
    wsServer,
    matchEventBus,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    async close() {
      await wsServer.close()
      await new Promise((resolve) => server.close(resolve))
      db.close()
    },
  }
}

describe('computeWinProbability unit tests (heuristic-t20-v1)', () => {
  it('handles upcoming, completed A/B/tie/no_result, and unavailable states accurately', () => {
    const pre = computeWinProbability({ match: baseMatch({ status: 'upcoming' }), scoreboard: { innings: [] } })
    assert.equal(pre.available, true)
    assert.equal(pre.state, 'pre_match')
    assert.equal(pre.isEstimate, true)
    assert.equal(pre.methodologyVersion, METHODOLOGY_VERSION)
    assert.equal(pre.teamA.probability, 50)
    assert.equal(pre.teamB.probability, 50)
    assert.ok(pre.methodology.limitations.length > 0)

    for (const [winnerSide, expA, expB] of [
      ['A', 100, 0],
      ['B', 0, 100],
      ['tie', 50, 50],
    ]) {
      const fin = computeWinProbability({
        match: baseMatch({ status: 'completed', winner_side: winnerSide, current_innings: 2 }),
        scoreboard: { innings: [] },
      })
      assert.equal(fin.available, true)
      assert.equal(fin.state, 'final')
      assert.equal(fin.isEstimate, false)
      assert.equal(fin.teamA.probability, expA)
      assert.equal(fin.teamB.probability, expB)
    }

    const nr = computeWinProbability({
      match: baseMatch({ status: 'completed', winner_side: 'no_result', current_innings: 1 }),
      scoreboard: { innings: [] },
    })
    assert.equal(nr.available, false)
    assert.equal(nr.state, 'unavailable')
    assert.equal(nr.reason, 'no_result')
    assert.equal(nr.teamA, null)
    assert.equal(nr.teamB, null)

    const missingInn = computeWinProbability({
      match: baseMatch({ status: 'live', current_innings: 1 }),
      scoreboard: { innings: [] },
    })
    assert.equal(missingInn.available, false)
    assert.equal(missingInn.reason, 'missing_active_innings')
  })

  it('keeps live Innings 1 probabilities bounded [1, 99], summing to 100, monotonic on runs/wickets, and side-aware', () => {
    const start = computeWinProbability({
      match: baseMatch(),
      scoreboard: {
        innings: [
          { inningsNumber: 1, battingTeamSide: 'A', runs: 0, wickets: 0, legalBalls: 0, runRate: 0, targetRuns: null, requiredRunRate: null },
        ],
      },
    })
    assert.equal(start.teamA.probability, 50)
    assert.equal(start.teamB.probability, 50)

    const strong = computeWinProbability({
      match: baseMatch(),
      scoreboard: {
        innings: [
          { inningsNumber: 1, battingTeamSide: 'A', runs: 110, wickets: 1, legalBalls: 60, runRate: 11, targetRuns: null, requiredRunRate: null },
        ],
      },
    })
    const weak = computeWinProbability({
      match: baseMatch(),
      scoreboard: {
        innings: [
          { inningsNumber: 1, battingTeamSide: 'A', runs: 60, wickets: 6, legalBalls: 60, runRate: 6, targetRuns: null, requiredRunRate: null },
        ],
      },
    })
    assert.ok(strong.teamA.probability > 50 && strong.teamA.probability <= 99)
    assert.ok(weak.teamA.probability < 50 && weak.teamA.probability >= 1)
    assert.equal(Math.round((strong.teamA.probability + strong.teamB.probability) * 10) / 10, 100)
    assert.equal(Math.round((weak.teamA.probability + weak.teamB.probability) * 10) / 10, 100)

    // Same batting state with Team B batting flips probabilities accurately
    const strongB = computeWinProbability({
      match: baseMatch(),
      scoreboard: {
        innings: [
          { inningsNumber: 1, battingTeamSide: 'B', runs: 110, wickets: 1, legalBalls: 60, runRate: 11, targetRuns: null, requiredRunRate: null },
        ],
      },
    })
    assert.equal(strongB.teamB.probability, strong.teamA.probability)
    assert.equal(strongB.teamA.probability, strong.teamB.probability)
  })

  it('handles live Innings 2 chases, missing target, zero balls, all-out, and chase victory boundaries', () => {
    const missingTarget = computeWinProbability({
      match: baseMatch({ current_innings: 2 }),
      scoreboard: {
        innings: [
          { inningsNumber: 2, battingTeamSide: 'B', runs: 40, wickets: 2, legalBalls: 30, runRate: 8, targetRuns: null, requiredRunRate: null },
        ],
      },
    })
    assert.equal(missingTarget.available, false)
    assert.equal(missingTarget.reason, 'missing_target')

    const easyChase = computeWinProbability({
      match: baseMatch({ current_innings: 2 }),
      scoreboard: {
        innings: [
          { inningsNumber: 2, battingTeamSide: 'B', runs: 145, wickets: 2, legalBalls: 108, runRate: 8.06, targetRuns: 155, requiredRunRate: 5 },
        ],
      },
    })
    const hardChase = computeWinProbability({
      match: baseMatch({ current_innings: 2 }),
      scoreboard: {
        innings: [
          { inningsNumber: 2, battingTeamSide: 'B', runs: 130, wickets: 8, legalBalls: 114, runRate: 6.84, targetRuns: 155, requiredRunRate: 25 },
        ],
      },
    })
    assert.ok(easyChase.teamB.probability > easyChase.teamA.probability)
    assert.ok(hardChase.teamB.probability < hardChase.teamA.probability)
    assert.ok(hardChase.teamB.probability >= 1 && hardChase.teamA.probability <= 99)
    assert.equal(Math.round((easyChase.teamA.probability + easyChase.teamB.probability) * 10) / 10, 100)
    assert.equal(Math.round((hardChase.teamA.probability + hardChase.teamB.probability) * 10) / 10, 100)

    // Defensive boundary guards: runsNeeded === 0, all-out tie, ballsRemaining === 0 loss
    const won = computeWinProbability({
      match: baseMatch({ current_innings: 2 }),
      scoreboard: {
        innings: [{ inningsNumber: 2, battingTeamSide: 'B', runs: 155, wickets: 4, legalBalls: 110, runRate: 8.45, targetRuns: 155, requiredRunRate: null }],
      },
    })
    assert.equal(won.teamB.probability, 100)
    assert.equal(won.teamA.probability, 0)

    const tiedAtEnd = computeWinProbability({
      match: baseMatch({ current_innings: 2 }),
      scoreboard: {
        innings: [{ inningsNumber: 2, battingTeamSide: 'B', runs: 154, wickets: 10, legalBalls: 100, runRate: 9.24, targetRuns: 155, requiredRunRate: null }],
      },
    })
    assert.equal(tiedAtEnd.teamA.probability, 50)
    assert.equal(tiedAtEnd.teamB.probability, 50)

    const lostAtEnd = computeWinProbability({
      match: baseMatch({ current_innings: 2 }),
      scoreboard: {
        innings: [{ inningsNumber: 2, battingTeamSide: 'B', runs: 140, wickets: 5, legalBalls: 120, runRate: 7, targetRuns: 155, requiredRunRate: null }],
      },
    })
    assert.equal(lostAtEnd.teamA.probability, 100)
    assert.equal(lostAtEnd.teamB.probability, 0)
  })
})

describe('computeMatchMomentum unit tests', () => {
  it('returns empty points with zero deliveries and handles extras, boundaries, wickets, partial overs, and innings reset', () => {
    const empty = computeMatchMomentum({
      match: baseMatch({ status: 'upcoming' }),
      inningsRows: [
        { innings_number: 1, batting_team_side: 'A', bowling_team_side: 'B', target_runs: null },
        { innings_number: 2, batting_team_side: 'B', bowling_team_side: 'A', target_runs: null },
      ],
      deliveries: [],
    })
    assert.deepEqual(empty.points, [])
    assert.equal(empty.inningsDividerAfter, null)

    const mom = computeMatchMomentum({
      match: baseMatch(),
      inningsRows: [
        { innings_number: 1, batting_team_side: 'A', bowling_team_side: 'B', target_runs: null },
        { innings_number: 2, batting_team_side: 'B', bowling_team_side: 'A', target_runs: 15 },
      ],
      deliveries: [
        // I1 O1 (Team A): wide(1) + 4 + 6 + nb(1+0) + bye(1) + leg_bye(1) + dot + wicket => 14 runs, 4 extras, 5 legal balls (partial)
        { innings_number: 1, over_number: 1, seq: 1, is_legal_ball: 0, runs_batter: 0, runs_extras: 1, is_wicket: 0 },
        { innings_number: 1, over_number: 1, seq: 2, is_legal_ball: 1, runs_batter: 4, runs_extras: 0, is_wicket: 0 },
        { innings_number: 1, over_number: 1, seq: 3, is_legal_ball: 1, runs_batter: 6, runs_extras: 0, is_wicket: 0 },
        { innings_number: 1, over_number: 1, seq: 4, is_legal_ball: 0, runs_batter: 0, runs_extras: 1, is_wicket: 0 },
        { innings_number: 1, over_number: 1, seq: 5, is_legal_ball: 1, runs_batter: 0, runs_extras: 1, is_wicket: 0 },
        { innings_number: 1, over_number: 1, seq: 6, is_legal_ball: 1, runs_batter: 0, runs_extras: 1, is_wicket: 0 },
        { innings_number: 1, over_number: 1, seq: 7, is_legal_ball: 1, runs_batter: 0, runs_extras: 0, is_wicket: 1 },
        // I2 O1 (Team B): 6 runs + 4 + 1 wicket -> negative sign for Team B advantage!
        { innings_number: 2, over_number: 1, seq: 10, is_legal_ball: 1, runs_batter: 6, runs_extras: 0, is_wicket: 0 },
        { innings_number: 2, over_number: 1, seq: 11, is_legal_ball: 1, runs_batter: 4, runs_extras: 0, is_wicket: 0 },
      ],
    })

    assert.equal(mom.inningsDividerAfter, 'I1 O1')
    assert.equal(mom.points.length, 2)
    assert.equal(mom.points[0].runs, 14)
    assert.equal(mom.points[0].extras, 4)
    assert.equal(mom.points[0].fours, 1)
    assert.equal(mom.points[0].sixes, 1)
    assert.equal(mom.points[0].wickets, 1)
    assert.equal(mom.points[0].legalBalls, 5)
    assert.equal(mom.points[0].isCompleteOver, false)
    assert.equal(mom.points[0].lastSeq, 7)

    // Innings 2 starts from reset baseline 0; Team B dominates -> score < 0, dominantSide === 'B'
    assert.equal(mom.points[1].inningsNumber, 2)
    assert.equal(mom.points[1].battingTeamSide, 'B')
    assert.ok(mom.points[1].score < 0)
    assert.equal(mom.points[1].dominantSide, 'B')
    assert.equal(mom.points[1].score, Math.round(mom.points[1].rawDelta * 1.8 * 10) / 10)
  })
})

describe('Analytics HTTP endpoint, live WS side-channel & fault isolation', () => {
  let harness

  beforeEach(async () => {
    harness = await createAnalyticsHarness()
  })

  afterEach(async () => {
    if (harness) await harness.close()
  })

  it('serves deterministic analytics, 404 on unknown match, and reconstructs completed fixture (39 over points)', async () => {
    assert.equal((await fetch(`${harness.baseUrl}/api/matches/missing/analytics`)).status, 404)

    const upcoming = await (await fetch(`${harness.baseUrl}/api/matches/${UPCOMING_MATCH_ID}/analytics`)).json()
    assert.equal(upcoming.winProbability.state, 'pre_match')
    assert.equal(upcoming.winProbability.teamA.probability, 50)
    assert.deepEqual(upcoming.momentum.points, [])

    const res1 = await (await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_FIXTURE_MATCH_ID}/analytics`)).json()
    const res2 = await (await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_FIXTURE_MATCH_ID}/analytics`)).json()

    // Deterministic across repeated requests (excluding generatedAt timestamp)
    assert.deepEqual({ ...res1, generatedAt: null }, { ...res2, generatedAt: null })
    assert.equal(res1.status, 'completed')
    assert.equal(res1.lastEventSeq, 238)
    assert.equal(res1.winProbability.state, 'final')
    assert.equal(res1.winProbability.isEstimate, false)
    assert.equal(res1.winProbability.teamA.probability, 0)
    assert.equal(res1.winProbability.teamB.probability, 100)
    assert.equal(res1.momentum.inningsDividerAfter, 'I1 O20')
    assert.equal(res1.momentum.points.length, 39)
    assert.equal(res1.momentum.points[38].label, 'I2 O19')
    assert.equal(res1.momentum.points[38].legalBalls, 2)
    assert.equal(res1.momentum.points[38].isCompleteOver, false)
  })

  it('broadcasts live analytics side-channel without altering match_events.seq, handles backpressure, and isolates failures', async () => {
    await harness.close()
    let backedUpClient = null
    let simulateBackpressure = false

    harness = await createAnalyticsHarness({
      wsOptions: {
        softBufferedAmount: 100,
        getBufferedAmount: (_ws, client) => (simulateBackpressure && client === backedUpClient ? 500 : 0),
        onBeforeFlushHook: ({ client }) => {
          if (!backedUpClient) backedUpClient = client
        },
      },
    })

    const c1 = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await c1.opened
    await c1.waitForMessage((m) => m.type === 'replay_complete')

    const c2 = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await c2.opened
    await c2.waitForMessage((m) => m.type === 'replay_complete')

    // Ball 1 -> both receive ball (seq=1) + analytics (lastEventSeq=1, partial over I1 O1)
    recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 4 }, { matchEventBus: harness.matchEventBus })
    const a1 = await c1.waitForMessage((m) => m.type === 'analytics' && m.lastEventSeq === 1)
    assert.equal(a1.latestMomentumPoint.label, 'I1 O1')
    assert.equal(a1.latestMomentumPoint.runs, 4)
    assert.equal(a1.latestMomentumPoint.legalBalls, 1)
    assert.equal(a1.latestMomentumPoint.isCompleteOver, false)

    // Ball 2 with backpressure on c1 -> c1 skips analytics WITHOUT disconnecting and still receives ball seq=2
    simulateBackpressure = true
    recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 6 }, { matchEventBus: harness.matchEventBus })
    await c1.waitForMessage((m) => (m.type === 'ball' || m.type === 'event') && m.seq === 2)
    const a2 = await c2.waitForMessage((m) => m.type === 'analytics' && m.lastEventSeq === 2)
    assert.equal(a2.latestMomentumPoint.runs, 10)
    assert.equal(a2.latestMomentumPoint.legalBalls, 2)
    assert.equal(c1.messages.filter((m) => m.type === 'analytics' && m.lastEventSeq === 2).length, 0)

    // match_events & last_event_seq strictly unaffected by analytics frames
    assert.equal(harness.db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get(LIVE_MATCH_ID).last_event_seq, 2)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS c FROM match_events WHERE match_id = ?').get(LIVE_MATCH_ID).c, 2)

    // Refresh/recovery via HTTP reflects full state
    const recovered = await (await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/analytics`)).json()
    assert.equal(recovered.lastEventSeq, 2)
    assert.equal(recovered.momentum.points[0].runs, 10)
    assert.equal(recovered.momentum.points[0].legalBalls, 2)

    // Analytics listener failure & emitAnalyticsEvent throw MUST NOT fail committed delivery
    const errs = []
    const origErr = console.error
    console.error = (m) => errs.push(String(m))
    try {
      harness.matchEventBus.onAnalytics(() => {
        throw new Error('analytics listener boom')
      })
      const delivered3 = recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 1 }, { matchEventBus: harness.matchEventBus })
      assert.equal(delivered3.delivery.seq, 3)

      const origEmit = harness.matchEventBus.emitAnalyticsEvent
      harness.matchEventBus.emitAnalyticsEvent = () => {
        throw new Error('emit analytics boom')
      }
      const delivered4 = recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 2 }, { matchEventBus: harness.matchEventBus })
      assert.equal(delivered4.delivery.seq, 4)
      harness.matchEventBus.emitAnalyticsEvent = origEmit
    } finally {
      console.error = origErr
    }
    assert.ok(errs.some((e) => e.includes('analytics_event_listener_error')))
    assert.ok(errs.some((e) => e.includes('analytics_broadcast_error')))

    // Normal & forced shutdown unsubscribe analyticsSubscribed cleanly
    assert.equal(harness.wsServer.getStats().analyticsSubscribed, true)
    await Promise.all([c1.close(), c2.close()])
    await harness.wsServer.close()
    assert.equal(harness.wsServer.getStats().analyticsSubscribed, false)

    // Also verify forceClose() unsubscribes analyticsSubscribed
    const harness2 = await createAnalyticsHarness()
    assert.equal(harness2.wsServer.getStats().analyticsSubscribed, true)
    harness2.wsServer.forceClose()
    assert.equal(harness2.wsServer.getStats().analyticsSubscribed, false)
    await harness2.close()
  })
})
