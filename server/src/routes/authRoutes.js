import express from 'express'
import { z } from 'zod'
import { createRateLimiter } from '../middleware/rateLimit.js'
import {
  DEFAULT_BCRYPT_ROUNDS,
  MAX_PASSWORD_BYTES,
  getDummyPasswordHash,
  hashPassword,
  isWithinBcryptByteLimit,
  serializeUser,
  signAccessToken,
  verifyPassword,
} from '../services/authService.js'

const signupSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email('Please provide a valid email address.')).pipe(z.string().max(254)),
  name: z
    .string()
    .trim()
    .min(2, 'Name must be at least 2 characters long.')
    .max(80, 'Name must be at most 80 characters long.'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters long.')
    .refine(
      (value) => isWithinBcryptByteLimit(value),
      `Password must be at most ${MAX_PASSWORD_BYTES} bytes in UTF-8.`,
    ),
})

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email('Please provide a valid email address.')).pipe(z.string().max(254)),
  password: z.string().min(1, 'Password is required.'),
})

const wsTicketBodySchema = z
  .object({
    matchId: z.string().trim().min(1).max(100).optional(),
  })
  .strict()

function sendValidationError(res, zodError) {
  const details = zodError.issues.map((issue) => ({
    field: issue.path.join('.') || 'body',
    message: issue.message,
  }))
  res.status(400).json({
    error: 'Validation Error',
    message: details[0]?.message || 'Invalid request payload.',
    details,
  })
}

/**
 * Create the `/api/auth` Express router.
 *
 * Mandatory contracts preserved:
 * - POST /api/auth/signup -> { email, password, name } -> 201 { token, user } (always 'fan'; rejects 'role' with 400)
 * - POST /api/auth/login  -> { email, password }       -> 200 { token, user }
 *
 * Additional helpers:
 * - GET  /api/auth/me        -> 200 { user } (requires valid Bearer token)
 * - POST /api/auth/logout    -> 200 { ok: true, message }
 *   Note: Logout is stateless. It instructs the client to discard its token
 *   and does NOT revoke an already-issued JWT before its expiration (`exp`).
 * - POST /api/auth/ws-ticket -> 200 { ticket, expiresInSeconds, expiresAt }
 *   Requires Bearer auth; returns an opaque single-use 30s WebSocket ticket.
 */
export function createAuthRouter({
  db,
  jwtSecret,
  jwtExpiresIn,
  requireAuth,
  wsTicketService,
  options = {},
}) {
  const router = express.Router()
  const bcryptRounds = options.bcryptRounds ?? DEFAULT_BCRYPT_ROUNDS

  const signupRateLimit = createRateLimiter({
    windowMs: options.rateLimits?.signup?.windowMs ?? 15 * 60 * 1000,
    maxRequests: options.rateLimits?.signup?.maxRequests ?? 100,
    message: 'Too many signup attempts. Please try again later.',
  })

  const loginRateLimit = createRateLimiter({
    windowMs: options.rateLimits?.login?.windowMs ?? 15 * 60 * 1000,
    maxRequests: options.rateLimits?.login?.maxRequests ?? 15,
    message: 'Too many login attempts. Please try again later.',
  })

  const wsTicketRateLimit = createRateLimiter({
    windowMs: options.rateLimits?.wsTicket?.windowMs ?? 60 * 1000,
    maxRequests: options.rateLimits?.wsTicket?.maxRequests ?? 30,
    message: 'Too many WebSocket ticket requests. Please try again later.',
    keyGenerator: (req) => `user:${req.user.id}`,
  })

  const findUserByEmail = db.prepare(
    'SELECT id, email, name, role, password_hash, created_at FROM users WHERE email = ? COLLATE NOCASE',
  )
  const insertFanUser = db.prepare(
    `INSERT INTO users (email, name, password_hash, role)
     VALUES (?, ?, ?, 'fan')`,
  )
  const findPublicUserById = db.prepare(
    'SELECT id, email, name, role, created_at FROM users WHERE id = ?',
  )

  router.post('/signup', signupRateLimit, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {}

    if (Object.prototype.hasOwnProperty.call(body, 'role')) {
      res.status(400).json({
        error: 'Validation Error',
        message: 'Clients cannot specify a role during signup.',
        details: [{ field: 'role', message: 'Role assignment is not allowed.' }],
      })
      return
    }

    const parsed = signupSchema.safeParse(body)
    if (!parsed.success) {
      sendValidationError(res, parsed.error)
      return
    }

    const { email, name, password } = parsed.data
    const existing = findUserByEmail.get(email)
    if (existing) {
      res.status(409).json({
        error: 'Conflict',
        message: 'An account with this email already exists.',
      })
      return
    }

    const passwordHash = await hashPassword(password, bcryptRounds)

    let userId
    try {
      const result = insertFanUser.run(email, name, passwordHash)
      userId = Number(result.lastInsertRowid)
    } catch (err) {
      if (err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT')) {
        res.status(409).json({
          error: 'Conflict',
          message: 'An account with this email already exists.',
        })
        return
      }
      throw err
    }

    const userRow = findPublicUserById.get(userId)
    const user = serializeUser(userRow)
    const token = signAccessToken(user, { jwtSecret, expiresIn: jwtExpiresIn })

    res.status(201).json({ token, user })
  })

  router.post('/login', loginRateLimit, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const parsed = loginSchema.safeParse(body)
    if (!parsed.success) {
      sendValidationError(res, parsed.error)
      return
    }

    const { email, password } = parsed.data
    const row = findUserByEmail.get(email)

    if (!row) {
      // Run bcrypt against a valid dummy hash to keep missing-user timing comparable.
      const dummyHash = await getDummyPasswordHash(bcryptRounds)
      await verifyPassword(password, dummyHash)
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid email or password.',
      })
      return
    }

    const matches = await verifyPassword(password, row.password_hash)
    if (!matches) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid email or password.',
      })
      return
    }

    const user = serializeUser(row)
    const token = signAccessToken(user, { jwtSecret, expiresIn: jwtExpiresIn })

    res.status(200).json({ token, user })
  })

  router.get('/me', requireAuth, (req, res) => {
    res.status(200).json({ user: req.user })
  })

  // Stateless logout: client removes its stored token; does not revoke an already-issued JWT.
  router.post('/logout', (_req, res) => {
    res.status(200).json({
      ok: true,
      message: 'Signed out. Remove the token on the client; issued JWTs remain valid until expiry.',
    })
  })

  // Issue a short-lived, single-use opaque WebSocket ticket (never puts JWT in WS URL).
  // requireAuth runs first so unauthenticated traffic cannot consume authenticated users' quota.
  if (wsTicketService) {
    router.post('/ws-ticket', requireAuth, wsTicketRateLimit, (req, res) => {
      const rawBody = req.body === undefined ? {} : req.body
      const parsed = wsTicketBodySchema.safeParse(rawBody)
      if (!parsed.success) {
        sendValidationError(res, parsed.error)
        return
      }

      if (parsed.data.matchId) {
        const matchRow = db
          .prepare('SELECT id FROM matches WHERE id = ?')
          .get(parsed.data.matchId)
        if (!matchRow) {
          res.status(404).json({
            error: 'Not Found',
            message: `Match '${parsed.data.matchId}' was not found.`,
          })
          return
        }
      }

      const issued = wsTicketService.issueTicket({
        userId: req.user.id,
        matchId: parsed.data.matchId ?? null,
      })
      res.status(200).json(issued)
    })
  }

  return router
}
