import { computeMatchScoreboard } from './scoreboard.js'

export const METHODOLOGY_VERSION = 'heuristic-t20-v1'
export const T20_PAR_RUN_RATE = 8.0

const WIN_PROB_METHODOLOGY = Object.freeze({
  label: 'Heuristic estimate (not historically validated)',
  parRunRate: T20_PAR_RUN_RATE,
  factors: Object.freeze([
    'innings',
    'runs',
    'target',
    'wicketsRemaining',
    'ballsRemaining',
    'currentRunRate',
    'requiredRunRate',
  ]),
  limitations: Object.freeze([
    'Uses a fixed T20 par benchmark without venue, pitch, weather, dew, DLS, or player-strength adjustments.',
    'Assumes uniform wicket value regardless of batter role or batting order.',
    'Intended as a live match engagement estimate, not a calibrated statistical forecast.',
  ]),
})

function createHttpError(status, error, message) {
  const err = new Error(message)
  err.status = status
  err.name = error
  return err
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function round1(value) {
  return Math.round((value + Number.EPSILON) * 10) / 10
}

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x))
}

function buildTeamProbabilities({ battingSide, battingPct, teamA, teamB }) {
  const clampedBatting = round1(clamp(battingPct, 0, 100))
  const bowlingPct = round1(100 - clampedBatting)

  if (battingSide === 'A') {
    return {
      teamA: { side: 'A', short: teamA.short, probability: clampedBatting },
      teamB: { side: 'B', short: teamB.short, probability: bowlingPct },
    }
  }

  return {
    teamA: { side: 'A', short: teamA.short, probability: bowlingPct },
    teamB: { side: 'B', short: teamB.short, probability: clampedBatting },
  }
}

function buildUnavailableProbability({ reason, inningsNumber = null, inputs = null }) {
  return {
    available: false,
    state: 'unavailable',
    reason,
    inningsNumber,
    teamA: null,
    teamB: null,
    isEstimate: false,
    methodologyVersion: METHODOLOGY_VERSION,
    methodology: WIN_PROB_METHODOLOGY,
    inputs,
  }
}

/**
 * Compute deterministic heuristic T20 win probabilities for Team A and Team B
 * strictly from persisted match and scoreboard state.
 */
export function computeWinProbability({ match, scoreboard }) {
  const teamA = { short: match.team_a_short }
  const teamB = { short: match.team_b_short }
  const totalOvers = match.total_overs
  const maxBalls = totalOvers * 6

  if (match.status === 'completed') {
    if (match.winner_side === 'A') {
      return {
        available: true,
        state: 'final',
        reason: null,
        inningsNumber: match.current_innings,
        teamA: { side: 'A', short: teamA.short, probability: 100 },
        teamB: { side: 'B', short: teamB.short, probability: 0 },
        isEstimate: false,
        methodologyVersion: METHODOLOGY_VERSION,
        methodology: WIN_PROB_METHODOLOGY,
        inputs: null,
      }
    }
    if (match.winner_side === 'B') {
      return {
        available: true,
        state: 'final',
        reason: null,
        inningsNumber: match.current_innings,
        teamA: { side: 'A', short: teamA.short, probability: 0 },
        teamB: { side: 'B', short: teamB.short, probability: 100 },
        isEstimate: false,
        methodologyVersion: METHODOLOGY_VERSION,
        methodology: WIN_PROB_METHODOLOGY,
        inputs: null,
      }
    }
    if (match.winner_side === 'tie') {
      return {
        available: true,
        state: 'final',
        reason: null,
        inningsNumber: match.current_innings,
        teamA: { side: 'A', short: teamA.short, probability: 50 },
        teamB: { side: 'B', short: teamB.short, probability: 50 },
        isEstimate: false,
        methodologyVersion: METHODOLOGY_VERSION,
        methodology: WIN_PROB_METHODOLOGY,
        inputs: null,
      }
    }
    return buildUnavailableProbability({
      reason: match.winner_side === 'no_result' ? 'no_result' : 'missing_result',
      inningsNumber: match.current_innings,
    })
  }

  if (match.status === 'upcoming') {
    return {
      available: true,
      state: 'pre_match',
      reason: null,
      inningsNumber: null,
      teamA: { side: 'A', short: teamA.short, probability: 50 },
      teamB: { side: 'B', short: teamB.short, probability: 50 },
      isEstimate: true,
      methodologyVersion: METHODOLOGY_VERSION,
      methodology: WIN_PROB_METHODOLOGY,
      inputs: {
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        ballsRemaining: maxBalls,
        currentRunRate: 0,
        targetRuns: null,
        runsNeeded: null,
        requiredRunRate: null,
      },
    }
  }

  if (match.status !== 'live' || !Number.isInteger(totalOvers) || totalOvers <= 0) {
    return buildUnavailableProbability({
      reason: 'invalid_match_state',
      inningsNumber: match.current_innings ?? null,
    })
  }

  const inningsList = scoreboard?.innings ?? []
  const activeInnings =
    inningsList.find((inn) => inn.inningsNumber === match.current_innings) ?? null

  if (
    !activeInnings ||
    (activeInnings.battingTeamSide !== 'A' && activeInnings.battingTeamSide !== 'B')
  ) {
    return buildUnavailableProbability({
      reason: 'missing_active_innings',
      inningsNumber: match.current_innings ?? null,
    })
  }

  const runs = activeInnings.runs
  const wickets = activeInnings.wickets
  const legalBalls = activeInnings.legalBalls
  const wicketsRemaining = clamp(10 - wickets, 0, 10)
  const ballsRemaining = Math.max(0, maxBalls - legalBalls)
  const targetRuns = activeInnings.inningsNumber === 2 ? activeInnings.targetRuns : null
  const runsNeeded =
    targetRuns !== null && Number.isFinite(targetRuns) ? Math.max(0, targetRuns - runs) : null
  const requiredRunRate = activeInnings.requiredRunRate ?? null

  const inputs = {
    runs,
    wickets,
    legalBalls,
    ballsRemaining,
    currentRunRate: activeInnings.runRate,
    targetRuns,
    runsNeeded,
    requiredRunRate,
  }

  let battingPct
  if (activeInnings.inningsNumber === 1) {
    if (legalBalls === 0 && runs === 0 && wickets === 0) {
      battingPct = 50
    } else {
      const parScore = totalOvers * T20_PAR_RUN_RATE
      const survival = 0.35 + 0.65 * Math.pow(wicketsRemaining / 10, 0.8)
      const projectedTotal = runs + ballsRemaining * (T20_PAR_RUN_RATE / 6) * survival
      battingPct = clamp(sigmoid((projectedTotal - parScore) / 22) * 100, 1, 99)
    }
  } else {
    if (targetRuns === null || !Number.isFinite(targetRuns) || targetRuns <= 0) {
      return buildUnavailableProbability({
        reason: 'missing_target',
        inningsNumber: 2,
        inputs,
      })
    }

    if (runsNeeded === 0) {
      battingPct = 100
    } else if (wicketsRemaining === 0 || ballsRemaining === 0) {
      battingPct = runs === targetRuns - 1 ? 50 : 0
    } else {
      const liveRequiredRate = runsNeeded / (ballsRemaining / 6)
      const expectedRate = T20_PAR_RUN_RATE * (0.35 + 0.65 * Math.pow(wicketsRemaining / 10, 0.75))
      const scale = Math.max(1.2, 3.8 * Math.sqrt(ballsRemaining / maxBalls))
      battingPct = clamp(sigmoid((expectedRate - liveRequiredRate) / scale) * 100, 1, 99)
    }
  }

  const teams = buildTeamProbabilities({
    battingSide: activeInnings.battingTeamSide,
    battingPct,
    teamA,
    teamB,
  })

  return {
    available: true,
    state: 'live',
    reason: null,
    inningsNumber: activeInnings.inningsNumber,
    teamA: teams.teamA,
    teamB: teams.teamB,
    isEstimate: true,
    methodologyVersion: METHODOLOGY_VERSION,
    methodology: WIN_PROB_METHODOLOGY,
    inputs,
  }
}

/**
 * Reconstruct chronological per-over momentum points strictly from persisted deliveries.
 * Resets the rolling momentum score at the start of Innings 2.
 */
export function computeMatchMomentum({ match, inningsRows, deliveries }) {
  const maxBalls = match.total_overs * 6
  const orderedInnings = [...inningsRows].sort((a, b) => a.innings_number - b.innings_number)
  const points = []
  let inningsDividerAfter = null

  for (const inn of orderedInnings) {
    const innDeliveries = deliveries
      .filter((d) => d.innings_number === inn.innings_number)
      .sort((a, b) => a.seq - b.seq)

    if (innDeliveries.length === 0) continue

    if (inn.innings_number === 2 && points.length > 0) {
      inningsDividerAfter = points[points.length - 1].label
    }

    const byOver = new Map()
    for (const d of innDeliveries) {
      if (!byOver.has(d.over_number)) byOver.set(d.over_number, [])
      byOver.get(d.over_number).push(d)
    }

    const overNumbers = [...byOver.keys()].sort((a, b) => a - b)
    const effectiveTarget = inn.innings_number === 2 ? (inn.target_runs ?? match.target_runs ?? null) : null
    let runsBeforeOver = 0
    let legalBallsBeforeOver = 0
    let rollingScore = 0

    for (const overNumber of overNumbers) {
      const overDeliveries = byOver.get(overNumber)
      let runs = 0
      let extras = 0
      let wickets = 0
      let fours = 0
      let sixes = 0
      let legalBalls = 0
      let lastSeq = 0

      for (const d of overDeliveries) {
        runs += d.runs_batter + d.runs_extras
        extras += d.runs_extras
        if (d.is_wicket === 1) wickets += 1
        if (d.runs_batter === 4) fours += 1
        if (d.runs_batter === 6) sixes += 1
        if (d.is_legal_ball === 1) legalBalls += 1
        if (d.seq > lastSeq) lastSeq = d.seq
      }

      let parRunsPerOver = T20_PAR_RUN_RATE
      if (inn.innings_number === 2 && effectiveTarget !== null && effectiveTarget > 0) {
        const ballsRemainingBefore = maxBalls - legalBallsBeforeOver
        const runsNeededBefore = Math.max(0, effectiveTarget - runsBeforeOver)
        if (ballsRemainingBefore > 0) {
          parRunsPerOver = clamp(runsNeededBefore / (ballsRemainingBefore / 6), 4, 14)
        }
      }

      const battingDelta = runs - parRunsPerOver + fours * 1.0 + sixes * 2.0 - wickets * 6.0
      const signedDelta = inn.batting_team_side === 'A' ? battingDelta : -battingDelta
      const rawDelta = round1(clamp(signedDelta, -25, 25))
      rollingScore = round1(clamp(rollingScore * 0.55 + rawDelta * 1.8, -100, 100))

      const dominantSide = rollingScore > 0 ? 'A' : rollingScore < 0 ? 'B' : 'even'

      points.push({
        inningsNumber: inn.innings_number,
        overNumber,
        label: `I${inn.innings_number} O${overNumber}`,
        battingTeamSide: inn.batting_team_side,
        bowlingTeamSide: inn.bowling_team_side,
        runs,
        extras,
        wickets,
        fours,
        sixes,
        legalBalls,
        isCompleteOver: legalBalls === 6,
        lastSeq,
        rawDelta,
        score: rollingScore,
        dominantSide,
      })

      runsBeforeOver += runs
      legalBallsBeforeOver += legalBalls
    }
  }

  return {
    isEstimate: true,
    methodologyVersion: METHODOLOGY_VERSION,
    scale: {
      min: -100,
      max: 100,
      positiveSide: 'A',
      negativeSide: 'B',
    },
    inningsDividerAfter,
    points,
  }
}

export function buildAnalyticsFromGraph({ match, inningsRows, players, deliveries, scoreboard }) {
  const computedScoreboard =
    scoreboard ??
    computeMatchScoreboard({
      match,
      inningsRows,
      players,
      deliveries,
    })

  const winProbability = computeWinProbability({ match, scoreboard: computedScoreboard })
  const momentum = computeMatchMomentum({ match, inningsRows, deliveries })

  return {
    matchId: match.id,
    status: match.status,
    isSimulated: match.is_simulated === 1,
    simulationLabel: match.simulation_label,
    lastEventSeq: match.last_event_seq,
    generatedAt: new Date().toISOString(),
    winProbability,
    momentum,
  }
}

/**
 * Retrieve complete deterministic analytics from a single SQLite read snapshot
 * so scoreboard inputs, momentum points, and `lastEventSeq` always agree.
 */
export function getMatchAnalytics(db, matchId) {
  const readTx = db.transaction(() => {
    const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId)
    if (!match) {
      throw createHttpError(404, 'Not Found', `Match '${matchId}' was not found.`)
    }

    const inningsRows = db
      .prepare('SELECT * FROM innings WHERE match_id = ? ORDER BY innings_number ASC')
      .all(matchId)
    const players = db
      .prepare('SELECT * FROM players WHERE match_id = ? ORDER BY team_side ASC, batting_order ASC')
      .all(matchId)
    const deliveries = db
      .prepare('SELECT * FROM deliveries WHERE match_id = ? ORDER BY seq ASC')
      .all(matchId)

    return buildAnalyticsFromGraph({ match, inningsRows, players, deliveries })
  })

  return readTx.deferred()
}
