import { recordDelivery, restartDemoMatchCycle, startMatch } from './matchService.js'

export const DEMO_MATCH_ID = 'demo'
export const DEFAULT_DEMO_INTERVAL_MS = 2500

const DEMO_FIXTURE = Object.freeze({
  id: DEMO_MATCH_ID,
  title: 'India vs England — Always-Live T20 Demo',
  format: 'T20',
  total_overs: 20,
  venue: 'Narendra Modi Stadium, Ahmedabad',
  scheduled_at: '2026-12-27T12:00:00.000Z',
  status: 'live',
  is_simulated: 1,
  simulation_label: 'Always-Live Simulated Demo',
  team_a_name: 'India',
  team_a_short: 'IND',
  team_b_name: 'England',
  team_b_short: 'ENG',
  toss_winner_side: 'A',
  toss_decision: 'bat',
  current_innings: 1,
  playersA: [
    ['Y. Jaiswal', 'batter'],
    ['R. Sharma', 'batter'],
    ['V. Kohli', 'batter'],
    ['S. Yadav', 'batter'],
    ['R. Pant', 'wicketkeeper'],
    ['H. Pandya', 'all_rounder'],
    ['R. Jadeja', 'all_rounder'],
    ['A. Patel', 'all_rounder'],
    ['K. Yadav', 'bowler'],
    ['J. Bumrah', 'bowler'],
    ['A. Singh', 'bowler'],
  ],
  playersB: [
    ['P. Salt', 'wicketkeeper'],
    ['J. Buttler', 'batter'],
    ['W. Jacks', 'all_rounder'],
    ['H. Brook', 'batter'],
    ['L. Livingstone', 'all_rounder'],
    ['S. Curran', 'all_rounder'],
    ['M. Ali', 'all_rounder'],
    ['J. Archer', 'bowler'],
    ['A. Rashid', 'bowler'],
    ['M. Wood', 'bowler'],
    ['R. Topley', 'bowler'],
  ],
})

/**
 * Idempotently ensure the always-live `demo` simulated match, innings, and squads exist.
 * Never modifies existing matches or deletes historical data.
 */
export function ensureDemoMatch(db) {
  const existing = db.prepare('SELECT id FROM matches WHERE id = ?').get(DEMO_MATCH_ID)
  if (existing) {
    return { created: false, matchId: DEMO_MATCH_ID }
  }

  const tx = db.transaction(() => {
    const inserted = db
      .prepare(
        `INSERT OR IGNORE INTO matches (
           id, title, format, total_overs, venue, scheduled_at, status,
           is_simulated, simulation_label,
           team_a_name, team_a_short, team_b_name, team_b_short,
           toss_winner_side, toss_decision, current_innings
         ) VALUES (
           @id, @title, @format, @total_overs, @venue, @scheduled_at, @status,
           @is_simulated, @simulation_label,
           @team_a_name, @team_a_short, @team_b_name, @team_b_short,
           @toss_winner_side, @toss_decision, @current_innings
         )`,
      )
      .run(DEMO_FIXTURE)

    const insertInnings = db.prepare(
      `INSERT OR IGNORE INTO innings (
         match_id, innings_number, batting_team_side, bowling_team_side, status, started_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    const ts = new Date().toISOString()
    insertInnings.run(DEMO_MATCH_ID, 1, 'A', 'B', 'in_progress', ts)
    insertInnings.run(DEMO_MATCH_ID, 2, 'B', 'A', 'pending', null)

    const insertPlayer = db.prepare(
      `INSERT OR IGNORE INTO players (match_id, team_side, name, role, batting_order)
       VALUES (?, ?, ?, ?, ?)`,
    )
    DEMO_FIXTURE.playersA.forEach(([name, role], idx) => {
      insertPlayer.run(DEMO_MATCH_ID, 'A', name, role, idx + 1)
    })
    DEMO_FIXTURE.playersB.forEach(([name, role], idx) => {
      insertPlayer.run(DEMO_MATCH_ID, 'B', name, role, idx + 1)
    })

    return inserted.changes > 0
  })

  const created = tx.immediate()
  return { created, matchId: DEMO_MATCH_ID }
}

/**
 * Create the single-instance looping ball simulator driving match `demo`.
 *
 * Guarantees:
 * - Generates at least one ball every `intervalMs` (default 2500ms, <= 3000ms).
 * - Uses normal `recordDelivery` / `startMatch` / `restartDemoMatchCycle` services.
 * - Single-instance `running` guard prevents duplicate timers.
 * - Stops cleanly on `stop()` (called during SIGINT/SIGTERM shutdown).
 * - Shares SQLite's synchronous immediate transaction cleanly with manual admin simulation.
 */
export function createDemoSimulator({
  db,
  matchEventBus,
  intervalMs = DEFAULT_DEMO_INTERVAL_MS,
  rng = Math.random,
} = {}) {
  let timer = null
  let running = false
  let cycleIndex = 0
  let ticks = 0
  let restarts = 0

  function tick() {
    if (!running || !db || !db.open) return

    try {
      const row = db
        .prepare('SELECT id, status, is_simulated FROM matches WHERE id = ?')
        .get(DEMO_MATCH_ID)

      if (!row) {
        ensureDemoMatch(db)
        return
      }
      if (row.is_simulated !== 1) {
        return
      }

      if (row.status === 'upcoming') {
        startMatch(db, DEMO_MATCH_ID, { tossWinnerSide: 'A', tossDecision: 'bat' }, { matchEventBus })
        ticks += 1
        return
      }

      if (row.status === 'completed') {
        cycleIndex += 1
        const tossWinnerSide = cycleIndex % 2 === 0 ? 'A' : 'B'
        const tossDecision = cycleIndex % 2 === 0 ? 'bat' : 'bowl'
        restartDemoMatchCycle(db, DEMO_MATCH_ID, {
          tossWinnerSide,
          tossDecision,
          matchEventBus,
        })
        restarts += 1
        ticks += 1
        return
      }

      recordDelivery(db, DEMO_MATCH_ID, { mode: 'random' }, { matchEventBus, rng })
      ticks += 1
    } catch (err) {
      if (running) {
        console.error(
          JSON.stringify({
            event: 'demo_simulator_tick_error',
            matchId: DEMO_MATCH_ID,
            message: err instanceof Error ? err.message : String(err),
          }),
        )
      }
    }
  }

  function start() {
    if (running) return { started: false, reason: 'already_running' }
    ensureDemoMatch(db)
    running = true
    timer = setInterval(tick, intervalMs)
    timer.unref?.()
    console.log(
      JSON.stringify({
        event: 'demo_simulator_started',
        matchId: DEMO_MATCH_ID,
        intervalMs,
      }),
    )
    return { started: true, matchId: DEMO_MATCH_ID, intervalMs }
  }

  function stop() {
    if (!running && !timer) return
    running = false
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    console.log(
      JSON.stringify({
        event: 'demo_simulator_stopped',
        matchId: DEMO_MATCH_ID,
        ticks,
        restarts,
      }),
    )
  }

  function getStats() {
    return {
      running,
      matchId: DEMO_MATCH_ID,
      intervalMs,
      ticks,
      restarts,
    }
  }

  return {
    start,
    stop,
    tick,
    getStats,
  }
}
