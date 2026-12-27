import { recordDeliveryInTx, startMatchInTx } from '../services/matchService.js'

export const COMPLETED_FIXTURE_MATCH_ID = 'nz-vs-pak-t20-completed'

const dot = { runsBatter: 0 }
const one = { runsBatter: 1 }
const two = { runsBatter: 2 }
const four = { runsBatter: 4 }
const six = { runsBatter: 6 }
const wide = { extraType: 'wide', runsExtras: 1, runsBatter: 0 }
const noBallFour = { extraType: 'no_ball', runsExtras: 1, runsBatter: 4 }
const byeOne = { extraType: 'bye', runsExtras: 1, runsBatter: 0 }
const legByeTwo = { extraType: 'leg_bye', runsExtras: 2, runsBatter: 0 }
const caught = (fielderName) => ({ isWicket: true, wicketKind: 'caught', fielderName })
const bowled = { isWicket: true, wicketKind: 'bowled' }
const lbw = { isWicket: true, wicketKind: 'lbw' }
const runOutNonStriker = (fielderName) => ({
  isWicket: true,
  wicketKind: 'run_out',
  dismissedSide: 'non_striker',
  fielderName,
})

function buildCompletedFixtureDeliveries() {
  // Innings 1 (New Zealand batting first — 20.0 overs, 5 wickets, includes maiden, wide, NB+4, bye, leg-bye, run-out)
  const innings1Overs = [
    // Over 1 (8 runs)
    [one, dot, four, one, dot, two],
    // Over 2 (7 runs, includes wide)
    [dot, one, wide, four, dot, one, dot],
    // Over 3 (10 runs, 1 wicket)
    [one, six, dot, caught('M. Rizwan'), two, one],
    // Over 4 (MAIDEN — 0 runs)
    [dot, dot, dot, dot, dot, dot],
    // Over 5 (9 runs, includes no-ball + 4; next dot consumes free hit)
    [noBallFour, dot, one, dot, two, one, dot],
    // Over 6 (7 runs, includes bye)
    [dot, byeOne, four, dot, one, one],
    // Over 7 (5 runs, includes leg-bye)
    [one, dot, one, dot, legByeTwo, one],
    // Over 8 (8 runs, run-out non-striker)
    [four, one, runOutNonStriker('S. Afridi'), dot, two, one],
    // Over 9 (6 runs)
    [one, one, two, dot, one, one],
    // Over 10 (9 runs, 1 wicket)
    [four, dot, one, bowled, four, dot],
    // Over 11 (6 runs)
    [one, dot, two, one, one, one],
    // Over 12 (8 runs, includes bye)
    [byeOne, one, dot, four, one, one],
    // Over 13 (5 runs, 1 wicket)
    [dot, two, one, lbw, two, dot],
    // Over 14 (7 runs)
    [one, one, dot, four, dot, one],
    // Over 15 (9 runs, includes wide)
    [two, one, wide, dot, one, four, dot],
    // Over 16 (11 runs)
    [six, one, dot, two, one, one],
    // Over 17 (6 runs, 1 wicket)
    [one, four, dot, caught('B. Azam'), dot, one],
    // Over 18 (10 runs)
    [two, two, one, dot, four, one],
    // Over 19 (11 runs)
    [one, six, dot, one, two, one],
    // Over 20 (10 runs)
    [four, one, two, dot, one, two],
  ]

  // Total Innings 1 = 152 runs (5 wickets, 20.0 overs) -> Target for Pakistan = 153
  const innings2Overs = [
    // Over 1 (9 runs)
    [four, dot, one, two, one, one],
    // Over 2 (6 runs, includes wide)
    [dot, one, wide, two, dot, two, dot],
    // Over 3 (11 runs)
    [four, one, four, dot, one, one],
    // Over 4 (5 runs, 1 wicket)
    [one, dot, two, caught('D. Conway'), one, one],
    // Over 5 (8 runs)
    [dot, four, one, one, dot, two],
    // Over 6 (9 runs, includes leg-bye)
    [legByeTwo, one, dot, four, one, one],
    // Over 7 (7 runs)
    [one, two, dot, one, two, one],
    // Over 8 (6 runs, 1 wicket)
    [dot, one, four, bowled, dot, one],
    // Over 9 (8 runs)
    [one, one, four, dot, one, one],
    // Over 10 (10 runs)
    [two, six, dot, one, dot, one],
    // Over 11 (7 runs)
    [one, dot, one, four, dot, one],
    // Over 12 (9 runs, 1 wicket)
    [four, one, lbw, two, one, one],
    // Over 13 (8 runs, includes wide)
    [one, wide, two, one, dot, two, one],
    // Over 14 (10 runs)
    [six, dot, one, two, dot, one],
    // Over 15 (7 runs)
    [one, one, two, dot, two, one],
    // Over 16 (9 runs, 1 wicket)
    [four, dot, one, caught('K. Williamson'), two, two],
    // Over 17 (11 runs)
    [two, four, one, two, one, one],
    // Over 18 (10 runs -> 150 total)
    [one, two, four, dot, two, one],
    // Over 19 (target 153 -> wins on a FOUR at 18.2 ov with 155/4)
    [one, four],
  ]

  return [...innings1Overs.flat(), ...innings2Overs.flat()]
}

/**
 * Idempotently populate `nz-vs-pak-t20-completed` with a deterministic simulated
 * T20 delivery history using the exact same `startMatchInTx` and `recordDeliveryInTx`
 * domain logic as live simulation.
 *
 * Transaction & recovery strategy:
 * - Runs inside one outer `BEGIN IMMEDIATE` transaction (atomic all-or-nothing).
 * - If interrupted or invalid, SQLite rolls back completely leaving 0 partial balls.
 * - Never emits live events to `matchEventBus` (returned `pendingEvents` are discarded).
 */
export function seedCompletedFixture(db, options = {}) {
  const tx = db.transaction(() => {
    const match = db
      .prepare('SELECT id FROM matches WHERE id = ?')
      .get(COMPLETED_FIXTURE_MATCH_ID)
    if (!match) {
      return { seededCompletedFixture: false, reason: 'match_missing' }
    }

    const existingCount = db
      .prepare('SELECT COUNT(*) AS count FROM deliveries WHERE match_id = ?')
      .get(COMPLETED_FIXTURE_MATCH_ID).count

    if (existingCount > 0) {
      return { seededCompletedFixture: false, reason: 'already_populated', deliveryCount: existingCount }
    }

    // Reset shell metadata cleanly (also recovers Milestone 1 DBs where completed match had 0 balls)
    db.prepare('DELETE FROM match_events WHERE match_id = ?').run(COMPLETED_FIXTURE_MATCH_ID)
    db.prepare(
      `UPDATE matches
       SET status = 'upcoming',
           toss_winner_side = 'A',
           toss_decision = 'bat',
           current_innings = 1,
           target_runs = NULL,
           winner_side = NULL,
           result_summary = NULL,
           last_event_seq = 0
       WHERE id = ?`,
    ).run(COMPLETED_FIXTURE_MATCH_ID)
    db.prepare(
      `UPDATE innings
       SET status = 'pending', target_runs = NULL, started_at = NULL, ended_at = NULL
       WHERE match_id = ?`,
    ).run(COMPLETED_FIXTURE_MATCH_ID)

    startMatchInTx(db, COMPLETED_FIXTURE_MATCH_ID, {
      tossWinnerSide: 'A',
      tossDecision: 'bat',
    })

    const deliveries = options.deliveriesOverride ?? buildCompletedFixtureDeliveries()
    let lastResult = null
    for (const spec of deliveries) {
      lastResult = recordDeliveryInTx(db, COMPLETED_FIXTURE_MATCH_ID, {
        mode: 'manual',
        ...spec,
      })
    }

    if (!lastResult || lastResult.match.status !== 'completed') {
      throw new Error(
        `Completed seed fixture '${COMPLETED_FIXTURE_MATCH_ID}' did not reach completed status (got '${lastResult?.match?.status ?? 'none'}').`,
      )
    }

    return {
      seededCompletedFixture: true,
      deliveryCount: deliveries.length,
      targetRuns: lastResult.match.targetRuns,
      winnerSide: lastResult.match.winnerSide,
      resultSummary: lastResult.match.resultSummary,
    }
  })

  return tx.immediate()
}
