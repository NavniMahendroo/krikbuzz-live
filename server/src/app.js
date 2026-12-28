import fs from 'node:fs'
import path from 'node:path'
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
import { createInningsSummaryWorker } from './services/inningsSummaryService.js'
import { createMatchEventBus } from './services/matchEventBus.js'
import { createModerationService } from './services/moderationService.js'
import { createWsTicketService } from './services/wsTicketService.js'

const SPA_ROUTE_PATTERN = /^\/(?:|auth|matches|matches\/[^/]+|leaderboard)\/?$/

function isPathInsideDir(parentDir, candidatePath) {
  const rel = path.relative(parentDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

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

  const recentMatchViews = new Map()
  const markMatchViewed = (matchId) => {
    if (typeof matchId === 'string' && matchId) {
      recentMatchViews.set(matchId, Date.now())
    }
  }
  let wsViewerCheck = () => false
  const isMatchActive = (matchId) => {
    if (wsViewerCheck(matchId)) return true
    const lastView = recentMatchViews.get(matchId) ?? 0
    return Date.now() - lastView < 120_000
  }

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
      options: {
        isMatchActive,
        ...(options.commentary ?? {}),
      },
    })
    // Avoid blasting Gemini free-tier quota with ~240 seeded historical deliveries on startup
    commentaryWorker.start({ runRecovery: false })
  }

  // Attach async innings summary worker only when explicitly injected, opted in,
  // or when real Gemini env config is present (keeps mock-Gemini commentary/ask tests isolated).
  let inningsSummaryWorker = options.inningsSummaryWorker ?? null
  const hasRealGeminiEnv = Boolean(config.geminiApiKey && config.geminiModel)
  if (
    !inningsSummaryWorker &&
    options.attachInningsSummaryWorker !== false &&
    (options.attachInningsSummaryWorker === true || hasRealGeminiEnv)
  ) {
    inningsSummaryWorker = createInningsSummaryWorker({
      db,
      matchEventBus,
      geminiClient,
      options: options.inningsSummary,
    })
    inningsSummaryWorker.start()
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
  app.locals.inningsSummaryWorker = inningsSummaryWorker
  app.locals.markMatchViewed = markMatchViewed
  app.locals.setWsViewerCheck = (fn) => {
    if (typeof fn === 'function') wsViewerCheck = fn
  }

  app.disable('x-powered-by')
  // Narrow hop-count trust proxy (never blind `true`). 0 disables proxy header trust locally;
  // set TRUST_PROXY_HOPS=1 behind Render's single edge proxy.
  app.set('trust proxy', config.trustProxyHops > 0 ? config.trustProxyHops : false)

  // Narrow, explicit CSP aligned with actual client/index.html resources:
  // - Google Fonts stylesheets & font files
  // - Same-origin /theme-init.js, /favicon.svg, and built Vite bundle
  // - Same-origin WebSocket upgrade (ws:/wss:)
  // - style-src-attr 'unsafe-inline' allows React dynamic width styles without enabling <style> tags
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", 'https://fonts.googleapis.com'],
          styleSrcAttr: ["'unsafe-inline'"],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          manifestSrc: ["'self'"],
          workerSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: config.isProduction ? [] : null,
        },
      },
    }),
  )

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
      inningsSummaryWorker,
      markMatchViewed,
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

  // Plain HTTP requests to /ws (actual WebSocket upgrades are handled on the HTTP 'upgrade' event)
  app.use('/ws', (_req, res) => {
    res.status(426).json({
      error: 'Upgrade Required',
      message: 'Use a WebSocket upgrade connection for /ws.',
    })
  })

  // 404 for unknown API routes (always JSON, never SPA HTML)
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: 'Not Found',
      message: `No API route matches ${req.method} ${req.originalUrl}`,
    })
  })

  // Production static frontend serving & SPA fallback (never intercepts /api or /ws)
  const shouldServeStatic = options.serveStatic ?? config.isProduction
  if (shouldServeStatic) {
    const resolvedDist = path.resolve(
      options.clientDistDir ?? path.join(config.repoRoot, 'client', 'dist'),
    )
    const indexHtmlPath = path.join(resolvedDist, 'index.html')
    const hasBuild =
      fs.existsSync(indexHtmlPath) && isPathInsideDir(resolvedDist, path.resolve(indexHtmlPath))

    if (!hasBuild) {
      console.warn(
        JSON.stringify({
          event: 'frontend_build_missing',
          clientDistDir: resolvedDist,
          message: 'Frontend build (client/dist/index.html) was not found. Serving API only.',
        }),
      )
      app.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next()
          return
        }
        if (req.path === '/ws' || req.path.startsWith('/api')) {
          next()
          return
        }
        res.status(503).json({
          error: 'Service Unavailable',
          message: 'Frontend build is unavailable. Run the client production build first.',
        })
      })
    } else {
      const assetsPrefix = path.join(resolvedDist, 'assets') + path.sep
      app.use((req, res, next) => {
        if (req.path === '/ws' || req.path.startsWith('/api')) {
          next()
          return
        }
        // Reject raw or encoded path traversal attempts before static lookup
        let decodedPath
        try {
          decodedPath = decodeURIComponent(req.path)
        } catch {
          res.status(400).json({ error: 'Bad Request', message: 'Malformed request path.' })
          return
        }
        if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
          res.status(400).json({ error: 'Bad Request', message: 'Invalid request path.' })
          return
        }
        const candidate = path.resolve(resolvedDist, `.${decodedPath}`)
        if (!isPathInsideDir(resolvedDist, candidate)) {
          res.status(403).json({ error: 'Forbidden', message: 'Invalid request path.' })
          return
        }
        next()
      })

      app.use(
        express.static(resolvedDist, {
          index: false,
          dotfiles: 'ignore',
          fallthrough: true,
          setHeaders(res, filePath) {
            if (filePath.startsWith(assetsPrefix)) {
              res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
            } else {
              res.setHeader('Cache-Control', 'no-cache')
            }
          },
        }),
      )

      app.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next()
          return
        }
        if (req.path === '/ws' || req.path.startsWith('/api')) {
          next()
          return
        }
        if (!SPA_ROUTE_PATTERN.test(req.path)) {
          res.status(404).json({
            error: 'Not Found',
            message: `No route matches ${req.method} ${req.path}`,
          })
          return
        }
        res.setHeader('Cache-Control', 'no-cache')
        res.sendFile(indexHtmlPath)
      })
    }
  }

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
    const isIntentionalServiceUnavailable = status === 503 && err.name === 'Service Unavailable'
    const payload = {
      error: isIntentionalServiceUnavailable
        ? 'Service Unavailable'
        : status >= 500
          ? 'Internal Server Error'
          : err.name || 'Request Error',
      message:
        config.isProduction && status >= 500 && !isIntentionalServiceUnavailable
          ? 'An unexpected server error occurred.'
          : err.message || 'An unexpected server error occurred.',
    }
    res.status(status).json(payload)
  })

  return app
}
