import { useEffect, useRef, useState } from 'react'
import { authApi } from '../lib/api.js'

const BASE_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000
const MAX_JITTER_MS = 400

function buildWsUrl({ matchId, since, ticket }) {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const params = new URLSearchParams({
    matchId,
    since: String(since),
  })
  if (ticket) {
    params.set('ticket', ticket)
  }
  return `${protocol}//${window.location.host}/ws?${params.toString()}`
}

function getBackoffDelayMs(attempt) {
  const exp = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(attempt, 5))
  return exp + Math.floor(Math.random() * MAX_JITTER_MS)
}

/**
 * Live WebSocket stream for a single match using the verified M4 protocol:
 * - Anonymous viewers connect to `/ws?matchId=<id>&since=<seq>` without a ticket.
 * - Authenticated viewers request a single-use 30s opaque ticket via `POST /api/auth/ws-ticket`.
 * - JWTs are never placed in WebSocket URLs.
 * - Only `type: 'event'` frames advance the confirmed `lastEventSeq` cursor.
 * - Side-channel frames (`commentary`, `chat`, `chat_deleted`, `analytics`) never touch the cursor.
 * - On gap, `resync_required`, or reconnect, calls `onResync(cursor)` so the caller can recover
 *   via HTTP before reconnecting cleanly.
 */
export function useMatchStream({
  matchId,
  enabled,
  initialSince,
  token,
  onEvent,
  onCommentary,
  onAnalytics,
  onInningsSummary,
  onChat,
  onChatDeleted,
  onLive,
  onResync,
}) {
  const [streamStatus, setStreamStatus] = useState('idle')
  const [streamMessage, setStreamMessage] = useState('')
  const [lastSeq, setLastSeq] = useState(initialSince ?? 0)

  const onEventRef = useRef(onEvent)
  const onCommentaryRef = useRef(onCommentary)
  const onAnalyticsRef = useRef(onAnalytics)
  const onInningsSummaryRef = useRef(onInningsSummary)
  const onChatRef = useRef(onChat)
  const onChatDeletedRef = useRef(onChatDeleted)
  const onLiveRef = useRef(onLive)
  const onResyncRef = useRef(onResync)
  const cursorRef = useRef(initialSince ?? 0)
  const initializedMatchRef = useRef(null)
  const tokenRef = useRef(token)

  useEffect(() => {
    onEventRef.current = onEvent
  }, [onEvent])

  useEffect(() => {
    onCommentaryRef.current = onCommentary
  }, [onCommentary])

  useEffect(() => {
    onAnalyticsRef.current = onAnalytics
  }, [onAnalytics])

  useEffect(() => {
    onInningsSummaryRef.current = onInningsSummary
  }, [onInningsSummary])

  useEffect(() => {
    onChatRef.current = onChat
  }, [onChat])

  useEffect(() => {
    onChatDeletedRef.current = onChatDeleted
  }, [onChatDeleted])

  useEffect(() => {
    onLiveRef.current = onLive
  }, [onLive])

  useEffect(() => {
    onResyncRef.current = onResync
  }, [onResync])

  useEffect(() => {
    tokenRef.current = token
  }, [token])

  useEffect(() => {
    if (!enabled || !matchId) {
      return undefined
    }

    // Reset cursor when opening a new match; preserve live cursor across auth/token changes on the same match.
    const safeInitial = Math.max(0, Number.isSafeInteger(initialSince) ? initialSince : 0)
    if (initializedMatchRef.current !== matchId) {
      initializedMatchRef.current = matchId
      cursorRef.current = safeInitial
    }

    let disposed = false
    let activeSocket = null
    let reconnectTimer = null
    let ticketAbort = null
    let attempt = 0
    let fatalStop = false
    let skipTicketFallback = false

    const clearTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
    }

    const scheduleReconnect = ({ reason = '', resetWithResync = false } = {}) => {
      if (disposed || fatalStop) return
      clearTimer()
      const delay = getBackoffDelayMs(attempt)
      attempt += 1
      setStreamStatus(resetWithResync ? 'resyncing' : 'reconnecting')
      setStreamMessage(reason || 'Connection interrupted. Reconnecting…')

      reconnectTimer = window.setTimeout(async () => {
        reconnectTimer = null
        if (disposed || fatalStop) return

        if (resetWithResync && typeof onResyncRef.current === 'function') {
          try {
            const recoveredSeq = await onResyncRef.current(cursorRef.current)
            if (disposed || fatalStop) return
            if (Number.isSafeInteger(recoveredSeq) && recoveredSeq >= 0) {
              cursorRef.current = recoveredSeq
              setLastSeq(recoveredSeq)
            }
          } catch {
            // Resync HTTP call failed transiently; retry with backoff.
            scheduleReconnect({
              reason: 'Unable to resync missed events. Retrying…',
              resetWithResync: true,
            })
            return
          }
        }

        connect()
      }, delay)
    }

    const connect = async () => {
      if (disposed || fatalStop) return
      clearTimer()
      setStreamStatus(attempt === 0 ? 'connecting' : 'reconnecting')
      setStreamMessage('')

      let ticket = null
      const activeToken = !skipTicketFallback ? tokenRef.current : null
      if (activeToken) {
        ticketAbort = new AbortController()
        try {
          const res = await authApi.wsTicket(activeToken, {
            matchId,
            signal: ticketAbort.signal,
          })
          if (disposed) return
          if (typeof res?.ticket === 'string' && res.ticket.trim().length > 0) {
            ticket = res.ticket.trim()
          }
        } catch (err) {
          if (disposed || err?.name === 'AbortError') return
          if (err?.status === 404) {
            fatalStop = true
            setStreamStatus('error')
            setStreamMessage('This match is no longer available.')
            return
          }
          if (err?.status === 401 || err?.status === 403) {
            // Do not pass JWT or stall public viewing if the user's ticket was rejected.
            skipTicketFallback = true
            ticket = null
          } else {
            scheduleReconnect({
              reason: 'Could not establish an authenticated live stream. Retrying…',
            })
            return
          }
        } finally {
          ticketAbort = null
        }
      }

      if (disposed || fatalStop) return

      let socket
      try {
        socket = new WebSocket(buildWsUrl({ matchId, since: cursorRef.current, ticket }))
      } catch {
        scheduleReconnect({ reason: 'Could not open live WebSocket connection.' })
        return
      }

      activeSocket = socket
      let needsResyncOnClose = false

      socket.addEventListener('open', () => {
        if (disposed || activeSocket !== socket) return
        setStreamStatus('replaying')
        setStreamMessage('')
      })

      socket.addEventListener('message', (messageEvent) => {
        if (disposed || activeSocket !== socket || needsResyncOnClose) return
        let frame
        try {
          frame = JSON.parse(messageEvent.data)
        } catch {
          return
        }
        if (!frame || typeof frame !== 'object') return

        if (frame.type === 'replay_start') {
          setStreamStatus('replaying')
          return
        }

        if (frame.type === 'replay_complete') {
          if (
            Number.isSafeInteger(frame.lastEventSeq) &&
            frame.lastEventSeq > cursorRef.current
          ) {
            needsResyncOnClose = true
            setStreamStatus('resyncing')
            setStreamMessage('Missed match events detected. Resynchronizing…')
            try {
              socket.close(1000, 'Cursor mismatch on replay_complete')
            } catch {
              // Close already in flight
            }
            return
          }
          attempt = 0
          setStreamStatus('live')
          setStreamMessage('')
          if (typeof onLiveRef.current === 'function') {
            onLiveRef.current()
          }
          return
        }

        if (frame.type === 'ball' || frame.type === 'event') {
          const seq = frame.seq
          if (!Number.isSafeInteger(seq) || seq < 0) return
          if (seq <= cursorRef.current) return // duplicate suppression

          if (seq > cursorRef.current + 1) {
            needsResyncOnClose = true
            socket.close(1000, 'Client detected sequence gap')
            return
          }

          cursorRef.current = seq
          setLastSeq(seq)
          if (typeof onEventRef.current === 'function') {
            const normalizedFrame =
              frame.type === 'ball' && !frame.eventType
                ? { ...frame, eventType: 'ball' }
                : frame
            onEventRef.current(normalizedFrame)
          }
          return
        }

        if (frame.type === 'resync_required') {
          needsResyncOnClose = true
          if (frame.reason === 'cursor_ahead_of_head') {
            cursorRef.current = 0
            setLastSeq(0)
          }
          setStreamStatus('resyncing')
          setStreamMessage('Catching up on missed match events…')
          try {
            socket.close(1000, 'Resynchronizing')
          } catch {
            // Close already in flight
          }
          return
        }

        if (frame.type === 'error') {
          if (frame.code === 'MATCH_NOT_FOUND') {
            fatalStop = true
            setStreamStatus('error')
            setStreamMessage(frame.message || 'This match is no longer available.')
            try {
              socket.close(1000, 'Match not found')
            } catch {
              // Ignore close errors
            }
          } else {
            setStreamMessage(frame.message || 'Live stream reported an error.')
          }
          return
        }

        // Side-channel frames: NEVER mutate cursorRef or trigger resyncs!
        if (frame.type === 'commentary') {
          if (typeof onCommentaryRef.current === 'function') {
            onCommentaryRef.current(frame)
          }
          return
        }

        if (frame.type === 'analytics') {
          if (frame.matchId === matchId && typeof onAnalyticsRef.current === 'function') {
            onAnalyticsRef.current(frame)
          }
          return
        }

        if (frame.type === 'innings_summary') {
          if (frame.matchId === matchId && typeof onInningsSummaryRef.current === 'function') {
            onInningsSummaryRef.current(frame)
          }
          return
        }

        if (frame.type === 'chat') {
          if (frame.matchId === matchId && frame.message && typeof onChatRef.current === 'function') {
            onChatRef.current(frame.message)
          }
          return
        }

        if (frame.type === 'chat_deleted') {
          if (
            frame.matchId === matchId &&
            frame.messageId != null &&
            typeof onChatDeletedRef.current === 'function'
          ) {
            onChatDeletedRef.current(frame.messageId)
          }
        }
      })

      socket.addEventListener('error', () => {
        if (disposed || activeSocket !== socket) return
        setStreamMessage('Live connection error.')
      })

      socket.addEventListener('close', () => {
        if (disposed || activeSocket !== socket) return
        activeSocket = null
        if (fatalStop) return
        scheduleReconnect({
          reason: needsResyncOnClose
            ? 'Resynchronizing missed match events…'
            : 'Live connection closed. Reconnecting…',
          resetWithResync: needsResyncOnClose || attempt > 0,
        })
      })
    }

    connect()

    return () => {
      disposed = true
      fatalStop = true
      clearTimer()
      ticketAbort?.abort()
      if (activeSocket) {
        try {
          activeSocket.close(1000, 'Stream reset')
        } catch {
          // Ignore teardown errors
        }
        activeSocket = null
      }
    }
  }, [matchId, enabled, initialSince, token])

  return {
    status: enabled ? streamStatus : 'idle',
    message: streamMessage,
    lastSeq,
  }
}
