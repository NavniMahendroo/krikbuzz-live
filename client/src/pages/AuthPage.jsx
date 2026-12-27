import { useRef, useState } from 'react'
import { RoleBadge } from '../components/StatusPill.jsx'
import { useAuth } from '../context/authStore.js'
import { navigate } from '../lib/router.js'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function validateFields(mode, { name, email, password }) {
  const errors = {}
  const trimmedEmail = email.trim()

  if (!trimmedEmail) {
    errors.email = 'Email address is required.'
  } else if (!EMAIL_RE.test(trimmedEmail)) {
    errors.email = 'Enter a valid email address.'
  }

  if (mode === 'signup') {
    const trimmedName = name.trim()
    if (!trimmedName) {
      errors.name = 'Display name is required.'
    } else if (trimmedName.length < 2) {
      errors.name = 'Display name must be at least 2 characters.'
    } else if (trimmedName.length > 80) {
      errors.name = 'Display name must be 80 characters or fewer.'
    }

    if (!password) {
      errors.password = 'Password is required.'
    } else if (password.length < 8) {
      errors.password = 'Password must be at least 8 characters.'
    } else if (new TextEncoder().encode(password).length > 72) {
      errors.password = 'Password must be 72 bytes or fewer.'
    }
  } else if (!password) {
    errors.password = 'Password is required.'
  }

  return errors
}

export function AuthPage() {
  const { user, loading, login, signup, logout } = useAuth()
  const [mode, setMode] = useState('login')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [formError, setFormError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)

  const switchMode = (nextMode) => {
    setMode(nextMode)
    setFieldErrors({})
    setFormError('')
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (submittingRef.current || submitting) return

    const errors = validateFields(mode, { name, email, password })
    setFieldErrors(errors)
    setFormError('')
    if (Object.keys(errors).length > 0) return

    submittingRef.current = true
    setSubmitting(true)
    try {
      let authenticatedUser = null
      if (mode === 'signup') {
        authenticatedUser = await signup({
          name: name.trim(),
          email: email.trim(),
          password,
        })
      } else {
        authenticatedUser = await login({
          email: email.trim(),
          password,
        })
      }
      if (authenticatedUser) {
        navigate('/matches', { replace: true })
      }
    } catch (err) {
      setFormError(err?.message || 'Authentication failed. Please try again.')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  if (loading) {
    return (
      <section className="auth-layout" aria-live="polite">
        <div className="state-panel">
          <h1 className="state-title">Checking session…</h1>
          <p className="state-body">Verifying your account with the matchday server.</p>
        </div>
      </section>
    )
  }

  if (user) {
    return (
      <section className="auth-layout">
        <header className="page-header">
          <p className="page-kicker">Account</p>
          <h1 className="page-title">Signed in</h1>
        </header>

        <div className="card auth-card form-stack">
          <div>
            <h2 className="match-card-title">{user.name}</h2>
            <p className="field-hint">{user.email}</p>
          </div>
          <div>
            <RoleBadge role={user.role} />
          </div>
          <p className="alert alert-info">
            Signing out clears your session token from this browser.
          </p>
          <div className="form-stack">
            <a
              href="/matches"
              className="btn btn-primary btn-block"
              onClick={(e) => {
                if (
                  e.defaultPrevented ||
                  e.button !== 0 ||
                  e.metaKey ||
                  e.ctrlKey ||
                  e.shiftKey ||
                  e.altKey
                ) {
                  return
                }
                e.preventDefault()
                navigate('/matches')
              }}
            >
              Go to matches
            </a>
            <button
              type="button"
              className="btn btn-block"
              onClick={async () => {
                await logout()
                navigate('/', { replace: true })
              }}
            >
              Sign out
            </button>
          </div>
        </div>
      </section>
    )
  }

  return (
    <section className="auth-layout">
      <header className="page-header">
        <p className="page-kicker">Matchday Access</p>
        <h1 className="page-title">{mode === 'login' ? 'Sign in' : 'Create account'}</h1>
        <p className="page-subtitle">
          {mode === 'login'
            ? 'Sign in with your Krikbuzz Live account to participate in matchday features.'
            : 'Public registration always creates a fan account. Admin access is server-managed.'}
        </p>
      </header>

      <div className="card auth-card">
        <div className="tab-bar" role="tablist" aria-label="Authentication mode">
          <button
            type="button"
            role="tab"
            id="tab-login"
            aria-selected={mode === 'login'}
            aria-controls="auth-form-panel"
            className={`tab-btn${mode === 'login' ? ' active' : ''}`}
            disabled={submitting}
            onClick={() => switchMode('login')}
          >
            Sign in
          </button>
          <button
            type="button"
            role="tab"
            id="tab-signup"
            aria-selected={mode === 'signup'}
            aria-controls="auth-form-panel"
            className={`tab-btn${mode === 'signup' ? ' active' : ''}`}
            disabled={submitting}
            onClick={() => switchMode('signup')}
          >
            Create account
          </button>
        </div>

        <form
          id="auth-form-panel"
          role="tabpanel"
          aria-labelledby={mode === 'login' ? 'tab-login' : 'tab-signup'}
          className="form-stack"
          onSubmit={handleSubmit}
          noValidate
        >
          {formError ? (
            <div className="alert alert-error" role="alert">
              {formError}
            </div>
          ) : null}

          {mode === 'signup' ? (
            <div className="field">
              <label htmlFor="auth-name">Display name</label>
              <input
                id="auth-name"
                name="name"
                type="text"
                autoComplete="name"
                value={name}
                disabled={submitting}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? 'auth-name-error' : undefined}
                required
              />
              {fieldErrors.name ? (
                <p id="auth-name-error" className="field-error">
                  {fieldErrors.name}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="field">
            <label htmlFor="auth-email">Email</label>
            <input
              id="auth-email"
              name="email"
              type="email"
              autoComplete="email"
              value={email}
              disabled={submitting}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={Boolean(fieldErrors.email)}
              aria-describedby={fieldErrors.email ? 'auth-email-error' : undefined}
              required
            />
            {fieldErrors.email ? (
              <p id="auth-email-error" className="field-error">
                {fieldErrors.email}
              </p>
            ) : null}
          </div>

          <div className="field">
            <label htmlFor="auth-password">Password</label>
            <input
              id="auth-password"
              name="password"
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              disabled={submitting}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={
                fieldErrors.password
                  ? 'auth-password-error'
                  : mode === 'signup'
                    ? 'auth-password-hint'
                    : undefined
              }
              required
            />
            {mode === 'signup' && !fieldErrors.password ? (
              <p id="auth-password-hint" className="field-hint">
                Minimum 8 characters (up to 72 UTF-8 bytes).
              </p>
            ) : null}
            {fieldErrors.password ? (
              <p id="auth-password-error" className="field-error">
                {fieldErrors.password}
              </p>
            ) : null}
          </div>

          <button
            type="submit"
            className="btn btn-primary btn-block"
            disabled={submitting}
            aria-busy={submitting}
          >
            {submitting
              ? mode === 'login'
                ? 'Signing in…'
                : 'Creating account…'
              : mode === 'login'
                ? 'Sign in'
                : 'Create fan account'}
          </button>
        </form>
      </div>
    </section>
  )
}
