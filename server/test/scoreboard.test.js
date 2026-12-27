import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  computeInningsScoreboard,
  deriveInningsState,
  evaluateMatchTransition,
  getBowlerRunsConceded,
  getCompletedRuns,
  selectNextBowler,
  validateDeliveryRules,
} from '../src/services/scoreboard.js'

function makePlayers(side, roles) {
  return roles.map((role, idx) => ({
    id: (side === 'A' ? 100 : 200) + idx + 1,
    team_side: side,
    name: `${side}${idx + 1}`,
    role,
    batting_order: idx + 1,
  }))
}

const BATTING = makePlayers('A', [
  'batter', 'batter', 'batter', 'batter', 'wicketkeeper',
  'all_rounder', 'all_rounder', 'bowler', 'bowler', 'bowler', 'bowler',
])
const BOWLING = makePlayers('B', [
  'batter', 'batter', 'batter', 'wicketkeeper', 'batter',
  'batter', 'all_rounder', 'bowler', 'bowler', 'bowler', 'bowler',
])

function makeDelivery(overrides) {
  return {
    id: overrides.seq,
    seq: overrides.seq,
    innings_number: 1,
    over_number: overrides.over_number ?? 1,
    ball_in_over: overrides.ball_in_over ?? 1,
    delivery_index: overrides.delivery_index ?? 1,
    is_legal_ball: overrides.is_legal_ball ?? 1,
    striker_id: overrides.striker_id ?? BATTING[0].id,
    non_striker_id: overrides.non_striker_id ?? BATTING[1].id,
    bowler_id: overrides.bowler_id ?? BOWLING[10].id,
    runs_batter: overrides.runs_batter ?? 0,
    runs_extras: overrides.runs_extras ?? 0,
    extra_type: overrides.extra_type ?? null,
    is_wicket: overrides.is_wicket ?? 0,
    wicket_kind: overrides.wicket_kind ?? null,
    dismissed_player_id: overrides.dismissed_player_id ?? null,
    fielder_name: overrides.fielder_name ?? null,
  }
}

describe('Scoreboard calculations & cricket rules', () => {
  it('handles zero overs safely with zero rates and null requiredRunRate', () => {
    const sb = computeInningsScoreboard({
      innings: { innings_number: 1, batting_team_side: 'A', bowling_team_side: 'B', status: 'in_progress' },
      deliveries: [],
      players: [...BATTING, ...BOWLING],
      totalOvers: 20,
    })
    assert.equal(sb.runs, 0)
    assert.equal(sb.wickets, 0)
    assert.equal(sb.legalBalls, 0)
    assert.equal(sb.overs, '0.0')
    assert.equal(sb.runRate, 0)
    assert.equal(sb.requiredRunRate, null)
    assert.equal(sb.isFreeHit, false)
    assert.equal(sb.activeState.striker.id, BATTING[0].id)
    assert.equal(sb.activeState.nonStriker.id, BATTING[1].id)
    assert.equal(sb.activeState.bowler.id, BOWLING[10].id)
  })

  it('computes completedRuns separately from penalty extras for strike rotation', () => {
    assert.equal(getCompletedRuns({ extraType: 'wide', runsBatter: 0, runsExtras: 1 }), 0)
    assert.equal(getCompletedRuns({ extraType: 'wide', runsBatter: 0, runsExtras: 2 }), 1)
    assert.equal(getCompletedRuns({ extraType: 'no_ball', runsBatter: 0, runsExtras: 1 }), 0)
    assert.equal(getCompletedRuns({ extraType: 'no_ball', runsBatter: 1, runsExtras: 1 }), 1)
    assert.equal(getCompletedRuns({ extraType: 'bye', runsBatter: 0, runsExtras: 1 }), 1)
    assert.equal(getCompletedRuns({ extraType: 'leg_bye', runsBatter: 0, runsExtras: 2 }), 2)

    // Wide (1 penalty, totalRuns=1 odd) must NOT swap strike
    let state = deriveInningsState({
      deliveries: [makeDelivery({ seq: 1, extra_type: 'wide', is_legal_ball: 0, ball_in_over: 0, runs_extras: 1 })],
      battingPlayers: BATTING,
      bowlingPlayers: BOWLING,
    })
    assert.equal(state.strikerId, BATTING[0].id)

    // Wide + 1 extra (runsExtras=2, completedRuns=1 odd) MUST swap strike
    state = deriveInningsState({
      deliveries: [makeDelivery({ seq: 1, extra_type: 'wide', is_legal_ball: 0, ball_in_over: 0, runs_extras: 2 })],
      battingPlayers: BATTING,
      bowlingPlayers: BOWLING,
    })
    assert.equal(state.strikerId, BATTING[1].id)

    // No-ball + 1 off bat (totalRuns=2 even, completedRuns=1 odd) MUST swap strike
    state = deriveInningsState({
      deliveries: [makeDelivery({ seq: 1, extra_type: 'no_ball', is_legal_ball: 0, ball_in_over: 0, runs_batter: 1, runs_extras: 1 })],
      battingPlayers: BATTING,
      bowlingPlayers: BOWLING,
    })
    assert.equal(state.strikerId, BATTING[1].id)

    // 1 bye swaps strike
    state = deriveInningsState({
      deliveries: [makeDelivery({ seq: 1, extra_type: 'bye', is_legal_ball: 1, ball_in_over: 1, runs_extras: 1 })],
      battingPlayers: BATTING,
      bowlingPlayers: BOWLING,
    })
    assert.equal(state.strikerId, BATTING[1].id)

    // 6th legal ball with 1 run double-swaps (same batter keeps strike for next over)
    const overWithLastSingle = [1, 2, 3, 4, 5, 6].map((n) =>
      makeDelivery({
        seq: n,
        over_number: 1,
        ball_in_over: n,
        delivery_index: n,
        runs_batter: n === 6 ? 1 : 0,
      }),
    )
    state = deriveInningsState({
      deliveries: overWithLastSingle,
      battingPlayers: BATTING,
      bowlingPlayers: BOWLING,
    })
    assert.equal(state.nextOverNumber, 2)
    assert.equal(state.strikerId, BATTING[0].id)
    assert.equal(state.nonStrikerId, BATTING[1].id)

    // 6th legal ball with 0 runs swaps ends (non-striker takes strike)
    const maidenOver = [1, 2, 3, 4, 5, 6].map((n) =>
      makeDelivery({ seq: n, over_number: 1, ball_in_over: n, delivery_index: n }),
    )
    state = deriveInningsState({
      deliveries: maidenOver,
      battingPlayers: BATTING,
      bowlingPlayers: BOWLING,
    })
    assert.equal(state.strikerId, BATTING[1].id)
    assert.equal(state.nonStrikerId, BATTING[0].id)
  })

  it('tracks free-hit state machine accurately across consecutive illegal deliveries', () => {
    const seq1 = [
      makeDelivery({ seq: 1, delivery_index: 1, is_legal_ball: 0, ball_in_over: 0, extra_type: 'no_ball', runs_extras: 1 }),
    ]
    assert.equal(deriveInningsState({ deliveries: seq1, battingPlayers: BATTING, bowlingPlayers: BOWLING }).isFreeHit, true)

    const seq2 = [
      ...seq1,
      makeDelivery({ seq: 2, delivery_index: 2, is_legal_ball: 0, ball_in_over: 0, extra_type: 'wide', runs_extras: 1 }),
      makeDelivery({ seq: 3, delivery_index: 3, is_legal_ball: 0, ball_in_over: 0, extra_type: 'wide', runs_extras: 1 }),
    ]
    assert.equal(deriveInningsState({ deliveries: seq2, battingPlayers: BATTING, bowlingPlayers: BOWLING }).isFreeHit, true)

    const seq3 = [
      ...seq2,
      makeDelivery({ seq: 4, delivery_index: 4, is_legal_ball: 1, ball_in_over: 1, runs_batter: 0 }),
    ]
    assert.equal(deriveInningsState({ deliveries: seq3, battingPlayers: BATTING, bowlingPlayers: BOWLING }).isFreeHit, false)

    // no_ball -> no_ball -> wide -> bye consumes on bye
    const seq4 = [
      makeDelivery({ seq: 1, delivery_index: 1, is_legal_ball: 0, ball_in_over: 0, extra_type: 'no_ball', runs_extras: 1 }),
      makeDelivery({ seq: 2, delivery_index: 2, is_legal_ball: 0, ball_in_over: 0, extra_type: 'no_ball', runs_extras: 1 }),
      makeDelivery({ seq: 3, delivery_index: 3, is_legal_ball: 0, ball_in_over: 0, extra_type: 'wide', runs_extras: 1 }),
    ]
    assert.equal(deriveInningsState({ deliveries: seq4, battingPlayers: BATTING, bowlingPlayers: BOWLING }).isFreeHit, true)
    seq4.push(makeDelivery({ seq: 4, delivery_index: 4, is_legal_ball: 1, ball_in_over: 1, extra_type: 'bye', runs_extras: 1 }))
    assert.equal(deriveInningsState({ deliveries: seq4, battingPlayers: BATTING, bowlingPlayers: BOWLING }).isFreeHit, false)

    // Wide alone never activates a free hit
    const wideOnly = [
      makeDelivery({ seq: 1, delivery_index: 1, is_legal_ball: 0, ball_in_over: 0, extra_type: 'wide', runs_extras: 1 }),
    ]
    assert.equal(deriveInningsState({ deliveries: wideOnly, battingPlayers: BATTING, bowlingPlayers: BOWLING }).isFreeHit, false)
  })

  it('tracks extras, bowler conceded runs, maidens (byes keep maiden), and run_out exclusion', () => {
    assert.equal(getBowlerRunsConceded({ extraType: 'bye', runsBatter: 0, runsExtras: 4 }), 0)
    assert.equal(getBowlerRunsConceded({ extraType: 'leg_bye', runsBatter: 0, runsExtras: 2 }), 0)
    assert.equal(getBowlerRunsConceded({ extraType: 'wide', runsBatter: 0, runsExtras: 2 }), 2)
    assert.equal(getBowlerRunsConceded({ extraType: 'no_ball', runsBatter: 4, runsExtras: 1 }), 5)

    // Over 1: 5 dots + 1 bye (4 runs) -> still a maiden for bowler!
    const deliveries = [
      makeDelivery({ seq: 1, ball_in_over: 1, delivery_index: 1, runs_batter: 0 }),
      makeDelivery({ seq: 2, ball_in_over: 2, delivery_index: 2, runs_batter: 0 }),
      makeDelivery({ seq: 3, ball_in_over: 3, delivery_index: 3, runs_batter: 0 }),
      makeDelivery({ seq: 4, ball_in_over: 4, delivery_index: 4, runs_batter: 0 }),
      makeDelivery({ seq: 5, ball_in_over: 5, delivery_index: 5, extra_type: 'bye', runs_extras: 4 }),
      makeDelivery({
        seq: 6,
        ball_in_over: 6,
        delivery_index: 6,
        is_wicket: 1,
        wicket_kind: 'run_out',
        dismissed_player_id: BATTING[1].id,
        fielder_name: 'B1',
      }),
    ]
    const sb = computeInningsScoreboard({
      innings: { innings_number: 1, batting_team_side: 'A', bowling_team_side: 'B', status: 'in_progress' },
      deliveries,
      players: [...BATTING, ...BOWLING],
      totalOvers: 20,
    })
    assert.equal(sb.runs, 4)
    assert.equal(sb.wickets, 1)
    assert.equal(sb.extras.byes, 4)
    assert.equal(sb.overs, '1.0')
    assert.equal(sb.bowlers[0].runsConceded, 0)
    assert.equal(sb.bowlers[0].maidens, 1)
    assert.equal(sb.bowlers[0].wickets, 0) // run_out NOT credited to bowler
    assert.equal(sb.fallOfWickets.length, 1)
    assert.equal(sb.fallOfWickets[0].dismissedPlayerId, BATTING[1].id)
  })

  it('rejects unsupported delivery and dismissal combinations', () => {
    // Combined no_ball + bye hidden in runsExtras > 1
    assert.ok(validateDeliveryRules({ extraType: 'no_ball', runsBatter: 0, runsExtras: 2 }).length > 0)
    // runsBatter > 0 on wide/bye/leg_bye
    assert.ok(validateDeliveryRules({ extraType: 'wide', runsBatter: 1, runsExtras: 1 }).length > 0)
    assert.ok(validateDeliveryRules({ extraType: 'bye', runsBatter: 1, runsExtras: 1 }).length > 0)
    assert.ok(validateDeliveryRules({ extraType: 'leg_bye', runsBatter: 1, runsExtras: 1 }).length > 0)
    // Free hit blocks bowled/caught/lbw/stumped/hit_wicket, allows run_out
    for (const kind of ['bowled', 'caught', 'lbw', 'stumped', 'hit_wicket']) {
      assert.ok(
        validateDeliveryRules({ isWicket: true, wicketKind: kind, isFreeHit: true }).length > 0,
      )
    }
    assert.equal(
      validateDeliveryRules({ isWicket: true, wicketKind: 'run_out', isFreeHit: true, dismissedSide: 'striker' }).length,
      0,
    )
    // Wide allows stumped/run_out/hit_wicket only
    assert.ok(
      validateDeliveryRules({ extraType: 'wide', runsExtras: 1, isWicket: true, wicketKind: 'caught' }).length > 0,
    )
    assert.equal(
      validateDeliveryRules({ extraType: 'wide', runsExtras: 1, isWicket: true, wicketKind: 'stumped' }).length,
      0,
    )
    // no_ball/bye/leg_bye allow only run_out
    assert.ok(
      validateDeliveryRules({ extraType: 'no_ball', runsExtras: 1, isWicket: true, wicketKind: 'stumped' }).length > 0,
    )
    assert.ok(
      validateDeliveryRules({ extraType: 'bye', runsExtras: 1, isWicket: true, wicketKind: 'bowled' }).length > 0,
    )
    // fielderName rejected when isWicket is false; allowed on caught
    assert.ok(
      validateDeliveryRules({ isWicket: false, fielderName: 'R. Sharma' }).length > 0,
    )
    assert.equal(
      validateDeliveryRules({ isWicket: true, wicketKind: 'caught', fielderName: 'R. Sharma' }).length,
      0,
    )
  })

  it('replaces the right batter on run_out with odd completedRuns for striker and non-striker', () => {
    // Odd completedRuns (1) + run_out on striker:
    // Pre: striker=A0, nonStriker=A1 -> Step A swap: striker=A1, nonStriker=A0 -> Step B replace A0 with A2
    const strikerOutState = deriveInningsState({
      deliveries: [
        makeDelivery({
          seq: 1,
          runs_batter: 1,
          is_wicket: 1,
          wicket_kind: 'run_out',
          dismissed_player_id: BATTING[0].id,
        }),
      ],
      battingPlayers: BATTING,
      bowlingPlayers: BOWLING,
    })
    assert.equal(strikerOutState.strikerId, BATTING[1].id)
    assert.equal(strikerOutState.nonStrikerId, BATTING[2].id)
    assert.equal(strikerOutState.dismissedIds.has(BATTING[0].id), true)

    // Odd completedRuns (1) + run_out on non-striker:
    // Pre: striker=A0, nonStriker=A1 -> Step A swap: striker=A1, nonStriker=A0 -> Step B replace A1 with A2
    const nonStrikerOutState = deriveInningsState({
      deliveries: [
        makeDelivery({
          seq: 1,
          runs_batter: 1,
          is_wicket: 1,
          wicket_kind: 'run_out',
          dismissed_player_id: BATTING[1].id,
        }),
      ],
      battingPlayers: BATTING,
      bowlingPlayers: BOWLING,
    })
    assert.equal(nonStrikerOutState.strikerId, BATTING[2].id)
    assert.equal(nonStrikerOutState.nonStrikerId, BATTING[0].id)
    assert.equal(nonStrikerOutState.dismissedIds.has(BATTING[1].id), true)
  })

  it('selects bowlers deterministically with 4-over cap, no consecutive overs, and fallback', () => {
    const completed = new Map()
    let prev = null
    const picks = []
    for (let over = 1; over <= 20; over++) {
      const next = selectNextBowler({
        bowlingPlayers: BOWLING,
        bowlerCompletedOvers: completed,
        previousOverBowlerId: prev,
        maxOversPerBowler: 4,
      })
      assert.ok(next, `Expected eligible bowler for over ${over}`)
      assert.notEqual(next.id, prev)
      picks.push(next.id)
      completed.set(next.id, (completed.get(next.id) ?? 0) + 1)
      prev = next.id
    }
    assert.equal(picks[0], BOWLING[10].id) // highest batting_order bowler first
    for (const count of completed.values()) {
      assert.ok(count <= 4)
    }

    // Returns null when no eligible bowler remains
    const exhausted = new Map(BOWLING.map((p) => [p.id, 4]))
    assert.equal(
      selectNextBowler({
        bowlingPlayers: BOWLING,
        bowlerCompletedOvers: exhausted,
        previousOverBowlerId: BOWLING[10].id,
        maxOversPerBowler: 4,
      }),
      null,
    )
  })

  it('evaluates innings change, chase victory, defense win, and tie accurately', () => {
    const match = { total_overs: 20 }
    const teams = { A: 'IND', B: 'AUS' }

    assert.deepEqual(
      evaluateMatchTransition({
        match,
        inningsScoreboard: { inningsNumber: 1, runs: 150, wickets: 10, legalBalls: 112, targetRuns: null, battingTeamSide: 'A', bowlingTeamSide: 'B' },
        teamNamesBySide: teams,
      }),
      { type: 'innings_change', targetRuns: 151, nextInnings: 2 },
    )
    assert.deepEqual(
      evaluateMatchTransition({
        match,
        inningsScoreboard: { inningsNumber: 2, runs: 151, wickets: 4, legalBalls: 108, targetRuns: 151, battingTeamSide: 'B', bowlingTeamSide: 'A' },
        teamNamesBySide: teams,
      }),
      { type: 'match_completed', winnerSide: 'B', resultSummary: 'AUS won by 6 wickets' },
    )
    assert.deepEqual(
      evaluateMatchTransition({
        match,
        inningsScoreboard: { inningsNumber: 2, runs: 150, wickets: 10, legalBalls: 119, targetRuns: 151, battingTeamSide: 'B', bowlingTeamSide: 'A' },
        teamNamesBySide: teams,
      }),
      { type: 'match_completed', winnerSide: 'tie', resultSummary: 'Match tied' },
    )
    assert.deepEqual(
      evaluateMatchTransition({
        match,
        inningsScoreboard: { inningsNumber: 2, runs: 140, wickets: 10, legalBalls: 115, targetRuns: 151, battingTeamSide: 'B', bowlingTeamSide: 'A' },
        teamNamesBySide: teams,
      }),
      { type: 'match_completed', winnerSide: 'A', resultSummary: 'IND won by 10 runs' },
    )
  })
})
