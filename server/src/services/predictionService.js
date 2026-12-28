/**
 * Over-run prediction, idempotent settlement, leaderboard, and streak service.
 *
 * Uses the existing `predictions` table from `001_initial_schema.sql` with no migration.
 * Buckets: '0-5', '6-10', '11+'.
 * Points:  10 exact, 3 adjacent, 0 otherwise.
 * Streaks: consecutive exact (10-point) settled predictions ordered deterministically by
 *          `settled_at ASC, match_id ASC, innings_number ASC, over_number ASC, id ASC`.
 *          Pending, locked, void, and skipped overs neither extend nor break a streak.
 * Ranking: `totalPoints DESC, exactCount DESC, bestStreak DESC, userId ASC`.
 */

export const PREDICTION_BUCKETS = Object.freeze(['0-5', '6-10', '11+'])
export const POINTS_EXACT = 10
export const POINTS_ADJACENT = 3
export const POINTS_MISS = 0

const BUCKET_INDEX = Object.freeze({
  '0-5': 0,
  '6-10': 1,
  '11+': 2,
})

export const LEADERBOARD_METHODOLOGY = Object.freeze({
  buckets: PREDICTION_BUCKETS,
  points: Object.freeze({
    exact: POINTS_EXACT,
    adjacent: POINTS_ADJACENT,
    miss: POINTS_MISS,
  }),
  streakDefinition: 'consecutive_exact_settled_predictions',
  tieBreaker: Object.freeze(['totalPoints DESC', 'exactCount DESC', 'bestStreak DESC', 'userId ASC']),
})

function createHttpError(status, error, message) {
  const err = new Error(message)
  err.status = status
  err.name = error
  return err
}

function nowIso() {
  return new Date().toISOString()
}

export function getBucketForRuns(runs) {
  if (!Number.isInteger(runs) || runs < 0) {
    throw new Error(`Invalid actual runs value for bucket mapping: ${runs}`)
  }
  if (runs <= 5) return '0-5'
  if (runs <= 10) return '6-10'
  return '11+'
}

export function scorePrediction(predictedBucket, actualRuns) {
  if (!Object.prototype.hasOwnProperty.call(BUCKET_INDEX, predictedBucket)) {
    throw new Error(`Unsupported prediction bucket: ${predictedBucket}`)
  }
  const actualBucket = getBucketForRuns(actualRuns)
  const distance = Math.abs(BUCKET_INDEX[predictedBucket] - BUCKET_INDEX[actualBucket])
  const pointsAwarded =
    distance === 0 ? POINTS_EXACT : distance === 1 ? POINTS_ADJACENT : POINTS_MISS
  return { actualRuns, actualBucket, pointsAwarded }
}

function compareSettledChronology(a, b) {
  const settledA = a.settled_at ?? ''
  const settledB = b.settled_at ?? ''
  if (settledA < settledB) return -1
  if (settledA > settledB) return 1

  const matchA = a.match_id ?? ''
  const matchB = b.match_id ?? ''
  if (matchA < matchB) return -1
  if (matchA > matchB) return 1

  if ((a.cycle_number ?? 1) !== (b.cycle_number ?? 1)) {
    return (a.cycle_number ?? 1) - (b.cycle_number ?? 1)
  }
  if (a.innings_number !== b.innings_number) return a.innings_number - b.innings_number
  if (a.over_number !== b.over_number) return a.over_number - b.over_number
  return a.id - b.id
}

/**
 * Compute consecutive exact-hit (10-point) streaks from prediction rows.
 * Non-settled rows (`pending`, `locked`, `void`) are excluded and neither extend nor break streaks.
 */
export function computeStreaks(rows) {
  const settled = rows.filter((row) => row.status === 'settled').sort(compareSettledChronology)

  let currentStreak = 0
  let bestStreak = 0

  for (const row of settled) {
    if (row.points_awarded === POINTS_EXACT) {
      currentStreak += 1
      if (currentStreak > bestStreak) {
        bestStreak = currentStreak
      }
    } else {
      currentStreak = 0
    }
  }

  return { currentStreak, bestStreak }
}

function serializePredictionRow(row) {
  return {
    id: row.id,
    matchId: row.match_id,
    userId: row.user_id,
    cycleNumber: row.cycle_number ?? 1,
    innings: row.innings_number,
    over: row.over_number,
    bucket: row.bucket,
    status: row.status,
    actualRuns: row.actual_runs,
    actualBucket: row.actual_bucket,
    pointsAwarded: row.points_awarded,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at,
  }
}

function summarizeUserRows(rows) {
  let pendingCount = 0
  let lockedCount = 0
  let settledCount = 0
  let voidCount = 0
  let totalPoints = 0
  let exactCount = 0
  let adjacentCount = 0
  let missCount = 0

  for (const row of rows) {
    if (row.status === 'pending') pendingCount += 1
    else if (row.status === 'locked') lockedCount += 1
    else if (row.status === 'void') voidCount += 1
    else if (row.status === 'settled') {
      settledCount += 1
      totalPoints += row.points_awarded ?? 0
      if (row.points_awarded === POINTS_EXACT) exactCount += 1
      else if (row.points_awarded === POINTS_ADJACENT) adjacentCount += 1
      else missCount += 1
    }
  }

  const { currentStreak, bestStreak } = computeStreaks(rows)

  return {
    pendingCount,
    lockedCount,
    settledCount,
    voidCount,
    totalPoints,
    exactCount,
    adjacentCount,
    missCount,
    currentStreak,
    bestStreak,
  }
}

/**
 * Submit a fan prediction inside a `BEGIN IMMEDIATE` transaction so it cannot race
 * against the first delivery of the target over or concurrent duplicate submissions.
 */
export function submitPrediction(db, { userId, matchId, innings, over, bucket }) {
  const tx = db.transaction(() => {
    const match = db
      .prepare('SELECT id, status, total_overs, current_cycle FROM matches WHERE id = ?')
      .get(matchId)
    if (!match) {
      throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
    }
    if (match.status === 'completed') {
      throw createHttpError(409, 'Conflict', 'Cannot submit predictions for a completed match.')
    }
    if (!Number.isInteger(over) || over < 1 || over > match.total_overs) {
      throw createHttpError(
        400,
        'Validation Error',
        `over must be an integer between 1 and ${match.total_overs}.`,
      )
    }

    const inningsRow = db
      .prepare('SELECT innings_number, status FROM innings WHERE match_id = ? AND innings_number = ?')
      .get(matchId, innings)
    if (!inningsRow) {
      throw createHttpError(
        404,
        'Not Found',
        `Innings ${innings} was not found for match '${matchId}'.`,
      )
    }
    if (inningsRow.status === 'completed') {
      throw createHttpError(
        409,
        'Conflict',
        `Cannot submit predictions for completed innings ${innings}.`,
      )
    }

    // Any delivery in the over (including illegal wide/no-ball with ball_in_over = 0) closes predictions.
    const startedDelivery = db
      .prepare(
        'SELECT 1 FROM deliveries WHERE match_id = ? AND innings_number = ? AND over_number = ? LIMIT 1',
      )
      .get(matchId, innings, over)
    if (startedDelivery) {
      throw createHttpError(
        409,
        'Conflict',
        `Over ${over} of innings ${innings} has already started.`,
      )
    }

    const cycleNumber = match.current_cycle ?? 1
    const timestamp = nowIso()
    let insertedId
    try {
      const result = db
        .prepare(
          `INSERT INTO predictions (
             user_id, match_id, cycle_number, innings_number, over_number, bucket, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(userId, matchId, cycleNumber, innings, over, bucket, timestamp, timestamp)
      insertedId = Number(result.lastInsertRowid)
    } catch (err) {
      if (
        err &&
        (err.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
          (typeof err.code === 'string' &&
            err.code.startsWith('SQLITE_CONSTRAINT') &&
            String(err.message).includes('UNIQUE')))
      ) {
        throw createHttpError(
          409,
          'Conflict',
          `You have already submitted a prediction for innings ${innings}, over ${over}.`,
        )
      }
      throw err
    }

    const row = db.prepare('SELECT * FROM predictions WHERE id = ?').get(insertedId)
    return serializePredictionRow(row)
  })

  return tx.immediate()
}

/**
 * Lock all pending predictions for an over when its first delivery is recorded.
 */
export function lockOverPredictionsInTx(
  db,
  { matchId, cycleNumber = 1, inningsNumber, overNumber, timestamp },
) {
  const result = db
    .prepare(
      `UPDATE predictions
       SET status = 'locked', updated_at = ?
       WHERE match_id = ? AND cycle_number = ? AND innings_number = ? AND over_number = ? AND status = 'pending'`,
    )
    .run(timestamp, matchId, cycleNumber, inningsNumber, overNumber)

  return { lockedCount: result.changes }
}

/**
 * Idempotently settle all pending/locked predictions for a completed (6 legal ball) over.
 * Already-settled or void predictions are untouched so repeated calls never award points twice.
 */
export function settleCompletedOverInTx(
  db,
  { matchId, cycleNumber = 1, inningsNumber, overNumber, actualRuns, timestamp },
) {
  const actualBucket = getBucketForRuns(actualRuns)
  const rows = db
    .prepare(
      `SELECT id, bucket
       FROM predictions
       WHERE match_id = ? AND cycle_number = ? AND innings_number = ? AND over_number = ? AND status IN ('pending', 'locked')
       ORDER BY id ASC`,
    )
    .all(matchId, cycleNumber, inningsNumber, overNumber)

  if (rows.length === 0) {
    return {
      settledCount: 0,
      actualRuns,
      actualBucket,
      exactCount: 0,
      adjacentCount: 0,
      missCount: 0,
    }
  }

  const updatePrediction = db.prepare(
    `UPDATE predictions
     SET status = 'settled',
         actual_runs = ?,
         actual_bucket = ?,
         points_awarded = ?,
         settled_at = ?,
         updated_at = ?
     WHERE id = ? AND status IN ('pending', 'locked')`,
  )

  let settledCount = 0
  let exactCount = 0
  let adjacentCount = 0
  let missCount = 0

  for (const row of rows) {
    const scored = scorePrediction(row.bucket, actualRuns)
    const result = updatePrediction.run(
      scored.actualRuns,
      scored.actualBucket,
      scored.pointsAwarded,
      timestamp,
      timestamp,
      row.id,
    )
    if (result.changes === 0) continue

    settledCount += 1
    if (scored.pointsAwarded === POINTS_EXACT) exactCount += 1
    else if (scored.pointsAwarded === POINTS_ADJACENT) adjacentCount += 1
    else missCount += 1
  }

  return {
    settledCount,
    actualRuns,
    actualBucket,
    exactCount,
    adjacentCount,
    missCount,
  }
}

/**
 * Idempotently void any remaining pending/locked predictions for an innings that has ended
 * (covers partial overs and unbowled future overs without scoring incomplete data).
 */
export function voidRemainingInningsPredictionsInTx(
  db,
  { matchId, cycleNumber = 1, inningsNumber, timestamp },
) {
  const result = db
    .prepare(
      `UPDATE predictions
       SET status = 'void',
           actual_runs = NULL,
           actual_bucket = NULL,
           points_awarded = NULL,
           settled_at = ?,
           updated_at = ?
       WHERE match_id = ? AND cycle_number = ? AND innings_number = ? AND status IN ('pending', 'locked')`,
    )
    .run(timestamp, timestamp, matchId, cycleNumber, inningsNumber)

  return { voidedCount: result.changes }
}

function assertMatchExists(db, matchId) {
  const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(matchId)
  if (!match) {
    throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
  }
}

/**
 * Retrieve the authenticated fan's predictions and match-scoped summary/streaks.
 */
export function getUserMatchPredictions(db, { userId, matchId }) {
  const readTx = db.transaction(() => {
    const match = db
      .prepare('SELECT id, current_cycle FROM matches WHERE id = ?')
      .get(matchId)
    if (!match) {
      throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
    }
    const activeCycle = match.current_cycle ?? 1
    const rows = db
      .prepare(
        `SELECT *
         FROM predictions
         WHERE user_id = ? AND match_id = ? AND cycle_number = ?
         ORDER BY innings_number ASC, over_number ASC, id ASC`,
      )
      .all(userId, matchId, activeCycle)

    return {
      matchId,
      cycleNumber: activeCycle,
      predictions: rows.map(serializePredictionRow),
      summary: summarizeUserRows(rows),
    }
  })

  return readTx.deferred()
}

function computeRankedLeaderboardInTx(db, { matchId = null }) {
  const rows = matchId
    ? db
        .prepare(
          `SELECT
             p.id,
             p.user_id,
             u.name,
             p.match_id,
             p.innings_number,
             p.over_number,
             p.status,
             p.points_awarded,
             p.settled_at
           FROM predictions p
           JOIN users u ON u.id = p.user_id
           WHERE u.role = 'fan' AND p.status = 'settled' AND p.match_id = ?
           ORDER BY p.settled_at ASC, p.match_id ASC, p.innings_number ASC, p.over_number ASC, p.id ASC`,
        )
        .all(matchId)
    : db
        .prepare(
          `SELECT
             p.id,
             p.user_id,
             u.name,
             p.match_id,
             p.innings_number,
             p.over_number,
             p.status,
             p.points_awarded,
             p.settled_at
           FROM predictions p
           JOIN users u ON u.id = p.user_id
           WHERE u.role = 'fan' AND p.status = 'settled'
           ORDER BY p.settled_at ASC, p.match_id ASC, p.innings_number ASC, p.over_number ASC, p.id ASC`,
        )
        .all()

  const byUser = new Map()
  for (const row of rows) {
    if (!byUser.has(row.user_id)) {
      byUser.set(row.user_id, { userId: row.user_id, name: row.name, rows: [] })
    }
    byUser.get(row.user_id).rows.push(row)
  }

  const entries = []
  for (const { userId, name, rows: userRows } of byUser.values()) {
    const summary = summarizeUserRows(userRows)
    entries.push({
      userId,
      name,
      totalPoints: summary.totalPoints,
      settledCount: summary.settledCount,
      exactCount: summary.exactCount,
      adjacentCount: summary.adjacentCount,
      missCount: summary.missCount,
      currentStreak: summary.currentStreak,
      bestStreak: summary.bestStreak,
    })
  }

  // Approved deterministic tie-breaking (NO settledCount ASC tie-breaker)
  entries.sort((a, b) => {
    if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints
    if (b.exactCount !== a.exactCount) return b.exactCount - a.exactCount
    if (b.bestStreak !== a.bestStreak) return b.bestStreak - a.bestStreak
    return a.userId - b.userId
  })

  return entries.map((entry, idx) => ({ rank: idx + 1, ...entry }))
}

/**
 * Public leaderboard (global or scoped to `matchId`).
 * Assigns ranks across all eligible fans before applying `limit`.
 */
export function getLeaderboard(db, { matchId = null, limit = 50 } = {}) {
  const readTx = db.transaction(() => {
    if (matchId !== null) {
      assertMatchExists(db, matchId)
    }
    const allEntries = computeRankedLeaderboardInTx(db, { matchId })
    return {
      scope: matchId ? 'match' : 'global',
      matchId,
      totalEntries: allEntries.length,
      methodology: LEADERBOARD_METHODOLOGY,
      entries: allEntries.slice(0, limit),
    }
  })

  return readTx.deferred()
}

/**
 * Authenticated fan standing (rank or null when no settled predictions exist in scope).
 */
export function getUserLeaderboardStanding(db, { userId, matchId = null }) {
  const readTx = db.transaction(() => {
    if (matchId !== null) {
      assertMatchExists(db, matchId)
    }

    const allEntries = computeRankedLeaderboardInTx(db, { matchId })
    const ranked = allEntries.find((entry) => entry.userId === userId) ?? null

    const userRows = matchId
      ? db
          .prepare(
            `SELECT *
             FROM predictions
             WHERE user_id = ? AND match_id = ?
             ORDER BY settled_at ASC, match_id ASC, innings_number ASC, over_number ASC, id ASC`,
          )
          .all(userId, matchId)
      : db
          .prepare(
            `SELECT *
             FROM predictions
             WHERE user_id = ?
             ORDER BY settled_at ASC, match_id ASC, innings_number ASC, over_number ASC, id ASC`,
          )
          .all(userId)

    const summary = summarizeUserRows(userRows)

    return {
      scope: matchId ? 'match' : 'global',
      matchId,
      rank: ranked ? ranked.rank : null,
      totalPoints: summary.totalPoints,
      settledCount: summary.settledCount,
      exactCount: summary.exactCount,
      adjacentCount: summary.adjacentCount,
      missCount: summary.missCount,
      currentStreak: summary.currentStreak,
      bestStreak: summary.bestStreak,
      pendingCount: summary.pendingCount,
      lockedCount: summary.lockedCount,
      voidCount: summary.voidCount,
    }
  })

  return readTx.deferred()
}
