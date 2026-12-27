import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { parseEnv } from '../src/config/env.js'

describe('parseEnv configuration validation', () => {
  it('applies safe defaults in development mode', () => {
    const config = parseEnv({ NODE_ENV: 'development' })
    assert.equal(config.nodeEnv, 'development')
    assert.equal(config.isProduction, false)
    assert.equal(config.port, 3001)
    assert.equal(config.jwtSecret, null)
    assert.equal(config.geminiApiKey, null)
    assert.ok(path.isAbsolute(config.databasePath))
    assert.ok(config.databasePath.endsWith(path.join('server', 'data', 'krikbuzz.sqlite')))
  })

  it('rejects missing or short JWT_SECRET in production', () => {
    assert.throws(
      () =>
        parseEnv({
          NODE_ENV: 'production',
          DATABASE_PATH: '/var/data/krikbuzz.sqlite',
          JWT_SECRET: 'too-short',
        }),
      /JWT_SECRET/,
    )
  })

  it('rejects relative DATABASE_PATH in production', () => {
    assert.throws(
      () =>
        parseEnv({
          NODE_ENV: 'production',
          DATABASE_PATH: './relative/krikbuzz.sqlite',
          JWT_SECRET: 'a-very-long-production-secret-key-at-least-32-chars',
        }),
      /DATABASE_PATH/,
    )
  })

  it('accepts valid production configuration with absolute DATABASE_PATH, HTTPS CLIENT_ORIGIN, and strong secret', () => {
    const absPath = path.resolve('/var/data/krikbuzz.sqlite')
    const config = parseEnv({
      NODE_ENV: 'production',
      PORT: '8080',
      DATABASE_PATH: absPath,
      CLIENT_ORIGIN: 'https://krikbuzz.example.com/',
      JWT_SECRET: 'a-very-long-production-secret-key-at-least-32-chars',
    })
    assert.equal(config.isProduction, true)
    assert.equal(config.port, 8080)
    assert.equal(config.databasePath, absPath)
    assert.equal(config.clientOrigin, 'https://krikbuzz.example.com')
    assert.deepEqual(config.clientOrigins, ['https://krikbuzz.example.com'])
  })

  it('rejects missing, localhost, HTTP, malformed, or path-bearing CLIENT_ORIGIN in production', () => {
    const baseProd = {
      NODE_ENV: 'production',
      DATABASE_PATH: path.resolve('/var/data/krikbuzz.sqlite'),
      JWT_SECRET: 'a-very-long-production-secret-key-at-least-32-chars',
    }
    assert.throws(() => parseEnv(baseProd), /CLIENT_ORIGIN/)

    for (const badOrigin of [
      'http://localhost:5173',
      'https://localhost:5173',
      'https://127.0.0.1:5173',
      'http://krikbuzz.example.com',
      'not-a-url',
      'https://krikbuzz.example.com/app',
      'https://krikbuzz.example.com//',
      'https://krikbuzz.example.com?foo=bar',
      'https://user:pass@krikbuzz.example.com',
      'https://a.example.com, , https://b.example.com',
    ]) {
      assert.throws(
        () => parseEnv({ ...baseProd, CLIENT_ORIGIN: badOrigin }),
        /CLIENT_ORIGIN/,
        `Expected rejection for ${badOrigin}`,
      )
    }
  })

  it('supports multiple comma-separated CLIENT_ORIGIN values with normalization and deduplication', () => {
    const config = parseEnv({
      NODE_ENV: 'production',
      DATABASE_PATH: path.resolve('/var/data/krikbuzz.sqlite'),
      JWT_SECRET: 'a-very-long-production-secret-key-at-least-32-chars',
      CLIENT_ORIGIN: ' https://app.example.com/ , https://admin.example.com , https://app.example.com ',
    })
    assert.deepEqual(config.clientOrigins, ['https://app.example.com', 'https://admin.example.com'])
    assert.equal(config.clientOrigin, 'https://app.example.com')
  })

  it('rejects partial ADMIN_EMAIL / ADMIN_PASSWORD configuration', () => {
    assert.throws(
      () =>
        parseEnv({
          NODE_ENV: 'development',
          ADMIN_EMAIL: 'admin@example.com',
        }),
      /ADMIN_EMAIL/,
    )
  })

  it('rejects invalid ADMIN_EMAIL format', () => {
    assert.throws(
      () =>
        parseEnv({
          NODE_ENV: 'development',
          ADMIN_EMAIL: 'not-an-email',
          ADMIN_PASSWORD: 'valid-password-123',
        }),
      /ADMIN_EMAIL/,
    )
  })

  it('rejects ADMIN_PASSWORD exceeding bcrypt 72-byte UTF-8 limit', () => {
    assert.throws(
      () =>
        parseEnv({
          NODE_ENV: 'development',
          ADMIN_EMAIL: 'admin@example.com',
          ADMIN_PASSWORD: 'a'.repeat(73),
        }),
      /72 bytes/,
    )
  })

  it('rejects short JWT_SECRET when explicitly provided in development', () => {
    assert.throws(
      () =>
        parseEnv({
          NODE_ENV: 'development',
          JWT_SECRET: 'short-secret',
        }),
      /JWT_SECRET/,
    )
  })

  it('defaults JWT_EXPIRES_IN to 24h and accepts valid compact durations', () => {
    const defaultCfg = parseEnv({ NODE_ENV: 'development' })
    assert.equal(defaultCfg.jwtExpiresIn, '24h')

    for (const value of ['15m', '1h', '24h', '7d']) {
      const cfg = parseEnv({ NODE_ENV: 'development', JWT_EXPIRES_IN: value })
      assert.equal(cfg.jwtExpiresIn, value)
    }
  })

  it('rejects invalid JWT_EXPIRES_IN values including empty string', () => {
    for (const value of ['0h', 'abc', '24hours', '']) {
      assert.throws(
        () =>
          parseEnv({
            NODE_ENV: 'development',
            JWT_EXPIRES_IN: value,
          }),
        /JWT_EXPIRES_IN/,
      )
    }
  })
})
