import { EventEmitter } from 'node:events'

/**
 * Lightweight post-commit match event bus.
 *
 * Contract:
 * - Events are emitted ONLY after the owning SQLite transaction has committed.
 * - Each listener invocation is isolated in try/catch so downstream failures
 *   (e.g., WebSocket clients or async AI hooks) never break committed DB state
 *   or the originating HTTP response.
 */
export function createMatchEventBus() {
  const emitter = new EventEmitter()
  emitter.setMaxListeners(50)

  // Separate emitter for chat events so chat never touches `onAny` or match event sequences.
  const chatEmitter = new EventEmitter()
  chatEmitter.setMaxListeners(50)

  // Separate emitter for derived analytics frames (never touches `onAny` or match_events.seq).
  const analyticsEmitter = new EventEmitter()
  analyticsEmitter.setMaxListeners(50)

  // Separate emitter for async AI commentary updates (never touches `onAny` or match_events.seq).
  const commentaryEmitter = new EventEmitter()
  commentaryEmitter.setMaxListeners(50)

  // Separate emitter for async AI innings summaries (never touches `onAny` or match_events.seq).
  const inningsSummaryEmitter = new EventEmitter()
  inningsSummaryEmitter.setMaxListeners(50)

  function invokeSafely(listener, event) {
    try {
      listener(event)
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'match_event_listener_error',
          matchId: event?.matchId ?? null,
          seq: event?.seq ?? null,
          eventType: event?.eventType ?? null,
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }

  function invokeChatSafely(listener, event) {
    try {
      listener(event)
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'chat_event_listener_error',
          matchId: event?.matchId ?? null,
          type: event?.type ?? null,
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }

  function invokeAnalyticsSafely(listener, event) {
    try {
      listener(event)
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'analytics_event_listener_error',
          matchId: event?.matchId ?? null,
          lastEventSeq: event?.lastEventSeq ?? null,
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }

  function invokeCommentarySafely(listener, event) {
    try {
      listener(event)
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'commentary_event_listener_error',
          matchId: event?.matchId ?? null,
          seq: event?.seq ?? null,
          status: event?.status ?? null,
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }

  function invokeInningsSummarySafely(listener, event) {
    try {
      listener(event)
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'innings_summary_event_listener_error',
          matchId: event?.matchId ?? null,
          inningsNumber: event?.inningsNumber ?? null,
          status: event?.status ?? null,
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }

  return {
    on(eventType, listener) {
      emitter.on(eventType, listener)
      return () => emitter.off(eventType, listener)
    },
    onAny(listener) {
      emitter.on('*', listener)
      return () => emitter.off('*', listener)
    },
    off(eventType, listener) {
      emitter.off(eventType, listener)
    },
    emitMatchEvent(event) {
      const typedListeners = emitter.listeners(event.eventType)
      for (const listener of typedListeners) {
        invokeSafely(listener, event)
      }
      const wildcardListeners = emitter.listeners('*')
      for (const listener of wildcardListeners) {
        invokeSafely(listener, event)
      }
    },
    emitBatch(events) {
      for (const event of events) {
        this.emitMatchEvent(event)
      }
    },
    onChat(listener) {
      chatEmitter.on('chat', listener)
      return () => chatEmitter.off('chat', listener)
    },
    offChat(listener) {
      chatEmitter.off('chat', listener)
    },
    emitChatEvent(event) {
      const listeners = chatEmitter.listeners('chat')
      for (const listener of listeners) {
        invokeChatSafely(listener, event)
      }
    },
    onAnalytics(listener) {
      analyticsEmitter.on('analytics', listener)
      return () => analyticsEmitter.off('analytics', listener)
    },
    offAnalytics(listener) {
      analyticsEmitter.off('analytics', listener)
    },
    emitAnalyticsEvent(event) {
      const listeners = analyticsEmitter.listeners('analytics')
      for (const listener of listeners) {
        invokeAnalyticsSafely(listener, event)
      }
    },
    onCommentary(listener) {
      commentaryEmitter.on('commentary', listener)
      return () => commentaryEmitter.off('commentary', listener)
    },
    offCommentary(listener) {
      commentaryEmitter.off('commentary', listener)
    },
    emitCommentaryEvent(event) {
      const listeners = commentaryEmitter.listeners('commentary')
      for (const listener of listeners) {
        invokeCommentarySafely(listener, event)
      }
    },
    onInningsSummary(listener) {
      inningsSummaryEmitter.on('innings_summary', listener)
      return () => inningsSummaryEmitter.off('innings_summary', listener)
    },
    offInningsSummary(listener) {
      inningsSummaryEmitter.off('innings_summary', listener)
    },
    emitInningsSummaryEvent(event) {
      const listeners = inningsSummaryEmitter.listeners('innings_summary')
      for (const listener of listeners) {
        invokeInningsSummarySafely(listener, event)
      }
    },
  }
}
