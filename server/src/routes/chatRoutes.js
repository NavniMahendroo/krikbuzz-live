import express from 'express'
import { z } from 'zod'
import { createRateLimiter } from '../middleware/rateLimit.js'
import {
  MAX_CHAT_MESSAGE_LENGTH,
  assertMatchExists,
  createApprovedMessage,
  listChatMessages,
  softDeleteChatMessage,
} from '../services/chatService.js'

function hasDisallowedControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      return true
    }
  }
  return false
}

const matchIdSchema = z.string().trim().min(1).max(100)

const positiveIntParam = z
  .string()
  .regex(/^[1-9]\d*$/, 'messageId must be a positive integer.')
  .transform((v) => Number(v))
  .refine((v) => Number.isSafeInteger(v) && v >= 1, 'messageId must be a safe positive integer.')

const chatBodySchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(1, 'Message text cannot be empty.')
      .max(MAX_CHAT_MESSAGE_LENGTH, `Message text must be at most ${MAX_CHAT_MESSAGE_LENGTH} characters.`)
      .refine(
        (value) => !hasDisallowedControlChar(value),
        'Message text contains invalid control characters.',
      ),
  })
  .strict()

const deleteBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

const limitQuerySchema = z
  .string()
  .regex(/^\d+$/, 'limit must be a positive integer.')
  .transform((v) => Number(v))
  .refine((v) => Number.isInteger(v) && v >= 1 && v <= 100, 'limit must be between 1 and 100.')

const afterIdQuerySchema = z
  .string()
  .regex(/^\d+$/, 'afterId must be a non-negative integer.')
  .transform((v) => Number(v))
  .refine((v) => Number.isSafeInteger(v) && v >= 0, 'afterId must be a safe non-negative integer.')

const beforeIdQuerySchema = z
  .string()
  .regex(/^[1-9]\d*$/, 'beforeId must be a positive integer.')
  .transform((v) => Number(v))
  .refine((v) => Number.isSafeInteger(v) && v >= 1, 'beforeId must be a safe positive integer.')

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

function parseSingleQueryParam(req, res, name, schema) {
  const raw = req.query[name]
  if (raw === undefined) return { ok: true, value: null }
  if (typeof raw !== 'string') {
    res.status(400).json({
      error: 'Validation Error',
      message: `${name} must be provided once.`,
      details: [{ field: name, message: `Invalid ${name} query parameter.` }],
    })
    return { ok: false }
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    sendValidationError(res, parsed.error)
    return { ok: false }
  }
  return { ok: true, value: parsed.data }
}

/**
 * Create match-scoped chat routes mounted at `/api/matches`.
 *
 * Mandatory contract:
 * - POST   /api/matches/:id/chat           -> { text } (fan & admin; moderated before persist; 5 / 10s per user)
 * Additional endpoints:
 * - GET    /api/matches/:id/chat           -> public history (?limit=1..100 & ?afterId= | ?beforeId=)
 * - DELETE /api/matches/:id/chat/:messageId -> admin-only soft-delete
 */
export function createChatRouter({
  db,
  matchEventBus,
  moderationService,
  requireAuth,
  requireRole,
  options = {},
}) {
  const router = express.Router()

  // Per-sender rate limit: 5 messages per 10 seconds per authenticated user ID
  const chatRateLimit = createRateLimiter({
    windowMs: options.rateLimit?.windowMs ?? 10_000,
    maxRequests: options.rateLimit?.maxRequests ?? 5,
    message: 'Too many chat messages. Please slow down (maximum 5 messages per 10 seconds).',
    keyGenerator: (req) => `user:${req.user.id}`,
  })

  router.get('/:id/chat', (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    const limitParam = parseSingleQueryParam(req, res, 'limit', limitQuerySchema)
    if (!limitParam.ok) return
    const afterParam = parseSingleQueryParam(req, res, 'afterId', afterIdQuerySchema)
    if (!afterParam.ok) return
    const beforeParam = parseSingleQueryParam(req, res, 'beforeId', beforeIdQuerySchema)
    if (!beforeParam.ok) return

    if (afterParam.value !== null && beforeParam.value !== null) {
      res.status(400).json({
        error: 'Validation Error',
        message: 'afterId and beforeId are mutually exclusive.',
        details: [{ field: 'afterId', message: 'Provide either afterId or beforeId, not both.' }],
      })
      return
    }

    const result = listChatMessages(db, {
      matchId: parsedId.data,
      limit: limitParam.value ?? 50,
      afterId: afterParam.value,
      beforeId: beforeParam.value,
    })

    res.status(200).json(result)
  })

  function validateChatPost(req, res, next) {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    const rawBody = req.body && typeof req.body === 'object' ? req.body : {}
    const parsedBody = chatBodySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      sendValidationError(res, parsedBody.error)
      return
    }

    assertMatchExists(db, parsedId.data)
    req.validatedChat = { matchId: parsedId.data, text: parsedBody.data.text }
    next()
  }

  router.post(
    '/:id/chat',
    requireAuth,
    requireRole('fan', 'admin'),
    validateChatPost,
    chatRateLimit,
    async (req, res) => {
      const { matchId, text } = req.validatedChat

      // Run AI moderation strictly outside any SQLite transaction so deliveries never block
      const moderation = await moderationService.moderateMessage(text)
      if (!moderation.ok) {
        res.status(503).json({
          error: 'Service Unavailable',
          message: 'Chat moderation is temporarily unavailable. Please try again later.',
        })
        return
      }

      if (!moderation.allowed) {
        res.status(422).json({
          error: 'Moderation Rejected',
          message: 'Message violates community guidelines.',
          category: moderation.category,
        })
        return
      }

      const message = createApprovedMessage(db, {
        matchId,
        userId: req.user.id,
        text,
      })

      // Broadcast only after commit on the separate chat channel (never touches match_events.seq)
      if (matchEventBus?.emitChatEvent) {
        matchEventBus.emitChatEvent({
          type: 'chat',
          matchId,
          message,
        })
      }

      res.status(201).json({ message })
    },
  )

  router.delete('/:id/chat/:messageId', requireAuth, requireRole('admin'), (req, res) => {
    const parsedId = matchIdSchema.safeParse(req.params.id)
    if (!parsedId.success) {
      sendValidationError(res, parsedId.error)
      return
    }

    const parsedMessageId = positiveIntParam.safeParse(req.params.messageId)
    if (!parsedMessageId.success) {
      sendValidationError(res, parsedMessageId.error)
      return
    }

    const rawBody = req.body === undefined ? {} : req.body
    const parsedBody = deleteBodySchema.safeParse(rawBody)
    if (!parsedBody.success) {
      sendValidationError(res, parsedBody.error)
      return
    }

    const result = softDeleteChatMessage(db, {
      matchId: parsedId.data,
      messageId: parsedMessageId.data,
      moderatedBy: req.user.id,
      reason: parsedBody.data.reason ?? null,
    })

    if (result.deleted && matchEventBus?.emitChatEvent) {
      matchEventBus.emitChatEvent({
        type: 'chat_deleted',
        matchId: parsedId.data,
        messageId: parsedMessageId.data,
      })
    }

    res.status(200).json({
      ok: true,
      matchId: result.matchId,
      messageId: result.messageId,
      status: 'deleted',
      alreadyDeleted: result.alreadyDeleted,
    })
  })

  return router
}
