import jwt from 'jsonwebtoken'
import { serializeUser, verifyAccessToken } from '../services/authService.js'

/**
 * Extract a Bearer token strictly from an Authorization header.
 * Returns null if the header is missing, uses another scheme, or is malformed.
 */
export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null
  const parts = authHeader.trim().split(/\s+/)
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    return null
  }
  return parts[1]
}

/**
 * Create Express authentication and role-based authorization middleware.
 * Looks up the live user row in SQLite so deleted accounts and role changes
 * take effect immediately rather than waiting for token expiration.
 */
export function createAuthMiddleware({ db, jwtSecret }) {
  const selectUserById = db.prepare(
    'SELECT id, email, name, role, created_at FROM users WHERE id = ?',
  )

  function requireAuth(req, res, next) {
    const token = extractBearerToken(req.headers.authorization)
    if (!token) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Authentication token is required.',
      })
      return
    }

    let claims
    try {
      claims = verifyAccessToken(token, jwtSecret)
    } catch (err) {
      const isExpired = err instanceof jwt.TokenExpiredError
      res.status(401).json({
        error: 'Unauthorized',
        message: isExpired
          ? 'Authentication token has expired.'
          : 'Invalid authentication token.',
      })
      return
    }

    const row = selectUserById.get(claims.userId)
    if (!row) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Authentication token is no longer valid.',
      })
      return
    }

    req.user = serializeUser(row)
    next()
  }

  function requireRole(...allowedRoles) {
    return (req, res, next) => {
      if (!req.user) {
        res.status(401).json({
          error: 'Unauthorized',
          message: 'Authentication is required.',
        })
        return
      }

      if (!allowedRoles.includes(req.user.role)) {
        res.status(403).json({
          error: 'Forbidden',
          message: 'Insufficient permissions.',
        })
        return
      }

      next()
    }
  }

  return { requireAuth, requireRole }
}
