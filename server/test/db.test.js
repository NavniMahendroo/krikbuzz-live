import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { checkDatabaseReady, openDatabase } from '../src/db/connection.js'
import { getMigrationStatus, runMigrations } from '../src/db/migrate.js'
import { seedDatabase } from '../src/db/seed.js'

const tempDirs = []

function makeTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-db-test-'))
  tempDirs.push(dir)
  return path.join(dir, 'test.sqlite')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('better-sqlite3 Node 26 smoke test & schema integrity', () => {
  it('opens a file-backed SQLite DB in WAL mode with foreign keys enabled', () => {
    const dbPath = makeTempDbPath()
    const db = openDatabase(dbPath)
    try {
      const status = checkDatabaseReady(db)
      assert.equal(status.ok, true)
      assert.equal(status.journalMode, 'wal')
      assert.equal(status.foreignKeys, true)
      assert.ok(fs.existsSync(dbPath))
    } finally {
      db.close()
    }
  })

  it('runs migrations idempotently and enforces schema constraints', () => {
    const dbPath = makeTempDbPath()
    const db = openDatabase(dbPath)
    try {
      const first = runMigrations(db)
      assert.equal(first.newlyApplied.length, 3)
      assert.equal(first.currentVersion, '003_demo_cycles_and_history.sql')

      const second = runMigrations(db)
      assert.equal(second.newlyApplied.length, 0)
      assert.equal(second.currentVersion, '003_demo_cycles_and_history.sql')
      assert.deepEqual(getMigrationStatus(db), {
        currentVersion: '003_demo_cycles_and_history.sql',
        appliedCount: 3,
      })

      // Seed user & match for constraint tests
      db.prepare(
        "INSERT INTO users (email, name, password_hash, role) VALUES ('fan@test.com', 'Fan', 'hash', 'fan')",
      ).run()
      const userId = db.prepare("SELECT id FROM users WHERE email = 'fan@test.com'").get().id

      seedDatabase(db)

      // Foreign key enforcement
      assert.throws(() => {
        db.prepare(
          "INSERT INTO predictions (user_id, match_id, innings_number, over_number, bucket) VALUES (?, 'missing-match', 1, 1, '0-5')",
        ).run(userId)
      }, /FOREIGN KEY/)

      // Exact prediction bucket CHECK constraint ('0-5', '6-10', '11+')
      assert.throws(() => {
        db.prepare(
          "INSERT INTO predictions (user_id, match_id, innings_number, over_number, bucket) VALUES (?, 'ind-vs-aus-t20-live', 1, 1, '1-6')",
        ).run(userId)
      }, /CHECK/)

      // Valid prediction succeeds and duplicate (user, match, innings, over) is rejected
      db.prepare(
        "INSERT INTO predictions (user_id, match_id, innings_number, over_number, bucket) VALUES (?, 'ind-vs-aus-t20-live', 1, 1, '6-10')",
      ).run(userId)
      assert.throws(() => {
        db.prepare(
          "INSERT INTO predictions (user_id, match_id, innings_number, over_number, bucket) VALUES (?, 'ind-vs-aus-t20-live', 1, 1, '11+')",
        ).run(userId)
      }, /UNIQUE/)

      // Invalid scoring value rejected (only 0, 3, 10 allowed)
      assert.throws(() => {
        db.prepare('UPDATE predictions SET points_awarded = 5 WHERE user_id = ?').run(userId)
      }, /CHECK/)
    } finally {
      db.close()
    }
  })

  it('seeds 4 labeled simulated T20 matches (always-live demo, live, upcoming, completed) idempotently', () => {
    const dbPath = makeTempDbPath()
    const db = openDatabase(dbPath)
    try {
      runMigrations(db)
      const firstSeed = seedDatabase(db)
      assert.equal(firstSeed.insertedMatches, 3)
      assert.equal(firstSeed.demoMatch.created, true)
      assert.equal(firstSeed.totalMatches, 4)
      assert.equal(firstSeed.totalInnings, 8)
      assert.equal(firstSeed.totalPlayers, 88)

      const secondSeed = seedDatabase(db)
      assert.equal(secondSeed.insertedMatches, 0)
      assert.equal(secondSeed.demoMatch.created, false)
      assert.equal(secondSeed.totalMatches, 4)
      assert.equal(secondSeed.totalInnings, 8)
      assert.equal(secondSeed.totalPlayers, 88)

      const rows = db.prepare('SELECT id, format, status, is_simulated FROM matches').all()
      const statuses = rows.map((r) => r.status).sort()
      assert.deepEqual(statuses, ['completed', 'live', 'live', 'upcoming'])
      assert.ok(rows.some((r) => r.id === 'demo'))
      assert.ok(rows.every((r) => r.format === 'T20' && r.is_simulated === 1))
    } finally {
      db.close()
    }
  })
})
