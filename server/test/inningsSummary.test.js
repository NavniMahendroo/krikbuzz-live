import assert from 'node:assert/strict'
import http from 'node:http'
import { afterEach, describe, it } from 'node:test'
import WebSocket from 'ws'
import { createApp } from '../src/app.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'
import { seedDatabase } from '../src/db/seed.js'
import { createGeminiClient } from '../src/services/geminiClient.js'
import {
  buildInningsFactSnapshot,
  createInningsSummaryWorker,
  validateInningsSummaryOutput,
} from '../src/services/inningsSummaryService.js'
import { createMatchEventBus } from '../src/services/matchEventBus.js'
import { recordDelivery, startMatch } from '../src/services/matchService.js'
import { signAccessToken } from '../src/services/authService.js'
import { createWsTicketService } from '../src/services/wsTicketService.js'
import { createMatchWebSocketServer } from '../src/ws/wsServer.js'

const TEST_JWT_SECRET = 'innings-summary-test-secret-key-123456'

const COMPLETED_MATCH_ID = 'nz-vs-pak-t20-completed'
const LIVE_MATCH_ID = 'ind-vs-aus-t20-live'

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

function makeGeminiOk(obj) {
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(obj) }],
            },
          },
        ],
      }
    },
  }
}

function makeValidThreeHighlights(snapshot) {
  const keys = snapshot.evidenceAllowlist
  const k1 = keys.find((k) => k.startsWith('batter.')) || 'innings.total'
  const k2 = keys.find((k) => k.startsWith('bowler.')) || 'innings.total'
  const k3 = keys.find((k) => k.startsWith('over.')) || keys.find((k) => k.startsWith('phase.')) || 'innings.total'
  return {
    highlights: [
      {
        category: 'batting',
        headline: 'Top scorer anchors the innings total',
        summary: 'The leading batter paced the innings cleanly using verified runs and boundaries.',
        subject: snapshot.evidenceCatalog[k1].label,
        statDetail: snapshot.evidenceCatalog[k1].value,
        evidenceKeys: [k1],
      },
      {
        category: 'bowling',
        headline: 'Lead bowler applies crucial breakthrough pressure',
        summary: 'Disciplined bowling restricted scoring and accounted for key dismissals.',
        subject: snapshot.evidenceCatalog[k2].label,
        statDetail: snapshot.evidenceCatalog[k2].value,
        evidenceKeys: [k2],
      },
      {
        category: 'over',
        headline: 'Standout over swings innings momentum',
        summary: 'This pivotal over produced decisive runs or wickets reflected in the scorecard.',
        subject: snapshot.evidenceCatalog[k3].label,
        statDetail: snapshot.evidenceCatalog[k3].value,
        evidenceKeys: [k3],
      },
    ],
  }
}

async function createSummaryHarness({ geminiClient, summaryOptions = {} } = {}) {
  const db = openDatabase(':memory:')
  runMigrations(db)
  seedDatabase(db)

  const matchEventBus = createMatchEventBus()
  const wsTicketService = createWsTicketService()
  const config = {
    nodeEnv: 'test',
    isProduction: false,
    clientOrigin: 'http://localhost:5173',
    clientOrigins: ['http://localhost:5173'],
    jwtSecret: 'innings-summary-test-secret-key-123456',
    jwtExpiresIn: '1h',
    trustProxyHops: 0,
    geminiApiKey: null,
    geminiModel: null,
    aiRequestTimeoutMs: 5000,
    chatModerationTimeoutMs: 5000,
    repoRoot: process.cwd(),
  }

  const inningsSummaryWorker = createInningsSummaryWorker({
    db,
    matchEventBus,
    geminiClient,
    options: summaryOptions,
  })
  inningsSummaryWorker.start({ runRecovery: false })

  const app = createApp({
    db,
    config,
    options: {
      matchEventBus,
      wsTicketService,
      attachCommentaryWorker: false,
      inningsSummaryWorker,
      serveStatic: false,
    },
  })

  const server = http.createServer(app)
  const wsServer = createMatchWebSocketServer({
    db,
    matchEventBus,
    wsTicketService,
    config,
    options: { allowMissingOrigin: true },
  })
  wsServer.attach(server)

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`
  const wsUrl = `ws://127.0.0.1:${port}/ws`

  return {
    db,
    matchEventBus,
    inningsSummaryWorker,
    wsServer,
    server,
    baseUrl,
    wsUrl,
    async close() {
      inningsSummaryWorker.stop()
      await wsServer.close()
      await new Promise((resolve) => server.close(resolve))
      db.close()
    },
  }
}

describe('AI innings summary grounding & validation', () => {
  it('builds grounded facts and rejects fewer/more than 3 highlights, duplicates, unknown keys, and invalid overs', () => {
    const db = openDatabase(':memory:')
    runMigrations(db)
    seedDatabase(db)
    try {
      const snapshot = buildInningsFactSnapshot(db, COMPLETED_MATCH_ID, 1)
      assert.ok(snapshot)
      assert.equal(snapshot.inningsStatus, 'completed')
      assert.ok(snapshot.evidenceAllowlist.includes('innings.total'))
      assert.ok(snapshot.inningsFacts.topBatters.length > 0)
      assert.ok(snapshot.inningsFacts.topBowlers.length > 0)

      const valid = makeValidThreeHighlights(snapshot)
      const okResult = validateInningsSummaryOutput(valid, snapshot)
      assert.equal(okResult.ok, true)
      assert.equal(okResult.highlights.length, 3)

      // Fewer than 3 highlights rejected
      assert.equal(
        validateInningsSummaryOutput({ highlights: valid.highlights.slice(0, 2) }, snapshot).ok,
        false,
      )

      // More than 3 highlights rejected
      assert.equal(
        validateInningsSummaryOutput(
          { highlights: [...valid.highlights, { ...valid.highlights[0], headline: 'Extra highlight four' }] },
          snapshot,
        ).ok,
        false,
      )

      // Duplicate headline rejected
      const dup = structuredClone(valid)
      dup.highlights[1].headline = dup.highlights[0].headline.toUpperCase()
      assert.equal(validateInningsSummaryOutput(dup, snapshot).ok, false)

      // Unknown evidence key rejected
      const badKey = structuredClone(valid)
      badKey.highlights[0].evidenceKeys = ['invented.key']
      assert.equal(validateInningsSummaryOutput(badKey, snapshot).ok, false)

      // Out-of-range over reference rejected
      const badOver = structuredClone(valid)
      badOver.highlights[2].summary = 'Huge fireworks in Over 25 pushed the innings total higher.'
      assert.equal(validateInningsSummaryOutput(badOver, snapshot).ok, false)

      // Claimed runs/wickets exceeding innings total rejected
      const badRuns = structuredClone(valid)
      badRuns.highlights[0].statDetail = `${snapshot.inningsRuns + 50} runs off 40 balls`
      assert.equal(validateInningsSummaryOutput(badRuns, snapshot).ok, false)

      const badWkts = structuredClone(valid)
      badWkts.highlights[1].statDetail = `${snapshot.inningsWickets + 3}/20 (4.0 ov)`
      assert.equal(validateInningsSummaryOutput(badWkts, snapshot).ok, false)
    } finally {
      db.close()
    }
  })
})

describe('AI innings summary async worker, idempotency, retries, API & WS', () => {
  let harness = null

  afterEach(async () => {
    if (harness) {
      await harness.close()
      harness = null
    }
  })

  it('generates and persists exactly 3 grounded highlights, prevents duplicate regeneration, and broadcasts side-channel WS events', async () => {
    let calls = 0
    let snapshotRef = null

    const gemini = createGeminiClient({
      apiKey: 'test-key',
      model: 'gemini-test',
      fetchImpl: async () => {
        calls += 1
        return makeGeminiOk(makeValidThreeHighlights(snapshotRef))
      },
    })

    harness = await createSummaryHarness({ geminiClient: gemini })
    snapshotRef = buildInningsFactSnapshot(harness.db, COMPLETED_MATCH_ID, 1)

    // Validate API error cases first
    const rBadInnings = await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/3/summary`)
    assert.equal(rBadInnings.status, 400)
    const rMissingMatch = await fetch(`${harness.baseUrl}/api/matches/does-not-exist/innings/1/summary`)
    assert.equal(rMissingMatch.status, 404)

    // In-progress innings returns not_ready cleanly
    const rNotReady = await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/innings/1/summary`)
    assert.equal(rNotReady.status, 200)
    const notReadyBody = await rNotReady.json()
    assert.equal(notReadyBody.status, 'not_ready')
    assert.deepEqual(notReadyBody.highlights, [])

    // Connect WS viewer to COMPLETED_MATCH_ID before triggering summary generation
    const receivedFrames = []
    const ws = new WebSocket(`${harness.wsUrl}?matchId=${COMPLETED_MATCH_ID}&since=238`)
    const opened = new Promise((resolve, reject) => {
      ws.on('open', resolve)
      ws.on('error', reject)
    })
    ws.on('message', (data) => {
      receivedFrames.push(JSON.parse(String(data)))
    })
    await opened
    await waitFor(() => receivedFrames.some((f) => f.type === 'replay_complete'))

    const seqBefore = harness.db
      .prepare('SELECT last_event_seq FROM matches WHERE id = ?')
      .get(COMPLETED_MATCH_ID).last_event_seq

    // Enqueue twice -> idempotent, only 1 Gemini call
    harness.inningsSummaryWorker.enqueue({ matchId: COMPLETED_MATCH_ID, inningsNumber: 1 })
    harness.inningsSummaryWorker.enqueue({ matchId: COMPLETED_MATCH_ID, inningsNumber: 1 })

    await waitFor(() => {
      const row = harness.db
        .prepare('SELECT status FROM innings_summaries WHERE match_id = ? AND innings_number = 1')
        .get(COMPLETED_MATCH_ID)
      return row?.status === 'completed'
    })
    assert.equal(calls, 1)

    // Side-channel WS event delivered without changing match_events.seq!
    await waitFor(() =>
      receivedFrames.some((f) => f.type === 'innings_summary' && f.status === 'completed'),
    )
    const seqAfter = harness.db
      .prepare('SELECT last_event_seq FROM matches WHERE id = ?')
      .get(COMPLETED_MATCH_ID).last_event_seq
    assert.equal(seqAfter, seqBefore)

    // GET single innings summary + GET all summaries
    const rSingle = await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/1/summary`)
    assert.equal(rSingle.status, 200)
    const body = await rSingle.json()
    assert.equal(body.status, 'completed')
    assert.equal(body.isAiGenerated, true)
    assert.equal(body.highlights.length, 3)
    assert.ok(body.generatedAt)
    assert.ok(Object.keys(body.evidence).length >= 1)

    const rAll = await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/summaries`)
    assert.equal(rAll.status, 200)
    const allBody = await rAll.json()
    assert.equal(allBody.summaries.length, 2)
    assert.equal(allBody.summaries[0].status, 'completed')

    // Re-enqueueing after completion does NOT call Gemini again
    harness.inningsSummaryWorker.enqueue({ matchId: COMPLETED_MATCH_ID, inningsNumber: 1 })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(calls, 1)

    ws.close()
  })

  it('retries transient failures with bounded attempts, fails safely on bad output, and skips demo match', async () => {
    let calls = 0
    let snapshotRef = null

    const gemini = createGeminiClient({
      apiKey: 'test-key',
      model: 'gemini-test',
      fetchImpl: async () => {
        calls += 1
        // First attempt returns transient 503, second succeeds
        if (calls === 1) {
          return { ok: false, status: 503, async json() { return {} } }
        }
        if (calls === 2) {
          return makeGeminiOk(makeValidThreeHighlights(snapshotRef))
        }
        // Innings 2 always returns invalid (only 1 highlight) -> must fail safely after maxAttempts
        return makeGeminiOk({
          highlights: [makeValidThreeHighlights(snapshotRef).highlights[0]],
        })
      },
    })

    harness = await createSummaryHarness({
      geminiClient: gemini,
      summaryOptions: { maxAttempts: 2, retryDelayMs: 20 },
    })
    snapshotRef = buildInningsFactSnapshot(harness.db, COMPLETED_MATCH_ID, 1)

    // Innings 1 succeeds on retry 2
    harness.inningsSummaryWorker.enqueue({ matchId: COMPLETED_MATCH_ID, inningsNumber: 1 })
    await waitFor(() => {
      const row = harness.db
        .prepare('SELECT status, attempts FROM innings_summaries WHERE match_id = ? AND innings_number = 1')
        .get(COMPLETED_MATCH_ID)
      return row?.status === 'completed'
    })
    assert.equal(calls, 2)

    // Innings 2 exhausts retries cleanly -> status 'failed', empty highlights, no crash
    harness.inningsSummaryWorker.enqueue({ matchId: COMPLETED_MATCH_ID, inningsNumber: 2 })
    await waitFor(() => {
      const row = harness.db
        .prepare('SELECT status, attempts FROM innings_summaries WHERE match_id = ? AND innings_number = 2')
        .get(COMPLETED_MATCH_ID)
      return row?.status === 'failed'
    })
    const callsAfterFail = calls
    const rFailed = await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/2/summary`)
    const failedBody = await rFailed.json()
    assert.equal(failedBody.status, 'failed')
    assert.deepEqual(failedBody.highlights, [])

    // Re-enqueue does NOT retry permanently failed innings indefinitely
    harness.inningsSummaryWorker.enqueue({ matchId: COMPLETED_MATCH_ID, inningsNumber: 2 })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(calls, callsAfterFail)

    // demo match innings_change event is skipped automatically
    harness.matchEventBus.emitMatchEvent({
      matchId: 'demo',
      seq: 999,
      eventType: 'innings_change',
      payload: { completedInnings: 1, nextInnings: 2 },
    })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(calls, callsAfterFail)
  })

  it('triggers automatically on innings_change without blocking delivery persistence or next innings', async () => {
    let calls = 0
    const gemini = createGeminiClient({
      apiKey: 'test-key',
      model: 'gemini-test',
      fetchImpl: async () => {
        calls += 1
        // Slow simulated response proving delivery persistence is NOT blocked
        await new Promise((r) => setTimeout(r, 80))
        const snap = buildInningsFactSnapshot(harness.db, 'eng-vs-sa-t20-upcoming', 1)
        return makeGeminiOk(makeValidThreeHighlights(snap))
      },
    })

    harness = await createSummaryHarness({ geminiClient: gemini })
    startMatch(harness.db, 'eng-vs-sa-t20-upcoming', {}, { matchEventBus: harness.matchEventBus })

    // Take 10 legal wickets in innings 1 to trigger genuine innings_change
    for (let i = 0; i < 10; i++) {
      recordDelivery(
        harness.db,
        'eng-vs-sa-t20-upcoming',
        { mode: 'manual', isWicket: true, wicketKind: 'bowled' },
        { matchEventBus: harness.matchEventBus },
      )
    }

    // Next innings delivery (dot ball so target 1 is not chased yet) succeeds IMMEDIATELY while AI summary is still running!
    const inn2Ball = recordDelivery(
      harness.db,
      'eng-vs-sa-t20-upcoming',
      { mode: 'manual', runsBatter: 0 },
      { matchEventBus: harness.matchEventBus },
    )
    assert.equal(inn2Ball.delivery.inningsNumber, 2)

    await waitFor(() => {
      const row = harness.db
        .prepare('SELECT status FROM innings_summaries WHERE match_id = ? AND innings_number = 1')
        .get('eng-vs-sa-t20-upcoming')
      return row?.status === 'completed'
    })
    assert.equal(calls, 1)
  })

  it('retries transient HTTP 429 after cooldown, fails after maxAttempts, and supports admin-only retry preserving audit attempts', async () => {
    const warnings = []
    const origWarn = console.warn
    console.warn = (m) => warnings.push(String(m))
    try {
      let calls = 0
      let snapshotRef = null
      const gemini = createGeminiClient({
        apiKey: 'test-key',
        model: 'gemini-test-model',
        fetchImpl: async () => {
          calls += 1
          // Call 1 (inn1 attempt 1): transient 429 -> must return to pending & retry after cooldown
          if (calls === 1) return { ok: false, status: 429, async json() { return {} } }
          // Call 2 (inn1 attempt 2): succeeds!
          if (calls === 2) return makeGeminiOk(makeValidThreeHighlights(snapshotRef))
          // Calls 3 & 4 (inn2 attempts 1 & 2): 429 both times -> permanently failed
          if (calls === 3 || calls === 4) return { ok: false, status: 429, async json() { return {} } }
          // Call 5 (explicit admin retry on inn2, attempt 3!): succeeds!
          return makeGeminiOk(makeValidThreeHighlights(buildInningsFactSnapshot(harness.db, COMPLETED_MATCH_ID, 2)))
        },
      })

      harness = await createSummaryHarness({
        geminiClient: gemini,
        summaryOptions: { maxAttempts: 2, retryDelayMs: 10, rateLimitCooldownMs: 120 },
      })
      snapshotRef = buildInningsFactSnapshot(harness.db, COMPLETED_MATCH_ID, 1)

      // Seed admin & fan users in memory DB
      const insertUser = harness.db.prepare(
        "INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, 'hash', ?)",
      )
      const adminId = insertUser.run('admin@test.local', 'Admin', 'admin').lastInsertRowid
      const fanId = insertUser.run('fan@test.local', 'Fan', 'fan').lastInsertRowid
      const adminToken = signAccessToken({ id: Number(adminId), email: 'admin@test.local', role: 'admin' }, { jwtSecret: TEST_JWT_SECRET })
      const fanToken = signAccessToken({ id: Number(fanId), email: 'fan@test.local', role: 'fan' }, { jwtSecret: TEST_JWT_SECRET })

      assert.equal(harness.wsServer.getStats().inningsSummarySubscribed, true)

      // Transient 429 on inn1 -> stays pending during cooldown, then retries & completes!
      harness.inningsSummaryWorker.enqueue({ matchId: COMPLETED_MATCH_ID, inningsNumber: 1 })
      await waitFor(() => harness.inningsSummaryWorker.getStats().rateLimited === true)
      const midRow = harness.db
        .prepare('SELECT status, error_message, attempts FROM innings_summaries WHERE match_id = ? AND innings_number = 1')
        .get(COMPLETED_MATCH_ID)
      assert.equal(midRow.status, 'pending')
      assert.equal(midRow.error_message, 'rate_limited')
      assert.equal(midRow.attempts, 1)
      assert.ok(warnings.some((w) => w.includes('innings_summary_rate_limit_cooldown')))

      await waitFor(() => {
        const r = harness.db
          .prepare('SELECT status, attempts FROM innings_summaries WHERE match_id = ? AND innings_number = 1')
          .get(COMPLETED_MATCH_ID)
        return r?.status === 'completed'
      })
      assert.equal(calls, 2)

      // Completed summary cannot be retried/overwritten by admin (409)
      const rCompleted = await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/1/summary/retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      })
      assert.equal(rCompleted.status, 409)

      // Unauthenticated (401) & fan (403) rejected
      const rUnauth = await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/2/summary/retry`, {
        method: 'POST',
      })
      assert.equal(rUnauth.status, 401)
      const rFan = await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/2/summary/retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fanToken}` },
      })
      assert.equal(rFan.status, 403)

      // Inn2 exhausts maxAttempts=2 on 429 -> failed
      harness.inningsSummaryWorker.enqueue({ matchId: COMPLETED_MATCH_ID, inningsNumber: 2 })
      await waitFor(() => {
        const r = harness.db
          .prepare('SELECT status, attempts FROM innings_summaries WHERE match_id = ? AND innings_number = 2')
          .get(COMPLETED_MATCH_ID)
        return r?.status === 'failed' && r?.attempts === 2
      })

      // Explicit admin retry recovers inn2 AND preserves audit count (2 -> 3); simultaneous duplicate returns 409!
      const [rRetry1, rRetry2] = await Promise.all([
        fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/2/summary/retry`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/2/summary/retry`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
      ])
      const statuses = [rRetry1.status, rRetry2.status].sort()
      assert.deepEqual(statuses, [202, 409])

      await waitFor(() => {
        const r = harness.db
          .prepare('SELECT status, attempts, model FROM innings_summaries WHERE match_id = ? AND innings_number = 2')
          .get(COMPLETED_MATCH_ID)
        return r?.status === 'completed'
      })
      const recovered = harness.db
        .prepare('SELECT attempts, model FROM innings_summaries WHERE match_id = ? AND innings_number = 2')
        .get(COMPLETED_MATCH_ID)
      assert.equal(recovered.attempts, 3)
      assert.equal(recovered.model, 'gemini-test-model')

      harness.inningsSummaryWorker.stop()
      assert.equal(harness.inningsSummaryWorker.getStats().rateLimited, false)
      await harness.wsServer.close()
      assert.equal(harness.wsServer.getStats().inningsSummarySubscribed, false)
    } finally {
      console.warn = origWarn
    }
  })

  it('normalizes legacy evidence shapes inside serializeSummaryRow', async () => {
    const gemini = createGeminiClient({ apiKey: 'k', model: 'm', fetchImpl: async () => makeGeminiOk({}) })
    harness = await createSummaryHarness({ geminiClient: gemini })
    const legacyHighlights = [
      { category: 'batting', headline: 'H1', explanation: 'E1 text here.', subject: 'B1', statLine: '34 off 27', evidenceRefs: ['batter.1'] },
      { category: 'bowling', headline: 'H2', explanation: 'E2 text here.', subject: 'Bw1', statLine: '3/25', evidenceRefs: ['bowler.2'] },
      { category: 'partnership', headline: 'H3', explanation: 'E3 text here.', subject: 'P1', statLine: '32 off 20', evidenceRefs: ['partnership.1'] },
    ]
    const legacyEvidence = {
      'batter.1': { name: 'D. Mitchell', runs: 34, ballsFaced: 27, fours: 4, sixes: 0, strikeRate: 125.93, isOut: true },
      'bowler.2': { name: 'N. Shah', wickets: 3, runsConceded: 25, overs: '3.0', economy: 8.33 },
      'partnership.1': { batters: ['M. Santner', 'M. Chapman'], runs: 32, balls: 20, unbroken: true },
    }
    harness.db
      .prepare(
        `INSERT INTO innings_summaries (match_id, innings_number, status, highlights_json, evidence_json, model, attempts, generated_at)
         VALUES (?, 1, 'completed', ?, ?, 'legacy-model', 1, ?)`,
      )
      .run(COMPLETED_MATCH_ID, JSON.stringify(legacyHighlights), JSON.stringify(legacyEvidence), new Date().toISOString())

    const res = await fetch(`${harness.baseUrl}/api/matches/${COMPLETED_MATCH_ID}/innings/1/summary`)
    const body = await res.json()
    assert.equal(body.status, 'completed')
    assert.equal(body.highlights[0].summary, 'E1 text here.')
    assert.equal(body.highlights[0].statDetail, '34 off 27')
    assert.equal(body.evidence['batter.1'].label, 'D. Mitchell')
    assert.ok(body.evidence['batter.1'].value.includes('34 (27b'))
    assert.equal(body.evidence['bowler.2'].label, 'N. Shah')
    assert.ok(body.evidence['bowler.2'].value.includes('3/25'))
    assert.equal(body.evidence['partnership.1'].label, 'M. Santner & M. Chapman')
    assert.ok(body.evidence['partnership.1'].value.includes('32 runs'))
  })
})
