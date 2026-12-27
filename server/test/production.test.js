import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'

const cleanupTasks = []

async function startTestServer({ env = {}, appOptions = {} } = {}) {
  const config = parseEnv({
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    JWT_SECRET: 'test-production-readiness-jwt-secret-32chars',
    ...env,
  })
  const db = openDatabase(':memory:')
  runMigrations(db)
  const app = createApp({ db, config, options: appOptions })
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  cleanupTasks.push(async () => {
    await new Promise((resolve) => server.close(resolve))
    db.close()
  })

  return { app, db, config, server, baseUrl }
}

function makeTempDist() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-dist-'))
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    '<!doctype html><html><head><title>Krikbuzz Live Test</title></head><body><div id="root"></div></body></html>',
  )
  fs.writeFileSync(path.join(dir, 'assets', 'app-abc123.js'), 'console.log("ok")')
  fs.writeFileSync(path.join(dir, 'theme-init.js'), 'document.documentElement.dataset.theme="light"')
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=should-not-be-served')
  const outsideFile = path.join(path.dirname(dir), `outside-${path.basename(dir)}.txt`)
  fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET')

  cleanupTasks.push(async () => {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(outsideFile, { force: true })
  })

  return { dir, outsideFileName: path.basename(outsideFile) }
}

function rawHttpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      let body = ''
      res.on('data', (chunk) => {
        body += chunk.toString()
      })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const task = cleanupTasks.pop()
    await task()
  }
})

describe('Production frontend serving, CSP, proxy trust & ws-ticket ordering', () => {
  it('serves built assets, SPA fallback routes, narrow CSP headers, and preserves /api/health & JSON 404', async () => {
    const { dir } = makeTempDist()
    const { baseUrl } = await startTestServer({
      appOptions: { serveStatic: true, clientDistDir: dir },
    })

    // Exact /api/health preserved
    const healthRes = await fetch(`${baseUrl}/api/health`)
    assert.equal(healthRes.status, 200)
    assert.deepEqual(await healthRes.json(), { status: 'ok' })

    // Unknown /api/* still returns JSON 404, not index.html
    const api404 = await fetch(`${baseUrl}/api/nonexistent`)
    assert.equal(api404.status, 404)
    const api404Body = await api404.json()
    assert.equal(api404Body.error, 'Not Found')

    // Hashed asset served with immutable cache header
    const assetRes = await fetch(`${baseUrl}/assets/app-abc123.js`)
    assert.equal(assetRes.status, 200)
    assert.match(assetRes.headers.get('cache-control') || '', /immutable/)
    assert.match(await assetRes.text(), /console\.log/)

    // Non-hashed script served with no-cache
    const themeInitRes = await fetch(`${baseUrl}/theme-init.js`)
    assert.equal(themeInitRes.status, 200)
    assert.equal(themeInitRes.headers.get('cache-control'), 'no-cache')

    // SPA routes serve index.html with narrow CSP
    for (const spaPath of ['/', '/auth', '/matches', '/matches/ind-vs-aus-t20-live', '/leaderboard']) {
      const res = await fetch(`${baseUrl}${spaPath}`)
      assert.equal(res.status, 200, `Expected 200 for ${spaPath}`)
      assert.match(res.headers.get('content-type') || '', /text\/html/)
      assert.equal(res.headers.get('cache-control'), 'no-cache')
      assert.match(await res.text(), /Krikbuzz Live Test/)

      const csp = res.headers.get('content-security-policy') || ''
      assert.match(csp, /default-src 'self'/)
      assert.match(csp, /script-src 'self'/)
      assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/)
      assert.match(csp, /style-src 'self' https:\/\/fonts\.googleapis\.com/)
      assert.match(csp, /font-src 'self' https:\/\/fonts\.gstatic\.com/)
      assert.match(csp, /frame-ancestors 'none'/)
    }

    // Missing asset returns JSON 404 (not SPA HTML)
    const missingAsset = await fetch(`${baseUrl}/assets/missing.js`)
    assert.equal(missingAsset.status, 404)
    assert.match(missingAsset.headers.get('content-type') || '', /application\/json/)

    // Dotfile ignored
    const dotfile = await fetch(`${baseUrl}/.env`)
    assert.equal(dotfile.status, 404)

    // Plain HTTP GET to /ws returns JSON 426 Upgrade Required (never SPA HTML)
    const wsHttp = await fetch(`${baseUrl}/ws`)
    assert.equal(wsHttp.status, 426)
    assert.match(wsHttp.headers.get('content-type') || '', /application\/json/)
  })

  it('blocks raw, encoded, backslash, and null-byte path traversal outside client/dist', async () => {
    const { dir, outsideFileName } = makeTempDist()
    const { server } = await startTestServer({
      appOptions: { serveStatic: true, clientDistDir: dir },
    })
    const { port } = server.address()

    for (const badPath of [
      `/%2e%2e/${outsideFileName}`,
      `/assets/..%2f..%2f${outsideFileName}`,
      `/%5c..%5c${outsideFileName}`,
      `/index.html%00.js`,
    ]) {
      const res = await rawHttpGet(port, badPath)
      assert.ok([400, 403, 404].includes(res.status), `Expected 400/403/404 for ${badPath}, got ${res.status}`)
      assert.doesNotMatch(res.body, /OUTSIDE_SECRET/)
    }
  })

  it('handles missing frontend build gracefully without breaking /api/health', async () => {
    const missingDir = path.join(os.tmpdir(), `krikbuzz-missing-dist-${Date.now()}`)
    const { baseUrl } = await startTestServer({
      appOptions: { serveStatic: true, clientDistDir: missingDir },
    })

    const healthRes = await fetch(`${baseUrl}/api/health`)
    assert.equal(healthRes.status, 200)
    assert.deepEqual(await healthRes.json(), { status: 'ok' })

    const pageRes = await fetch(`${baseUrl}/leaderboard`)
    assert.equal(pageRes.status, 503)
    const body = await pageRes.json()
    assert.equal(body.error, 'Service Unavailable')
  })

  it('prevents unauthenticated ws-ticket floods from consuming an authenticated user quota', async () => {
    const { baseUrl } = await startTestServer({
      appOptions: {
        auth: {
          bcryptRounds: 4,
          rateLimits: {
            wsTicket: { windowMs: 60_000, maxRequests: 2 },
          },
        },
      },
    })

    // Flood 5 unauthenticated requests -> all 401, zero quota consumed
    for (let i = 0; i < 5; i += 1) {
      const unauth = await fetch(`${baseUrl}/api/auth/ws-ticket`, { method: 'POST' })
      assert.equal(unauth.status, 401)
    }

    // Sign up user and verify full quota (2 tickets) is still available
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'ticket-fan@example.com',
        name: 'Ticket Fan',
        password: 'strong-password-123',
      }),
    })
    assert.equal(signupRes.status, 201)
    const { token } = await signupRes.json()

    const t1 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(t1.status, 200)

    const t2 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(t2.status, 200)

    // 3rd ticket hits user-scoped rate limit (429)
    const t3 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(t3.status, 429)
  })
})
