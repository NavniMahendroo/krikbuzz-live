import { buildAnalyticsFromGraph } from './analyticsService.js'
import {
  lockOverPredictionsInTx,
  settleCompletedOverInTx,
  voidRemainingInningsPredictionsInTx,
} from './predictionService.js'
import {
  WICKET_KINDS,
  computeInningsScoreboard,
  computeMatchScoreboard,
  deriveInningsState,
  evaluateMatchTransition,
  isLegalExtraType,
  validateDeliveryRules,
} from './scoreboard.js'

const STATUS_ORDER_SQL = `
  CASE status
    WHEN 'live' THEN 0
    WHEN 'upcoming' THEN 1
    WHEN 'completed' THEN 2
    ELSE 3
  END,
  scheduled_at ASC
`

function createHttpError(status, error, message, details) {
  const err = new Error(message)
  err.status = status
  err.name = error
  if (details) err.details = details
  return err
}

function nowIso() {
  return new Date().toISOString()
}

function serializeMatchRow(row) {
  return {
    id: row.id,
    title: row.title,
    format: row.format,
    totalOvers: row.total_overs,
    venue: row.venue,
    scheduledAt: row.scheduled_at,
    status: row.status,
    isSimulated: row.is_simulated === 1,
    simulationLabel: row.simulation_label,
    teamA: { name: row.team_a_name, short: row.team_a_short },
    teamB: { name: row.team_b_name, short: row.team_b_short },
    toss: row.toss_winner_side
      ? { winnerSide: row.toss_winner_side, decision: row.toss_decision }
      : null,
    currentInnings: row.current_innings,
    currentCycle: row.current_cycle ?? 1,
    targetRuns: row.target_runs,
    winnerSide: row.winner_side,
    resultSummary: row.result_summary,
    lastEventSeq: row.last_event_seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function serializePlayerRow(row) {
  return {
    id: row.id,
    teamSide: row.team_side,
    name: row.name,
    role: row.role,
    battingOrder: row.batting_order,
  }
}

function serializeBallRow(row) {
  return {
    id: row.id,
    matchId: row.match_id,
    seq: row.seq,
    inningsNumber: row.innings_number,
    overNumber: row.over_number,
    ballInOver: row.ball_in_over,
    deliveryIndex: row.delivery_index,
    isLegalBall: row.is_legal_ball === 1,
    strikerId: row.striker_id,
    strikerName: row.striker_name ?? null,
    nonStrikerId: row.non_striker_id,
    nonStrikerName: row.non_striker_name ?? null,
    bowlerId: row.bowler_id,
    bowlerName: row.bowler_name ?? null,
    runsBatter: row.runs_batter,
    runsExtras: row.runs_extras,
    extraType: row.extra_type,
    totalRuns: row.runs_batter + row.runs_extras,
    isWicket: row.is_wicket === 1,
    wicketKind: row.wicket_kind,
    dismissedPlayerId: row.dismissed_player_id,
    dismissedPlayerName: row.dismissed_player_name ?? null,
    fielderName: row.fielder_name,
    commentaryText: row.commentary_text,
    createdAt: row.created_at,
  }
}

function buildDefaultCommentary({ delivery, playerById }) {
  const bowler = playerById.get(delivery.bowlerId)?.name ?? 'Bowler'
  const striker = playerById.get(delivery.strikerId)?.name ?? 'Batter'

  if (delivery.isWicket) {
    const dismissed = playerById.get(delivery.dismissedPlayerId)?.name ?? striker
    const kind = delivery.wicketKind.replace('_', ' ')
    return `${bowler} to ${striker}: WICKET! ${dismissed} is out (${kind}).`
  }
  if (delivery.extraType === 'wide') {
    return `${bowler} to ${striker}: wide ball (${delivery.runsExtras} extra${delivery.runsExtras === 1 ? '' : 's'}).`
  }
  if (delivery.extraType === 'no_ball') {
    return delivery.runsBatter > 0
      ? `${bowler} to ${striker}: NO BALL + ${delivery.runsBatter} run${delivery.runsBatter === 1 ? '' : 's'} off the bat (free hit next).`
      : `${bowler} to ${striker}: NO BALL (free hit next).`
  }
  if (delivery.extraType === 'bye') {
    return `${bowler} to ${striker}: ${delivery.runsExtras} bye${delivery.runsExtras === 1 ? '' : 's'}.`
  }
  if (delivery.extraType === 'leg_bye') {
    return `${bowler} to ${striker}: ${delivery.runsExtras} leg bye${delivery.runsExtras === 1 ? '' : 's'}.`
  }
  if (delivery.runsBatter === 0) return `${bowler} to ${striker}: dot ball.`
  if (delivery.runsBatter === 4) return `${bowler} to ${striker}: FOUR!`
  if (delivery.runsBatter === 6) return `${bowler} to ${striker}: SIX!`
  return `${bowler} to ${striker}: ${delivery.runsBatter} run${delivery.runsBatter === 1 ? '' : 's'}.`
}

/**
 * Weighted random T20 delivery generator (clearly simulated demo data).
 * Respects active free-hit state so it never generates an illegal dismissal.
 */
function generateRandomDeliverySpec({ isFreeHit, rng = Math.random }) {
  const roll = rng()

  if (roll < 0.30) return { runsBatter: 0, extraType: null, runsExtras: 0, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }
  if (roll < 0.60) return { runsBatter: 1, extraType: null, runsExtras: 0, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }
  if (roll < 0.72) return { runsBatter: 2, extraType: null, runsExtras: 0, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }
  if (roll < 0.74) return { runsBatter: 3, extraType: null, runsExtras: 0, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }
  if (roll < 0.85) return { runsBatter: 4, extraType: null, runsExtras: 0, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }
  if (roll < 0.90) return { runsBatter: 6, extraType: null, runsExtras: 0, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }
  if (roll < 0.93) return { runsBatter: 0, extraType: 'wide', runsExtras: 1, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }
  if (roll < 0.945) {
    const batOnNoBall = rng() < 0.4 ? 1 : 0
    return { runsBatter: batOnNoBall, extraType: 'no_ball', runsExtras: 1, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }
  }
  if (roll < 0.955) return { runsBatter: 0, extraType: rng() < 0.5 ? 'bye' : 'leg_bye', runsExtras: 1, isWicket: false, wicketKind: null, dismissedSide: null, fielderName: null }

  // Wicket branch (~4.5%)
  if (isFreeHit) {
    return { runsBatter: 0, extraType: null, runsExtras: 0, isWicket: true, wicketKind: 'run_out', dismissedSide: 'striker', fielderName: null }
  }
  const kindPick = Math.floor(rng() * WICKET_KINDS.length)
  const wicketKind = WICKET_KINDS[kindPick]
  return {
    runsBatter: 0,
    extraType: null,
    runsExtras: 0,
    isWicket: true,
    wicketKind,
    dismissedSide: 'striker',
    fielderName: null,
  }
}

function loadMatchGraph(db, matchId) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId)
  if (!match) return null

  const inningsRows = db
    .prepare('SELECT * FROM innings WHERE match_id = ? ORDER BY innings_number ASC')
    .all(matchId)
  const players = db
    .prepare('SELECT * FROM players WHERE match_id = ? ORDER BY team_side ASC, batting_order ASC')
    .all(matchId)
  const deliveries = db
    .prepare('SELECT * FROM deliveries WHERE match_id = ? ORDER BY seq ASC')
    .all(matchId)

  return { match, inningsRows, players, deliveries }
}

/**
 * List all matches with computed per-innings summary scoreboards.
 */
export function listMatches(db) {
  const rows = db.prepare(`SELECT * FROM matches ORDER BY ${STATUS_ORDER_SQL}`).all()
  const allInnings = db.prepare('SELECT * FROM innings ORDER BY match_id, innings_number ASC').all()
  const allPlayers = db
    .prepare('SELECT * FROM players ORDER BY match_id, team_side ASC, batting_order ASC')
    .all()
  const allDeliveries = db.prepare('SELECT * FROM deliveries ORDER BY match_id, seq ASC').all()

  const groupByMatch = (items) => {
    const map = new Map()
    for (const item of items) {
      if (!map.has(item.match_id)) map.set(item.match_id, [])
      map.get(item.match_id).push(item)
    }
    return map
  }

  const inningsByMatch = groupByMatch(allInnings)
  const playersByMatch = groupByMatch(allPlayers)
  const deliveriesByMatch = groupByMatch(allDeliveries)

  return rows.map((row) => {
    const sb = computeMatchScoreboard({
      match: row,
      inningsRows: inningsByMatch.get(row.id) ?? [],
      players: playersByMatch.get(row.id) ?? [],
      deliveries: deliveriesByMatch.get(row.id) ?? [],
    })

    return {
      ...serializeMatchRow(row),
      inningsSummary: sb.innings.map((inn) => ({
        inningsNumber: inn.inningsNumber,
        battingTeamSide: inn.battingTeamSide,
        bowlingTeamSide: inn.bowlingTeamSide,
        status: inn.status,
        runs: inn.runs,
        wickets: inn.wickets,
        legalBalls: inn.legalBalls,
        overs: inn.overs,
        runRate: inn.runRate,
        targetRuns: inn.targetRuns,
      })),
    }
  })
}

/**
 * Retrieve complete match detail including squads, innings, and full scoreboard.
 */
export function getMatchDetail(db, matchId) {
  const graph = loadMatchGraph(db, matchId)
  if (!graph) {
    throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
  }

  const scoreboard = computeMatchScoreboard(graph)
  return {
    match: serializeMatchRow(graph.match),
    players: graph.players.map(serializePlayerRow),
    scoreboard,
  }
}

/**
 * Retrieve balls with `seq > since` ordered ASC from a SINGLE SQLite WAL read snapshot.
 * Guarantees `matches.last_event_seq` and the returned delivery page reflect the exact
 * same committed state even under concurrent writes.
 *
 * Pagination rule for clients:
 * - While `hasMore === true`, continue with `?since=<nextSince>` (never `lastEventSeq`).
 * - `lastEventSeq` is the global match-wide event head (includes non-ball events).
 */
export function getBallsSince(
  db,
  matchId,
  { since = 0, limit = 10000, currentCycleOnly = false } = {},
) {
  const readSnapshot = db.transaction(() => {
    const matchRow = db
      .prepare('SELECT id, last_event_seq, current_cycle FROM matches WHERE id = ?')
      .get(matchId)
    if (!matchRow) {
      throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
    }

    const activeCycle = matchRow.current_cycle ?? 1
    // Read from append-only `match_events` so looping `demo` match history is preserved forever.
    const rows = db
      .prepare(
        `SELECT seq, payload_json, created_at
         FROM match_events
         WHERE match_id = ? AND event_type = 'ball' AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(matchId, since)

    const matchedBalls = []
    let hasMore = false
    for (const row of rows) {
      let payload
      try {
        payload = JSON.parse(row.payload_json)
      } catch {
        continue
      }
      const delivery = payload?.delivery
      if (!delivery) continue
      const deliveryCycle = delivery.cycleNumber ?? 1
      if (currentCycleOnly && deliveryCycle !== activeCycle) continue
      if (matchedBalls.length >= limit) {
        hasMore = true
        break
      }
      matchedBalls.push({
        ...delivery,
        seq: row.seq,
        cycleNumber: deliveryCycle,
      })
    }

    const nextSince =
      matchedBalls.length > 0 ? matchedBalls[matchedBalls.length - 1].seq : since

    return {
      matchId: matchRow.id,
      since,
      nextSince,
      lastEventSeq: matchRow.last_event_seq,
      currentCycle: activeCycle,
      hasMore,
      balls: matchedBalls,
    }
  })

  return readSnapshot.deferred()
}

/**
 * Pure in-transaction match start helper.
 * Does NOT emit live events; returns `pendingEvents` for caller to emit post-commit (or discard when seeding).
 */
export function startMatchInTx(db, matchId, input = {}) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId)
  if (!match) {
    throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
  }
  if (match.status === 'live') {
    throw createHttpError(409, 'Conflict', 'Match is already live.')
  }
  if (match.status === 'completed') {
    throw createHttpError(409, 'Conflict', 'Cannot start a completed match.')
  }

  const tossWinnerSide = input.tossWinnerSide ?? match.toss_winner_side ?? 'A'
  const tossDecision = input.tossDecision ?? match.toss_decision ?? 'bat'
  const firstBattingSide =
    tossDecision === 'bat' ? tossWinnerSide : tossWinnerSide === 'A' ? 'B' : 'A'
  const firstBowlingSide = firstBattingSide === 'A' ? 'B' : 'A'

  const timestamp = nowIso()
  const nextSeq = match.last_event_seq + 1

  db.prepare(
    `UPDATE matches
     SET status = 'live',
         toss_winner_side = ?,
         toss_decision = ?,
         current_innings = 1,
         last_event_seq = ?,
         updated_at = ?
     WHERE id = ?`,
  ).run(tossWinnerSide, tossDecision, nextSeq, timestamp, matchId)

  db.prepare(
    `UPDATE innings
     SET batting_team_side = ?, bowling_team_side = ?, status = 'in_progress', started_at = ?
     WHERE match_id = ? AND innings_number = 1`,
  ).run(firstBattingSide, firstBowlingSide, timestamp, matchId)

  db.prepare(
    `UPDATE innings
     SET batting_team_side = ?, bowling_team_side = ?, status = 'pending', started_at = NULL, ended_at = NULL, target_runs = NULL
     WHERE match_id = ? AND innings_number = 2`,
  ).run(firstBowlingSide, firstBattingSide, matchId)

  const eventPayload = {
    matchId,
    status: 'live',
    toss: { winnerSide: tossWinnerSide, decision: tossDecision },
    firstBattingSide,
    firstBowlingSide,
  }

  db.prepare(
    `INSERT INTO match_events (match_id, seq, event_type, payload_json, created_at)
     VALUES (?, ?, 'match_started', ?, ?)`,
  ).run(matchId, nextSeq, JSON.stringify(eventPayload), timestamp)

  const event = {
    matchId,
    seq: nextSeq,
    eventType: 'match_started',
    payload: eventPayload,
    createdAt: timestamp,
  }

  const graph = loadMatchGraph(db, matchId)
  const scoreboard = computeMatchScoreboard(graph)

  return {
    match: serializeMatchRow(graph.match),
    scoreboard,
    event,
    pendingEvents: [event],
  }
}

/**
 * Pure in-transaction delivery recording helper.
 * Atomically validates state/players/rules, increments `matches.last_event_seq`,
 * inserts the delivery and match_events rows (including transition events),
 * and returns `pendingEvents` for post-commit emission.
 *
 * NOTE: Non-idempotent in Milestone 3 (clients must not auto-retry ambiguous /simulate requests).
 */
export function recordDeliveryInTx(db, matchId, input = {}, options = {}) {
  const graph = loadMatchGraph(db, matchId)
  if (!graph) {
    throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
  }
  const { match, inningsRows, players } = graph

  if (match.status === 'upcoming') {
    throw createHttpError(
      409,
      'Conflict',
      'Match has not started yet. Start the match before simulating deliveries.',
    )
  }
  if (match.status === 'completed') {
    throw createHttpError(409, 'Conflict', 'Cannot simulate deliveries for a completed match.')
  }

  const activeInnings = inningsRows.find(
    (inn) => inn.innings_number === match.current_innings && inn.status === 'in_progress',
  )
  if (!activeInnings) {
    throw createHttpError(409, 'Conflict', 'No active in-progress innings found for this match.')
  }

  const playerById = new Map(players.map((p) => [p.id, p]))
  const battingPlayers = players.filter((p) => p.team_side === activeInnings.batting_team_side)
  const bowlingPlayers = players.filter((p) => p.team_side === activeInnings.bowling_team_side)
  const activeDeliveries = graph.deliveries.filter(
    (d) => d.innings_number === activeInnings.innings_number,
  )

  const state = deriveInningsState({
    deliveries: activeDeliveries,
    battingPlayers,
    bowlingPlayers,
    totalOvers: match.total_overs,
  })

  // Validate optional explicit player overrides against match & team ownership
  const strikerId = input.strikerId ?? state.strikerId
  const nonStrikerId = input.nonStrikerId ?? state.nonStrikerId
  let bowlerId = input.bowlerId ?? state.bowlerId

  const strikerPlayer = playerById.get(strikerId)
  const nonStrikerPlayer = playerById.get(nonStrikerId)
  if (!strikerPlayer || strikerPlayer.team_side !== activeInnings.batting_team_side) {
    throw createHttpError(400, 'Validation Error', 'strikerId must belong to the batting team of this match.')
  }
  if (!nonStrikerPlayer || nonStrikerPlayer.team_side !== activeInnings.batting_team_side) {
    throw createHttpError(400, 'Validation Error', 'nonStrikerId must belong to the batting team of this match.')
  }
  if (strikerId === nonStrikerId) {
    throw createHttpError(400, 'Validation Error', 'strikerId and nonStrikerId must be different players.')
  }
  if (state.dismissedIds.has(strikerId) || state.dismissedIds.has(nonStrikerId)) {
    throw createHttpError(400, 'Validation Error', 'Dismissed batters cannot return to the crease.')
  }

  // Bowler validation & eligibility
  if (input.bowlerId !== undefined && input.bowlerId !== null) {
    const requestedBowler = playerById.get(input.bowlerId)
    if (!requestedBowler || requestedBowler.team_side !== activeInnings.bowling_team_side) {
      throw createHttpError(400, 'Validation Error', 'bowlerId must belong to the bowling team of this match.')
    }
    if (state.isMidOver && input.bowlerId !== state.bowlerId) {
      throw createHttpError(400, 'Validation Error', 'Cannot change bowler mid-over.')
    }
    if (!state.isMidOver) {
      if (input.bowlerId === state.previousOverBowlerId) {
        throw createHttpError(400, 'Validation Error', 'Bowler cannot bowl consecutive overs.')
      }
      const completedOvers = state.bowlerCompletedOvers.get(input.bowlerId) ?? 0
      if (completedOvers >= state.maxOversPerBowler) {
        throw createHttpError(
          400,
          'Validation Error',
          `Bowler has reached the ${state.maxOversPerBowler}-over maximum.`,
        )
      }
    }
    bowlerId = input.bowlerId
  } else if (!state.isMidOver && (state.noEligibleBowler || bowlerId === null)) {
    throw createHttpError(
      409,
      'Conflict',
      'No eligible bowler is available for the next over under previous-over and 4-over maximum rules.',
    )
  }

  // Resolve manual vs weighted random delivery specification
  const hasManualOutcomeField =
    input.runsBatter !== undefined ||
    input.extraType !== undefined ||
    input.runsExtras !== undefined ||
    input.isWicket !== undefined ||
    input.wicketKind !== undefined ||
    input.dismissedSide !== undefined ||
    input.fielderName !== undefined

  if (input.mode === 'random' && hasManualOutcomeField) {
    throw createHttpError(
      400,
      'Validation Error',
      "Manual delivery outcome fields cannot be combined with mode 'random'.",
    )
  }

  const mode = input.mode ?? (hasManualOutcomeField ? 'manual' : 'random')
  const rawSpec =
    mode === 'random'
      ? generateRandomDeliverySpec({ isFreeHit: state.isFreeHit, rng: options.rng })
      : {
          runsBatter: input.runsBatter ?? 0,
          extraType: input.extraType ?? null,
          runsExtras: input.runsExtras ?? 0,
          isWicket: Boolean(input.isWicket),
          wicketKind: input.wicketKind ?? null,
          dismissedSide: input.dismissedSide ?? null,
          fielderName: input.fielderName ?? null,
        }

  const ruleErrors = validateDeliveryRules({
    extraType: rawSpec.extraType,
    runsBatter: rawSpec.runsBatter,
    runsExtras: rawSpec.runsExtras,
    isWicket: rawSpec.isWicket,
    wicketKind: rawSpec.wicketKind,
    isFreeHit: state.isFreeHit,
    dismissedSide: rawSpec.dismissedSide,
    fielderName: rawSpec.fielderName,
  })
  if (ruleErrors.length > 0) {
    throw createHttpError(400, 'Validation Error', ruleErrors[0].message, ruleErrors)
  }

  const dismissedPlayerId = rawSpec.isWicket
    ? rawSpec.dismissedSide === 'non_striker'
      ? nonStrikerId
      : strikerId
    : null

  const isLegalBall = isLegalExtraType(rawSpec.extraType) ? 1 : 0
  const ballInOver = isLegalBall === 1 ? state.legalBallsInCurrentOver + 1 : 0
  const overNumber = state.nextOverNumber
  const deliveryIndex = state.nextDeliveryIndex

  const timestamp = nowIso()
  let latestSeq = match.last_event_seq + 1
  const ballSeq = latestSeq

  const commentaryText =
    typeof input.commentaryText === 'string' && input.commentaryText.trim().length > 0
      ? input.commentaryText.trim()
      : buildDefaultCommentary({
          delivery: { ...rawSpec, strikerId, bowlerId, dismissedPlayerId },
          playerById,
        })

  const insertResult = db
    .prepare(
      `INSERT INTO deliveries (
         match_id, innings_number, seq, over_number, ball_in_over, delivery_index,
         is_legal_ball, striker_id, non_striker_id, bowler_id,
         runs_batter, runs_extras, extra_type,
         is_wicket, wicket_kind, dismissed_player_id, fielder_name,
         commentary_text, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      matchId,
      activeInnings.innings_number,
      ballSeq,
      overNumber,
      ballInOver,
      deliveryIndex,
      isLegalBall,
      strikerId,
      nonStrikerId,
      bowlerId,
      rawSpec.runsBatter,
      rawSpec.runsExtras,
      rawSpec.extraType,
      rawSpec.isWicket ? 1 : 0,
      rawSpec.wicketKind,
      dismissedPlayerId,
      rawSpec.fielderName,
      commentaryText,
      timestamp,
    )

  const insertedBallRow = db
    .prepare(
      `SELECT
         d.*,
         ps.name AS striker_name,
         pn.name AS non_striker_name,
         pb.name AS bowler_name,
         pd.name AS dismissed_player_name
       FROM deliveries d
       LEFT JOIN players ps ON ps.id = d.striker_id
       LEFT JOIN players pn ON pn.id = d.non_striker_id
       LEFT JOIN players pb ON pb.id = d.bowler_id
       LEFT JOIN players pd ON pd.id = d.dismissed_player_id
       WHERE d.id = ?`,
    )
    .get(Number(insertResult.lastInsertRowid))

  const serializedBall = serializeBallRow(insertedBallRow)

  // Optional hook for tests to simulate failure mid-transaction and assert rollback safety
  if (typeof options.beforeCommitHook === 'function') {
    options.beforeCommitHook({ matchId, ballSeq })
  }

  // Recompute active innings scoreboard from persisted deliveries inside the transaction
  const updatedActiveDeliveries = db
    .prepare('SELECT * FROM deliveries WHERE match_id = ? AND innings_number = ? ORDER BY seq ASC')
    .all(matchId, activeInnings.innings_number)

  const activeScoreboardBeforeTransition = computeInningsScoreboard({
    innings: activeInnings,
    deliveries: updatedActiveDeliveries,
    players,
    totalOvers: match.total_overs,
    targetRuns: match.target_runs,
  })

  const currentCycle = match.current_cycle ?? 1
  const serializedBallWithCycle = {
    ...serializedBall,
    cycleNumber: currentCycle,
  }

  const ballEventPayload = {
    matchId,
    delivery: serializedBallWithCycle,
    inningsSummary: {
      inningsNumber: activeScoreboardBeforeTransition.inningsNumber,
      runs: activeScoreboardBeforeTransition.runs,
      wickets: activeScoreboardBeforeTransition.wickets,
      legalBalls: activeScoreboardBeforeTransition.legalBalls,
      overs: activeScoreboardBeforeTransition.overs,
      runRate: activeScoreboardBeforeTransition.runRate,
      isFreeHit: activeScoreboardBeforeTransition.isFreeHit,
    },
  }

  db.prepare(
    `INSERT INTO match_events (match_id, seq, event_type, payload_json, created_at)
     VALUES (?, ?, 'ball', ?, ?)`,
  ).run(matchId, ballSeq, JSON.stringify(ballEventPayload), timestamp)

  const pendingEvents = [
    {
      matchId,
      seq: ballSeq,
      eventType: 'ball',
      payload: ballEventPayload,
      createdAt: timestamp,
    },
  ]

  const insertMatchEvent = db.prepare(
    `INSERT INTO match_events (match_id, seq, event_type, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )

  const appendEvent = (eventType, payload) => {
    latestSeq += 1
    insertMatchEvent.run(matchId, latestSeq, eventType, JSON.stringify(payload), timestamp)
    pendingEvents.push({
      matchId,
      seq: latestSeq,
      eventType,
      payload,
      createdAt: timestamp,
    })
  }

  // Lock pending predictions on the first delivery of an over (including illegal deliveries)
  if (deliveryIndex === 1) {
    const { lockedCount } = lockOverPredictionsInTx(db, {
      matchId,
      cycleNumber: currentCycle,
      inningsNumber: activeInnings.innings_number,
      overNumber,
      timestamp,
    })
    if (lockedCount > 0) {
      appendEvent('predictions_locked', {
        matchId,
        inningsNumber: activeInnings.innings_number,
        overNumber,
        lockedCount,
      })
    }
  }

  // Settle completed (6 legal ball) overs BEFORE evaluating innings/match transition
  const overStats = db
    .prepare(
      `SELECT
         COALESCE(SUM(is_legal_ball), 0) AS legal_balls,
         COALESCE(SUM(runs_batter + runs_extras), 0) AS actual_runs
       FROM deliveries
       WHERE match_id = ? AND innings_number = ? AND over_number = ?`,
    )
    .get(matchId, activeInnings.innings_number, overNumber)

  if (overStats.legal_balls === 6) {
    const settled = settleCompletedOverInTx(db, {
      matchId,
      cycleNumber: currentCycle,
      inningsNumber: activeInnings.innings_number,
      overNumber,
      actualRuns: overStats.actual_runs,
      timestamp,
    })
    if (settled.settledCount > 0) {
      appendEvent('over_settled', {
        matchId,
        inningsNumber: activeInnings.innings_number,
        overNumber,
        actualRuns: settled.actualRuns,
        actualBucket: settled.actualBucket,
        settledCount: settled.settledCount,
        exactCount: settled.exactCount,
        adjacentCount: settled.adjacentCount,
        missCount: settled.missCount,
        leaderboardChanged: true,
      })
    }
  }

  // Evaluate innings / match completion transitions
  const transition = evaluateMatchTransition({
    match,
    inningsScoreboard: activeScoreboardBeforeTransition,
    teamNamesBySide: { A: match.team_a_short, B: match.team_b_short },
  })

  if (transition?.type === 'innings_change') {
    db.prepare(
      `UPDATE innings SET status = 'completed', ended_at = ?
       WHERE match_id = ? AND innings_number = 1`,
    ).run(timestamp, matchId)
    db.prepare(
      `UPDATE innings SET status = 'in_progress', target_runs = ?, started_at = ?
       WHERE match_id = ? AND innings_number = 2`,
    ).run(transition.targetRuns, timestamp, matchId)
    db.prepare(
      `UPDATE matches SET current_innings = 2, target_runs = ? WHERE id = ?`,
    ).run(transition.targetRuns, matchId)

    appendEvent('innings_change', {
      matchId,
      completedInnings: 1,
      nextInnings: 2,
      targetRuns: transition.targetRuns,
    })

    const { voidedCount } = voidRemainingInningsPredictionsInTx(db, {
      matchId,
      cycleNumber: currentCycle,
      inningsNumber: 1,
      timestamp,
    })
    if (voidedCount > 0) {
      appendEvent('predictions_voided', {
        matchId,
        inningsNumber: 1,
        voidedCount,
      })
    }
  } else if (transition?.type === 'match_completed') {
    db.prepare(
      `UPDATE innings SET status = 'completed', ended_at = ?
       WHERE match_id = ? AND innings_number = 2`,
    ).run(timestamp, matchId)
    db.prepare(
      `UPDATE matches
       SET status = 'completed', winner_side = ?, result_summary = ?
       WHERE id = ?`,
    ).run(transition.winnerSide, transition.resultSummary, matchId)

    appendEvent('match_completed', {
      matchId,
      winnerSide: transition.winnerSide,
      resultSummary: transition.resultSummary,
      targetRuns: match.target_runs,
    })

    const { voidedCount } = voidRemainingInningsPredictionsInTx(db, {
      matchId,
      cycleNumber: currentCycle,
      inningsNumber: 2,
      timestamp,
    })
    if (voidedCount > 0) {
      appendEvent('predictions_voided', {
        matchId,
        inningsNumber: 2,
        voidedCount,
      })
    }
  }

  db.prepare(
    `UPDATE matches SET last_event_seq = ?, updated_at = ? WHERE id = ?`,
  ).run(latestSeq, timestamp, matchId)

  const finalGraph = loadMatchGraph(db, matchId)
  const finalScoreboard = computeMatchScoreboard(finalGraph)

  return {
    match: serializeMatchRow(finalGraph.match),
    delivery: serializedBall,
    scoreboard: finalScoreboard,
    events: pendingEvents,
    pendingEvents,
    analyticsGraph: finalGraph,
  }
}

/**
 * Start an upcoming match atomically and emit `match_started` strictly after commit.
 */
export function startMatch(db, matchId, input = {}, { matchEventBus } = {}) {
  const tx = db.transaction(() => startMatchInTx(db, matchId, input))
  const result = tx.immediate()
  if (matchEventBus) {
    matchEventBus.emitBatch(result.pendingEvents)
  }
  return {
    match: result.match,
    scoreboard: result.scoreboard,
    event: result.event,
  }
}

/**
 * Record one delivery atomically and emit committed events strictly after commit.
 * NOTE: Non-idempotent in Milestone 3 (clients must not auto-retry ambiguous /simulate requests).
 */
export function recordDelivery(db, matchId, input = {}, { matchEventBus, rng, beforeCommitHook } = {}) {
  const tx = db.transaction(() => recordDeliveryInTx(db, matchId, input, { rng, beforeCommitHook }))
  const result = tx.immediate()
  if (matchEventBus) {
    matchEventBus.emitBatch(result.pendingEvents)

    // Analytics runs strictly post-commit and isolated so failures never break committed deliveries.
    if (typeof matchEventBus.emitAnalyticsEvent === 'function') {
      try {
        const analytics = buildAnalyticsFromGraph({
          match: result.analyticsGraph.match,
          inningsRows: result.analyticsGraph.inningsRows,
          players: result.analyticsGraph.players,
          deliveries: result.analyticsGraph.deliveries,
          scoreboard: result.scoreboard,
        })
        const points = analytics.momentum.points
        matchEventBus.emitAnalyticsEvent({
          type: 'analytics',
          matchId: analytics.matchId,
          lastEventSeq: analytics.lastEventSeq,
          winProbability: analytics.winProbability,
          latestMomentumPoint: points.length > 0 ? points[points.length - 1] : null,
        })
      } catch (err) {
        console.error(
          JSON.stringify({
            event: 'analytics_broadcast_error',
            matchId,
            lastEventSeq: result.match?.lastEventSeq ?? null,
            message: err instanceof Error ? err.message : String(err),
          }),
        )
      }
    }
  }
  return {
    match: result.match,
    delivery: result.delivery,
    scoreboard: result.scoreboard,
    events: result.events,
  }
}

/**
 * Restart a completed simulated demo match for a fresh looping cycle while preserving
 * ALL historical `match_events` rows and strictly monotonic `matches.last_event_seq`.
 *
 * Schema note: `deliveries` has UNIQUE(match_id, innings_number, over_number, delivery_index),
 * so the completed cycle's delivery rows for `demo` are cleared inside the transaction
 * (cascading only that cycle's `ai_commentary`). `match_events` is never deleted, and
 * settled `predictions` remain preserved for leaderboard continuity.
 */
export function restartDemoMatchCycle(
  db,
  matchId,
  { tossWinnerSide = 'A', tossDecision = 'bat', matchEventBus } = {},
) {
  const tx = db.transaction(() => {
    const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId)
    if (!match) {
      throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
    }
    if (match.is_simulated !== 1) {
      throw createHttpError(409, 'Conflict', 'Only simulated demo matches can be restarted.')
    }

    const timestamp = nowIso()
    const endingCycle = match.current_cycle ?? 1
    const nextCycle = endingCycle + 1
    voidRemainingInningsPredictionsInTx(db, {
      matchId,
      cycleNumber: endingCycle,
      inningsNumber: 1,
      timestamp,
    })
    voidRemainingInningsPredictionsInTx(db, {
      matchId,
      cycleNumber: endingCycle,
      inningsNumber: 2,
      timestamp,
    })

    // Clear previous cycle deliveries only (match_events history stays intact & monotonic)
    db.prepare('DELETE FROM deliveries WHERE match_id = ?').run(matchId)

    const firstBattingSide =
      tossDecision === 'bat' ? tossWinnerSide : tossWinnerSide === 'A' ? 'B' : 'A'
    const firstBowlingSide = firstBattingSide === 'A' ? 'B' : 'A'
    const nextSeq = match.last_event_seq + 1

    db.prepare(
      `UPDATE matches
       SET status = 'live',
           toss_winner_side = ?,
           toss_decision = ?,
           current_innings = 1,
           current_cycle = ?,
           target_runs = NULL,
           winner_side = NULL,
           result_summary = NULL,
           last_event_seq = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(tossWinnerSide, tossDecision, nextCycle, nextSeq, timestamp, matchId)

    db.prepare(
      `UPDATE innings
       SET batting_team_side = ?, bowling_team_side = ?, status = 'in_progress',
           started_at = ?, ended_at = NULL, target_runs = NULL
       WHERE match_id = ? AND innings_number = 1`,
    ).run(firstBattingSide, firstBowlingSide, timestamp, matchId)

    db.prepare(
      `UPDATE innings
       SET batting_team_side = ?, bowling_team_side = ?, status = 'pending',
           started_at = NULL, ended_at = NULL, target_runs = NULL
       WHERE match_id = ? AND innings_number = 2`,
    ).run(firstBowlingSide, firstBattingSide, matchId)

    const eventPayload = {
      matchId,
      status: 'live',
      restarted: true,
      cycleNumber: nextCycle,
      toss: { winnerSide: tossWinnerSide, decision: tossDecision },
      firstBattingSide,
      firstBowlingSide,
    }

    db.prepare(
      `INSERT INTO match_events (match_id, seq, event_type, payload_json, created_at)
       VALUES (?, ?, 'match_started', ?, ?)`,
    ).run(matchId, nextSeq, JSON.stringify(eventPayload), timestamp)

    const event = {
      matchId,
      seq: nextSeq,
      eventType: 'match_started',
      payload: eventPayload,
      createdAt: timestamp,
    }

    const graph = loadMatchGraph(db, matchId)
    const scoreboard = computeMatchScoreboard(graph)

    return {
      match: serializeMatchRow(graph.match),
      scoreboard,
      event,
      pendingEvents: [event],
    }
  })

  const result = tx.immediate()
  if (matchEventBus) {
    matchEventBus.emitBatch(result.pendingEvents)
  }
  return {
    match: result.match,
    scoreboard: result.scoreboard,
    event: result.event,
  }
}
