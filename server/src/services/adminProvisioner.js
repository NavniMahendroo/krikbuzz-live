import { DEFAULT_BCRYPT_ROUNDS, hashPassword } from './authService.js'

/**
 * Safely provision the bootstrap admin account configured via environment variables.
 * - Skips when ADMIN_EMAIL / ADMIN_PASSWORD are not set.
 * - Idempotent when an admin account with the same email already exists (does not overwrite password).
 * - Refuses to silently promote an existing non-admin (fan) account to admin.
 * - Never logs plaintext passwords or password hashes.
 */
export async function provisionAdmin(db, adminBootstrap, options = {}) {
  if (!adminBootstrap) {
    return { status: 'skipped' }
  }

  const bcryptRounds = options.bcryptRounds ?? DEFAULT_BCRYPT_ROUNDS
  const email = adminBootstrap.email.trim().toLowerCase()
  const name = adminBootstrap.name.trim()

  const existing = db
    .prepare('SELECT id, email, role FROM users WHERE email = ? COLLATE NOCASE')
    .get(email)

  if (existing) {
    if (existing.role === 'admin') {
      console.log(
        JSON.stringify({
          event: 'admin_bootstrap_exists',
          userId: existing.id,
          email: existing.email,
        }),
      )
      return { status: 'exists_admin', userId: existing.id }
    }

    console.warn(
      JSON.stringify({
        event: 'admin_bootstrap_conflict',
        userId: existing.id,
        email: existing.email,
        existingRole: existing.role,
        message:
          'Refusing to silently promote an existing non-admin account matching ADMIN_EMAIL.',
      }),
    )
    return { status: 'conflict_non_admin', userId: existing.id }
  }

  const passwordHash = await hashPassword(adminBootstrap.password, bcryptRounds)
  const result = db
    .prepare(
      `INSERT INTO users (email, name, password_hash, role)
       VALUES (?, ?, ?, 'admin')`,
    )
    .run(email, name, passwordHash)

  const userId = Number(result.lastInsertRowid)

  console.log(
    JSON.stringify({
      event: 'admin_bootstrap_created',
      userId,
      email,
    }),
  )

  return { status: 'created', userId }
}
