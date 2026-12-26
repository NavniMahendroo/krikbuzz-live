import crypto from 'node:crypto'
import bcrypt from 'bcrypt'
import jwt from 'jsonwebtoken'

export const DEFAULT_BCRYPT_ROUNDS = 12
export const MAX_PASSWORD_BYTES = 72
export const JWT_ALGORITHM = 'HS256'
export const JWT_ISSUER = 'krikbuzz-live'
export const JWT_AUDIENCE = 'krikbuzz-live-api'

const dummyHashPromises = new Map()

/**
 * Check bcrypt's 72-byte UTF-8 truncation boundary.
 */
export function isWithinBcryptByteLimit(password) {
  return typeof password === 'string' && Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_BYTES
}

/**
 * Lazily generate and cache a valid random bcrypt hash for the given cost factor.
 * Used during login when an email does not exist so timing remains comparable.
 */
export function getDummyPasswordHash(rounds = DEFAULT_BCRYPT_ROUNDS) {
  if (!dummyHashPromises.has(rounds)) {
    const randomInput = crypto.randomBytes(32).toString('hex')
    dummyHashPromises.set(rounds, bcrypt.hash(randomInput, rounds))
  }
  return dummyHashPromises.get(rounds)
}

/**
 * Hash a plaintext password with bcrypt. Rejects inputs exceeding 72 UTF-8 bytes.
 */
export async function hashPassword(password, rounds = DEFAULT_BCRYPT_ROUNDS) {
  if (!isWithinBcryptByteLimit(password)) {
    const err = new Error(`Password must be at most ${MAX_PASSWORD_BYTES} bytes in UTF-8.`)
    err.status = 400
    throw err
  }
  return bcrypt.hash(password, rounds)
}

/**
 * Compare a plaintext password against a stored bcrypt hash.
 */
export async function verifyPassword(password, passwordHash) {
  if (!isWithinBcryptByteLimit(password)) return false
  return bcrypt.compare(password, passwordHash)
}

/**
 * Project a user row into the safe public API shape. Never exposes password_hash.
 */
export function serializeUser(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: row.created_at,
  }
}

/**
 * Sign a short-lived HS256 JWT access token with explicit issuer and audience.
 */
export function signAccessToken(user, { jwtSecret, expiresIn = '24h' }) {
  return jwt.sign(
    { role: user.role },
    jwtSecret,
    {
      algorithm: JWT_ALGORITHM,
      subject: String(user.id),
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      expiresIn,
    },
  )
}

/**
 * Verify an HS256 JWT access token and return normalized claims `{ userId, role }`.
 * Throws jwt.TokenExpiredError or an Error with code 'INVALID_TOKEN' on failure.
 */
export function verifyAccessToken(token, jwtSecret) {
  const decoded = jwt.verify(token, jwtSecret, {
    algorithms: [JWT_ALGORITHM],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  })

  if (!decoded || typeof decoded !== 'object' || typeof decoded.sub !== 'string') {
    const err = new Error('Invalid token subject claim.')
    err.code = 'INVALID_TOKEN'
    throw err
  }

  const userId = Number(decoded.sub)
  if (!Number.isInteger(userId) || userId <= 0) {
    const err = new Error('Invalid token subject claim.')
    err.code = 'INVALID_TOKEN'
    throw err
  }

  return { userId, role: decoded.role }
}

/**
 * Resolve the effective JWT signing secret.
 * In production, refuses to run without an explicit secret.
 * In development/test, generates a cryptographically random per-process secret
 * and logs a warning (never uses a hardcoded fallback).
 */
export function resolveJwtSecret(config) {
  if (config.jwtSecret) {
    return { secret: config.jwtSecret, ephemeral: false }
  }

  if (config.isProduction) {
    throw new Error('JWT_SECRET is required in production.')
  }

  console.warn(
    JSON.stringify({
      event: 'ephemeral_jwt_secret_generated',
      nodeEnv: config.nodeEnv,
      message:
        'JWT_SECRET is not set; generated a random per-process secret. Tokens will become invalid on restart.',
    }),
  )

  return { secret: crypto.randomBytes(32).toString('hex'), ephemeral: true }
}
