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
  }
}
