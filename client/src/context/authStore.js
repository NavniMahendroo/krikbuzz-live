import { createContext, useContext } from 'react'

/**
 * Auth token storage key.
 *
 * SECURITY LIMITATION:
 * Storing a JWT in `localStorage` makes it accessible to same-origin JavaScript,
 * so it does NOT provide the XSS isolation of an `HttpOnly` cookie. Keep all user
 * content strictly React-escaped (no `dangerouslySetInnerHTML`) and enforce strong
 * CSP/Helmet headers on the server.
 */
export const AUTH_TOKEN_STORAGE_KEY = 'krikbuzz-auth-token'

export const AuthContext = createContext(null)

export function readStoredToken() {
  try {
    const token = window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)
    return typeof token === 'string' && token.trim().length > 0 ? token.trim() : null
  } catch {
    return null
  }
}

export function writeStoredToken(token) {
  try {
    if (token) {
      window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token)
    } else {
      window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY)
    }
  } catch {
    // Ignore storage errors (private mode / disabled storage)
  }
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider.')
  }
  return ctx
}
