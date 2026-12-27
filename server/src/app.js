import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import { checkDatabaseReady } from './db/connection.js'
import { getMigrationStatus } from './db/migrate.js'
import { createAuthMiddleware, extractBearerToken } from './middleware/auth.js'
import { createAuthRouter } from './routes/authRoutes.js'
import { createChatRouter } from './routes/chatRoutes.js'
import { createMatchRouter } from './routes/matchRoutes.js'
import {
  createLeaderboardRouter,
  createMatchPredictionRouter,
} from './routes/predictionRoutes.js'
import { createAskMatchService } from './services/askMatchService.js'
import { resolveJwtSecret, verifyAccessToken } from './services/authService.js'
import { createCommentaryWorker } from './services/commentaryService.js'
import { createGeminiClient } from './services/geminiClient.js'
import { createMatchEventBus } from './services/matchEventBus.js'
import { createModerationService } from './services/moderationService.js'
import { createWsTicketService } from './services/wsTicketService.js'

/**
 * Create and configure the Express application.
 * Keeps mandatory API contracts exact:
 * - GET /api/health -> exactly { "status": "ok" }
 * - GET /api/ready  -> database readiness & migration status
 */
export function createApp({ db, config, options = {} }) {
  const app = express()
  const { secret: jwtSecret } = resolveJwtSecret(config)
  const { requireAuth, requireRole } = createAuthMiddleware({ db, jwtSecret })
  const matchEventBus = options.matchEventBus ?? createMatchEventBus()
  const wsTicketService = options.wsTicketService ?? createWsTicketService()
  const moderationService =
    options.moderationService ??
    createModerationService({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      timeoutMs: config.chatModerationTimeoutMs,
    })
  const geminiClient =
    options.geminiClient ??
    createGeminiClient({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      timeoutMs: config.aiRequestTimeoutMs,
    })
  const askMatchService =
    options.askMatchService ?? createAskMatchService({ geminiClient })

  // Attach async commentary worker only when explicitly injected or when Gemini is configured
  // (respect explicit `options.attachCommentaryWorker === false` to keep Ask-only tests isolated)
  let commentaryWorker = options.commentaryWorker ?? null
  if (
    !commentaryWorker &&
    options.attachCommentaryWorker !== false &&
    (options.attachCommentaryWorker === true || geminiClient.isConfigured)
  ) {
    commentaryWorker = createCommentaryWorker({
      db,
      matchEventBus,
      geminiClient,
      options: options.commentary,
    })
    commentaryWorker.start()
  }

  const findUserIdStmt = db.prepare('SELECT id FROM users WHERE id = ?')
  const tryAuthenticateUserId = (req) => {
    const token = extractBearerToken(req.headers.authorization)
    if (!token) return null
    try {
      const claims = verifyAccessToken(token, jwtSecret)
      const row = findUserIdStmt.get(claims.userId)
      return row ? row.id : null
    } catch {
      return null
    }
  }

  app.locals.auth = { requireAuth, requireRole }
  app.locals.matchEventBus = matchEventBus
  app.locals.wsTicketService = wsTicketService
  app.locals.commentaryWorker = commentaryWorker

  app.disable('x-powered-by')
  app.use(helmet())

  const allowedOrigins = new Set(config.clientOrigins ?? [config.clientOrigin])
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) {
          callback(null, false)
          return
        }
        callback(null, allowedOrigins.has(origin))
      },
      credentials: true,
    }),
  )

  app.use(express.json({ limit: '100kb' }))

  // Mandatory competition health contract: exact payload {"status":"ok"}
  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' })
  })

  // Separate readiness endpoint verifying SQLite connectivity and migrations
  app.get('/api/ready', (_req, res) => {
    try {
      const dbStatus = checkDatabaseReady(db)
      const migrationStatus = getMigrationStatus(db)
      const isReady = dbStatus.ok && migrationStatus.appliedCount > 0

      res.status(isReady ? 200 : 503).json({
        status: isReady ? 'ready' : 'not_ready',
        database: dbStatus,
        migrations: migrationStatus,
        environment: config.nodeEnv,
      })
    } catch (err) {
      res.status(503).json({
        status: 'not_ready',
        error: err.message,
      })
    }
  })

  // Authentication routes (/api/auth/signup, /login, /me, /logout, /ws-ticket)
  app.use(
    '/api/auth',
    createAuthRouter({
      db,
      jwtSecret,
      jwtExpiresIn: config.jwtExpiresIn,
      requireAuth,
      wsTicketService,
      options: options.auth,
    }),
  )

  // Match centre routes (/api/matches, /:id, /:id/balls, /:id/analytics, /:id/commentary, /:id/ask, /:id/start, /:id/simulate)
  app.use(
    '/api/matches',
    createMatchRouter({
      db,
      matchEventBus,
      askMatchService,
      tryAuthenticateUserId,
      requireAuth,
      requireRole,
      options: options.matches,
    }),
  )

  // Over-run prediction routes (/api/matches/:id/predictions, /:id/predictions/me)
  app.use(
    '/api/matches',
    createMatchPredictionRouter({
      db,
      requireAuth,
      requireRole,
    }),
  )

  // Match chat & AI moderation routes (/api/matches/:id/chat, DELETE /:id/chat/:messageId)
  app.use(
    '/api/matches',
    createChatRouter({
      db,
      matchEventBus,
      moderationService,
      requireAuth,
      requireRole,
      options: options.chat,
    }),
  )

  // Leaderboard & streak routes (/api/leaderboard, /api/leaderboard/me)
  app.use(
    '/api/leaderboard',
    createLeaderboardRouter({
      db,
      requireAuth,
      requireRole,
    }),
  )

  // Allow test suites or future milestones to register extra routes before 404
  if (typeof options.registerRoutes === 'function') {
    options.registerRoutes(app, { requireAuth, requireRole })
  }

  // 404 for unknown API routes
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: 'Not Found',
      message: `No API route matches ${req.method} ${req.originalUrl}`,
    })
  })

  // Centralized error handler (including malformed JSON body errors)
  app.use((err, _req, res, _next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      res.status(400).json({
        error: 'Bad Request',
        message: 'Invalid JSON request body.',
      })
      return
    }

    const status = Number.isInteger(err.status) && err.status >= 400 ? err.status : 500
    const payload = {
      error: status >= 500 ? 'Internal Server Error' : err.name || 'Request Error',
      message:
        config.isProduction && status >= 500
          ? 'An unexpected server error occurred.'
          : err.message || 'An unexpected server error occurred.',
    }
    res.status(status).json(payload)
  })

  return app
}
