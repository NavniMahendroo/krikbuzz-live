import express from 'express'
import { z } from 'zod'
import { getMatchAnalytics } from '../services/analyticsService.js'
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
  .refine((v) => Number.isInteger(v) && v >= 1 && v <= 500, 'limit must be between 1 and 500.')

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
export function createMatchRouter({ db, matchEventBus, requireAuth, requireRole }) {
  const router = express.Router()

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

    let limit = 100
    if (req.query.limit !== undefined) {
      const parsedLimit = limitQuery.safeParse(req.query.limit)
      if (!parsedLimit.success) {
        sendValidationError(res, parsedLimit.error)
        return
      }
      limit = parsedLimit.data
    }

    const page = getBallsSince(db, parsedId.data, { since, limit })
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
