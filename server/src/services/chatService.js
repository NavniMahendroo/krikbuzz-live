/**
 * Chat persistence, history pagination, and admin soft-delete service.
 *
 * Uses the existing `chat_messages` table from `001_initial_schema.sql`.
 * Completely independent of `match_events` and `matches.last_event_seq`;
 * `chat_messages.id` serves as the chat cursor for reconnect catch-up.
 */

export const MAX_CHAT_MESSAGE_LENGTH = 500

function createHttpError(status, error, message) {
  const err = new Error(message)
  err.status = status
  err.name = error
  return err
}

function nowIso() {
  return new Date().toISOString()
}

function serializeChatRow(row) {
  return {
    id: row.id,
    matchId: row.match_id,
    userId: row.user_id,
    authorName: row.author_name,
    authorRole: row.author_role,
    text: row.text,
    status: row.status,
    createdAt: row.created_at,
  }
}

export function assertMatchExists(db, matchId) {
  const row = db.prepare('SELECT id FROM matches WHERE id = ?').get(matchId)
  if (!row) {
    throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
  }
}

/**
 * Persist an already-moderated, approved chat message as `visible`.
 */
export function createApprovedMessage(db, { matchId, userId, text }) {
  const tx = db.transaction(() => {
    assertMatchExists(db, matchId)

    // Guard against user deletion while external AI moderation was in flight
    const userRow = db.prepare('SELECT id FROM users WHERE id = ?').get(userId)
    if (!userRow) {
      throw createHttpError(401, 'Unauthorized', 'Authentication token is no longer valid.')
    }

    const timestamp = nowIso()

    const result = db
      .prepare(
        `INSERT INTO chat_messages (match_id, user_id, text, status, created_at)
         VALUES (?, ?, ?, 'visible', ?)`,
      )
      .run(matchId, userId, text, timestamp)

    const row = db
      .prepare(
        `SELECT
           c.id,
           c.match_id,
           c.user_id,
           u.name AS author_name,
           u.role AS author_role,
           c.text,
           c.status,
           c.created_at
         FROM chat_messages c
         JOIN users u ON u.id = c.user_id
         WHERE c.id = ?`,
      )
      .get(Number(result.lastInsertRowid))

    return serializeChatRow(row)
  })

  return tx.immediate()
}

/**
 * Retrieve visible chat messages for a match with stable chronological ordering (oldest -> newest).
 *
 * Modes (mutually exclusive):
 * - `afterId` provided: returns visible messages with `id > afterId` (ASC catch-up).
 * - `beforeId` provided: returns up to `limit` visible messages with `id < beforeId` (older scrollback).
 * - neither provided: returns the latest `limit` visible messages.
 */
export function listChatMessages(db, { matchId, limit = 50, afterId = null, beforeId = null }) {
  const readTx = db.transaction(() => {
    assertMatchExists(db, matchId)

    let rows
    let hasMore
    if (afterId !== null) {
      const fetched = db
        .prepare(
          `SELECT
             c.id,
             c.match_id,
             c.user_id,
             u.name AS author_name,
             u.role AS author_role,
             c.text,
             c.status,
             c.created_at
           FROM chat_messages c
           JOIN users u ON u.id = c.user_id
           WHERE c.match_id = ? AND c.status = 'visible' AND c.id > ?
           ORDER BY c.id ASC
           LIMIT ?`,
        )
        .all(matchId, afterId, limit + 1)
      hasMore = fetched.length > limit
      rows = hasMore ? fetched.slice(0, limit) : fetched
    } else if (beforeId !== null) {
      const fetched = db
        .prepare(
          `SELECT
             c.id,
             c.match_id,
             c.user_id,
             u.name AS author_name,
             u.role AS author_role,
             c.text,
             c.status,
             c.created_at
           FROM chat_messages c
           JOIN users u ON u.id = c.user_id
           WHERE c.match_id = ? AND c.status = 'visible' AND c.id < ?
           ORDER BY c.id DESC
           LIMIT ?`,
        )
        .all(matchId, beforeId, limit + 1)
      hasMore = fetched.length > limit
      rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse()
    } else {
      const fetched = db
        .prepare(
          `SELECT
             c.id,
             c.match_id,
             c.user_id,
             u.name AS author_name,
             u.role AS author_role,
             c.text,
             c.status,
             c.created_at
           FROM chat_messages c
           JOIN users u ON u.id = c.user_id
           WHERE c.match_id = ? AND c.status = 'visible'
           ORDER BY c.id DESC
           LIMIT ?`,
        )
        .all(matchId, limit + 1)
      hasMore = fetched.length > limit
      rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse()
    }

    const messages = rows.map(serializeChatRow)
    const nextAfterId =
      messages.length > 0 ? messages[messages.length - 1].id : (afterId ?? 0)
    const nextBeforeId = messages.length > 0 ? messages[0].id : beforeId

    return {
      matchId,
      messages,
      hasMore,
      nextAfterId,
      nextBeforeId,
    }
  })

  return readTx.deferred()
}

/**
 * Soft-delete a chat message (`status = 'deleted'`), preserving its database row.
 * Idempotent: deleting an already-deleted message returns `deleted: false, alreadyDeleted: true`.
 */
export function softDeleteChatMessage(db, { matchId, messageId, moderatedBy, reason = null }) {
  const tx = db.transaction(() => {
    assertMatchExists(db, matchId)

    const existing = db
      .prepare('SELECT id, status FROM chat_messages WHERE id = ? AND match_id = ?')
      .get(messageId, matchId)
    if (!existing) {
      throw createHttpError(
        404,
        'Not Found',
        `Chat message '${messageId}' was not found for match '${matchId}'.`,
      )
    }

    if (existing.status === 'deleted') {
      return {
        deleted: false,
        alreadyDeleted: true,
        matchId,
        messageId,
      }
    }

    const timestamp = nowIso()
    db.prepare(
      `UPDATE chat_messages
       SET status = 'deleted',
           moderated_by = ?,
           moderated_at = ?,
           moderation_reason = ?
       WHERE id = ? AND match_id = ?`,
    ).run(moderatedBy, timestamp, reason, messageId, matchId)

    return {
      deleted: true,
      alreadyDeleted: false,
      matchId,
      messageId,
      moderatedAt: timestamp,
    }
  })

  return tx.immediate()
}
