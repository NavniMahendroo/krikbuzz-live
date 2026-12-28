import { WebSocket, WebSocketServer } from 'ws'
import { parseClientOrigins } from '../config/env.js'
import { serializeUser } from '../services/authService.js'

const DEFAULT_REPLAY_BATCH_SIZE = 100
const DEFAULT_MAX_BUFFER_SIZE = 500
const DEFAULT_SOFT_BUFFERED_AMOUNT = 256 * 1024
const DEFAULT_HARD_BUFFERED_AMOUNT = 1024 * 1024
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const DEFAULT_SHUTDOWN_GRACE_MS = 2_000
const DEFAULT_MAX_UNEXPECTED_MESSAGES = 5
const MAX_PAYLOAD_BYTES = 16 * 1024

function normalizeAllowedOrigins({ config, options }) {
  const allowed = new Set()

  if (Array.isArray(options.allowedOrigins)) {
    for (const raw of options.allowedOrigins) {
      for (const normalized of parseClientOrigins(raw, { isProduction: config.isProduction })) {
        allowed.add(normalized)
      }
    }
  } else if (Array.isArray(config?.clientOrigins)) {
    for (const origin of config.clientOrigins) {
      allowed.add(origin)
    }
  } else if (config?.clientOrigin) {
    for (const normalized of parseClientOrigins(config.clientOrigin, {
      isProduction: config.isProduction,
    })) {
      allowed.add(normalized)
    }
  }

  return allowed
}

function rejectUpgrade(socket, statusCode, statusText, error, message) {
  if (socket.destroyed || !socket.writable) return
  const body = JSON.stringify({ error, message })
  const response = [
    `HTTP/1.1 ${statusCode} ${statusText}`,
    'Connection: close',
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n')
  try {
    socket.write(response)
  } catch {
    // Socket closed mid-rejection; proceed directly to destroy
  }
  socket.destroy()
}

function parseNonNegSafeInt(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0) return null
  return num
}

function parseEventRow(row) {
  return {
    matchId: row.match_id,
    seq: row.seq,
    eventType: row.event_type,
    payload: JSON.parse(row.payload_json),
    createdAt: row.created_at,
  }
}

function waitForYieldOrDrain(client) {
  return new Promise((resolve) => {
    if (client.closing || client.ws.readyState !== WebSocket.OPEN) {
      resolve()
      return
    }
    setImmediate(resolve)
  })
}

/**
 * Create the WebSocket server providing live match fanout and race-free
 * ordered reconnect replay on `/ws?matchId=<id>&since=<seq>[&ticket=<ticket>]`.
 *
 * Replay state machine per client: BUFFERING -> REPLAYING -> FLUSHING -> LIVE.
 * Uses ONE `matchEventBus.onAny` subscription for the entire server.
 *
 * NOTE: Single-instance architecture (matches SQLite + in-memory ticket store).
 */
export function createMatchWebSocketServer({
  db,
  matchEventBus,
  wsTicketService,
  config,
  options = {},
}) {
  const replayBatchSize = options.replayBatchSize ?? DEFAULT_REPLAY_BATCH_SIZE
  const maxBufferSize = options.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE
  const softBufferedAmount = options.softBufferedAmount ?? DEFAULT_SOFT_BUFFERED_AMOUNT
  const hardBufferedAmount = options.hardBufferedAmount ?? DEFAULT_HARD_BUFFERED_AMOUNT
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS
  const maxUnexpectedMessages = options.maxUnexpectedMessages ?? DEFAULT_MAX_UNEXPECTED_MESSAGES
  const allowMissingOrigin = options.allowMissingOrigin ?? true
  const allowedOrigins = normalizeAllowedOrigins({ config, options })

  const selectMatchHead = db.prepare('SELECT id, last_event_seq FROM matches WHERE id = ?')
  const selectUserById = db.prepare(
    'SELECT id, email, name, role, created_at FROM users WHERE id = ?',
  )
  const selectEventsBatch = db.prepare(
    `SELECT match_id, seq, event_type, payload_json, created_at
     FROM match_events
     WHERE match_id = ? AND seq > ? AND seq <= ?
     ORDER BY seq ASC
     LIMIT ?`,
  )

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
  })

  // Room registry: Map<matchId, Set<Client>>
  const clientsByMatch = new Map()
  let isShuttingDown = false
  let heartbeatTimer = null
  let unsubscribeBus = null
  let unsubscribeChat = null
  let unsubscribeAnalytics = null
  let unsubscribeCommentary = null
  let unsubscribeInningsSummary = null
  let closePromise = null

  function isOriginAllowed(originHeader) {
    if (originHeader === undefined) {
      return allowMissingOrigin
    }
    if (typeof originHeader !== 'string' || originHeader.trim() === '' || originHeader === 'null') {
      return false
    }
    let parsed
    try {
      parsed = new URL(originHeader)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false
    }
    return allowedOrigins.has(parsed.origin)
  }

  function addClientToRoom(client) {
    if (!clientsByMatch.has(client.matchId)) {
      clientsByMatch.set(client.matchId, new Set())
    }
    clientsByMatch.get(client.matchId).add(client)
  }

  function cleanupClient(client) {
    if (client.cleanedUp) return
    client.cleanedUp = true
    client.closing = true
    client.buffer.length = 0

    const room = clientsByMatch.get(client.matchId)
    if (room) {
      room.delete(client)
      if (room.size === 0) {
        clientsByMatch.delete(client.matchId)
      }
    }
  }

  function closeClient(client, code, reason, { terminate = false } = {}) {
    if (client.closing && !terminate) return
    client.closing = true
    const ws = client.ws
    cleanupClient(client)

    try {
      if (terminate) {
        ws.terminate()
      } else if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code, reason)
      }
    } catch {
      try {
        ws.terminate()
      } catch {
        // Ignore teardown errors
      }
    }
  }

  function sendRaw(client, obj) {
    if (client.closing || client.ws.readyState !== WebSocket.OPEN) {
      return false
    }
    try {
      client.ws.send(JSON.stringify(obj))
      return true
    } catch {
      closeClient(client, 1011, 'Send failure', { terminate: true })
      return false
    }
  }

  function getBufferedBytes(client) {
    return options.getBufferedAmount
      ? options.getBufferedAmount(client.ws, client)
      : client.ws.bufferedAmount
  }

  /**
   * Slow-consumer policy:
   * When `bufferedAmount > hardBufferedAmount`, terminate immediately WITHOUT
   * appending extra error/resync frames onto an already-overflowing socket.
   * Clients must reconnect using `/ws?matchId=<id>&since=<lastReceivedEventSeq>`.
   */
  function checkBackpressure(client) {
    if (client.closing || client.ws.readyState !== WebSocket.OPEN) return false
    const buffered = getBufferedBytes(client)
    if (buffered > hardBufferedAmount) {
      console.warn(
        JSON.stringify({
          event: 'ws_slow_consumer_terminated',
          matchId: client.matchId,
          userId: client.user?.id ?? null,
          lastEventSeq: client.cursor,
          bufferedAmount: buffered,
          hardBufferedAmount,
        }),
      )
      closeClient(client, 1013, 'Slow consumer', { terminate: true })
      return false
    }
    return true
  }

  function sendEvent(client, event, replayed) {
    if (!checkBackpressure(client)) return false
    // Required competition contract: ball delivery frames MUST have `type: "ball"` and integer `seq`.
    // Non-ball lifecycle/prediction events preserve `type: "event"` and `eventType`.
    const isBall = event.eventType === 'ball'
    return sendRaw(client, {
      type: isBall ? 'ball' : 'event',
      matchId: event.matchId,
      seq: event.seq,
      eventType: event.eventType,
      replayed,
      payload: event.payload,
      createdAt: event.createdAt,
    })
  }

  function deliverLiveEvent(client, event) {
    if (client.closing) return
    if (event.seq <= client.cursor) {
      return // duplicate suppression
    }
    if (event.seq > client.cursor + 1) {
      sendRaw(client, {
        type: 'resync_required',
        matchId: client.matchId,
        reason: 'gap_detected',
        expectedSeq: client.cursor + 1,
        receivedSeq: event.seq,
      })
      closeClient(client, 1008, 'Resynchronization required')
      return
    }
    if (sendEvent(client, event, false)) {
      client.cursor = event.seq
    }
  }

  function handleMatchEvent(event) {
    if (!event || typeof event.matchId !== 'string') return
    const room = clientsByMatch.get(event.matchId)
    if (!room || room.size === 0) return

    // Snapshot iteration so a slow/failing client closing itself cannot disrupt peers
    for (const client of Array.from(room)) {
      if (client.closing) continue

      if (client.phase === 'LIVE') {
        deliverLiveEvent(client, event)
        continue
      }

      // BUFFERING | REPLAYING | FLUSHING -> append to bounded buffer
      if (client.buffer.length >= maxBufferSize) {
        const buffered = getBufferedBytes(client)
        if (buffered > softBufferedAmount) {
          // Socket is also backed up; terminate immediately without queuing more frames.
          console.warn(
            JSON.stringify({
              event: 'ws_buffer_overflow_terminated',
              matchId: client.matchId,
              userId: client.user?.id ?? null,
              lastEventSeq: client.cursor,
              bufferedAmount: buffered,
            }),
          )
          closeClient(client, 1013, 'Replay buffer overflow', { terminate: true })
          continue
        }
        // Socket drain is healthy: send resync_required and close gracefully so client receives it.
        // Client should reconnect with `?since=<lastSuccessfullyReceivedEventSeq>`.
        sendRaw(client, {
          type: 'resync_required',
          matchId: client.matchId,
          reason: 'buffer_overflow',
          lastEventSeq: client.cursor,
        })
        closeClient(client, 1013, 'Replay buffer overflow')
        continue
      }
      client.buffer.push(event)
    }
  }

  async function runReplayAndEnterLive(client) {
    // Step 2: Establish replay high-water mark AFTER subscribing in BUFFERING phase
    const matchRow = selectMatchHead.get(client.matchId)
    if (!matchRow) {
      sendRaw(client, {
        type: 'error',
        code: 'MATCH_NOT_FOUND',
        message: 'Match is no longer available.',
      })
      closeClient(client, 1008, 'Match not found')
      return
    }

    const highWaterMark = matchRow.last_event_seq
    client.highWaterMark = highWaterMark

    if (client.since > highWaterMark) {
      sendRaw(client, {
        type: 'resync_required',
        matchId: client.matchId,
        reason: 'cursor_ahead_of_head',
        clientSince: client.since,
        serverLastEventSeq: highWaterMark,
      })
      closeClient(client, 1008, 'Cursor ahead of server head')
      return
    }

    // Step 3: REPLAYING (short synchronous keyset queries — NO transaction held across await/sends)
    client.phase = 'REPLAYING'
    if (
      !sendRaw(client, {
        type: 'replay_start',
        matchId: client.matchId,
        since: client.since,
        highWaterMark,
      })
    ) {
      return
    }

    let pageCursor = client.since
    while (pageCursor < highWaterMark && !client.closing) {
      const rows = selectEventsBatch.all(client.matchId, pageCursor, highWaterMark, replayBatchSize)
      if (rows.length === 0) {
        // Do NOT silently advance cursor past missing persisted events
        sendRaw(client, {
          type: 'resync_required',
          matchId: client.matchId,
          reason: 'missing_event_in_replay',
          expectedSeq: pageCursor + 1,
          serverLastEventSeq: highWaterMark,
        })
        closeClient(client, 1008, 'Missing replay events')
        return
      }

      for (const row of rows) {
        if (client.closing) return
        if (row.seq <= client.cursor) continue
        if (row.seq > client.cursor + 1) {
          sendRaw(client, {
            type: 'resync_required',
            matchId: client.matchId,
            reason: 'gap_detected',
            expectedSeq: client.cursor + 1,
            receivedSeq: row.seq,
          })
          closeClient(client, 1008, 'Gap detected during replay')
          return
        }
        const ev = parseEventRow(row)
        if (!sendEvent(client, ev, true)) return
        client.cursor = row.seq
        pageCursor = row.seq
      }

      if (typeof options.onReplayBatchHook === 'function') {
        await options.onReplayBatchHook({
          matchId: client.matchId,
          pageCursor,
          highWaterMark,
          phase: client.phase,
          client,
        })
      }

      const buffered = options.getBufferedAmount
        ? options.getBufferedAmount(client.ws, client)
        : client.ws.bufferedAmount
      if (pageCursor < highWaterMark || buffered > softBufferedAmount) {
        await waitForYieldOrDrain(client)
      }
    }

    if (client.closing) return

    // Step 4: FLUSHING -> atomic synchronous check + transition to LIVE
    client.phase = 'FLUSHING'
    if (typeof options.onBeforeFlushHook === 'function') {
      await options.onBeforeFlushHook({
        matchId: client.matchId,
        cursor: client.cursor,
        highWaterMark,
        bufferLength: client.buffer.length,
        client,
      })
    }

    if (client.closing) return

    // Synchronous drain loop — zero await/yield between final empty-buffer check and LIVE transition!
    while (client.buffer.length > 0 && !client.closing) {
      const batch = client.buffer.splice(0, client.buffer.length)
      batch.sort((a, b) => a.seq - b.seq)

      for (const ev of batch) {
        if (client.closing) return
        if (ev.seq <= client.cursor) {
          continue // deduplicate events already sent in historical replay
        }
        if (ev.seq > client.cursor + 1) {
          sendRaw(client, {
            type: 'resync_required',
            matchId: client.matchId,
            reason: 'gap_detected',
            expectedSeq: client.cursor + 1,
            receivedSeq: ev.seq,
          })
          closeClient(client, 1008, 'Gap detected during flush')
          return
        }
        if (!sendEvent(client, ev, false)) return
        client.cursor = ev.seq

        if (typeof options.onFlushItemHook === 'function') {
          options.onFlushItemHook({
            matchId: client.matchId,
            seq: ev.seq,
            cursor: client.cursor,
            bufferLength: client.buffer.length,
            client,
          })
        }
      }
    }

    if (client.closing) return

    // Atomic transition: buffer verified empty in the exact same synchronous JS turn
    client.phase = 'LIVE'
    sendRaw(client, {
      type: 'replay_complete',
      matchId: client.matchId,
      lastEventSeq: client.cursor,
    })
  }

  function onConnection(ws, { matchId, since, user }) {
    const client = {
      ws,
      matchId,
      since,
      cursor: since,
      highWaterMark: 0,
      user,
      readOnly: true, // All WS streams are read-only in Milestone 4
      phase: 'BUFFERING',
      buffer: [],
      unexpectedMessageCount: 0,
      isAlive: true,
      closing: false,
      cleanedUp: false,
    }

    // Step 1: Register and start buffering BEFORE reading replay high-water mark
    addClientToRoom(client)

    ws.on('pong', () => {
      client.isAlive = true
    })

    ws.on('message', () => {
      // M4 streams are strictly server-to-client read-only (chat arrives in M6).
      // Bound error-frame replies to prevent unlimited amplification from flooding clients.
      client.unexpectedMessageCount += 1
      if (client.unexpectedMessageCount > maxUnexpectedMessages) {
        closeClient(client, 1008, 'Too many unexpected messages on read-only stream')
        return
      }
      sendRaw(client, {
        type: 'error',
        code: 'READ_ONLY_STREAM',
        message: 'WebSocket connection is read-only.',
      })
    })

    ws.on('close', () => {
      cleanupClient(client)
    })

    ws.on('error', () => {
      closeClient(client, 1011, 'Socket error', { terminate: true })
    })

    runReplayAndEnterLive(client).catch((err) => {
      console.error(
        JSON.stringify({
          event: 'ws_replay_error',
          matchId: client.matchId,
          userId: client.user?.id ?? null,
          message: err instanceof Error ? err.message : String(err),
        }),
      )
      sendRaw(client, {
        type: 'error',
        code: 'INTERNAL_ERROR',
        message: 'Failed to replay match events.',
      })
      closeClient(client, 1011, 'Replay error')
    })
  }

  function handleUpgrade(req, socket, head) {
    if (isShuttingDown) {
      rejectUpgrade(socket, 503, 'Service Unavailable', 'Service Unavailable', 'Server is shutting down.')
      return
    }

    let url
    try {
      url = new URL(req.url || '', 'http://localhost')
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request', 'Bad Request', 'Malformed WebSocket URL.')
      return
    }

    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not Found', 'Not Found', 'WebSocket endpoint not found.')
      return
    }

    if (!isOriginAllowed(req.headers.origin)) {
      rejectUpgrade(socket, 403, 'Forbidden', 'Forbidden', 'WebSocket origin is not allowed.')
      return
    }

    const matchIds = url.searchParams.getAll('matchId')
    const sinceValues = url.searchParams.getAll('since')
    const ticketValues = url.searchParams.getAll('ticket')

    if (matchIds.length !== 1 || sinceValues.length > 1 || ticketValues.length > 1) {
      rejectUpgrade(
        socket,
        400,
        'Bad Request',
        'Validation Error',
        'Invalid or repeated query parameters (matchId required once; since and ticket at most once).',
      )
      return
    }

    const matchId = matchIds[0].trim()
    if (!matchId || matchId.length > 100) {
      rejectUpgrade(socket, 400, 'Bad Request', 'Validation Error', 'matchId must be a non-empty string.')
      return
    }

    let since = 0
    if (sinceValues.length === 1) {
      const parsedSince = parseNonNegSafeInt(sinceValues[0])
      if (parsedSince === null) {
        rejectUpgrade(
          socket,
          400,
          'Bad Request',
          'Validation Error',
          'since must be a safe non-negative integer.',
        )
        return
      }
      since = parsedSince
    }

    // Optional ticket for authenticated viewing (never log ticket values or raw URL!)
    let user = null
    if (url.searchParams.has('ticket')) {
      const ticket = ticketValues[0]
      if (!wsTicketService) {
        rejectUpgrade(socket, 401, 'Unauthorized', 'Unauthorized', 'WebSocket ticket authentication is unavailable.')
        return
      }

      const consumed = wsTicketService.consumeTicket(ticket, { matchId })
      if (!consumed.ok) {
        if (consumed.reason === 'match_mismatch') {
          rejectUpgrade(socket, 403, 'Forbidden', 'Forbidden', 'Ticket is not valid for this match.')
          return
        }
        rejectUpgrade(
          socket,
          401,
          'Unauthorized',
          'Unauthorized',
          'Invalid or expired WebSocket ticket.',
        )
        return
      }

      // Live SQLite user lookup ensures deleted users fail & demoted roles reflect immediately
      const userRow = selectUserById.get(consumed.userId)
      if (!userRow) {
        rejectUpgrade(
          socket,
          401,
          'Unauthorized',
          'Unauthorized',
          'Account associated with WebSocket ticket no longer exists.',
        )
        return
      }
      user = serializeUser(userRow)
    }

    const matchRow = selectMatchHead.get(matchId)
    if (!matchRow) {
      rejectUpgrade(socket, 404, 'Not Found', 'Not Found', `Match '${matchId}' was not found.`)
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      onConnection(ws, { matchId, since, user })
    })
  }

  /**
   * Forward non-sequenced side-channel frames (`chat`, `chat_deleted`, `analytics`)
   * strictly outside `match_events.seq` and replay buffers. Backed-up sockets skip
   * these frames so they never disconnect viewers from live cricket deliveries.
   */
  function handleSideChannelEvent(sideEvent) {
    if (!sideEvent || typeof sideEvent.matchId !== 'string') return
    const room = clientsByMatch.get(sideEvent.matchId)
    if (!room || room.size === 0) return

    for (const client of Array.from(room)) {
      if (client.closing || client.phase !== 'LIVE' || client.ws.readyState !== WebSocket.OPEN) {
        continue
      }
      if (getBufferedBytes(client) > softBufferedAmount) {
        continue
      }
      sendRaw(client, sideEvent)
    }
  }

  // Register exactly ONE wildcard listener on matchEventBus for the whole server
  unsubscribeBus = matchEventBus.onAny(handleMatchEvent)
  // Register separate chat channel listener (never interacts with match_events.seq or replay buffers)
  unsubscribeChat =
    typeof matchEventBus.onChat === 'function' ? matchEventBus.onChat(handleSideChannelEvent) : null
  // Register separate analytics channel listener (never interacts with match_events.seq or replay buffers)
  unsubscribeAnalytics =
    typeof matchEventBus.onAnalytics === 'function'
      ? matchEventBus.onAnalytics(handleSideChannelEvent)
      : null
  // Register separate async AI commentary channel listener
  unsubscribeCommentary =
    typeof matchEventBus.onCommentary === 'function'
      ? matchEventBus.onCommentary(handleSideChannelEvent)
      : null
  // Register separate async AI innings summary channel listener
  unsubscribeInningsSummary =
    typeof matchEventBus.onInningsSummary === 'function'
      ? matchEventBus.onInningsSummary(handleSideChannelEvent)
      : null

  heartbeatTimer = setInterval(() => {
    for (const room of Array.from(clientsByMatch.values())) {
      for (const client of Array.from(room)) {
        if (client.closing) continue
        if (!client.isAlive) {
          closeClient(client, 1001, 'Heartbeat timeout', { terminate: true })
          continue
        }
        client.isAlive = false
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.ping()
          }
        } catch {
          closeClient(client, 1011, 'Ping failed', { terminate: true })
        }
      }
    }
  }, heartbeatIntervalMs)
  heartbeatTimer.unref?.()

  function getStats() {
    let totalClients = 0
    const rooms = {}
    for (const [matchId, room] of clientsByMatch.entries()) {
      rooms[matchId] = room.size
      totalClients += room.size
    }
    return {
      totalClients,
      openSockets: wss.clients.size,
      roomCount: clientsByMatch.size,
      rooms,
      busSubscribed: unsubscribeBus !== null,
      chatSubscribed: unsubscribeChat !== null,
      analyticsSubscribed: unsubscribeAnalytics !== null,
      commentarySubscribed: unsubscribeCommentary !== null,
      inningsSummarySubscribed: unsubscribeInningsSummary !== null,
    }
  }

  function terminateAllSockets() {
    for (const ws of Array.from(wss.clients)) {
      try {
        ws.terminate()
      } catch {
        // Ignore teardown errors
      }
    }
  }

  function forceClose() {
    isShuttingDown = true
    if (unsubscribeBus) {
      unsubscribeBus()
      unsubscribeBus = null
    }
    if (unsubscribeChat) {
      unsubscribeChat()
      unsubscribeChat = null
    }
    if (unsubscribeAnalytics) {
      unsubscribeAnalytics()
      unsubscribeAnalytics = null
    }
    if (unsubscribeCommentary) {
      unsubscribeCommentary()
      unsubscribeCommentary = null
    }
    if (unsubscribeInningsSummary) {
      unsubscribeInningsSummary()
      unsubscribeInningsSummary = null
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    for (const room of Array.from(clientsByMatch.values())) {
      for (const client of Array.from(room)) {
        cleanupClient(client)
      }
    }
    clientsByMatch.clear()
    // Terminate every socket tracked natively by ws, even if already removed from clientsByMatch
    terminateAllSockets()
    try {
      wss.close()
    } catch {
      // Ignore teardown errors
    }
  }

  function close() {
    if (closePromise) return closePromise
    isShuttingDown = true

    if (unsubscribeBus) {
      unsubscribeBus()
      unsubscribeBus = null
    }
    if (unsubscribeChat) {
      unsubscribeChat()
      unsubscribeChat = null
    }
    if (unsubscribeAnalytics) {
      unsubscribeAnalytics()
      unsubscribeAnalytics = null
    }
    if (unsubscribeCommentary) {
      unsubscribeCommentary()
      unsubscribeCommentary = null
    }
    if (unsubscribeInningsSummary) {
      unsubscribeInningsSummary()
      unsubscribeInningsSummary = null
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }

    closePromise = new Promise((resolve) => {
      // Track via wss.clients (retained by ws until sockets truly close), NOT clientsByMatch
      const graceTimer = setTimeout(() => {
        terminateAllSockets()
        clientsByMatch.clear()
      }, shutdownGraceMs)
      graceTimer.unref?.()

      for (const room of Array.from(clientsByMatch.values())) {
        for (const client of Array.from(room)) {
          closeClient(client, 1001, 'Server shutting down')
        }
      }
      for (const ws of Array.from(wss.clients)) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1001, 'Server shutting down')
          }
        } catch {
          try {
            ws.terminate()
          } catch {
            // Ignore teardown errors
          }
        }
      }

      wss.close(() => {
        clearTimeout(graceTimer)
        clientsByMatch.clear()
        resolve()
      })
    })

    return closePromise
  }

  function attach(httpServer) {
    httpServer.on('upgrade', handleUpgrade)
    return () => httpServer.off('upgrade', handleUpgrade)
  }

  function hasActiveClients(matchId) {
    const room = clientsByMatch.get(matchId)
    return Boolean(room && room.size > 0)
  }

  return {
    wss,
    attach,
    handleUpgrade,
    hasActiveClients,
    close,
    forceClose,
    getStats,
  }
}
