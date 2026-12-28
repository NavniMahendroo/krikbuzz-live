import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'
import { seedDatabase } from '../src/db/seed.js'
import { COMPLETED_FIXTURE_MATCH_ID, seedCompletedFixture } from '../src/db/seedFixtures.js'
import { provisionAdmin } from '../src/services/adminProvisioner.js'
import { createMatchEventBus } from '../src/services/matchEventBus.js'
import { recordDelivery } from '../src/services/matchService.js'

const TEST_JWT_SECRET = 'test-only-matches-jwt-secret-at-least-32-chars'
const TEST_BCRYPT_ROUNDS = 4

async function login(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  assert.equal(res.status, 200)
  return (await res.json()).token
}

async function signup(baseUrl, email, password, name = 'Fan User') {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, name }),
  })
  assert.equal(res.status, 201)
  return (await res.json()).token
}

describe('Match APIs, simulation, transactions, pagination & seed fixture', () => {
  let db
  let server
  let baseUrl
  let matchEventBus
  let adminToken
  let fanToken

  beforeEach(async () => {
    const config = parseEnv({
      NODE_ENV: 'test',
      DATABASE_PATH: ':memory:',
      JWT_SECRET: TEST_JWT_SECRET,
      JWT_EXPIRES_IN: '1h',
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
    const app = createApp({
      db,
      config,
      options: {
        matchEventBus,
        auth: {
          bcryptRounds: TEST_BCRYPT_ROUNDS,
          rateLimits: {
            signup: { windowMs: 60_000, maxRequests: 100 },
            login: { windowMs: 60_000, maxRequests: 100 },
          },
        },
      },
    })

    server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`

    adminToken = await login(baseUrl, 'admin@krikbuzz.test', 'AdminPassword123!')
    fanToken = await signup(baseUrl, 'fan@krikbuzz.test', 'FanPassword123!')
  })

  afterEach(async () => {
    if (server) await new Promise((resolve) => server.close(resolve))
    if (db) db.close()
  })

  it('GET /api/matches lists 4 simulated T20 matches (incl. always-live demo) with computed completed fixture', async () => {
    const res = await fetch(`${baseUrl}/api/matches`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.matches.length, 4)
    assert.deepEqual(
      body.matches.map((m) => m.status),
      ['live', 'live', 'upcoming', 'completed'],
    )
    assert.ok(body.matches.some((m) => m.id === 'demo'))
    assert.ok(body.matches.every((m) => m.isSimulated === true))

    const completed = body.matches.find((m) => m.id === COMPLETED_FIXTURE_MATCH_ID)
    assert.ok(completed.targetRuns > 0)
    assert.ok(completed.winnerSide === 'A' || completed.winnerSide === 'B')
    assert.ok(completed.resultSummary)
    assert.equal(completed.inningsSummary[0].runs + 1, completed.targetRuns)
    assert.ok(completed.inningsSummary[1].runs >= completed.targetRuns)
  })

  it('GET /api/matches/:id returns full match detail and 404 for unknown match', async () => {
    const okRes = await fetch(`${baseUrl}/api/matches/${COMPLETED_FIXTURE_MATCH_ID}`)
    assert.equal(okRes.status, 200)
    const detail = await okRes.json()
    assert.equal(detail.players.length, 22)
    assert.ok(detail.scoreboard.innings[0].extras.wides >= 1)
    assert.ok(detail.scoreboard.innings[0].extras.noBalls >= 1)
    assert.ok(detail.scoreboard.innings[0].extras.byes >= 1)
    assert.ok(detail.scoreboard.innings[0].extras.legByes >= 1)
    assert.ok(detail.scoreboard.innings[0].bowlers.some((b) => b.maidens >= 1))
    assert.ok(detail.scoreboard.innings[0].fallOfWickets.some((w) => w.wicketKind === 'run_out'))

    const missingRes = await fetch(`${baseUrl}/api/matches/does-not-exist`)
    assert.equal(missingRes.status, 404)
  })

  it('GET /api/matches/:id/balls paginates via nextSince without skipping across non-ball events', async () => {
    // Completed match has match_started (seq=1), balls, innings_change, and match_completed events
    const collected = []
    let since = 0
    let pages = 0

    while (true) {
      const res = await fetch(
        `${baseUrl}/api/matches/${COMPLETED_FIXTURE_MATCH_ID}/balls?since=${since}&limit=50`,
      )
      assert.equal(res.status, 200)
      const page = await res.json()
      pages += 1

      // Snapshot consistency: every ball returned has seq <= lastEventSeq
      assert.ok(page.balls.every((b) => b.seq <= page.lastEventSeq))
      collected.push(...page.balls)

      if (page.hasMore) {
        assert.ok(page.nextSince < page.lastEventSeq)
        since = page.nextSince
      } else {
        break
      }
    }

    assert.ok(pages >= 4)
    const dbCount = db
      .prepare('SELECT COUNT(*) AS count FROM deliveries WHERE match_id = ?')
      .get(COMPLETED_FIXTURE_MATCH_ID).count
    assert.equal(collected.length, dbCount)

    // Strictly increasing, no duplicates
    for (let i = 1; i < collected.length; i++) {
      assert.ok(collected[i].seq > collected[i - 1].seq)
    }

    // Invalid query parameters and unknown match
    for (const qs of ['since=-1', 'since=abc', 'since=1.5', 'limit=0', 'limit=10001']) {
      const bad = await fetch(`${baseUrl}/api/matches/${COMPLETED_FIXTURE_MATCH_ID}/balls?${qs}`)
      assert.equal(bad.status, 400)
    }
    const missing = await fetch(`${baseUrl}/api/matches/missing/balls?since=0`)
    assert.equal(missing.status, 404)

    // Pagination right after the final ball when trailing match_completed event exists
    const lastBallSeq = collected[collected.length - 1].seq
    const trailingRes = await fetch(
      `${baseUrl}/api/matches/${COMPLETED_FIXTURE_MATCH_ID}/balls?since=${lastBallSeq}`,
    )
    assert.equal(trailingRes.status, 200)
    const trailingPage = await trailingRes.json()
    assert.deepEqual(trailingPage.balls, [])
    assert.equal(trailingPage.hasMore, false)
    assert.equal(trailingPage.nextSince, lastBallSeq)
    assert.equal(trailingPage.lastEventSeq, lastBallSeq + 1)
  })

  it('POST /api/matches/:id/start enforces admin RBAC and match state transitions', async () => {
    const upcomingId = 'eng-vs-sa-t20-upcoming'
    const events = []
    matchEventBus.onAny((ev) => events.push(ev))

    assert.equal((await fetch(`${baseUrl}/api/matches/${upcomingId}/start`, { method: 'POST' })).status, 401)
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/${upcomingId}/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}` },
      })).status,
      403,
    )
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/missing/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      })).status,
      404,
    )
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/${COMPLETED_FIXTURE_MATCH_ID}/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      })).status,
      409,
    )

    const okRes = await fetch(`${baseUrl}/api/matches/${upcomingId}/start`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ tossWinnerSide: 'B', tossDecision: 'bowl' }),
    })
    assert.equal(okRes.status, 200)
    const body = await okRes.json()
    assert.equal(body.match.status, 'live')
    assert.equal(body.match.lastEventSeq, 1)
    assert.equal(body.event.eventType, 'match_started')
    assert.equal(body.scoreboard.innings[0].battingTeamSide, 'A')
    assert.equal(events.length, 1)

    // Starting again -> 409
    const dupRes = await fetch(`${baseUrl}/api/matches/${upcomingId}/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    assert.equal(dupRes.status, 409)
  })

  it('POST /api/matches/:id/simulate enforces RBAC, state checks, validation, and player ownership', async () => {
    const liveId = 'ind-vs-aus-t20-live'

    assert.equal((await fetch(`${baseUrl}/api/matches/${liveId}/simulate`, { method: 'POST' })).status, 401)
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/${liveId}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}` },
      })).status,
      403,
    )
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/eng-vs-sa-t20-upcoming/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      })).status,
      409,
    )
    assert.equal(
      (await fetch(`${baseUrl}/api/matches/${COMPLETED_FIXTURE_MATCH_ID}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      })).status,
      409,
    )

    // Reject no_ball with runsExtras != 1
    const badNoBall = await fetch(`${baseUrl}/api/matches/${liveId}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'manual', extraType: 'no_ball', runsExtras: 2, runsBatter: 0 }),
    })
    assert.equal(badNoBall.status, 400)

    // Reject wrong-team bowler
    const teamAPlayer = db
      .prepare("SELECT id FROM players WHERE match_id = ? AND team_side = 'A' LIMIT 1")
      .get(liveId)
    const badBowler = await fetch(`${baseUrl}/api/matches/${liveId}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'manual', runsBatter: 0, bowlerId: teamAPlayer.id }),
    })
    assert.equal(badBowler.status, 400)

    // Valid manual ball + random ball both succeed
    const manualRes = await fetch(`${baseUrl}/api/matches/${liveId}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'manual', runsBatter: 4 }),
    })
    assert.equal(manualRes.status, 201)
    const manualBody = await manualRes.json()
    assert.equal(manualBody.delivery.seq, 1)
    assert.equal(manualBody.scoreboard.innings[0].runs, 4)
    assert.equal(manualBody.scoreboard.innings[0].overs, '0.1')

    // Reject mid-over bowler switch
    const altBowler = db
      .prepare("SELECT id FROM players WHERE match_id = ? AND team_side = 'B' AND id <> ? LIMIT 1")
      .get(liveId, manualBody.delivery.bowlerId)
    const midOverSwitch = await fetch(`${baseUrl}/api/matches/${liveId}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'manual', runsBatter: 0, bowlerId: altBowler.id }),
    })
    assert.equal(midOverSwitch.status, 400)

    const randomRes = await fetch(`${baseUrl}/api/matches/${liveId}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'random' }),
    })
    assert.equal(randomRes.status, 201)
    assert.equal((await randomRes.json()).delivery.seq, 2)
  })

  it('assigns distinct increasing seqs on transition events, commits before emitting, and rolls back cleanly', async () => {
    const liveId = 'ind-vs-aus-t20-live'
    const emitted = []
    let sawCommittedRowInListener = false

    matchEventBus.onAny((ev) => {
      emitted.push(ev)
      if (ev.eventType === 'ball') {
        const row = db
          .prepare('SELECT seq FROM deliveries WHERE match_id = ? AND seq = ?')
          .get(ev.matchId, ev.seq)
        if (row && row.seq === ev.seq) sawCommittedRowInListener = true
      }
    })

    // Listener error must NOT break committed delivery
    matchEventBus.on('ball', () => {
      throw new Error('simulated listener boom')
    })

    const origErr = console.error
    console.error = () => {}
    try {
      // Take 10 wickets to trigger innings_change transition
      for (let i = 1; i <= 10; i++) {
        recordDelivery(db, liveId, { mode: 'manual', isWicket: true, wicketKind: 'bowled' }, { matchEventBus })
      }
    } finally {
      console.error = origErr
    }

    assert.equal(sawCommittedRowInListener, true)
    const ball10 = emitted.find((e) => e.eventType === 'ball' && e.seq === 10)
    const innChange = emitted.find((e) => e.eventType === 'innings_change')
    assert.ok(ball10)
    assert.ok(innChange)
    assert.equal(innChange.seq, 11)
    assert.equal(db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get(liveId).last_event_seq, 11)

    // Rollback safety: forced error inside transaction persists 0 rows and emits 0 events
    const emittedBefore = emitted.length
    assert.throws(() => {
      recordDelivery(
        db,
        liveId,
        { mode: 'manual', runsBatter: 6 },
        {
          matchEventBus,
          beforeCommitHook: () => {
            throw new Error('forced mid-tx failure')
          },
        },
      )
    }, /forced mid-tx failure/)
    assert.equal(emitted.length, emittedBefore)
    assert.equal(db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get(liveId).last_event_seq, 11)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE match_id = ?').get(liveId).count, 10)
  })

  it('produces unique strictly increasing seq values under concurrent simulate requests', async () => {
    const liveId = 'ind-vs-aus-t20-live'
    const requests = Array.from({ length: 12 }, () =>
      fetch(`${baseUrl}/api/matches/${liveId}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'manual', runsBatter: 1 }),
      }),
    )
    const responses = await Promise.all(requests)
    for (const r of responses) assert.equal(r.status, 201)
    const payloads = await Promise.all(responses.map((r) => r.json()))
    const seqs = payloads.map((p) => p.delivery.seq).sort((a, b) => a - b)
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  })

  it('seedCompletedFixture is idempotent, silent on event bus, recovers 0-ball shell, and rolls back on failure', () => {
    // 1. Live event bus attached to the exact DB receives 0 events during fixture replay
    const liveBusEvents = []
    matchEventBus.onAny((ev) => liveBusEvents.push(ev))
    const seedFixtureSrc = fs
      .readFileSync(fileURLToPath(new URL('../src/db/seedFixtures.js', import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')
    assert.doesNotMatch(
      seedFixtureSrc,
      /matchEventBus|emitMatchEvent|emitBatch|\bstartMatch\s*\(|\brecordDelivery\s*\(/,
    )

    const originalCount = db
      .prepare('SELECT COUNT(*) AS count FROM deliveries WHERE match_id = ?')
      .get(COMPLETED_FIXTURE_MATCH_ID).count

    // Simulate Milestone 1 DB state (completed shell with 0 deliveries) -> recovers silently
    db.prepare('DELETE FROM deliveries WHERE match_id = ?').run(COMPLETED_FIXTURE_MATCH_ID)
    db.prepare('DELETE FROM match_events WHERE match_id = ?').run(COMPLETED_FIXTURE_MATCH_ID)
    const recovered = seedCompletedFixture(db)
    assert.equal(recovered.seededCompletedFixture, true)
    assert.equal(liveBusEvents.length, 0)
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE match_id = ?').get(COMPLETED_FIXTURE_MATCH_ID).count,
      originalCount,
    )

    // Idempotent second call skips cleanly
    const secondSeed = seedDatabase(db)
    assert.equal(secondSeed.completedFixture.seededCompletedFixture, false)
    assert.equal(secondSeed.completedFixture.reason, 'already_populated')
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE match_id = ?').get(COMPLETED_FIXTURE_MATCH_ID).count,
      originalCount,
    )

    // 2. Genuine mid-fixture failure rolls back partial deliveries, match_events, innings, and match state
    const freshDb = openDatabase(':memory:')
    try {
      runMigrations(freshDb)
      seedDatabase(freshDb)
      freshDb.prepare('DELETE FROM deliveries WHERE match_id = ?').run(COMPLETED_FIXTURE_MATCH_ID)
      freshDb.prepare('DELETE FROM match_events WHERE match_id = ?').run(COMPLETED_FIXTURE_MATCH_ID)
      freshDb
        .prepare(
          "UPDATE matches SET status = 'completed', last_event_seq = 0, target_runs = NULL, winner_side = NULL, result_summary = NULL WHERE id = ?",
        )
        .run(COMPLETED_FIXTURE_MATCH_ID)
      freshDb
        .prepare("UPDATE innings SET status = 'completed', started_at = NULL, ended_at = NULL, target_runs = NULL WHERE match_id = ?")
        .run(COMPLETED_FIXTURE_MATCH_ID)

      const beforeMatch = freshDb.prepare('SELECT status, last_event_seq, target_runs, winner_side FROM matches WHERE id = ?').get(COMPLETED_FIXTURE_MATCH_ID)
      const beforeInnings = freshDb.prepare('SELECT innings_number, status, target_runs, started_at, ended_at FROM innings WHERE match_id = ? ORDER BY innings_number').all(COMPLETED_FIXTURE_MATCH_ID)

      assert.throws(() => {
        seedCompletedFixture(freshDb, {
          deliveriesOverride: [
            { runsBatter: 4 },
            { extraType: 'no_ball', runsExtras: 2, runsBatter: 0 }, // invalid: triggers rollback after valid ball 1 + match_started
          ],
        })
      }, /No-ball deliveries must have runsExtras = 1/)

      assert.equal(
        freshDb.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE match_id = ?').get(COMPLETED_FIXTURE_MATCH_ID).count,
        0,
      )
      assert.equal(
        freshDb.prepare('SELECT COUNT(*) AS count FROM match_events WHERE match_id = ?').get(COMPLETED_FIXTURE_MATCH_ID).count,
        0,
      )
      assert.deepEqual(
        freshDb.prepare('SELECT status, last_event_seq, target_runs, winner_side FROM matches WHERE id = ?').get(COMPLETED_FIXTURE_MATCH_ID),
        beforeMatch,
      )
      assert.deepEqual(
        freshDb.prepare('SELECT innings_number, status, target_runs, started_at, ended_at FROM innings WHERE match_id = ? ORDER BY innings_number').all(COMPLETED_FIXTURE_MATCH_ID),
        beforeInnings,
      )
    } finally {
      freshDb.close()
    }
  })

  it('rejects strict mode conflicts, invalid fielder metadata, free-hit wickets, and invalid player/bowler overrides', async () => {
    const liveId = 'ind-vs-aus-t20-live'
    const postSim = (id, body) =>
      fetch(`${baseUrl}/api/matches/${id}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    // Strict mode validation: partial manual payloads must return 400 (never fall back to random)
    for (const payload of [
      { runsExtras: 2 },
      { wicketKind: 'bowled' },
      { dismissedSide: 'non_striker' },
      { fielderName: 'M. Starc' },
      { mode: 'random', runsBatter: 6 },
      { mode: 'random', isWicket: true },
      { mode: 'manual', isWicket: false, fielderName: 'M. Starc' },
    ]) {
      const res = await postSim(liveId, payload)
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(payload)}`)
    }
    assert.equal(db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get(liveId).last_event_seq, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE match_id = ?').get(liveId).count, 0)

    // Identical strikerId and nonStrikerId -> 400
    const battersA = db
      .prepare("SELECT id FROM players WHERE match_id = ? AND team_side = 'A' ORDER BY batting_order ASC")
      .all(liveId)
    assert.equal((await postSim(liveId, { mode: 'manual', runsBatter: 0, strikerId: battersA[0].id, nonStrikerId: battersA[0].id })).status, 400)

    // Valid caught dismissal with fielderName works
    const caughtRes = await postSim(liveId, {
      mode: 'manual',
      isWicket: true,
      wicketKind: 'caught',
      fielderName: 'M. Starc',
    })
    assert.equal(caughtRes.status, 201)
    const caughtBody = await caughtRes.json()
    assert.equal(caughtBody.delivery.fielderName, 'M. Starc')
    assert.equal(caughtBody.scoreboard.innings[0].batters[0].dismissalText, 'c M. Starc b J. Hazlewood')

    // Dismissed batter selected again -> 400
    assert.equal((await postSim(liveId, { mode: 'manual', runsBatter: 0, strikerId: battersA[0].id })).status, 400)

    // Active free hit blocks non-run_out dismissal -> 400
    assert.equal((await postSim(liveId, { mode: 'manual', extraType: 'no_ball', runsExtras: 1, runsBatter: 0 })).status, 201)
    const fhDenied = await postSim(liveId, { mode: 'manual', isWicket: true, wicketKind: 'bowled' })
    assert.equal(fhDenied.status, 400)
    // Consume free hit with legal ball
    assert.equal((await postSim(liveId, { mode: 'manual', runsBatter: 0 })).status, 201)

    // Finish over 1 (we have 2 legal balls: caught + dot -> need 4 more legal balls)
    for (let i = 0; i < 4; i++) {
      assert.equal((await postSim(liveId, { mode: 'manual', runsBatter: 0 })).status, 201)
    }
    const over1BowlerId = caughtBody.delivery.bowlerId

    // Consecutive-over bowler override -> 400
    assert.equal((await postSim(liveId, { mode: 'manual', runsBatter: 0, bowlerId: over1BowlerId })).status, 400)

    // Alternate two bowlers to hit 4-over cap for over1BowlerId (over 1, 3, 5, 7 -> 4 overs completed)
    const bowlersB = db
      .prepare("SELECT id FROM players WHERE match_id = ? AND team_side = 'B' ORDER BY batting_order DESC")
      .all(liveId)
    const altBowlerId = bowlersB.find((b) => b.id !== over1BowlerId).id
    for (let over = 2; over <= 8; over++) {
      const bId = over % 2 === 1 ? over1BowlerId : altBowlerId
      for (let ball = 0; ball < 6; ball++) {
        assert.equal((await postSim(liveId, { mode: 'manual', runsBatter: 0, bowlerId: bId })).status, 201)
      }
    }

    // Over 9: over1BowlerId already bowled 4 completed overs -> 400
    const fifthOverRes = await postSim(liveId, { mode: 'manual', runsBatter: 0, bowlerId: over1BowlerId })
    assert.equal(fifthOverRes.status, 400)

    // HTTP 409 when no eligible bowler remains (custom minimal match with 1 bowling-team player)
    db.exec(`
      INSERT INTO matches (id,title,format,total_overs,venue,scheduled_at,status,is_simulated,simulation_label,team_a_name,team_a_short,team_b_name,team_b_short,current_innings)
      VALUES ('one-bowler-match','One Bowler Test','T20',20,'Test Ground','2026-12-27T00:00:00.000Z','live',1,'Test','TA','TA','TB','TB',1);
      INSERT INTO innings (match_id,innings_number,batting_team_side,bowling_team_side,status)
      VALUES ('one-bowler-match',1,'A','B','in_progress'),('one-bowler-match',2,'B','A','pending');
      INSERT INTO players (match_id,team_side,name,role,batting_order)
      VALUES ('one-bowler-match','A','Bat 1','batter',1),('one-bowler-match','A','Bat 2','batter',2),('one-bowler-match','B','Only Bowler','bowler',1);
    `)
    for (let ball = 0; ball < 6; ball++) {
      assert.equal((await postSim('one-bowler-match', { mode: 'manual', runsBatter: 0 })).status, 201)
    }
    const seqBefore409 = db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get('one-bowler-match').last_event_seq
    const exhaustedRes = await postSim('one-bowler-match', { mode: 'manual', runsBatter: 0 })
    assert.equal(exhaustedRes.status, 409)
    assert.equal(db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get('one-bowler-match').last_event_seq, seqBefore409)
  })
})
