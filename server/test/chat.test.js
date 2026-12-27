import assert from 'node:assert/strict'
import http from 'node:http'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { WebSocket } from 'ws'
import { createApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'
import { seedDatabase } from '../src/db/seed.js'
import { provisionAdmin } from '../src/services/adminProvisioner.js'
import { createMatchEventBus } from '../src/services/matchEventBus.js'
import { recordDelivery } from '../src/services/matchService.js'
import { createModerationService } from '../src/services/moderationService.js'
import { createWsTicketService } from '../src/services/wsTicketService.js'
import { createMatchWebSocketServer } from '../src/ws/wsServer.js'

const TEST_JWT_SECRET = 'test-only-chat-jwt-secret-at-least-32-chars'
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

async function postChat(baseUrl, token, matchId, body) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  return { status: res.status, headers: res.headers, body: await res.json() }
}

function makeGeminiResponse(verdictObj) {
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(verdictObj) }],
            },
          },
        ],
      }
    },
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

async function createChatHarness({ moderationService, wsOptions = {}, chatOptions } = {}) {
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
  await provisionAdmin(
    db,
    { email: 'admin@krikbuzz.test', password: 'AdminPassword123!', name: 'Admin' },
    { bcryptRounds: TEST_BCRYPT_ROUNDS },
  )

  const matchEventBus = createMatchEventBus()
  const wsTicketService = createWsTicketService()

  const app = createApp({
    db,
    config,
    options: {
      matchEventBus,
      wsTicketService,
      moderationService,
      chat: chatOptions,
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
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    async close() {
      await wsServer.close()
      await new Promise((resolve) => server.close(resolve))
      db.close()
    },
  }
}

describe('moderationService & CHAT_MODERATION_TIMEOUT_MS config', () => {
  it('validates CHAT_MODERATION_TIMEOUT_MS range in parseEnv', () => {
    assert.equal(parseEnv({ NODE_ENV: 'test' }).chatModerationTimeoutMs, 5000)
    assert.equal(parseEnv({ NODE_ENV: 'test', CHAT_MODERATION_TIMEOUT_MS: '500' }).chatModerationTimeoutMs, 500)
    assert.equal(parseEnv({ NODE_ENV: 'test', CHAT_MODERATION_TIMEOUT_MS: '15000' }).chatModerationTimeoutMs, 15000)
    for (const bad of ['499', '15001', 'abc', '1000.5']) {
      assert.throws(() => parseEnv({ NODE_ENV: 'test', CHAT_MODERATION_TIMEOUT_MS: bad }), /CHAT_MODERATION_TIMEOUT_MS/)
    }
  })

  it('sends API key strictly via x-goog-api-key header and handles all failure modes closed without leaking secrets', async () => {
    const warns = []
    const origWarn = console.warn
    console.warn = (m) => warns.push(String(m))

    try {
      const secretKey = 'SUPER_SECRET_GEMINI_KEY_NEVER_LOG'
      const abusiveText = 'UNIQUE_REJECTED_TEXT_MARKER'

      // Missing credentials -> fail closed
      const missingKeySvc = createModerationService({ apiKey: null, model: 'test-model' })
      assert.deepEqual(await missingKeySvc.moderateMessage('hello'), { ok: false, reason: 'unavailable' })
      const missingModelSvc = createModerationService({ apiKey: secretKey, model: '' })
      assert.deepEqual(await missingModelSvc.moderateMessage('hello'), { ok: false, reason: 'unavailable' })

      // Approved verdict + header verification
      let capturedUrl = null
      let capturedHeaders = null
      const okSvc = createModerationService({
        apiKey: secretKey,
        model: 'test-gemini-model',
        fetchImpl: async (url, init) => {
          capturedUrl = String(url)
          capturedHeaders = init.headers
          return makeGeminiResponse({ allowed: true, category: 'safe' })
        },
      })
      assert.deepEqual(await okSvc.moderateMessage('Great shot!'), {
        ok: true,
        allowed: true,
        category: 'safe',
      })
      assert.ok(!capturedUrl.includes(secretKey))
      assert.ok(!capturedUrl.includes('key='))
      assert.equal(capturedHeaders['x-goog-api-key'], secretKey)

      // Rejected verdict
      const rejectSvc = createModerationService({
        apiKey: secretKey,
        model: 'test-gemini-model',
        fetchImpl: async () => makeGeminiResponse({ allowed: false, category: 'harassment' }),
      })
      assert.deepEqual(await rejectSvc.moderateMessage(abusiveText), {
        ok: true,
        allowed: false,
        category: 'harassment',
      })

      // Contradictory verdicts (allowed=true + violation, or allowed=false + safe) -> fail closed
      const contradictoryAllowedSvc = createModerationService({
        apiKey: secretKey,
        model: 'test-gemini-model',
        fetchImpl: async () => makeGeminiResponse({ allowed: true, category: 'profanity' }),
      })
      assert.deepEqual(await contradictoryAllowedSvc.moderateMessage('test'), { ok: false, reason: 'unavailable' })

      const contradictoryRejectedSvc = createModerationService({
        apiKey: secretKey,
        model: 'test-gemini-model',
        fetchImpl: async () => makeGeminiResponse({ allowed: false, category: 'safe' }),
      })
      assert.deepEqual(await contradictoryRejectedSvc.moderateMessage('test'), { ok: false, reason: 'unavailable' })

      // Explicit Gemini safety blocks -> rejected verdict (422)
      const promptBlockSvc = createModerationService({
        apiKey: secretKey,
        model: 'test-gemini-model',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { promptFeedback: { blockReason: 'SAFETY' } }
          },
        }),
      })
      assert.deepEqual(await promptBlockSvc.moderateMessage(abusiveText), {
        ok: true,
        allowed: false,
        category: 'other',
      })

      const finishBlockSvc = createModerationService({
        apiKey: secretKey,
        model: 'test-gemini-model',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { candidates: [{ finishReason: 'SAFETY' }] }
          },
        }),
      })
      assert.deepEqual(await finishBlockSvc.moderateMessage(abusiveText), {
        ok: true,
        allowed: false,
        category: 'other',
      })

      // Non-safety blockReason without candidate text stays fail-closed (503)
      const otherBlockSvc = createModerationService({
        apiKey: secretKey,
        model: 'test-gemini-model',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { promptFeedback: { blockReason: 'OTHER' } }
          },
        }),
      })
      assert.deepEqual(await otherBlockSvc.moderateMessage('test'), { ok: false, reason: 'unavailable' })

      // Timeout during response.json() logs reason='timeout' (not malformed_provider_json)
      warns.length = 0
      const bodyTimeoutSvc = createModerationService({
        apiKey: secretKey,
        model: 'test-gemini-model',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            const err = new Error('body timed out')
            err.name = 'TimeoutError'
            throw err
          },
        }),
      })
      assert.deepEqual(await bodyTimeoutSvc.moderateMessage(abusiveText), { ok: false, reason: 'unavailable' })
      assert.equal(warns.length, 1)
      assert.equal(JSON.parse(warns[0]).reason, 'timeout')

      // Non-2xx HTTP error, timeout, malformed JSON, invalid schema -> fail closed
      const failFactories = [
        async () => ({ ok: false, status: 500, async json() { return { error: 'raw provider boom' } } }),
        async () => {
          const err = new Error('aborted')
          err.name = 'TimeoutError'
          throw err
        },
        async () => ({ ok: true, status: 200, async json() { throw new SyntaxError('bad json') } }),
        async () => ({
          ok: true,
          status: 200,
          async json() {
            return { candidates: [{ content: { parts: [{ text: 'not-json' }] } }] }
          },
        }),
        async () => makeGeminiResponse({ allowed: 'yes', category: 'safe' }),
      ]

      for (const fetchImpl of failFactories) {
        const svc = createModerationService({ apiKey: secretKey, model: 'test-gemini-model', fetchImpl })
        assert.deepEqual(await svc.moderateMessage(abusiveText), { ok: false, reason: 'unavailable' })
      }

      // Ensure no secrets, raw provider error details, or user text appeared in warning logs
      const allLogs = warns.join('\n')
      assert.ok(!allLogs.includes(secretKey))
      assert.ok(!allLogs.includes(abusiveText))
      assert.ok(!allLogs.includes('raw provider boom'))
    } finally {
      console.warn = origWarn
    }
  })
})

describe('Realtime chat API, moderation, rate limits, soft-delete & WS isolation', () => {
  let harness
  let adminAuth
  let fanA
  let fanB
  let moderationImpl

  beforeEach(async () => {
    moderationImpl = async () => ({ ok: true, allowed: true, category: 'safe' })
    harness = await createChatHarness({
      moderationService: {
        moderateMessage: (text) => moderationImpl(text),
      },
    })
    adminAuth = await login(harness.baseUrl, 'admin@krikbuzz.test', 'AdminPassword123!')
    fanA = await signup(harness.baseUrl, 'fana@krikbuzz.test', 'FanPassword123!', 'Aarav')
    fanB = await signup(harness.baseUrl, 'fanb@krikbuzz.test', 'FanPassword123!', 'Diya')
  })

  afterEach(async () => {
    if (harness) await harness.close()
  })

  it('allows fan & admin posting, rejects unauthenticated & invalid payloads, and enforces per-user 5/10s rate limit', async () => {
    assert.equal((await postChat(harness.baseUrl, null, LIVE_MATCH_ID, { text: 'hi' })).status, 401)
    assert.equal((await postChat(harness.baseUrl, fanA.token, 'missing', { text: 'hi' })).status, 404)

    for (const badBody of [
      {},
      { text: '' },
      { text: '   ' },
      { text: 'a'.repeat(501) },
      { text: 'bad\u0007bell' },
      { text: 'ok', extra: true },
    ]) {
      assert.equal((await postChat(harness.baseUrl, fanA.token, LIVE_MATCH_ID, badBody)).status, 400)
    }

    // Admin can post
    const adminPost = await postChat(harness.baseUrl, adminAuth.token, LIVE_MATCH_ID, { text: '  Match live!  ' })
    assert.equal(adminPost.status, 201)
    assert.equal(adminPost.body.message.text, 'Match live!')
    assert.equal(adminPost.body.message.authorRole, 'admin')

    // Fan A sends 5 messages -> all 201; 6th -> 429 with Retry-After
    for (let i = 1; i <= 5; i++) {
      const ok = await postChat(harness.baseUrl, fanA.token, LIVE_MATCH_ID, { text: `Fan A msg ${i}` })
      assert.equal(ok.status, 201)
    }
    const limited = await postChat(harness.baseUrl, fanA.token, LIVE_MATCH_ID, { text: 'Fan A msg 6' })
    assert.equal(limited.status, 429)
    assert.ok(limited.headers.get('retry-after'))

    // Fan B sharing the SAME IP (127.0.0.1) is NOT blocked by Fan A's rate limit
    const fanBOk = await postChat(harness.baseUrl, fanB.token, LIVE_MATCH_ID, { text: 'Fan B msg 1' })
    assert.equal(fanBOk.status, 201)
  })

  it('rejects abusive messages with 422 and fails closed with 503 without persisting or broadcasting', async () => {
    const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await conn.opened
    await conn.waitForMessage((m) => m.type === 'replay_complete')

    moderationImpl = async () => ({ ok: true, allowed: false, category: 'harassment' })
    const rej = await postChat(harness.baseUrl, fanA.token, LIVE_MATCH_ID, { text: 'abusive content' })
    assert.equal(rej.status, 422)
    assert.equal(rej.body.category, 'harassment')

    moderationImpl = async () => ({ ok: false, reason: 'unavailable' })
    const unavail = await postChat(harness.baseUrl, fanA.token, LIVE_MATCH_ID, { text: 'hello' })
    assert.equal(unavail.status, 503)

    // Verify 0 rows persisted & 0 chat WS frames emitted
    const count = harness.db
      .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE match_id = ?')
      .get(LIVE_MATCH_ID).c
    assert.equal(count, 0)
    assert.equal(conn.messages.filter((m) => m.type === 'chat').length, 0)
    await conn.close()
  })

  it('supports anonymous history pagination (limit, afterId, beforeId) and admin-only soft deletion', async () => {
    const ids = []
    for (let i = 1; i <= 4; i++) {
      const res = await postChat(harness.baseUrl, fanA.token, LIVE_MATCH_ID, { text: `Message ${i}` })
      assert.equal(res.status, 201)
      ids.push(res.body.message.id)
    }

    // Initial load with limit=2 returns latest 2 in ascending chronological order
    const latest = await (await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat?limit=2`)).json()
    assert.equal(latest.hasMore, true)
    assert.deepEqual(latest.messages.map((m) => m.id), [ids[2], ids[3]])
    assert.equal(latest.nextBeforeId, ids[2])
    assert.equal(latest.nextAfterId, ids[3])
    for (const m of latest.messages) {
      assert.equal('email' in m, false)
      assert.equal('password_hash' in m, false)
      assert.equal('moderation_reason' in m, false)
    }

    // Older scrollback via beforeId
    const older = await (
      await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat?beforeId=${latest.nextBeforeId}&limit=10`)
    ).json()
    assert.equal(older.hasMore, false)
    assert.deepEqual(older.messages.map((m) => m.id), [ids[0], ids[1]])

    // Catch-up via afterId
    const catchup = await (
      await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat?afterId=${ids[1]}&limit=10`)
    ).json()
    assert.equal(catchup.hasMore, false)
    assert.deepEqual(catchup.messages.map((m) => m.id), [ids[2], ids[3]])

    // Mutually exclusive & invalid query params -> 400
    assert.equal((await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat?afterId=1&beforeId=2`)).status, 400)
    assert.equal((await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat?limit=0`)).status, 400)
    assert.equal((await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat?limit=101`)).status, 400)

    // Soft-delete auth checks
    assert.equal((await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat/${ids[1]}`, { method: 'DELETE' })).status, 401)
    assert.equal(
      (await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat/${ids[1]}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${fanA.token}` },
      })).status,
      403,
    )
    assert.equal(
      (await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat/999999`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminAuth.token}` },
      })).status,
      404,
    )

    // Connect WS viewer to receive chat_deleted event
    const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await conn.opened
    await conn.waitForMessage((m) => m.type === 'replay_complete')

    const delRes = await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat/${ids[1]}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${adminAuth.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason: 'Off-topic spam' }),
    })
    assert.equal(delRes.status, 200)
    const delBody = await delRes.json()
    assert.equal(delBody.status, 'deleted')
    assert.equal(delBody.alreadyDeleted, false)

    const delEvent = await conn.waitForMessage((m) => m.type === 'chat_deleted')
    assert.deepEqual(delEvent, { type: 'chat_deleted', matchId: LIVE_MATCH_ID, messageId: ids[1] })

    // DB row still exists (soft-deleted) and is excluded from public history
    const dbRow = harness.db.prepare('SELECT status, moderated_by FROM chat_messages WHERE id = ?').get(ids[1])
    assert.equal(dbRow.status, 'deleted')
    assert.equal(dbRow.moderated_by, adminAuth.user.id)

    const visible = await (await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat`)).json()
    assert.deepEqual(visible.messages.map((m) => m.id), [ids[0], ids[2], ids[3]])

    // Repeat soft-delete is idempotent (no second broadcast)
    const delRepeat = await (
      await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat/${ids[1]}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminAuth.token}` },
      })
    ).json()
    assert.equal(delRepeat.alreadyDeleted, true)
    assert.equal(conn.messages.filter((m) => m.type === 'chat_deleted').length, 1)
    await conn.close()
  })

  it('isolates chat from match_events.seq, does not block live ball delivery, handles backpressure, and cleans up listeners', async () => {
    await harness.close()

    let releaseModeration
    const moderationGate = new Promise((resolve) => {
      releaseModeration = resolve
    })
    let backedUpClient = null
    let simulateBackpressure = false

    harness = await createChatHarness({
      moderationService: {
        moderateMessage: async () => {
          await moderationGate
          return { ok: true, allowed: true, category: 'safe' }
        },
      },
      wsOptions: {
        softBufferedAmount: 100,
        getBufferedAmount: (_ws, client) => (simulateBackpressure && client === backedUpClient ? 500 : 0),
        onBeforeFlushHook: ({ client }) => {
          if (!backedUpClient) backedUpClient = client
        },
      },
    })
    fanA = await signup(harness.baseUrl, 'fana@krikbuzz.test', 'FanPassword123!', 'Aarav')

    const c1 = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await c1.opened
    await c1.waitForMessage((m) => m.type === 'replay_complete')

    const c2 = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    const otherRoom = connectWs(`${harness.wsUrl}?matchId=${UPCOMING_MATCH_ID}&since=0`)
    await Promise.all([c2.opened, otherRoom.opened])
    await Promise.all([
      c2.waitForMessage((m) => m.type === 'replay_complete'),
      otherRoom.waitForMessage((m) => m.type === 'replay_complete'),
    ])

    // Start a delayed chat moderation request (held open on moderationGate)
    const pendingChatPromise = postChat(harness.baseUrl, fanA.token, LIVE_MATCH_ID, { text: 'Slow mod chat' })

    // Record live ball delivery WHILE moderation is still pending -> must NOT block!
    recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 4 }, { matchEventBus: harness.matchEventBus })
    const ballEvent = await c1.waitForMessage((m) => m.type === 'event' && m.seq === 1)
    assert.equal(ballEvent.eventType, 'ball')

    // Enable backpressure on c1 only (> softBufferedAmount) and release moderation
    simulateBackpressure = true
    releaseModeration()
    const chatRes = await pendingChatPromise
    assert.equal(chatRes.status, 201)

    // Healthy peer c2 receives chat; otherRoom does not
    const chatMsg = await c2.waitForMessage((m) => m.type === 'chat')
    assert.equal(chatMsg.message.text, 'Slow mod chat')
    assert.equal(otherRoom.messages.filter((m) => m.type === 'chat').length, 0)

    // Backed-up c1 skipped live chat WITHOUT disconnecting and still receives live ball seq=2!
    assert.equal(c1.messages.filter((m) => m.type === 'chat').length, 0)
    recordDelivery(harness.db, LIVE_MATCH_ID, { mode: 'manual', runsBatter: 6 }, { matchEventBus: harness.matchEventBus })
    await c1.waitForMessage((m) => m.type === 'event' && m.seq === 2)

    // Chat did NOT touch matches.last_event_seq or match_events count!
    assert.equal(harness.db.prepare('SELECT last_event_seq FROM matches WHERE id = ?').get(LIVE_MATCH_ID).last_event_seq, 2)
    assert.equal(harness.db.prepare('SELECT COUNT(*) AS c FROM match_events WHERE match_id = ?').get(LIVE_MATCH_ID).c, 2)

    // c1 recovers missed chat independently via HTTP afterId=0
    const recovered = await (
      await fetch(`${harness.baseUrl}/api/matches/${LIVE_MATCH_ID}/chat?afterId=0`)
    ).json()
    assert.deepEqual(recovered.messages.map((m) => m.id), [chatRes.body.message.id])

    // Clean shutdown unsubscribes both bus listeners
    assert.equal(harness.wsServer.getStats().chatSubscribed, true)
    await Promise.all([c1.close(), c2.close(), otherRoom.close()])
    await harness.wsServer.close()
    assert.equal(harness.wsServer.getStats().chatSubscribed, false)
    assert.equal(harness.wsServer.getStats().busSubscribed, false)
  })

  it('returns 401 when user is deleted while moderation is in flight and 422 on Gemini SAFETY block', async () => {
    await harness.close()

    let releaseModeration
    const moderationGate = new Promise((resolve) => {
      releaseModeration = resolve
    })

    const realModeration = createModerationService({
      apiKey: 'test-key-only',
      model: 'test-gemini-model',
      fetchImpl: async () => {
        await moderationGate
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [{ content: { parts: [{ text: JSON.stringify({ allowed: true, category: 'safe' }) }] } }],
            }
          },
        }
      },
    })

    harness = await createChatHarness({ moderationService: realModeration })
    fanA = await signup(harness.baseUrl, 'fana@krikbuzz.test', 'FanPassword123!', 'Aarav')
    const conn = connectWs(`${harness.wsUrl}?matchId=${LIVE_MATCH_ID}&since=0`)
    await conn.opened
    await conn.waitForMessage((m) => m.type === 'replay_complete')

    const pendingPost = postChat(harness.baseUrl, fanA.token, LIVE_MATCH_ID, { text: 'In-flight message' })
    // Delete user while moderation is pending
    harness.db.prepare('DELETE FROM users WHERE id = ?').run(fanA.user.id)
    releaseModeration()

    const delUserRes = await pendingPost
    assert.equal(delUserRes.status, 401)
    assert.equal(
      harness.db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE match_id = ?').get(LIVE_MATCH_ID).c,
      0,
    )
    assert.equal(conn.messages.filter((m) => m.type === 'chat').length, 0)
    await conn.close()

    // End-to-end Gemini SAFETY block -> 422 with zero persistence
    await harness.close()
    const safetyModeration = createModerationService({
      apiKey: 'test-key-only',
      model: 'test-gemini-model',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { promptFeedback: { blockReason: 'SAFETY' } }
        },
      }),
    })
    harness = await createChatHarness({ moderationService: safetyModeration })
    fanB = await signup(harness.baseUrl, 'fanb@krikbuzz.test', 'FanPassword123!', 'Diya')
    const blockedRes = await postChat(harness.baseUrl, fanB.token, LIVE_MATCH_ID, { text: 'Unsafe text' })
    assert.equal(blockedRes.status, 422)
    assert.equal(blockedRes.body.category, 'other')
    assert.equal(
      harness.db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE match_id = ?').get(LIVE_MATCH_ID).c,
      0,
    )
  })
})
