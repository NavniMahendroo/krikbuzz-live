/**
 * Centralized HTTP API client for Krikbuzz Live.
 *
 * Guarantees:
 * - Attaches Authorization Bearer token when supplied (never logs tokens or passwords).
 * - Handles JSON and non-JSON error responses safely with a consistent ApiError.
 * - Preserves HTTP status and numeric Retry-After (seconds) when present.
 * - Never silently retries non-idempotent POST requests.
 */

export class ApiError extends Error {
  constructor(
    message,
    { status = 0, code = null, category = null, retryAfterSeconds = null, details = null } = {},
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.category = category
    this.retryAfterSeconds = retryAfterSeconds
    this.details = details
  }
}

function parseRetryAfter(headerValue) {
  if (!headerValue) return null
  const num = Number(headerValue)
  if (Number.isFinite(num) && num >= 0) return Math.ceil(num)
  const dateMs = Date.parse(headerValue)
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000))
  }
  return null
}

function sanitizeMessage(status, parsedBody) {
  if (parsedBody && typeof parsedBody.message === 'string' && parsedBody.message.trim()) {
    return status >= 500 && status !== 503
      ? 'Something went wrong on the server. Please try again.'
      : parsedBody.message
  }
  if (status === 0) return 'Unable to reach the server. Check your connection and try again.'
  if (status === 401) return 'Please sign in to continue.'
  if (status === 403) return 'You do not have permission to perform this action.'
  if (status === 404) return 'The requested resource was not found.'
  if (status === 429) return 'Too many requests. Please wait a moment and try again.'
  if (status >= 500) return 'Something went wrong on the server. Please try again.'
  return 'Request failed. Please try again.'
}

export async function apiRequest(path, { method = 'GET', body, token, signal } = {}) {
  const headers = { Accept: 'application/json' }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  let response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw new ApiError('Unable to reach the server. Check your connection and try again.', {
      status: 0,
      code: 'NETWORK_ERROR',
    })
  }

  const contentType = response.headers.get('content-type') || ''
  let parsed = null
  if (contentType.includes('application/json')) {
    try {
      parsed = await response.json()
    } catch (err) {
      if (err?.name === 'AbortError') throw err
      parsed = null
    }
  } else {
    try {
      const text = await response.text()
      if (text && text.trim().startsWith('{')) {
        parsed = JSON.parse(text)
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err
      parsed = null
    }
  }

  if (!response.ok) {
    throw new ApiError(sanitizeMessage(response.status, parsed), {
      status: response.status,
      code: parsed?.error ?? null,
      category: typeof parsed?.category === 'string' ? parsed.category : null,
      retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after')),
      details: parsed?.details ?? null,
    })
  }

  return parsed
}

/**
 * Shared endpoint helpers matching verified M1–M8 backend contracts.
 */
export const authApi = {
  signup(payload) {
    return apiRequest('/api/auth/signup', { method: 'POST', body: payload })
  },
  login(payload) {
    return apiRequest('/api/auth/login', { method: 'POST', body: payload })
  },
  me(token, { signal } = {}) {
    return apiRequest('/api/auth/me', { token, signal })
  },
  logout(token) {
    return apiRequest('/api/auth/logout', { method: 'POST', token })
  },
  wsTicket(token, { matchId, signal } = {}) {
    const body = matchId ? { matchId } : {}
    return apiRequest('/api/auth/ws-ticket', { method: 'POST', token, body, signal })
  },
}

export const matchesApi = {
  list({ signal } = {}) {
    return apiRequest('/api/matches', { signal })
  },
  detail(matchId, { signal } = {}) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}`, { signal })
  },
  balls(matchId, { since = 0, limit = 200, currentCycle = false, signal } = {}) {
    const params = new URLSearchParams({
      since: String(since),
      limit: String(limit),
    })
    if (currentCycle) params.set('currentCycle', '1')
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/balls?${params}`, { signal })
  },
  commentary(matchId, { sinceSeq = 0, limit = 100, signal } = {}) {
    const params = new URLSearchParams({
      sinceSeq: String(sinceSeq),
      limit: String(limit),
    })
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/commentary?${params}`, {
      signal,
    })
  },
  analytics(matchId, { signal } = {}) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/analytics`, { signal })
  },
  summaries(matchId, { signal } = {}) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/summaries`, { signal })
  },
  inningsSummary(matchId, inningsNumber, { signal } = {}) {
    return apiRequest(
      `/api/matches/${encodeURIComponent(matchId)}/innings/${encodeURIComponent(String(inningsNumber))}/summary`,
      { signal },
    )
  },
  // Non-idempotent / rate-limited: callers must NEVER automatically retry failed calls.
  ask(matchId, { question }, { token, signal } = {}) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
      method: 'POST',
      body: { question },
      token,
      signal,
    })
  },
  myPredictions(matchId, { token, signal } = {}) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/predictions/me`, {
      token,
      signal,
    })
  },
  // Non-idempotent: callers must NEVER automatically retry failed calls.
  submitPrediction(matchId, { innings, over, bucket }, { token, signal } = {}) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/predictions`, {
      method: 'POST',
      body: { innings, over, bucket },
      token,
      signal,
    })
  },
  start(matchId, payload, token) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/start`, {
      method: 'POST',
      body: payload ?? {},
      token,
    })
  },
  // Non-idempotent: callers must NEVER automatically retry ambiguous/failed calls.
  simulate(matchId, payload, token) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/simulate`, {
      method: 'POST',
      body: payload ?? {},
      token,
    })
  },
  chat(matchId, { limit = 50, afterId = null, beforeId = null, signal } = {}) {
    const params = new URLSearchParams()
    if (limit !== undefined && limit !== null) params.set('limit', String(limit))
    if (afterId !== null && afterId !== undefined) params.set('afterId', String(afterId))
    if (beforeId !== null && beforeId !== undefined) params.set('beforeId', String(beforeId))
    const qs = params.toString()
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/chat${qs ? `?${qs}` : ''}`, {
      signal,
    })
  },
  // Non-idempotent & rate-limited (5 / 10s per user): callers must NEVER auto-retry.
  sendChat(matchId, { text }, { token, signal } = {}) {
    return apiRequest(`/api/matches/${encodeURIComponent(matchId)}/chat`, {
      method: 'POST',
      body: { text },
      token,
      signal,
    })
  },
  deleteChat(matchId, messageId, { reason = null, token, signal } = {}) {
    const body = reason ? { reason } : {}
    return apiRequest(
      `/api/matches/${encodeURIComponent(matchId)}/chat/${encodeURIComponent(String(messageId))}`,
      {
        method: 'DELETE',
        body,
        token,
        signal,
      },
    )
  },
}

export const leaderboardApi = {
  get({ matchId = null, limit = 50, signal } = {}) {
    const params = new URLSearchParams()
    if (limit !== undefined && limit !== null) params.set('limit', String(limit))
    if (matchId) params.set('matchId', matchId)
    const qs = params.toString()
    return apiRequest(`/api/leaderboard${qs ? `?${qs}` : ''}`, { signal })
  },
  me(token, { matchId = null, signal } = {}) {
    const params = new URLSearchParams()
    if (matchId) params.set('matchId', matchId)
    const qs = params.toString()
    return apiRequest(`/api/leaderboard/me${qs ? `?${qs}` : ''}`, { token, signal })
  },
}
