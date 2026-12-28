import assert from 'node:assert/strict'
import http from 'node:http'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'

let server
let db
let baseUrl

beforeEach(async () => {
  const config = parseEnv({ NODE_ENV: 'test', DATABASE_PATH: ':memory:' })
  db = openDatabase(':memory:')
  runMigrations(db)
  const app = createApp({ db, config })
  server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve))
  }
  if (db) db.close()
})

describe('Express app baseline endpoints', () => {
  it('GET /api/health returns exact {"status":"ok"} contract', async () => {
    const res = await fetch(`${baseUrl}/api/health`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body, { status: 'ok' })
    assert.deepEqual(Object.keys(body), ['status'])
  })

  it('GET /api/ready reports database connectivity and applied migrations', async () => {
    const res = await fetch(`${baseUrl}/api/ready`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.status, 'ready')
    assert.equal(body.database.ok, true)
    assert.equal(body.database.foreignKeys, true)
    assert.equal(body.migrations.currentVersion, '003_demo_cycles_and_history.sql')
  })

  it('returns 404 JSON for unknown /api routes', async () => {
    const res = await fetch(`${baseUrl}/api/does-not-exist`)
    assert.equal(res.status, 404)
    const body = await res.json()
    assert.equal(body.error, 'Not Found')
  })

  it('returns 400 JSON for malformed JSON request bodies', async () => {
    const res = await fetch(`${baseUrl}/api/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"bad":',
    })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error, 'Bad Request')
  })
})
