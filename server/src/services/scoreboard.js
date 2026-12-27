/**
 * Pure deterministic T20 cricket scoreboard and state-derivation engine.
 *
 * Schema-aligned constraints (single nullable `extra_type` column on `deliveries`):
 * - Normal (`null`): `isLegalBall = 1`, `runsBatter` 0..6, `runsExtras = 0`.
 * - `'wide'`:        `isLegalBall = 0`, `runsBatter = 0`, `runsExtras` 1..5.
 * - `'no_ball'`:     `isLegalBall = 0`, `runsBatter` 0..6, `runsExtras = 1` strictly.
 * - `'bye'`:         `isLegalBall = 1`, `runsBatter = 0`, `runsExtras` 1..4.
 * - `'leg_bye'`:     `isLegalBall = 1`, `runsBatter = 0`, `runsExtras` 1..4.
 * Combined `no_ball` + `bye`/`leg_bye` is intentionally rejected so bowler runs are never misattributed.
 */

export const EXTRA_TYPES = Object.freeze(['wide', 'no_ball', 'bye', 'leg_bye'])
export const WICKET_KINDS = Object.freeze([
  'bowled',
  'caught',
  'lbw',
  'run_out',
  'stumped',
  'hit_wicket',
])
export const BOWLING_PRIORITY_ROLES = Object.freeze(['bowler', 'all_rounder'])
export const WIDE_ALLOWED_WICKETS = Object.freeze(['stumped', 'run_out', 'hit_wicket'])

export function round2(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

export function formatOvers(legalBalls) {
  const completed = Math.floor(legalBalls / 6)
  const remainder = legalBalls % 6
  return `${completed}.${remainder}`
}

export function computeMaxOversPerBowler(totalOvers) {
  return Math.ceil(totalOvers / 5)
}

export function isLegalExtraType(extraType) {
  return extraType === null || extraType === 'bye' || extraType === 'leg_bye'
}

/**
 * Physical runs completed between the wickets (excludes penalty extra 1 on wide/no-ball).
 * Used strictly for strike-rotation parity — never use total team runs!
 */
export function getCompletedRuns({ extraType = null, runsBatter = 0, runsExtras = 0 }) {
  if (extraType === 'wide') return runsExtras - 1
  if (extraType === 'no_ball') return runsBatter
  if (extraType === 'bye' || extraType === 'leg_bye') return runsExtras
  return runsBatter
}

/**
 * Runs conceded by the bowler. Byes and leg-byes are NOT charged to the bowler.
 */
export function getBowlerRunsConceded({ extraType = null, runsBatter = 0, runsExtras = 0 }) {
  if (extraType === 'bye' || extraType === 'leg_bye') return 0
  if (extraType === 'wide') return runsExtras
  if (extraType === 'no_ball') return runsBatter + runsExtras
  return runsBatter
}

/**
 * Whether a delivery counts toward the striker's balls faced.
 * Wides do not count; normal balls, byes, leg-byes, and no-balls (Law 21) do count.
 */
export function countsAsBallFaced(extraType) {
  return extraType !== 'wide'
}

/**
 * Validate cross-field delivery legality under our schema and cricket rules.
 * Returns an array of `{ field, message }` error objects (empty when valid).
 */
export function validateDeliveryRules({
  extraType = null,
  runsBatter = 0,
  runsExtras = 0,
  isWicket = false,
  wicketKind = null,
  isFreeHit = false,
  dismissedSide = null,
  fielderName = null,
}) {
  const errors = []

  if (extraType !== null && !EXTRA_TYPES.includes(extraType)) {
    errors.push({ field: 'extraType', message: `Unsupported extra type: ${extraType}.` })
    return errors
  }

  if (extraType === null) {
    if (runsExtras !== 0) {
      errors.push({ field: 'runsExtras', message: 'Normal deliveries must have runsExtras = 0.' })
    }
    if (!Number.isInteger(runsBatter) || runsBatter < 0 || runsBatter > 6) {
      errors.push({ field: 'runsBatter', message: 'runsBatter must be an integer between 0 and 6.' })
    }
  } else if (extraType === 'wide') {
    if (runsBatter !== 0) {
      errors.push({ field: 'runsBatter', message: 'Wide deliveries must have runsBatter = 0.' })
    }
    if (!Number.isInteger(runsExtras) || runsExtras < 1 || runsExtras > 5) {
      errors.push({ field: 'runsExtras', message: 'Wide deliveries must have runsExtras between 1 and 5.' })
    }
  } else if (extraType === 'no_ball') {
    if (runsExtras !== 1) {
      errors.push({
        field: 'runsExtras',
        message:
          'No-ball deliveries must have runsExtras = 1 strictly (combined no-ball with byes/leg-byes is not supported).',
      })
    }
    if (!Number.isInteger(runsBatter) || runsBatter < 0 || runsBatter > 6) {
      errors.push({ field: 'runsBatter', message: 'runsBatter must be an integer between 0 and 6.' })
    }
  } else if (extraType === 'bye' || extraType === 'leg_bye') {
    if (runsBatter !== 0) {
      errors.push({ field: 'runsBatter', message: `${extraType} deliveries must have runsBatter = 0.` })
    }
    if (!Number.isInteger(runsExtras) || runsExtras < 1 || runsExtras > 4) {
      errors.push({ field: 'runsExtras', message: `${extraType} deliveries must have runsExtras between 1 and 4.` })
    }
  }

  if (!isWicket) {
    if (wicketKind !== null) {
      errors.push({ field: 'wicketKind', message: 'wicketKind must be null when isWicket is false.' })
    }
    if (dismissedSide !== null) {
      errors.push({ field: 'dismissedSide', message: 'dismissedSide must be null when isWicket is false.' })
    }
    if (fielderName !== null && fielderName !== undefined && fielderName !== '') {
      errors.push({ field: 'fielderName', message: 'fielderName must be null or omitted when isWicket is false.' })
    }
    return errors
  }

  if (!wicketKind || !WICKET_KINDS.includes(wicketKind)) {
    errors.push({
      field: 'wicketKind',
      message: `wicketKind must be one of: ${WICKET_KINDS.join(', ')}.`,
    })
    return errors
  }

  if (dismissedSide !== null && dismissedSide !== 'striker' && dismissedSide !== 'non_striker') {
    errors.push({ field: 'dismissedSide', message: "dismissedSide must be 'striker' or 'non_striker'." })
  }

  if (wicketKind !== 'run_out' && dismissedSide === 'non_striker') {
    errors.push({
      field: 'dismissedSide',
      message: `Only run_out can dismiss the non-striker (got ${wicketKind}).`,
    })
  }

  if (isFreeHit && wicketKind !== 'run_out') {
    errors.push({
      field: 'wicketKind',
      message: `Free hit is active: only run_out is allowed (got ${wicketKind}).`,
    })
  }

  if (extraType === 'wide' && !WIDE_ALLOWED_WICKETS.includes(wicketKind)) {
    errors.push({
      field: 'wicketKind',
      message: `Dismissal '${wicketKind}' is not valid on a wide (allowed: ${WIDE_ALLOWED_WICKETS.join(', ')}).`,
    })
  } else if (
    (extraType === 'no_ball' || extraType === 'bye' || extraType === 'leg_bye') &&
    wicketKind !== 'run_out'
  ) {
    errors.push({
      field: 'wicketKind',
      message: `Only run_out is valid on a ${extraType} (got ${wicketKind}).`,
    })
  }

  return errors
}

/**
 * Deterministic bowler selection respecting:
 * - Same match & bowling team (caller filters `bowlingPlayers`)
 * - Previous-over exclusion (no consecutive overs)
 * - Format maximum overs per bowler (4 for T20)
 * - Role priority (`bowler`/`all_rounder`, fallback to `batter`/`wicketkeeper`)
 * - Ordering: fewest completed overs ASC, then `batting_order` DESC
 */
export function selectNextBowler({
  bowlingPlayers,
  bowlerCompletedOvers,
  previousOverBowlerId = null,
  maxOversPerBowler = 4,
}) {
  const isEligible = (player) => {
    if (player.id === previousOverBowlerId) return false
    const completed = bowlerCompletedOvers.get(player.id) ?? 0
    return completed < maxOversPerBowler
  }

  const sortEligible = (a, b) => {
    const oversDiff = (bowlerCompletedOvers.get(a.id) ?? 0) - (bowlerCompletedOvers.get(b.id) ?? 0)
    if (oversDiff !== 0) return oversDiff
    return b.batting_order - a.batting_order
  }

  const primaryPool = bowlingPlayers
    .filter((p) => BOWLING_PRIORITY_ROLES.includes(p.role) && isEligible(p))
    .sort(sortEligible)
  if (primaryPool.length > 0) return primaryPool[0]

  const fallbackPool = bowlingPlayers
    .filter((p) => !BOWLING_PRIORITY_ROLES.includes(p.role) && isEligible(p))
    .sort(sortEligible)
  return fallbackPool.length > 0 ? fallbackPool[0] : null
}

function formatDismissalText(d, playerById) {
  const bowlerName = d.bowler_id ? playerById.get(d.bowler_id)?.name ?? 'Bowler' : 'Bowler'
  const fielder = d.fielder_name?.trim() || null
  switch (d.wicket_kind) {
    case 'bowled':
      return `b ${bowlerName}`
    case 'caught':
      return fielder ? `c ${fielder} b ${bowlerName}` : `c & b ${bowlerName}`
    case 'lbw':
      return `lbw b ${bowlerName}`
    case 'stumped':
      return fielder ? `st ${fielder} b ${bowlerName}` : `st b ${bowlerName}`
    case 'hit_wicket':
      return `hit wkt b ${bowlerName}`
    case 'run_out':
      return fielder ? `run out (${fielder})` : 'run out'
    default:
      return d.wicket_kind || 'out'
  }
}

function pickNextUnusedBatter(battingPlayers, usedIds) {
  return battingPlayers.find((p) => !usedIds.has(p.id)) ?? null
}

function sortPlayersByOrder(players) {
  return [...players].sort((a, b) => a.batting_order - b.batting_order)
}

/**
 * Derive current live batting/bowling/over/free-hit state strictly by replaying
 * persisted deliveries in chronological `seq ASC` order.
 */
export function deriveInningsState({
  deliveries,
  battingPlayers,
  bowlingPlayers,
  totalOvers = 20,
}) {
  const orderedBatters = sortPlayersByOrder(battingPlayers)
  const orderedBowlers = sortPlayersByOrder(bowlingPlayers)
  const maxOversPerBowler = computeMaxOversPerBowler(totalOvers)

  const orderedDeliveries = [...deliveries].sort((a, b) => a.seq - b.seq)

  const dismissedIds = new Set()
  const usedBatterIds = new Set()
  const bowlerLegalBalls = new Map()
  const bowlerCompletedOvers = new Map()

  let totalRuns = 0
  let wickets = 0
  let legalBalls = 0
  let isFreeHit = false

  let strikerId = orderedBatters[0]?.id ?? null
  let nonStrikerId = orderedBatters[1]?.id ?? null
  if (strikerId !== null) usedBatterIds.add(strikerId)
  if (nonStrikerId !== null) usedBatterIds.add(nonStrikerId)

  let currentOverNumber = 1
  let deliveryIndexInOver = 0
  let legalBallsInOver = 0
  let currentOverBowlerId = null
  let previousOverBowlerId = null

  for (const d of orderedDeliveries) {
    // Sync crease if a delivery explicitly overrode pre-delivery players
    if (d.striker_id !== null) {
      strikerId = d.striker_id
      usedBatterIds.add(d.striker_id)
    }
    if (d.non_striker_id !== null) {
      nonStrikerId = d.non_striker_id
      usedBatterIds.add(d.non_striker_id)
    }
    if (d.bowler_id !== null) {
      currentOverBowlerId = d.bowler_id
    }

    totalRuns += d.runs_batter + d.runs_extras
    deliveryIndexInOver = d.delivery_index
    currentOverNumber = d.over_number

    const isLegal = d.is_legal_ball === 1
    if (isLegal) {
      legalBalls += 1
      legalBallsInOver += 1
      if (d.bowler_id !== null) {
        const nextLegal = (bowlerLegalBalls.get(d.bowler_id) ?? 0) + 1
        bowlerLegalBalls.set(d.bowler_id, nextLegal)
        bowlerCompletedOvers.set(d.bowler_id, Math.floor(nextLegal / 6))
      }
    }

    // Free-hit state machine:
    // no_ball -> true; wide (illegal & not no_ball) -> unchanged; legal -> false
    if (d.extra_type === 'no_ball') {
      isFreeHit = true
    } else if (!isLegal) {
      // wide keeps current isFreeHit unchanged
    } else {
      isFreeHit = false
    }

    // Step A: Run-based strike rotation using completedRuns (never total team runs)
    const completedRuns = getCompletedRuns({
      extraType: d.extra_type,
      runsBatter: d.runs_batter,
      runsExtras: d.runs_extras,
    })
    if (completedRuns % 2 === 1) {
      const tmp = strikerId
      strikerId = nonStrikerId
      nonStrikerId = tmp
    }

    // Step B: Wicket replacement into the slot currently holding dismissed player
    if (d.is_wicket === 1) {
      wickets += 1
      const dismissedId = d.dismissed_player_id ?? d.striker_id
      if (dismissedId !== null) dismissedIds.add(dismissedId)

      const nextBatter = wickets < 10 ? pickNextUnusedBatter(orderedBatters, usedBatterIds) : null
      if (nextBatter) usedBatterIds.add(nextBatter.id)

      if (strikerId === dismissedId) {
        strikerId = nextBatter ? nextBatter.id : null
      } else if (nonStrikerId === dismissedId) {
        nonStrikerId = nextBatter ? nextBatter.id : null
      }
    }

    // Step C: End-of-over change of ends (double-swaps if odd completedRuns on 6th legal ball)
    if (isLegal && legalBallsInOver === 6) {
      const tmp = strikerId
      strikerId = nonStrikerId
      nonStrikerId = tmp

      previousOverBowlerId = currentOverBowlerId
      currentOverBowlerId = null
      currentOverNumber += 1
      deliveryIndexInOver = 0
      legalBallsInOver = 0
    }
  }

  const isMidOver = deliveryIndexInOver > 0
  let activeBowlerId = currentOverBowlerId
  let noEligibleBowler = false

  if (!isMidOver && activeBowlerId === null) {
    const selected = selectNextBowler({
      bowlingPlayers: orderedBowlers,
      bowlerCompletedOvers,
      previousOverBowlerId,
      maxOversPerBowler,
    })
    if (selected) {
      activeBowlerId = selected.id
    } else {
      noEligibleBowler = true
    }
  }

  return {
    totalRuns,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: legalBalls === 0 ? 0 : round2(totalRuns / (legalBalls / 6)),
    isFreeHit,
    nextOverNumber: currentOverNumber,
    nextDeliveryIndex: deliveryIndexInOver + 1,
    legalBallsInCurrentOver: legalBallsInOver,
    isMidOver,
    strikerId,
    nonStrikerId,
    bowlerId: activeBowlerId,
    previousOverBowlerId,
    dismissedIds,
    bowlerLegalBalls,
    bowlerCompletedOvers,
    maxOversPerBowler,
    noEligibleBowler,
  }
}

/**
 * Compute full scoreboard for a single innings from persisted deliveries and squads.
 */
export function computeInningsScoreboard({
  innings,
  deliveries,
  players,
  totalOvers = 20,
  targetRuns = null,
}) {
  const playerById = new Map(players.map((p) => [p.id, p]))
  const battingPlayers = sortPlayersByOrder(
    players.filter((p) => p.team_side === innings.batting_team_side),
  )
  const bowlingPlayers = sortPlayersByOrder(
    players.filter((p) => p.team_side === innings.bowling_team_side),
  )

  const orderedDeliveries = [...deliveries].sort((a, b) => a.seq - b.seq)
  const state = deriveInningsState({
    deliveries: orderedDeliveries,
    battingPlayers,
    bowlingPlayers,
    totalOvers,
  })

  const extras = { wides: 0, noBalls: 0, byes: 0, legByes: 0, total: 0 }
  const batterStats = new Map()
  const bowlerStats = new Map()
  const overSummaries = new Map()
  const fallOfWickets = []

  const getBatter = (id) => {
    if (!batterStats.has(id)) {
      const p = playerById.get(id)
      batterStats.set(id, {
        playerId: id,
        name: p?.name ?? 'Unknown',
        role: p?.role ?? null,
        battingOrder: p?.batting_order ?? 99,
        runs: 0,
        ballsFaced: 0,
        fours: 0,
        sixes: 0,
        isOut: false,
        dismissalText: 'not out',
      })
    }
    return batterStats.get(id)
  }

  const getBowler = (id) => {
    if (!bowlerStats.has(id)) {
      const p = playerById.get(id)
      bowlerStats.set(id, {
        playerId: id,
        name: p?.name ?? 'Unknown',
        role: p?.role ?? null,
        battingOrder: p?.batting_order ?? 99,
        legalBalls: 0,
        runsConceded: 0,
        wickets: 0,
        maidens: 0,
      })
    }
    return bowlerStats.get(id)
  }

  let runningRuns = 0
  let runningWickets = 0
  let runningLegalBalls = 0

  for (const d of orderedDeliveries) {
    runningRuns += d.runs_batter + d.runs_extras
    if (d.is_legal_ball === 1) runningLegalBalls += 1

    if (d.extra_type === 'wide') extras.wides += d.runs_extras
    else if (d.extra_type === 'no_ball') extras.noBalls += d.runs_extras
    else if (d.extra_type === 'bye') extras.byes += d.runs_extras
    else if (d.extra_type === 'leg_bye') extras.legByes += d.runs_extras
    extras.total += d.runs_extras

    if (d.striker_id !== null) {
      const b = getBatter(d.striker_id)
      b.runs += d.runs_batter
      if (countsAsBallFaced(d.extra_type)) b.ballsFaced += 1
      if (d.runs_batter === 4) b.fours += 1
      if (d.runs_batter === 6) b.sixes += 1
    }
    if (d.non_striker_id !== null) getBatter(d.non_striker_id)

    const bowlerRuns = getBowlerRunsConceded({
      extraType: d.extra_type,
      runsBatter: d.runs_batter,
      runsExtras: d.runs_extras,
    })

    if (d.bowler_id !== null) {
      const bw = getBowler(d.bowler_id)
      if (d.is_legal_ball === 1) bw.legalBalls += 1
      bw.runsConceded += bowlerRuns
      if (d.is_wicket === 1 && d.wicket_kind !== 'run_out') {
        bw.wickets += 1
      }

      if (!overSummaries.has(d.over_number)) {
        overSummaries.set(d.over_number, {
          bowlerId: d.bowler_id,
          legalBalls: 0,
          bowlerRuns: 0,
        })
      }
      const ov = overSummaries.get(d.over_number)
      if (d.is_legal_ball === 1) ov.legalBalls += 1
      ov.bowlerRuns += bowlerRuns
    }

    if (d.is_wicket === 1) {
      runningWickets += 1
      const dismissedId = d.dismissed_player_id ?? d.striker_id
      if (dismissedId !== null) {
        const dismissedBatter = getBatter(dismissedId)
        dismissedBatter.isOut = true
        dismissedBatter.dismissalText = formatDismissalText(d, playerById)
      }
      fallOfWickets.push({
        wicketNumber: runningWickets,
        score: runningRuns,
        over: formatOvers(runningLegalBalls),
        dismissedPlayerId: dismissedId,
        dismissedPlayerName: dismissedId ? playerById.get(dismissedId)?.name ?? 'Unknown' : 'Unknown',
        wicketKind: d.wicket_kind,
      })
    }
  }

  for (const ov of overSummaries.values()) {
    if (ov.legalBalls === 6 && ov.bowlerRuns === 0 && bowlerStats.has(ov.bowlerId)) {
      bowlerStats.get(ov.bowlerId).maidens += 1
    }
  }

  // Ensure active crease batters appear even before facing a ball
  if (innings.status === 'in_progress') {
    if (state.strikerId !== null) getBatter(state.strikerId)
    if (state.nonStrikerId !== null) getBatter(state.nonStrikerId)
  }

  const batters = [...batterStats.values()]
    .sort((a, b) => a.battingOrder - b.battingOrder)
    .map((b) => ({
      ...b,
      strikeRate: b.ballsFaced === 0 ? 0 : round2((b.runs / b.ballsFaced) * 100),
    }))

  const bowlers = [...bowlerStats.values()]
    .sort((a, b) => b.battingOrder - a.battingOrder)
    .map((bw) => ({
      ...bw,
      overs: formatOvers(bw.legalBalls),
      economy: bw.legalBalls === 0 ? 0 : round2(bw.runsConceded / (bw.legalBalls / 6)),
    }))

  const maxBalls = totalOvers * 6
  const ballsRemaining = Math.max(0, maxBalls - state.legalBalls)
  const effectiveTarget = innings.innings_number === 2 ? targetRuns ?? innings.target_runs ?? null : null
  const runsNeeded = effectiveTarget === null ? null : Math.max(0, effectiveTarget - state.totalRuns)
  const requiredRunRate =
    effectiveTarget === null || runsNeeded === 0 || ballsRemaining === 0
      ? null
      : round2(runsNeeded / (ballsRemaining / 6))

  const currentOverDeliveries = state.isMidOver
    ? orderedDeliveries.filter((d) => d.over_number === state.nextOverNumber)
    : []

  const toPlayerRef = (id) => {
    if (id === null) return null
    const p = playerById.get(id)
    return p ? { id: p.id, name: p.name, role: p.role } : null
  }

  return {
    inningsNumber: innings.innings_number,
    battingTeamSide: innings.batting_team_side,
    bowlingTeamSide: innings.bowling_team_side,
    status: innings.status,
    runs: state.totalRuns,
    wickets: state.wickets,
    legalBalls: state.legalBalls,
    overs: state.overs,
    runRate: state.runRate,
    targetRuns: effectiveTarget,
    runsNeeded,
    ballsRemaining,
    requiredRunRate,
    extras,
    isFreeHit: state.isFreeHit,
    activeState: {
      striker: toPlayerRef(state.strikerId),
      nonStriker: toPlayerRef(state.nonStrikerId),
      bowler: toPlayerRef(state.bowlerId),
      overNumber: state.nextOverNumber,
      nextDeliveryIndex: state.nextDeliveryIndex,
      legalBallsInCurrentOver: state.legalBallsInCurrentOver,
      isMidOver: state.isMidOver,
      noEligibleBowler: state.noEligibleBowler,
    },
    batters,
    bowlers,
    fallOfWickets,
    currentOverDeliveries: currentOverDeliveries.map((d) => ({
      seq: d.seq,
      overNumber: d.over_number,
      ballInOver: d.ball_in_over,
      deliveryIndex: d.delivery_index,
      isLegalBall: d.is_legal_ball === 1,
      runsBatter: d.runs_batter,
      runsExtras: d.runs_extras,
      extraType: d.extra_type,
      totalRuns: d.runs_batter + d.runs_extras,
      isWicket: d.is_wicket === 1,
      wicketKind: d.wicket_kind,
    })),
  }
}

/**
 * Compute full match scoreboard across both innings.
 */
export function computeMatchScoreboard({ match, inningsRows, players, deliveries }) {
  const orderedInnings = [...inningsRows].sort((a, b) => a.innings_number - b.innings_number)
  const deliveriesByInnings = new Map([[1, []], [2, []]])
  for (const d of deliveries) {
    if (!deliveriesByInnings.has(d.innings_number)) deliveriesByInnings.set(d.innings_number, [])
    deliveriesByInnings.get(d.innings_number).push(d)
  }

  const inningsScoreboards = []
  let computedTarget = match.target_runs ?? null

  for (const inn of orderedInnings) {
    const innDeliveries = deliveriesByInnings.get(inn.innings_number) ?? []
    const sb = computeInningsScoreboard({
      innings: inn,
      deliveries: innDeliveries,
      players,
      totalOvers: match.total_overs,
      targetRuns: inn.innings_number === 2 ? computedTarget : null,
    })
    if (inn.innings_number === 1 && inn.status === 'completed') {
      computedTarget = sb.runs + 1
    }
    inningsScoreboards.push(sb)
  }

  return {
    currentInnings: match.current_innings,
    targetRuns: computedTarget,
    innings: inningsScoreboards,
  }
}

/**
 * Determine whether an innings or match transition is triggered by the current scoreboard.
 */
export function evaluateMatchTransition({ match, inningsScoreboard, teamNamesBySide }) {
  const maxBalls = match.total_overs * 6
  const { inningsNumber, runs, wickets, legalBalls, targetRuns, battingTeamSide, bowlingTeamSide } =
    inningsScoreboard

  if (inningsNumber === 1) {
    if (wickets >= 10 || legalBalls >= maxBalls) {
      return {
        type: 'innings_change',
        targetRuns: runs + 1,
        nextInnings: 2,
      }
    }
    return null
  }

  // 2nd innings completion checks
  if (targetRuns !== null && runs >= targetRuns) {
    const wicketsRemaining = 10 - wickets
    const winnerName = teamNamesBySide[battingTeamSide] ?? battingTeamSide
    return {
      type: 'match_completed',
      winnerSide: battingTeamSide,
      resultSummary: `${winnerName} won by ${wicketsRemaining} wicket${wicketsRemaining === 1 ? '' : 's'}`,
    }
  }

  if (wickets >= 10 || legalBalls >= maxBalls) {
    const firstInningsRuns = targetRuns === null ? 0 : targetRuns - 1
    if (runs === firstInningsRuns) {
      return {
        type: 'match_completed',
        winnerSide: 'tie',
        resultSummary: 'Match tied',
      }
    }
    const margin = firstInningsRuns - runs
    const winnerName = teamNamesBySide[bowlingTeamSide] ?? bowlingTeamSide
    return {
      type: 'match_completed',
      winnerSide: bowlingTeamSide,
      resultSummary: `${winnerName} won by ${margin} run${margin === 1 ? '' : 's'}`,
    }
  }

  return null
}
