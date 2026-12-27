/**
 * Lightweight in-memory sliding-window rate limiter for the single-instance
 * SQLite deployment. Does not rely on `trust proxy`.
 * State resets on process restart.
 */
export function createRateLimiter({ windowMs, maxRequests, message, keyGenerator }) {
  const buckets = new Map()
  let lastPruneAt = Date.now()
  const resolveKey =
    typeof keyGenerator === 'function'
      ? keyGenerator
      : (req) => req.ip || req.socket?.remoteAddress || 'unknown'

  function prune(now) {
    if (now - lastPruneAt < windowMs) return
    lastPruneAt = now
    const cutoff = now - windowMs
    for (const [key, timestamps] of buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff)
      if (active.length === 0) {
        buckets.delete(key)
      } else {
        buckets.set(key, active)
      }
    }
  }

  return function rateLimit(req, res, next) {
    const now = Date.now()
    prune(now)

    const key = resolveKey(req) || 'unknown'
    const cutoff = now - windowMs
    const timestamps = (buckets.get(key) ?? []).filter((ts) => ts > cutoff)

    if (timestamps.length >= maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000))
      res.set('Retry-After', String(retryAfterSeconds))
      res.status(429).json({
        error: 'Too Many Requests',
        message: message || 'Too many requests. Please try again later.',
      })
      return
    }

    timestamps.push(now)
    buckets.set(key, timestamps)
    next()
  }
}
