import assert from 'node:assert/strict'
import http from 'node:http'
import { afterEach, beforeEach, describe, it } from 'node:test'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { parseEnv } from '../src/config/env.js'
import { openDatabase } from '../src/db/connection.js'
import { runMigrations } from '../src/db/migrate.js'
import { provisionAdmin } from '../src/services/adminProvisioner.js'
import {
  DEFAULT_BCRYPT_ROUNDS,
  JWT_AUDIENCE,
  JWT_ISSUER,
  getDummyPasswordHash,
  hashPassword,
  resolveJwtSecret,
  verifyPassword,
} from '../src/services/authService.js'

const TEST_JWT_SECRET = 'test-only-synthetic-secret-key-at-least-32-chars'
const TEST_BCRYPT_ROUNDS = 4

async function createTestServer({ jwtSecret = TEST_JWT_SECRET, rateLimits, registerRoutes } = {}) {
  const config = parseEnv({
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    JWT_SECRET: jwtSecret,
    JWT_EXPIRES_IN: '1h',
  })
  const db = openDatabase(':memory:')
  runMigrations(db)

  const app = createApp({
    db,
    config,
    options: {
      auth: {
        bcryptRounds: TEST_BCRYPT_ROUNDS,
        rateLimits: rateLimits ?? {
          signup: { windowMs: 60_000, maxRequests: 100 },
          login: { windowMs: 60_000, maxRequests: 100 },
        },
      },
      registerRoutes,
    },
  })

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  return {
    db,
    config,
    app,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve))
      db.close()
    },
  }
}

describe('Auth service primitives (bcrypt + JWT + ephemeral secret)', () => {
  it('hashes with default bcrypt rounds on Node 26 and never matches wrong password', async () => {
    const hash = await hashPassword('CricketMatch2026!', DEFAULT_BCRYPT_ROUNDS)
    assert.ok(hash.startsWith('$2b$12$'))
    assert.equal(await verifyPassword('CricketMatch2026!', hash), true)
    assert.equal(await verifyPassword('WrongPassword!', hash), false)
  })

  it('rejects passwords exceeding 72 UTF-8 bytes (including multi-byte characters)', async () => {
    const ascii73 = 'x'.repeat(73)
    const multiByteOver72 = '🏏'.repeat(19) // 19 * 4 = 76 bytes UTF-8
    await assert.rejects(() => hashPassword(ascii73, TEST_BCRYPT_ROUNDS), /72 bytes/)
    await assert.rejects(() => hashPassword(multiByteOver72, TEST_BCRYPT_ROUNDS), /72 bytes/)
  })

  it('generates and caches a valid dummy bcrypt hash', async () => {
    const h1 = await getDummyPasswordHash(TEST_BCRYPT_ROUNDS)
    const h2 = await getDummyPasswordHash(TEST_BCRYPT_ROUNDS)
    assert.equal(h1, h2)
    assert.ok(h1.startsWith('$2b$'))
    assert.equal(await verifyPassword('arbitrary-guess', h1), false)
  })

  it('generates distinct random ephemeral secrets in dev/test and warns without leaking them', () => {
    const warnings = []
    const origWarn = console.warn
    console.warn = (msg) => warnings.push(String(msg))
    try {
      const cfg = parseEnv({ NODE_ENV: 'development' })
      const a = resolveJwtSecret(cfg)
      const b = resolveJwtSecret(cfg)
      assert.equal(a.ephemeral, true)
      assert.equal(b.ephemeral, true)
      assert.notEqual(a.secret, b.secret)
      assert.equal(a.secret.length, 64)
      assert.equal(warnings.length, 2)
      assert.ok(warnings[0].includes('ephemeral_jwt_secret_generated'))
      assert.ok(!warnings[0].includes(a.secret))
    } finally {
      console.warn = origWarn
    }
  })

  it('refuses to generate an ephemeral secret in production config', () => {
    assert.throws(
      () => resolveJwtSecret({ jwtSecret: null, isProduction: true, nodeEnv: 'production' }),
      /JWT_SECRET is required in production/,
    )
  })
})

describe('Authentication & RBAC endpoints', () => {
  let ctx

  beforeEach(async () => {
    ctx = await createTestServer({
      registerRoutes(app, { requireAuth, requireRole }) {
        // Test-only admin route (not exposed in production app)
        app.post('/api/_test/admin-only', requireAuth, requireRole('admin'), (req, res) => {
          res.status(200).json({ ok: true, actor: req.user.email, role: req.user.role })
        })
      },
    })
  })

  afterEach(async () => {
    if (ctx) await ctx.close()
  })

  it('signs up a fan user with 201 { token, user }, hashed password, and no leaked hash', async () => {
    const res = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: '  Fan.One@Example.COM ',
        password: 'StrongPassword123!',
        name: 'Aarav Sharma',
      }),
    })

    assert.equal(res.status, 201)
    const body = await res.json()
    assert.ok(typeof body.token === 'string' && body.token.length > 20)
    assert.equal(body.user.email, 'fan.one@example.com')
    assert.equal(body.user.name, 'Aarav Sharma')
    assert.equal(body.user.role, 'fan')
    assert.equal('password_hash' in body.user, false)
    assert.equal('password' in body.user, false)

    const row = ctx.db.prepare('SELECT email, role, password_hash FROM users WHERE id = ?').get(body.user.id)
    assert.equal(row.role, 'fan')
    assert.ok(row.password_hash.startsWith('$2b$'))
    assert.notEqual(row.password_hash, 'StrongPassword123!')
  })

  it('rejects signup requests containing a role field with HTTP 400', async () => {
    for (const payload of [
      { email: 'a@example.com', password: 'Password123!', name: 'Alpha', role: 'admin' },
      { email: 'b@example.com', password: 'Password123!', name: 'Beta', role: 'fan' },
      { email: 'c@example.com', password: 'Password123!', name: 'Gamma', role: null },
    ]) {
      const res = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.equal(body.error, 'Validation Error')
      assert.match(body.message, /role/i)
    }

    const count = ctx.db.prepare('SELECT COUNT(*) AS count FROM users').get().count
    assert.equal(count, 0)
  })

  it('rejects duplicate signup (case-insensitive) with HTTP 409', async () => {
    const first = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'player@example.com',
        password: 'Password123!',
        name: 'Player One',
      }),
    })
    assert.equal(first.status, 201)

    const dup = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'PLAYER@example.com',
        password: 'DifferentPassword123!',
        name: 'Duplicate',
      }),
    })
    assert.equal(dup.status, 409)
    const body = await dup.json()
    assert.equal(body.error, 'Conflict')
  })

  it('validates signup input constraints including 72-byte password boundary', async () => {
    const cases = [
      { email: 'invalid-email', password: 'Password123!', name: 'Valid Name' },
      { email: 'valid@example.com', password: 'short', name: 'Valid Name' },
      { email: 'valid@example.com', password: 'p'.repeat(73), name: 'Valid Name' },
      { email: 'valid@example.com', password: 'Password123!', name: 'A' },
    ]
    for (const payload of cases) {
      const res = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      assert.equal(res.status, 400)
    }
  })

  it('logs in with valid credentials and returns uniform 401 for invalid credentials', async () => {
    await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'fan@example.com',
        password: 'CorrectPassword123!',
        name: 'Fan User',
      }),
    })

    const okRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'FAN@example.com', password: 'CorrectPassword123!' }),
    })
    assert.equal(okRes.status, 200)
    const okBody = await okRes.json()
    assert.ok(typeof okBody.token === 'string')
    assert.equal(okBody.user.email, 'fan@example.com')
    assert.equal('password_hash' in okBody.user, false)

    const wrongPwd = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'fan@example.com', password: 'WrongPassword!' }),
    })
    const missingEmail = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'WrongPassword!' }),
    })
    const over72 = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'fan@example.com', password: 'a'.repeat(73) }),
    })

    assert.equal(wrongPwd.status, 401)
    assert.equal(missingEmail.status, 401)
    assert.equal(over72.status, 401)
    assert.deepEqual(await wrongPwd.json(), await missingEmail.json())
  })

  it('rejects missing, malformed, tampered, wrong-secret, expired, and deleted-user tokens', async () => {
    const signupRes = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'tokenuser@example.com',
        password: 'Password123!',
        name: 'Token User',
      }),
    })
    const { token, user } = await signupRes.json()

    // Valid token works
    const meOk = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(meOk.status, 200)
    assert.equal((await meOk.json()).user.id, user.id)

    const wrongSecretToken = jwt.sign({ role: 'fan' }, 'different-secret-key-at-least-32-chars', {
      algorithm: 'HS256',
      subject: String(user.id),
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      expiresIn: '1h',
    })
    const expiredToken = jwt.sign({ role: 'fan' }, TEST_JWT_SECRET, {
      algorithm: 'HS256',
      subject: String(user.id),
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      expiresIn: -10,
    })
    const unsignedNoneToken = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub: String(user.id), role: 'admin', iss: JWT_ISSUER, aud: JWT_AUDIENCE }),
    ).toString('base64url')}.`

    const badHeaders = [
      undefined,
      `Basic ${token}`,
      'Bearer ',
      `Bearer ${token}tampered`,
      `Bearer ${wrongSecretToken}`,
      `Bearer ${unsignedNoneToken}`,
    ]
    for (const authHeader of badHeaders) {
      const headers = authHeader ? { Authorization: authHeader } : {}
      const res = await fetch(`${ctx.baseUrl}/api/auth/me`, { headers })
      assert.equal(res.status, 401)
    }

    const expiredRes = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    })
    assert.equal(expiredRes.status, 401)
    assert.match((await expiredRes.json()).message, /expired/i)

    // Deleting user immediately invalidates previously valid token
    ctx.db.prepare('DELETE FROM users WHERE id = ?').run(user.id)
    const deletedRes = await fetch(`${ctx.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(deletedRes.status, 401)
  })

  it('enforces fan vs admin RBAC on the server and reflects live DB role changes', async () => {
    // No token -> 401
    const unauth = await fetch(`${ctx.baseUrl}/api/_test/admin-only`, { method: 'POST' })
    assert.equal(unauth.status, 401)

    // Fan token -> 403
    const fanRes = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'fan@example.com',
        password: 'Password123!',
        name: 'Regular Fan',
      }),
    })
    const { token: fanToken } = await fanRes.json()
    const fanDenied = await fetch(`${ctx.baseUrl}/api/_test/admin-only`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
    })
    assert.equal(fanDenied.status, 403)

    // Provisioned admin -> 200
    await provisionAdmin(
      ctx.db,
      { email: 'admin@example.com', password: 'AdminPassword123!', name: 'Site Admin' },
      { bcryptRounds: TEST_BCRYPT_ROUNDS },
    )
    const adminLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'AdminPassword123!' }),
    })
    const { token: adminToken, user: adminUser } = await adminLogin.json()
    assert.equal(adminUser.role, 'admin')

    const adminAllowed = await fetch(`${ctx.baseUrl}/api/_test/admin-only`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    assert.equal(adminAllowed.status, 200)
    assert.equal((await adminAllowed.json()).role, 'admin')

    // Demoting admin in DB immediately revokes access on existing token
    ctx.db.prepare("UPDATE users SET role = 'fan' WHERE id = ?").run(adminUser.id)
    const demotedRes = await fetch(`${ctx.baseUrl}/api/_test/admin-only`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    assert.equal(demotedRes.status, 403)
  })

  it('provisionAdmin is idempotent and refuses to promote an existing fan account', async () => {
    const logs = []
    const warns = []
    const origLog = console.log
    const origWarn = console.warn
    console.log = (m) => logs.push(String(m))
    console.warn = (m) => warns.push(String(m))
    try {
      // Skips when unconfigured
      const skipped = await provisionAdmin(ctx.db, null, { bcryptRounds: TEST_BCRYPT_ROUNDS })
      assert.deepEqual(skipped, { status: 'skipped' })

      // Creates admin
      const created = await provisionAdmin(
        ctx.db,
        { email: 'boss@example.com', password: 'SecretAdminPassword!', name: 'Boss' },
        { bcryptRounds: TEST_BCRYPT_ROUNDS },
      )
      assert.equal(created.status, 'created')

      // Idempotent repeat does not overwrite password
      const originalHash = ctx.db
        .prepare("SELECT password_hash FROM users WHERE email = 'boss@example.com'")
        .get().password_hash
      const repeat = await provisionAdmin(
        ctx.db,
        { email: 'boss@example.com', password: 'DifferentPassword123!', name: 'Boss' },
        { bcryptRounds: TEST_BCRYPT_ROUNDS },
      )
      assert.equal(repeat.status, 'exists_admin')
      const afterHash = ctx.db
        .prepare("SELECT password_hash FROM users WHERE email = 'boss@example.com'")
        .get().password_hash
      assert.equal(afterHash, originalHash)

      // Refuses to promote existing fan account
      const fanHash = await hashPassword('FanPassword123!', TEST_BCRYPT_ROUNDS)
      ctx.db
        .prepare("INSERT INTO users (email, name, password_hash, role) VALUES ('hijack@example.com', 'Fan', ?, 'fan')")
        .run(fanHash)
      const conflict = await provisionAdmin(
        ctx.db,
        { email: 'hijack@example.com', password: 'NewAdminPassword123!', name: 'Admin' },
        { bcryptRounds: TEST_BCRYPT_ROUNDS },
      )
      assert.equal(conflict.status, 'conflict_non_admin')
      const row = ctx.db
        .prepare("SELECT role, password_hash FROM users WHERE email = 'hijack@example.com'")
        .get()
      assert.equal(row.role, 'fan')
      assert.equal(row.password_hash, fanHash)

      // Ensure no plaintext secrets or hashes were logged
      const allOutput = [...logs, ...warns].join('\n')
      assert.ok(!allOutput.includes('SecretAdminPassword!'))
      assert.ok(!allOutput.includes('DifferentPassword123!'))
      assert.ok(!allOutput.includes('NewAdminPassword123!'))
      assert.ok(!allOutput.includes('$2b$'))
    } finally {
      console.log = origLog
      console.warn = origWarn
    }
  })

  it('returns stateless logout response and preserves exact /api/health contract', async () => {
    const logoutRes = await fetch(`${ctx.baseUrl}/api/auth/logout`, { method: 'POST' })
    assert.equal(logoutRes.status, 200)
    const logoutBody = await logoutRes.json()
    assert.equal(logoutBody.ok, true)

    const healthRes = await fetch(`${ctx.baseUrl}/api/health`)
    assert.equal(healthRes.status, 200)
    assert.equal(await healthRes.text(), '{"status":"ok"}')
  })
})

describe('Auth rate limiting', () => {
  it('returns 429 with Retry-After header when login/signup limit is exceeded', async () => {
    const ctx = await createTestServer({
      rateLimits: {
        signup: { windowMs: 60_000, maxRequests: 1 },
        login: { windowMs: 60_000, maxRequests: 2 },
      },
    })
    try {
      const s1 = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'r1@example.com', password: 'Password123!', name: 'R1' }),
      })
      assert.equal(s1.status, 201)

      const s2 = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'r2@example.com', password: 'Password123!', name: 'R2' }),
      })
      assert.equal(s2.status, 429)
      assert.ok(s2.headers.get('retry-after'))

      const l1 = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'r1@example.com', password: 'wrong' }),
      })
      const l2 = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'r1@example.com', password: 'wrong' }),
      })
      const l3 = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'r1@example.com', password: 'wrong' }),
      })
      assert.equal(l1.status, 401)
      assert.equal(l2.status, 401)
      assert.equal(l3.status, 429)
      assert.ok(l3.headers.get('retry-after'))
    } finally {
      await ctx.close()
    }
  })
})
