import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../context/authStore.js'
import { useTheme } from '../context/themeStore.js'
import { navigate } from '../lib/router.js'
import { RoleBadge } from './StatusPill.jsx'

function handleNavClick(event, to, onNavigate) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return
  }
  event.preventDefault()
  navigate(to)
  if (onNavigate) onNavigate()
}

export function Layout({ route, children }) {
  const { user, loading, logout } = useAuth()
  const { isDark, toggleTheme } = useTheme()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuToggleRef = useRef(null)

  const matchesActive = route.name === 'home' || route.name === 'match'
  const leaderboardActive = route.name === 'leaderboard'
  const closeMenu = () => setMenuOpen(false)

  useEffect(() => {
    if (!menuOpen) return undefined

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        setMenuOpen(false)
        menuToggleRef.current?.focus()
      }
    }

    const mediaQuery =
      typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 768px)') : null
    const onMediaChange = (event) => {
      if (event.matches) {
        setMenuOpen(false)
      }
    }

    document.addEventListener('keydown', onKeyDown)
    mediaQuery?.addEventListener?.('change', onMediaChange)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      mediaQuery?.removeEventListener?.('change', onMediaChange)
    }
  }, [menuOpen])

  const handleLogout = async () => {
    closeMenu()
    await logout()
  }

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <header className="masthead">
        <div className="container masthead-inner">
          <a
            href="/"
            className="brand-link"
            onClick={(e) => handleNavClick(e, '/', closeMenu)}
          >
            <span className="brand-mark" aria-hidden="true">
              K
            </span>
            <span className="brand-wordmark">Krikbuzz Live</span>
            <span className="brand-edition">Editorial Matchday</span>
          </a>

          <nav className="nav-desktop" aria-label="Primary navigation">
            <a
              href="/"
              className={`nav-link${matchesActive ? ' active' : ''}`}
              aria-current={matchesActive ? 'page' : undefined}
              onClick={(e) => handleNavClick(e, '/', closeMenu)}
            >
              Matches
            </a>
            <a
              href="/leaderboard"
              className={`nav-link${leaderboardActive ? ' active' : ''}`}
              aria-current={leaderboardActive ? 'page' : undefined}
              onClick={(e) => handleNavClick(e, '/leaderboard', closeMenu)}
            >
              Leaderboard
            </a>
          </nav>

          <div className="masthead-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={toggleTheme}
              aria-pressed={isDark}
              aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
            >
              {isDark ? 'Light' : 'Dark'}
            </button>

            {loading ? (
              <span className="user-chip" aria-live="polite">
                Checking session…
              </span>
            ) : user ? (
              <>
                <span className="user-chip" title={user.email}>
                  <span>{user.name}</span>
                  <RoleBadge role={user.role} />
                </span>
                <button
                  type="button"
                  className="btn btn-sm nav-desktop"
                  onClick={handleLogout}
                >
                  Sign out
                </button>
              </>
            ) : (
              <a
                href="/auth"
                className="btn btn-primary btn-sm masthead-auth-link"
                onClick={(e) => handleNavClick(e, '/auth', closeMenu)}
              >
                Sign in
              </a>
            )}

            <button
              ref={menuToggleRef}
              type="button"
              className="btn btn-ghost btn-sm mobile-menu-toggle"
              aria-expanded={menuOpen}
              aria-controls="mobile-nav"
              aria-label={menuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              {menuOpen ? 'Close' : 'Menu'}
            </button>
          </div>
        </div>

        {menuOpen ? (
          <nav id="mobile-nav" className="nav-mobile" aria-label="Mobile navigation">
            <div className="container nav-mobile-inner">
              <a
                href="/"
                className={`nav-link${matchesActive ? ' active' : ''}`}
                aria-current={matchesActive ? 'page' : undefined}
                onClick={(e) => handleNavClick(e, '/', closeMenu)}
              >
                Matches
              </a>
              <a
                href="/leaderboard"
                className={`nav-link${leaderboardActive ? ' active' : ''}`}
                aria-current={leaderboardActive ? 'page' : undefined}
                onClick={(e) => handleNavClick(e, '/leaderboard', closeMenu)}
              >
                Leaderboard
              </a>
              {user ? (
                <>
                  <div className="nav-link" aria-label="Signed in account">
                    {user.name} ({user.role})
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={handleLogout}
                  >
                    Sign out
                  </button>
                </>
              ) : (
                <a
                  href="/auth"
                  className="btn btn-primary btn-sm"
                  onClick={(e) => handleNavClick(e, '/auth', closeMenu)}
                >
                  Sign in
                </a>
              )}
            </div>
          </nav>
        ) : null}
      </header>

      <main id="main-content" className="main-content container">
        {children}
      </main>

      <footer className="site-footer">
        <div className="container footer-inner">
          <p>Krikbuzz Live — Editorial Matchday edition.</p>
          <p>
            Fixtures labeled &ldquo;Simulated&rdquo; are local demo matches and do not
            represent live international cricket.
          </p>
        </div>
      </footer>
    </div>
  )
}
