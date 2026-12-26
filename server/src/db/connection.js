import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

/**
 * Open a SQLite database using better-sqlite3 with production-safe PRAGMAs.
 * Ensures the parent directory exists for file-backed databases.
 */
export function openDatabase(databasePath) {
  if (!databasePath || typeof databasePath !== 'string') {
    throw new Error('openDatabase requires a non-empty databasePath string.')
  }

  if (databasePath !== ':memory:') {
    const dir = path.dirname(databasePath)
    fs.mkdirSync(dir, { recursive: true })
  }

  const db = new Database(databasePath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  db.pragma('synchronous = NORMAL')

  return db
}

/**
 * Lightweight connectivity check for /api/ready.
 */
export function checkDatabaseReady(db) {
  const row = db.prepare('SELECT 1 AS ok').get()
  const journalMode = db.pragma('journal_mode', { simple: true })
  const foreignKeys = db.pragma('foreign_keys', { simple: true })
  return {
    ok: row?.ok === 1,
    journalMode,
    foreignKeys: foreignKeys === 1,
  }
}
