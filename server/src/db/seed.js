import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config/env.js'
import { openDatabase } from './connection.js'
import { runMigrations } from './migrate.js'
import { ensureDemoMatch } from '../services/demoSimulator.js'
import { seedCompletedFixture } from './seedFixtures.js'

/**
 * Baseline simulated T20 seed fixtures (3 matches: 1 live, 1 upcoming, 1 completed).
 * All matches are explicitly flagged `is_simulated = 1` and labeled as simulated demos.
 * Note: Ball-by-ball deliveries and scoreboard calculations are handled by Milestone 3.
 */
const SEED_MATCHES = [
  {
    id: 'ind-vs-aus-t20-live',
    title: 'India vs Australia — T20 Demo Series (1st Match)',
    format: 'T20',
    total_overs: 20,
    venue: 'M. Chinnaswamy Stadium, Bengaluru',
    scheduled_at: '2026-12-27T13:30:00.000Z',
    status: 'live',
    is_simulated: 1,
    simulation_label: 'Simulated Demo Match — Live',
    team_a_name: 'India',
    team_a_short: 'IND',
    team_b_name: 'Australia',
    team_b_short: 'AUS',
    toss_winner_side: 'A',
    toss_decision: 'bat',
    current_innings: 1,
    target_runs: null,
    winner_side: null,
    result_summary: null,
    innings: [
      { innings_number: 1, batting_team_side: 'A', bowling_team_side: 'B', status: 'in_progress' },
      { innings_number: 2, batting_team_side: 'B', bowling_team_side: 'A', status: 'pending' },
    ],
    playersA: [
      ['R. Sharma', 'batter'],
      ['S. Gill', 'batter'],
      ['V. Kohli', 'batter'],
      ['S. Yadav', 'batter'],
      ['K. L. Rahul', 'wicketkeeper'],
      ['H. Pandya', 'all_rounder'],
      ['R. Jadeja', 'all_rounder'],
      ['A. Patel', 'all_rounder'],
      ['K. Yadav', 'bowler'],
      ['J. Bumrah', 'bowler'],
      ['M. Siraj', 'bowler'],
    ],
    playersB: [
      ['T. Head', 'batter'],
      ['M. Marsh', 'all_rounder'],
      ['S. Smith', 'batter'],
      ['G. Maxwell', 'all_rounder'],
      ['M. Stoinis', 'all_rounder'],
      ['J. Inglis', 'wicketkeeper'],
      ['T. David', 'batter'],
      ['P. Cummins', 'bowler'],
      ['M. Starc', 'bowler'],
      ['A. Zampa', 'bowler'],
      ['J. Hazlewood', 'bowler'],
    ],
  },
  {
    id: 'eng-vs-sa-t20-upcoming',
    title: 'England vs South Africa — T20 Demo Series (2nd Match)',
    format: 'T20',
    total_overs: 20,
    venue: 'Lord’s Cricket Ground, London',
    scheduled_at: '2026-12-28T18:00:00.000Z',
    status: 'upcoming',
    is_simulated: 1,
    simulation_label: 'Simulated Demo Match — Upcoming',
    team_a_name: 'England',
    team_a_short: 'ENG',
    team_b_name: 'South Africa',
    team_b_short: 'SA',
    toss_winner_side: null,
    toss_decision: null,
    current_innings: 1,
    target_runs: null,
    winner_side: null,
    result_summary: null,
    innings: [
      { innings_number: 1, batting_team_side: 'A', bowling_team_side: 'B', status: 'pending' },
      { innings_number: 2, batting_team_side: 'B', bowling_team_side: 'A', status: 'pending' },
    ],
    playersA: [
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
    playersB: [
      ['Q. de Kock', 'wicketkeeper'],
      ['R. Hendricks', 'batter'],
      ['A. Markram', 'batter'],
      ['H. Klaasen', 'batter'],
      ['D. Miller', 'batter'],
      ['T. Stubbs', 'batter'],
      ['M. Jansen', 'all_rounder'],
      ['K. Maharaj', 'bowler'],
      ['K. Rabada', 'bowler'],
      ['A. Nortje', 'bowler'],
      ['T. Shamsi', 'bowler'],
    ],
  },
  {
    id: 'nz-vs-pak-t20-completed',
    title: 'New Zealand vs Pakistan — T20 Demo Series (Fixture Archive)',
    format: 'T20',
    total_overs: 20,
    venue: 'Eden Park, Auckland',
    scheduled_at: '2026-12-25T06:00:00.000Z',
    status: 'completed',
    is_simulated: 1,
    simulation_label: 'Simulated Demo Match — Completed',
    team_a_name: 'New Zealand',
    team_a_short: 'NZ',
    team_b_name: 'Pakistan',
    team_b_short: 'PAK',
    toss_winner_side: 'A',
    toss_decision: 'bat',
    current_innings: 2,
    target_runs: null,
    winner_side: null,
    result_summary: null,
    innings: [
      { innings_number: 1, batting_team_side: 'A', bowling_team_side: 'B', status: 'completed' },
      { innings_number: 2, batting_team_side: 'B', bowling_team_side: 'A', status: 'completed' },
    ],
    playersA: [
      ['F. Allen', 'batter'],
      ['D. Conway', 'wicketkeeper'],
      ['K. Williamson', 'batter'],
      ['D. Mitchell', 'all_rounder'],
      ['G. Phillips', 'all_rounder'],
      ['M. Chapman', 'batter'],
      ['M. Santner', 'all_rounder'],
      ['T. Southee', 'bowler'],
      ['M. Henry', 'bowler'],
      ['L. Ferguson', 'bowler'],
      ['I. Sodhi', 'bowler'],
    ],
    playersB: [
      ['M. Rizwan', 'wicketkeeper'],
      ['B. Azam', 'batter'],
      ['F. Zaman', 'batter'],
      ['I. Ahmed', 'all_rounder'],
      ['S. Khan', 'all_rounder'],
      ['I. Wasim', 'all_rounder'],
      ['A. Ali', 'batter'],
      ['S. Afridi', 'bowler'],
      ['N. Shah', 'bowler'],
      ['H. Rauf', 'bowler'],
      ['Z. Khan', 'bowler'],
    ],
  },
]

/**
 * Idempotently seed the 3 simulated demo T20 matches, squads, and innings rows.
 */
export function seedDatabase(db) {
  const insertMatch = db.prepare(`
    INSERT OR IGNORE INTO matches (
      id, title, format, total_overs, venue, scheduled_at, status,
      is_simulated, simulation_label,
      team_a_name, team_a_short, team_b_name, team_b_short,
      toss_winner_side, toss_decision, current_innings,
      target_runs, winner_side, result_summary
    ) VALUES (
      @id, @title, @format, @total_overs, @venue, @scheduled_at, @status,
      @is_simulated, @simulation_label,
      @team_a_name, @team_a_short, @team_b_name, @team_b_short,
      @toss_winner_side, @toss_decision, @current_innings,
      @target_runs, @winner_side, @result_summary
    )
  `)

  const insertInnings = db.prepare(`
    INSERT OR IGNORE INTO innings (
      match_id, innings_number, batting_team_side, bowling_team_side, status
    ) VALUES (
      @match_id, @innings_number, @batting_team_side, @bowling_team_side, @status
    )
  `)

  const insertPlayer = db.prepare(`
    INSERT OR IGNORE INTO players (
      match_id, team_side, name, role, batting_order
    ) VALUES (
      @match_id, @team_side, @name, @role, @batting_order
    )
  `)

  let insertedMatches = 0

  const seedTx = db.transaction(() => {
    for (const match of SEED_MATCHES) {
      const result = insertMatch.run(match)
      if (result.changes > 0) insertedMatches += 1

      for (const inn of match.innings) {
        insertInnings.run({ match_id: match.id, ...inn })
      }

      match.playersA.forEach(([name, role], idx) => {
        insertPlayer.run({
          match_id: match.id,
          team_side: 'A',
          name,
          role,
          batting_order: idx + 1,
        })
      })

      match.playersB.forEach(([name, role], idx) => {
        insertPlayer.run({
          match_id: match.id,
          team_side: 'B',
          name,
          role,
          batting_order: idx + 1,
        })
      })
    }
  })

  seedTx()

  const completedFixture = seedCompletedFixture(db)
  const demoMatch = ensureDemoMatch(db)

  const totalMatches = db.prepare('SELECT COUNT(*) AS count FROM matches').get().count
  const totalPlayers = db.prepare('SELECT COUNT(*) AS count FROM players').get().count
  const totalInnings = db.prepare('SELECT COUNT(*) AS count FROM innings').get().count
  const totalDeliveries = db.prepare('SELECT COUNT(*) AS count FROM deliveries').get().count

  return {
    insertedMatches,
    totalMatches,
    totalPlayers,
    totalInnings,
    totalDeliveries,
    completedFixture,
    demoMatch,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const config = loadConfig()
  const db = openDatabase(config.databasePath)
  try {
    runMigrations(db)
    const result = seedDatabase(db)
    console.log(
      JSON.stringify({
        action: 'seed',
        databasePath: config.databasePath,
        ...result,
      }),
    )
  } finally {
    db.close()
  }
}
