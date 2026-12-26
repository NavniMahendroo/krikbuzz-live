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

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    DATABASE_PATH: z.preprocess(
      emptyToUndefined,
      z.string().min(1).default('./server/data/krikbuzz.sqlite'),
    ),
    CLIENT_ORIGIN: z.preprocess(
      emptyToUndefined,
      z.string().min(1).default('http://localhost:5173'),
    ),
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
    } else if (data.JWT_SECRET && data.JWT_SECRET.length < 16) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET must be at least 16 characters long when provided.',
      })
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

  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    port: env.PORT,
    databasePath: resolvedDatabasePath,
    clientOrigin: env.CLIENT_ORIGIN,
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
    repoRoot: REPO_ROOT,
  })
}

export function loadConfig() {
  loadDotEnv()
  return parseEnv(process.env)
}
