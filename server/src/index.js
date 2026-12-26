import http from 'node:http'
import { createApp } from './app.js'
import { loadConfig } from './config/env.js'
import { openDatabase } from './db/connection.js'
import { runMigrations } from './db/migrate.js'
import { provisionAdmin } from './services/adminProvisioner.js'

const HOST = '0.0.0.0'
const SHUTDOWN_TIMEOUT_MS = 10_000

let db = null
let server = null
let dbClosed = false
let shuttingDown = false
let finalized = false

function closeDbSafely() {
  if (!db || dbClosed) return
  dbClosed = true
  try {
    if (db.open) db.close()
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'db_close_error',
        message: err instanceof Error ? err.message : String(err),
      }),
    )
  }
}

function finalizeShutdown(exitCode, forceTimer) {
  if (finalized) return
  finalized = true
  if (forceTimer) clearTimeout(forceTimer)
  closeDbSafely()
  process.exit(exitCode)
}

function handleStartupFailure(event, err) {
  if (finalized) return
  finalized = true
  console.error(
    JSON.stringify({
      event,
      code: err?.code ?? null,
      message: err instanceof Error ? err.message : String(err),
    }),
  )
  closeDbSafely()
  process.exit(1)
}

function shutdown(signal) {
  if (shuttingDown || finalized) return
  shuttingDown = true

  console.log(JSON.stringify({ event: 'server_stopping', signal }))

  if (!server || !server.listening) {
    finalizeShutdown(0, null)
    return
  }

  const forceTimer = setTimeout(() => {
    if (finalized) return
    console.error(
      JSON.stringify({
        event: 'shutdown_timeout',
        signal,
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
      }),
    )
    server.closeAllConnections?.()
    finalizeShutdown(1, null)
  }, SHUTDOWN_TIMEOUT_MS)
  forceTimer.unref()

  server.close((err) => {
    if (err) {
      console.error(
        JSON.stringify({
          event: 'server_close_error',
          message: err.message,
        }),
      )
    }
    finalizeShutdown(err ? 1 : 0, forceTimer)
  })

  server.closeIdleConnections?.()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

async function start() {
  try {
    const config = loadConfig()
    db = openDatabase(config.databasePath)
    const migrationResult = runMigrations(db)
    await provisionAdmin(db, config.adminBootstrap)
    const app = createApp({ db, config })

    server = http.createServer(app)

    server.on('error', (err) => {
      if (shuttingDown) {
        console.error(
          JSON.stringify({
            event: 'server_error_during_shutdown',
            code: err?.code ?? null,
            message: err.message,
          }),
        )
        return
      }
      handleStartupFailure('server_error', err)
    })

    server.listen(config.port, HOST, () => {
      console.log(
        JSON.stringify({
          event: 'server_started',
          host: HOST,
          port: config.port,
          nodeEnv: config.nodeEnv,
          databasePath: config.databasePath,
          migrationVersion: migrationResult.currentVersion,
          geminiConfigured: Boolean(config.geminiApiKey),
        }),
      )
    })
  } catch (err) {
    handleStartupFailure('startup_failed', err)
  }
}

start()
