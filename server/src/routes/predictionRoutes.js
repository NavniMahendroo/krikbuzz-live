import express from 'express'
import { z } from 'zod'
import {
  PREDICTION_BUCKETS,
  getLeaderboard,
  getUserLeaderboardStanding,
  getUserMatchPredictions,
  submitPrediction,
} from '../services/predictionService.js'

const matchIdSchema = z.string().trim().min(1).max(100)

const predictionBodySchema = z
  .object({
    innings: z.number().int().min(1).max(2),
    over: z.number().int().min(1).max(20),
    bucket: z.enum(PREDICTION_BUCKETS),
  })
  .strict()

const limitQuerySchema = z
  .string()
  .regex(/^\d+$/, 'limit must be a positive integer.')
  .transform((val) => Number(val))
  .refine((val) => Number.isInteger(val) && val >= 1 && val <= 100, 'limit must be between 1 and 100.')

function sendValidationError(res, zodError) {
  const details = zodError.issues.map((issue) => ({
    field: issue.path.join('.') || 'request',
    message: issue.message,
  }))
  res.status(400).json({
    error: 'Validation Error',
    message: details[0]?.message || 'Invalid request.',
    details,
  })
}

function parseOptionalMatchIdQuery(req, res) {
  const rawMatchId = req.query.matchId
  if (rawMatchId === undefined) return { ok: true, matchId: null }
  if (typeof rawMatchId !== 'string') {
    res.status(400).json({
      error: 'Validation Error',
      message: 'matchId must be provided once as a string.',
      details: [{ field: 'matchId', message: 'Invalid matchId query parameter.' }],
    })
    return { ok: false }
  }
  const parsed = matchIdSchema.safeParse(rawMatchId)
  if (!parsed.success) {
    sendValidationError(res, parsed.error)
    return { ok: false }
  }
  return { ok: true, matchId: parsed.data }
}

/**
 * Create match-scoped prediction routes mounted at `/api/matches`.
 *
 * Mandatory contract:
 * - POST /api/matches/:id/predictions -> { innings, over, bucket } (fan-only)
 * Helper:
 * - GET  /api/matches/:id/predictions/me (fan-only)
 */
export function createMatchPredictionRouter({ db, requireAuth, requireRole }) {
  const router = express.Router()

  router.post('/:id/predictions', requireAuth, requireRole('fan'), (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    const rawBody = req.body && typeof req.body === 'object' ? req.body : {}
    const parsedBody = predictionBodySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      sendValidationError(res, parsedBody.error)
      return
    }

    const prediction = submitPrediction(db, {
      userId: req.user.id,
      matchId: parsedId.data,
      innings: parsedBody.data.innings,
      over: parsedBody.data.over,
      bucket: parsedBody.data.bucket,
    })

    res.status(201).json({ prediction })
  })

  router.get('/:id/predictions/me', requireAuth, requireRole('fan'), (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    const result = getUserMatchPredictions(db, {
      userId: req.user.id,
      matchId: parsedId.data,
    })

    res.status(200).json(result)
  })

  // Required competition contract: match-specific leaderboard alias reusing getLeaderboard()
  router.get('/:id/leaderboard', (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    let limit = 50
    if (req.query.limit !== undefined) {
      if (typeof req.query.limit !== 'string') {
        res.status(400).json({
          error: 'Validation Error',
          message: 'limit must be provided once as a positive integer.',
          details: [{ field: 'limit', message: 'Invalid limit query parameter.' }],
        })
        return
      }
      const parsedLimit = limitQuerySchema.safeParse(req.query.limit)
      if (!parsedLimit.success) {
        sendValidationError(res, parsedLimit.error)
        return
      }
      limit = parsedLimit.data
    }

    const leaderboard = getLeaderboard(db, {
      matchId: parsedId.data,
      limit,
    })

    res.status(200).json(leaderboard)
  })

  return router
}

/**
 * Create leaderboard routes mounted at `/api/leaderboard`.
 *
 * Mandatory contract:
 * - GET /api/leaderboard (public; optional ?limit=1..100 & ?matchId=<id>)
 * Helper:
 * - GET /api/leaderboard/me (fan-only; optional ?matchId=<id>)
 */
export function createLeaderboardRouter({ db, requireAuth, requireRole }) {
  const router = express.Router()

  router.get('/', (req, res) => {
    const matchParam = parseOptionalMatchIdQuery(req, res)
    if (!matchParam.ok) return

    let limit = 50
    if (req.query.limit !== undefined) {
      if (typeof req.query.limit !== 'string') {
        res.status(400).json({
          error: 'Validation Error',
          message: 'limit must be provided once as a positive integer.',
          details: [{ field: 'limit', message: 'Invalid limit query parameter.' }],
        })
        return
      }
      const parsedLimit = limitQuerySchema.safeParse(req.query.limit)
      if (!parsedLimit.success) {
        sendValidationError(res, parsedLimit.error)
        return
      }
      limit = parsedLimit.data
    }

    const leaderboard = getLeaderboard(db, {
      matchId: matchParam.matchId,
      limit,
    })

    res.status(200).json(leaderboard)
  })

  router.get('/me', requireAuth, requireRole('fan'), (req, res) => {
    const matchParam = parseOptionalMatchIdQuery(req, res)
    if (!matchParam.ok) return

    const standing = getUserLeaderboardStanding(db, {
      userId: req.user.id,
      matchId: matchParam.matchId,
    })

    res.status(200).json(standing)
  })

  return router
}
