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

  it('accepts valid production configuration with absolute DATABASE_PATH and strong secret', () => {
    const absPath = path.resolve('/var/data/krikbuzz.sqlite')
    const config = parseEnv({
      NODE_ENV: 'production',
      PORT: '8080',
      DATABASE_PATH: absPath,
      JWT_SECRET: 'a-very-long-production-secret-key-at-least-32-chars',
    })
    assert.equal(config.isProduction, true)
    assert.equal(config.port, 8080)
    assert.equal(config.databasePath, absPath)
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
})
