import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import { z } from 'zod'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

/**
 * Load environment variables from repo root `.env` (if present).
 * Existing process.env values take precedence over `.env`.
 */
export function loadDotEnv() {
  dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true })
}

const emptyToUndefined = (val) => {
  if (typeof val === 'string' && val.trim() === '') return undefined
  return val
}

const JWT_EXPIRES_IN_PATTERN = /^[1-9]\d*[smhd]$/
const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'])

function isLoopbackHostname(hostname) {
  const lower = hostname.toLowerCase()
  return LOCALHOST_HOSTNAMES.has(lower) || lower.endsWith('.localhost')
}

/**
 * Parse and validate a comma-separated list of HTTP/HTTPS origins (no path, query, hash, or userinfo).
 * Accepts a single trailing slash on the root origin (e.g. `https://example.com/`) and normalizes
 * to `parsed.origin` (`https://example.com`).
 */
export function parseClientOrigins(rawValue, { isProduction = false } = {}) {
  const rawEntries = String(rawValue).split(',')
  const origins = []
  const seen = new Set()

  for (const entry of rawEntries) {
    const trimmed = entry.trim()
    if (!trimmed) {
      throw new Error('CLIENT_ORIGIN contains an empty entry.')
    }

    let parsed
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error(`CLIENT_ORIGIN entry '${trimmed}' is not a valid URL origin.`)
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`CLIENT_ORIGIN entry '${trimmed}' must use http:// or https://.`)
    }
    if (parsed.username || parsed.password) {
      throw new Error(`CLIENT_ORIGIN entry '${trimmed}' must not include credentials.`)
    }
    if (parsed.search || parsed.hash) {
      throw new Error(`CLIENT_ORIGIN entry '${trimmed}' must not include a query string or fragment.`)
    }
    if (parsed.pathname !== '/') {
      throw new Error(
        `CLIENT_ORIGIN entry '${trimmed}' must be an origin without a path (trailing slash only).`,
      )
    }
    // Reject double trailing slash like https://example.com//
    const withoutSingleSlash = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
    if (withoutSingleSlash.endsWith('/')) {
      throw new Error(`CLIENT_ORIGIN entry '${trimmed}' must not have multiple trailing slashes.`)
    }

    if (isProduction) {
      if (parsed.protocol !== 'https:') {
        throw new Error(`CLIENT_ORIGIN entry '${trimmed}' must use https:// in production.`)
      }
      if (isLoopbackHostname(parsed.hostname)) {
        throw new Error(
          `CLIENT_ORIGIN entry '${trimmed}' must not point to localhost/loopback in production.`,
        )
      }
    }

    if (!seen.has(parsed.origin)) {
      seen.add(parsed.origin)
      origins.push(parsed.origin)
    }
  }

  if (origins.length === 0) {
    throw new Error('CLIENT_ORIGIN must contain at least one valid origin.')
  }

  return Object.freeze(origins)
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    DATABASE_PATH: z.preprocess(
      emptyToUndefined,
      z.string().min(1).default('./server/data/krikbuzz.sqlite'),
    ),
    CLIENT_ORIGIN: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    JWT_SECRET: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    JWT_EXPIRES_IN: z
      .string()
      .regex(
        JWT_EXPIRES_IN_PATTERN,
        'JWT_EXPIRES_IN must be a positive integer followed by s, m, h, or d (e.g. 15m, 1h, 24h, 7d).',
      )
      .default('24h'),
    ADMIN_EMAIL: z.preprocess(
      emptyToUndefined,
      z.string().trim().toLowerCase().pipe(z.email('ADMIN_EMAIL must be a valid email address.')).optional(),
    ),
    ADMIN_PASSWORD: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .min(8, 'ADMIN_PASSWORD must be at least 8 characters long.')
        .refine(
          (val) => Buffer.byteLength(val, 'utf8') <= 72,
          'ADMIN_PASSWORD must be at most 72 bytes in UTF-8.',
        )
        .optional(),
    ),
    ADMIN_NAME: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    GEMINI_API_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    GEMINI_MODEL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    CHAT_MODERATION_TIMEOUT_MS: z.preprocess(
      emptyToUndefined,
      z.coerce
        .number()
        .int('CHAT_MODERATION_TIMEOUT_MS must be an integer.')
        .min(500, 'CHAT_MODERATION_TIMEOUT_MS must be at least 500 ms.')
        .max(15000, 'CHAT_MODERATION_TIMEOUT_MS must be at most 15000 ms.')
        .default(5000),
    ),
    AI_REQUEST_TIMEOUT_MS: z.preprocess(
      emptyToUndefined,
      z.coerce
        .number()
        .int('AI_REQUEST_TIMEOUT_MS must be an integer.')
        .min(500, 'AI_REQUEST_TIMEOUT_MS must be at least 500 ms.')
        .max(20000, 'AI_REQUEST_TIMEOUT_MS must be at most 20000 ms.')
        .default(8000),
    ),
    TRUST_PROXY_HOPS: z.preprocess(
      emptyToUndefined,
      z.coerce
        .number()
        .int('TRUST_PROXY_HOPS must be an integer.')
        .min(0, 'TRUST_PROXY_HOPS must be between 0 and 5.')
        .max(5, 'TRUST_PROXY_HOPS must be between 0 and 5.')
        .default(0),
    ),
    DEMO_SIMULATOR_ENABLED: z.preprocess(
      emptyToUndefined,
      z
        .enum(['true', 'false'])
        .optional()
        .transform((val) => (val === undefined ? undefined : val === 'true')),
    ),
    DEMO_SIMULATOR_INTERVAL_MS: z.preprocess(
      emptyToUndefined,
      z.coerce
        .number()
        .int('DEMO_SIMULATOR_INTERVAL_MS must be an integer.')
        .min(500, 'DEMO_SIMULATOR_INTERVAL_MS must be at least 500 ms.')
        .max(3000, 'DEMO_SIMULATOR_INTERVAL_MS must be at most 3000 ms.')
        .default(2500),
    ),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production') {
      if (!data.JWT_SECRET || data.JWT_SECRET.length < 32) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET is required in production and must be at least 32 characters long.',
        })
      }
      if (!path.isAbsolute(data.DATABASE_PATH)) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_PATH'],
          message:
            'DATABASE_PATH must be an absolute path in production (e.g. /var/data/krikbuzz.sqlite on a Render Persistent Disk).',
        })
      }
      if (!data.CLIENT_ORIGIN) {
        ctx.addIssue({
          code: 'custom',
          path: ['CLIENT_ORIGIN'],
          message:
            'CLIENT_ORIGIN is required in production (e.g. https://<service>.onrender.com).',
        })
      }
    } else if (data.JWT_SECRET && data.JWT_SECRET.length < 16) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET must be at least 16 characters long when provided.',
      })
    }

    if (data.CLIENT_ORIGIN) {
      try {
        parseClientOrigins(data.CLIENT_ORIGIN, {
          isProduction: data.NODE_ENV === 'production',
        })
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          path: ['CLIENT_ORIGIN'],
          message: err.message,
        })
      }
    }

    const hasAdminEmail = Boolean(data.ADMIN_EMAIL)
    const hasAdminPassword = Boolean(data.ADMIN_PASSWORD)
    if (hasAdminEmail !== hasAdminPassword) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_EMAIL'],
        message: 'ADMIN_EMAIL and ADMIN_PASSWORD must either both be set or both be omitted.',
      })
    }

    const hasGeminiKey = Boolean(data.GEMINI_API_KEY)
    const hasGeminiModel = Boolean(data.GEMINI_MODEL)
    if (hasGeminiKey !== hasGeminiModel) {
      ctx.addIssue({
        code: 'custom',
        path: [hasGeminiKey ? 'GEMINI_MODEL' : 'GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY and GEMINI_MODEL must either both be set or both be omitted.',
      })
    }
  })

/**
 * Validate and normalize an environment object into application config.
 * Pure helper so tests can validate arbitrary env snapshots cleanly.
 */
export function parseEnv(rawEnv = process.env) {
  const parsed = envSchema.safeParse(rawEnv)
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ')
    const err = new Error(`Invalid environment configuration: ${details}`)
    err.code = 'INVALID_ENV'
    err.issues = parsed.error.issues
    throw err
  }

  const env = parsed.data
  const resolvedDatabasePath = path.isAbsolute(env.DATABASE_PATH)
    ? env.DATABASE_PATH
    : path.resolve(REPO_ROOT, env.DATABASE_PATH)
  const clientOrigins = env.CLIENT_ORIGIN
    ? parseClientOrigins(env.CLIENT_ORIGIN, { isProduction: env.NODE_ENV === 'production' })
    : Object.freeze(['http://localhost:5173'])

  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    port: env.PORT,
    databasePath: resolvedDatabasePath,
    clientOrigin: clientOrigins[0],
    clientOrigins,
    jwtSecret: env.JWT_SECRET ?? null,
    jwtExpiresIn: env.JWT_EXPIRES_IN,
    adminBootstrap: env.ADMIN_EMAIL
      ? Object.freeze({
          email: env.ADMIN_EMAIL.toLowerCase(),
          password: env.ADMIN_PASSWORD,
          name: env.ADMIN_NAME ?? 'Match Admin',
        })
      : null,
    geminiApiKey: env.GEMINI_API_KEY ?? null,
    geminiModel: env.GEMINI_MODEL ?? null,
    chatModerationTimeoutMs: env.CHAT_MODERATION_TIMEOUT_MS,
    aiRequestTimeoutMs: env.AI_REQUEST_TIMEOUT_MS,
    trustProxyHops: env.TRUST_PROXY_HOPS,
    demoSimulatorEnabled:
      env.NODE_ENV === 'test' ? false : (env.DEMO_SIMULATOR_ENABLED ?? true),
    demoSimulatorIntervalMs: env.DEMO_SIMULATOR_INTERVAL_MS,
    repoRoot: REPO_ROOT,
  })
}

export function loadConfig() {
  loadDotEnv()
  return parseEnv(process.env)
}
