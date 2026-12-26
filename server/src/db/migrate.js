import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config/env.js'
import { openDatabase } from './connection.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = path.join(__dirname, 'migrations')

/**
 * Run all unapplied `.sql` migrations in lexical order.
 * Safe and idempotent to call on every server boot.
 */
export function runMigrations(db, migrationsDir = MIGRATIONS_DIR) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `)

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()

  const appliedRows = db.prepare('SELECT version FROM schema_migrations').all()
  const appliedSet = new Set(appliedRows.map((row) => row.version))

  const newlyApplied = []

  const applyOne = db.transaction((version, sql) => {
    db.exec(sql)
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version)
  })

  for (const file of files) {
    if (appliedSet.has(file)) continue
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8')
    applyOne(file, sql)
    newlyApplied.push(file)
  }

  const currentVersion =
    db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get()
      ?.version ?? null

  return { newlyApplied, currentVersion, totalApplied: appliedSet.size + newlyApplied.length }
}

export function getMigrationStatus(db) {
  const exists = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get()
  if (!exists) {
    return { currentVersion: null, appliedCount: 0 }
  }
  const row = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .get()
  const count = db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()
  return {
    currentVersion: row?.version ?? null,
    appliedCount: count?.count ?? 0,
  }
}

// Allow CLI execution: `npm --prefix server run migrate`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const config = loadConfig()
  const db = openDatabase(config.databasePath)
  try {
    const result = runMigrations(db)
    console.log(
      JSON.stringify({
        action: 'migrate',
        databasePath: config.databasePath,
        ...result,
      }),
    )
  } finally {
    db.close()
  }
}
