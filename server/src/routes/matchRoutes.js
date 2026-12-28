import express from 'express'
import { z } from 'zod'
import { createRateLimiter } from '../middleware/rateLimit.js'
import { getMatchAnalytics } from '../services/analyticsService.js'
import { getMatchCommentary } from '../services/commentaryService.js'
import {
  getInningsSummary,
  getMatchInningsSummaries,
} from '../services/inningsSummaryService.js'
import {
  getBallsSince,
  getMatchDetail,
  listMatches,
  recordDelivery,
  startMatch,
} from '../services/matchService.js'
import { EXTRA_TYPES, WICKET_KINDS } from '../services/scoreboard.js'

const matchIdSchema = z.string().trim().min(1).max(100)

const nonNegIntQuery = z
  .string()
  .regex(/^\d+$/, 'since must be a non-negative integer.')
  .transform((v) => Number(v))
  .refine((v) => Number.isSafeInteger(v) && v >= 0, 'since must be a safe non-negative integer.')

const limitQuery = z
  .string()
  .regex(/^\d+$/, 'limit must be a positive integer.')
  .transform((v) => Number(v))
  .refine((v) => Number.isInteger(v) && v >= 1 && v <= 10000, 'limit must be between 1 and 10000.')

const commentaryLimitQuery = z
  .string()
  .regex(/^\d+$/, 'limit must be a positive integer.')
  .transform((v) => Number(v))
  .refine((v) => Number.isInteger(v) && v >= 1 && v <= 100, 'limit must be between 1 and 100.')

function hasDisallowedControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      return true
    }
  }
  return false
}

const askBodySchema = z
  .object({
    question: z
      .string()
      .trim()
      .min(3, 'Question must be at least 3 characters long.')
      .max(400, 'Question must be at most 400 characters long.')
      .refine(
        (value) => !hasDisallowedControlChar(value),
        'Question contains invalid control characters.',
      ),
  })
  .strict()

const startMatchBodySchema = z
  .object({
    tossWinnerSide: z.enum(['A', 'B']).optional(),
    tossDecision: z.enum(['bat', 'bowl']).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasWinner = data.tossWinnerSide !== undefined
    const hasDecision = data.tossDecision !== undefined
    if (hasWinner !== hasDecision) {
      ctx.addIssue({
        code: 'custom',
        path: ['tossWinnerSide'],
        message: 'tossWinnerSide and tossDecision must either both be provided or both be omitted.',
      })
    }
  })

const MANUAL_OUTCOME_FIELDS = [
  'runsBatter',
  'extraType',
  'runsExtras',
  'isWicket',
  'wicketKind',
  'dismissedSide',
  'fielderName',
]

const simulateBodySchema = z
  .object({
    mode: z.enum(['random', 'manual']).optional(),
    runsBatter: z.number().int().min(0).max(6).optional(),
    extraType: z.enum(EXTRA_TYPES).nullable().optional(),
    runsExtras: z.number().int().min(0).max(5).optional(),
    isWicket: z.boolean().optional(),
    wicketKind: z.enum(WICKET_KINDS).nullable().optional(),
    dismissedSide: z.enum(['striker', 'non_striker']).nullable().optional(),
    fielderName: z.string().trim().min(1).max(80).nullable().optional(),
    strikerId: z.number().int().positive().optional(),
    nonStrikerId: z.number().int().positive().optional(),
    bowlerId: z.number().int().positive().optional(),
    commentaryText: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const providedManualFields = MANUAL_OUTCOME_FIELDS.filter((field) => data[field] !== undefined)

    if (data.mode === 'random' && providedManualFields.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: [providedManualFields[0]],
        message: `Manual delivery outcome fields cannot be combined with mode 'random' (got ${providedManualFields.join(', ')}).`,
      })
    }

    if (data.isWicket !== true && data.fielderName !== undefined && data.fielderName !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['fielderName'],
        message: 'fielderName must be null or omitted when isWicket is false.',
      })
    }
  })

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

/**
 * Create the `/api/matches` Express router.
 *
 * Mandatory contracts preserved:
 * - GET  /api/matches
 * - GET  /api/matches/:id/balls?since=<seq>
 * - POST /api/matches/:id/simulate (admin-only; non-idempotent — clients must not auto-retry ambiguous requests)
 *
 * Additional helpers:
 * - GET  /api/matches/:id
 * - POST /api/matches/:id/start (admin-only)
 */
export function createMatchRouter({
  db,
  matchEventBus,
  askMatchService,
  inningsSummaryWorker,
  markMatchViewed,
  tryAuthenticateUserId,
  requireAuth,
  requireRole,
  options = {},
}) {
  const router = express.Router()

  const askRateLimit = createRateLimiter({
    windowMs: options.askRateLimit?.windowMs ?? 60_000,
    maxRequests: options.askRateLimit?.maxRequests ?? 10,
    message: 'Too many Ask Match requests. Please try again later.',
    keyGenerator: (req) => {
      if (typeof req.askUserId === 'number' && req.askUserId > 0) {
        return `user:${req.askUserId}`
      }
      return req.ip || req.socket?.remoteAddress || 'unknown'
    },
  })

  function attachOptionalAskUser(req, _res, next) {
    if (typeof tryAuthenticateUserId === 'function') {
      req.askUserId = tryAuthenticateUserId(req)
    } else {
      req.askUserId = null
    }
    next()
  }

  router.get('/', (_req, res) => {
    const matches = listMatches(db)
    res.status(200).json({ matches })
  })

  router.get('/:id', (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }
    const detail = getMatchDetail(db, parsedId.data)
    markMatchViewed?.(parsedId.data)
    res.status(200).json(detail)
  })

  router.get('/:id/analytics', (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }
    const analytics = getMatchAnalytics(db, parsedId.data)
    res.status(200).json(analytics)
  })

  router.get('/:id/summaries', (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }
    const result = getMatchInningsSummaries(db, parsedId.data)
    res.status(200).json(result)
  })

  router.get('/:id/innings/:inningsNumber/summary', (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }
    if (req.params.inningsNumber !== '1' && req.params.inningsNumber !== '2') {
      res.status(400).json({
        error: 'Validation Error',
        message: 'inningsNumber must be 1 or 2.',
        details: [{ field: 'inningsNumber', message: 'inningsNumber must be 1 or 2.' }],
      })
      return
    }
    const result = getInningsSummary(db, parsedId.data, Number(req.params.inningsNumber))
    res.status(200).json(result)
  })

  router.post(
    '/:id/innings/:inningsNumber/summary/retry',
    requireAuth,
    requireRole('admin'),
    (req, res) => {
      const parsedId = matchIdSchema.safeParse(req.params.id)
      if (!parsedId.success) {
        sendValidationError(res, parsedId.error)
        return
      }
      if (req.params.inningsNumber !== '1' && req.params.inningsNumber !== '2') {
        res.status(400).json({
          error: 'Validation Error',
          message: 'inningsNumber must be 1 or 2.',
          details: [{ field: 'inningsNumber', message: 'inningsNumber must be 1 or 2.' }],
        })
        return
      }
      if (!inningsSummaryWorker || typeof inningsSummaryWorker.requestManualRetry !== 'function') {
        res.status(503).json({
          error: 'Service Unavailable',
          message: 'Innings summary worker is unavailable.',
        })
        return
      }
      const result = inningsSummaryWorker.requestManualRetry({
        matchId: parsedId.data,
        inningsNumber: Number(req.params.inningsNumber),
      })
      res.status(202).json(result)
    },
  )

  router.get('/:id/commentary', (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    let sinceSeq = 0
    if (req.query.sinceSeq !== undefined) {
      if (typeof req.query.sinceSeq !== 'string') {
        res.status(400).json({
          error: 'Validation Error',
          message: 'sinceSeq must be provided once.',
          details: [{ field: 'sinceSeq', message: 'Invalid sinceSeq query parameter.' }],
        })
        return
      }
      const parsedSince = nonNegIntQuery.safeParse(req.query.sinceSeq)
      if (!parsedSince.success) {
        sendValidationError(res, parsedSince.error)
        return
      }
      sinceSeq = parsedSince.data
    }

    let limit = 50
    if (req.query.limit !== undefined) {
      if (typeof req.query.limit !== 'string') {
        res.status(400).json({
          error: 'Validation Error',
          message: 'limit must be provided once.',
          details: [{ field: 'limit', message: 'Invalid limit query parameter.' }],
        })
        return
      }
      const parsedLimit = commentaryLimitQuery.safeParse(req.query.limit)
      if (!parsedLimit.success) {
        sendValidationError(res, parsedLimit.error)
        return
      }
      limit = parsedLimit.data
    }

    const result = getMatchCommentary(db, parsedId.data, { sinceSeq, limit })
    res.status(200).json(result)
  })

  router.post('/:id/ask', attachOptionalAskUser, (req, res, next) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    const rawBody = req.body && typeof req.body === 'object' ? req.body : {}
    const parsedBody = askBodySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      sendValidationError(res, parsedBody.error)
      return
    }

    const matchExists = db.prepare('SELECT id FROM matches WHERE id = ?').get(parsedId.data)
    if (!matchExists) {
      res.status(404).json({
        error: 'Not Found',
        message: `Match '${parsedId.data}' was not found.`,
      })
      return
    }

    req.validatedAsk = { matchId: parsedId.data, question: parsedBody.data.question }
    next()
  }, askRateLimit, async (req, res) => {
    if (!askMatchService) {
      res.status(503).json({
        error: 'Service Unavailable',
        message: 'Ask Match AI is temporarily unavailable. Please try again later.',
      })
      return
    }
    const result = await askMatchService.askMatch(
      db,
      req.validatedAsk.matchId,
      req.validatedAsk.question,
    )
    res.status(200).json(result)
  })

  router.get('/:id/balls', (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    let since = 0
    if (req.query.since !== undefined) {
      const parsedSince = nonNegIntQuery.safeParse(req.query.since)
      if (!parsedSince.success) {
        sendValidationError(res, parsedSince.error)
        return
      }
      since = parsedSince.data
    }

    let limit = 10000
    if (req.query.limit !== undefined) {
      const parsedLimit = limitQuery.safeParse(req.query.limit)
      if (!parsedLimit.success) {
        sendValidationError(res, parsedLimit.error)
        return
      }
      limit = parsedLimit.data
    }

    const currentCycleOnly =
      req.query.currentCycle === '1' || req.query.currentCycle === 'true'
    const page = getBallsSince(db, parsedId.data, { since, limit, currentCycleOnly })
    markMatchViewed?.(parsedId.data)
    res.status(200).json(page)
  })

  router.post('/:id/start', requireAuth, requireRole('admin'), (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    const rawBody = req.body === undefined ? {} : req.body
    const parsedBody = startMatchBodySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      sendValidationError(res, parsedBody.error)
      return
    }

    const result = startMatch(db, parsedId.data, parsedBody.data, { matchEventBus })
    res.status(200).json(result)
  })

  // NOTE: Non-idempotent. Clients must NOT automatically retry a timed-out or ambiguous request,
  // because retrying may record an additional delivery.
  router.post('/:id/simulate', requireAuth, requireRole('admin'), (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    const rawBody = req.body === undefined ? {} : req.body
    const parsedBody = simulateBodySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      sendValidationError(res, parsedBody.error)
      return
    }

    const result = recordDelivery(db, parsedId.data, parsedBody.data, { matchEventBus })
    res.status(201).json(result)
  })

  return router
}
