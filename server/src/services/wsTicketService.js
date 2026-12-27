import crypto from 'node:crypto'

export const DEFAULT_WS_TICKET_TTL_MS = 30_000
export const MAX_ACTIVE_WS_TICKETS = 10_000

/**
 * In-memory, single-instance store for short-lived, single-use WebSocket tickets.
 *
 * Security properties:
 * - Opaque 32-byte CSPRNG tokens (base64url) — never embeds a JWT.
 * - Single-use: deleted atomically on consumption even if later checks fail.
 * - Expires after 30 seconds by default.
 * - Optionally scoped to a single `matchId`.
 * - Ticket values are never logged.
 */
export function createWsTicketService({
  ttlMs = DEFAULT_WS_TICKET_TTL_MS,
  maxActiveTickets = MAX_ACTIVE_WS_TICKETS,
  now = () => Date.now(),
} = {}) {
  const tickets = new Map()

  function pruneExpired(currentTime) {
    for (const [key, record] of tickets.entries()) {
      if (currentTime > record.expiresAt) {
        tickets.delete(key)
      }
    }
  }

  function issueTicket({ userId, matchId = null }) {
    if (!Number.isInteger(userId) || userId <= 0) {
      const err = new Error('Valid userId is required to issue a WebSocket ticket.')
      err.status = 400
      throw err
    }

    const currentTime = now()
    pruneExpired(currentTime)

    if (tickets.size >= maxActiveTickets) {
      const err = new Error('WebSocket ticket capacity reached. Please retry shortly.')
      err.status = 503
      err.name = 'Service Unavailable'
      throw err
    }

    const ticket = crypto.randomBytes(32).toString('base64url')
    const expiresAt = currentTime + ttlMs

    tickets.set(ticket, {
      userId,
      matchId: matchId ?? null,
      expiresAt,
    })

    return {
      ticket,
      expiresInSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
      expiresAt: new Date(expiresAt).toISOString(),
    }
  }

  function consumeTicket(ticket, { matchId = null } = {}) {
    const currentTime = now()
    pruneExpired(currentTime)

    if (typeof ticket !== 'string' || ticket.length === 0) {
      return { ok: false, reason: 'invalid_ticket' }
    }

    const record = tickets.get(ticket)
    if (!record) {
      return { ok: false, reason: 'invalid_ticket' }
    }

    // Strictly single-use: delete immediately before checking remaining conditions.
    // Note: expired entries are already pruned above, so unknown and expired tickets
    // uniformly return `invalid_ticket` (avoiding an expiry oracle).
    tickets.delete(ticket)

    if (record.matchId !== null && record.matchId !== matchId) {
      return { ok: false, reason: 'match_mismatch' }
    }

    return {
      ok: true,
      userId: record.userId,
      matchId: record.matchId,
    }
  }

  function getActiveCount() {
    pruneExpired(now())
    return tickets.size
  }

  function clear() {
    tickets.clear()
  }

  return {
    issueTicket,
    consumeTicket,
    getActiveCount,
    clear,
  }
}
