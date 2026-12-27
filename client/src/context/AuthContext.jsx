import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, authApi } from '../lib/api.js'
import { AuthContext, readStoredToken, writeStoredToken } from './authStore.js'

const VALID_ROLES = new Set(['fan', 'admin'])

function isValidToken(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isValidUser(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof value.id === 'number' &&
      Number.isFinite(value.id) &&
      typeof value.email === 'string' &&
      value.email.trim().length > 0 &&
      typeof value.name === 'string' &&
      value.name.trim().length > 0 &&
      VALID_ROLES.has(value.role),
  )
}

/**
 * Authentication state provider backed by `/api/auth/me` boot verification.
 *
 * Note: Tokens are persisted in `localStorage` (see `authStore.js` for the XSS
 * limitation versus `HttpOnly` cookies). Role comes strictly from the verified
 * server response (`user.role`), never from client input.
 */
export function AuthProvider({ children }) {
  const [token, setToken] = useState(readStoredToken)
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(() => token !== null)

  // Read storage once on mount; reuse this value for boot verification.
  const initialTokenRef = useRef(token)
  const tokenRef = useRef(token)
  const sessionVersionRef = useRef(0)
  const bootAbortRef = useRef(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    const bootToken = initialTokenRef.current
    if (!bootToken) {
      return () => {
        mountedRef.current = false
      }
    }

    const controller = new AbortController()
    bootAbortRef.current = controller
    const requestVersion = sessionVersionRef.current
    let active = true

    const isStale = () =>
      !active || !mountedRef.current || requestVersion !== sessionVersionRef.current

    authApi
      .me(bootToken, { signal: controller.signal })
      .then((res) => {
        if (isStale()) return
        if (!isValidUser(res?.user)) {
          // Malformed 200 payload must never authenticate the user.
          // Preserve storage so a transient proxy issue does not destroy a valid session.
          setUser(null)
          return
        }
        tokenRef.current = bootToken
        setToken(bootToken)
        setUser(res.user)
      })
      .catch((err) => {
        if (isStale() || err?.name === 'AbortError') return
        // Clear invalid/expired tokens cleanly; leave network errors non-destructive.
        if (err?.status === 401 || err?.status === 403) {
          writeStoredToken(null)
          tokenRef.current = null
          setToken(null)
          setUser(null)
        }
      })
      .finally(() => {
        if (bootAbortRef.current === controller) {
          bootAbortRef.current = null
        }
        if (!isStale()) {
          setLoading(false)
        }
      })

    return () => {
      active = false
      mountedRef.current = false
      controller.abort()
      if (bootAbortRef.current === controller) {
        bootAbortRef.current = null
      }
    }
  }, [])

  const applySession = useCallback((nextToken, nextUser) => {
    sessionVersionRef.current += 1
    bootAbortRef.current?.abort()
    bootAbortRef.current = null
    initialTokenRef.current = null
    writeStoredToken(nextToken)
    tokenRef.current = nextToken
    setToken(nextToken)
    setUser(nextUser)
    setLoading(false)
  }, [])

  const login = useCallback(
    async ({ email, password }) => {
      const requestVersion = sessionVersionRef.current
      const res = await authApi.login({ email, password })
      if (!mountedRef.current || requestVersion !== sessionVersionRef.current) {
        return null
      }
      if (!isValidToken(res?.token) || !isValidUser(res?.user)) {
        throw new ApiError('Received an invalid authentication response from the server.', {
          status: 502,
          code: 'INVALID_RESPONSE',
        })
      }
      const nextToken = res.token.trim()
      applySession(nextToken, res.user)
      return res.user
    },
    [applySession],
  )

  const signup = useCallback(
    async ({ name, email, password }) => {
      const requestVersion = sessionVersionRef.current
      // Never send a client-supplied role; server enforces 'fan'.
      const res = await authApi.signup({ name, email, password })
      if (!mountedRef.current || requestVersion !== sessionVersionRef.current) {
        return null
      }
      if (!isValidToken(res?.token) || !isValidUser(res?.user)) {
        throw new ApiError('Received an invalid authentication response from the server.', {
          status: 502,
          code: 'INVALID_RESPONSE',
        })
      }
      const nextToken = res.token.trim()
      applySession(nextToken, res.user)
      return res.user
    },
    [applySession],
  )

  const logout = useCallback(async () => {
    sessionVersionRef.current += 1
    bootAbortRef.current?.abort()
    bootAbortRef.current = null
    initialTokenRef.current = null
    const activeToken = tokenRef.current
    // Clear client credentials immediately (stateless server logout does not revoke JWTs)
    writeStoredToken(null)
    tokenRef.current = null
    setToken(null)
    setUser(null)
    setLoading(false)
    if (activeToken) {
      try {
        await authApi.logout(activeToken)
      } catch {
        // Local sign-out succeeds even if the network call fails
      }
    }
  }, [])

  const value = useMemo(
    () => ({ user, token, loading, login, signup, logout }),
    [user, token, loading, login, signup, logout],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
