import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '../context/authStore.js'
import { useTheme } from '../context/themeStore.js'
import { useNetworkAndPwa } from '../hooks/usePwaInstall.js'
import { navigate } from '../lib/router.js'
import { ProfileSettingsPopover } from './ProfileSettingsPopover.jsx'
import { RoleBadge } from './StatusPill.jsx'
import { ThemeToggleButton } from './ThemeToggleButton.jsx'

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

const LANDING_NAV_ITEMS = [
  { id: 'spotlight', label: 'Live' },
  { id: 'decoded', label: 'Analytics' },
  { id: 'commentary', label: 'Commentary' },
  { id: 'predictions', label: 'Predictions' },
  { id: 'fans', label: 'Community' },
]

function handleSectionClick(event, sectionId, onNavigate) {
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
  if (onNavigate) onNavigate()
  const el = document.getElementById(sectionId)
  if (el) {
    const prefersReduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ behavior: prefersReduced ? 'auto' : 'smooth', block: 'start' })
    try {
      window.history.replaceState({}, '', `#${sectionId}`)
    } catch {
      // Ignore hash update errors
    }
  }
}

export function Layout({ route, children }) {
  const { user, loading, logout } = useAuth()
  const { theme, isDark, setTheme, toggleTheme } = useTheme()
  const { isOnline, canInstall, promptInstall } = useNetworkAndPwa()
  const [menuOpen, setMenuOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const menuToggleRef = useRef(null)
  const desktopProfileBtnRef = useRef(null)
  const mobileProfileBtnRef = useRef(null)
  const activeProfileAnchorRef = menuOpen ? mobileProfileBtnRef : desktopProfileBtnRef

  const matchesActive = route.name === 'matches' || route.name === 'match' || (route.name === 'home' && Boolean(user))
  const leaderboardActive = route.name === 'leaderboard'
  const isFullBleed = route.name === 'home' && !user && !loading
  const isPublicLanding = route.name === 'home' && !user
  const brandTarget = user ? '/matches' : '/'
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
    setProfileOpen(false)
    closeMenu()
    await logout()
    navigate('/', { replace: true })
  }

  const closeProfile = useCallback(() => setProfileOpen(false), [])

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <header className="masthead">
        <div className="container masthead-inner">
          <a
            href={brandTarget}
            className="brand-link"
            onClick={(e) => handleNavClick(e, brandTarget, closeMenu)}
          >
            <span className="brand-mark" aria-hidden="true">
              K
            </span>
            <span className="brand-wordmark">Krikbuzz Live</span>
            <span className="brand-edition">Editorial Matchday</span>
          </a>

          <nav
            className="nav-desktop"
            aria-label={isPublicLanding ? 'Landing page sections' : 'Primary navigation'}
          >
            {isPublicLanding ? (
              LANDING_NAV_ITEMS.map(({ id, label }) => (
                <a
                  key={id}
                  href={`#${id}`}
                  className="nav-link"
                  onClick={(e) => handleSectionClick(e, id, closeMenu)}
                >
                  {label}
                </a>
              ))
            ) : (
              <>
                <a
                  href="/matches"
                  className={`nav-link${matchesActive ? ' active' : ''}`}
                  aria-current={matchesActive ? 'page' : undefined}
                  onClick={(e) => handleNavClick(e, '/matches', closeMenu)}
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
              </>
            )}
          </nav>

          <div className="masthead-actions">
            {!isOnline ? (
              <span className="pill pill-offline" role="status" aria-live="polite">
                Offline
              </span>
            ) : null}

            {canInstall ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm nav-desktop"
                onClick={promptInstall}
              >
                Install app
              </button>
            ) : null}

            <ThemeToggleButton isDark={isDark} onToggle={toggleTheme} />

            {loading ? (
              <span className="user-chip" aria-live="polite">
                Checking session…
              </span>
            ) : user ? (
              <>
                <button
                  ref={desktopProfileBtnRef}
                  type="button"
                  className={`user-chip user-chip-btn${profileOpen ? ' is-open' : ''}`}
                  title={`Profile & settings (${user.email})`}
                  aria-haspopup="dialog"
                  aria-expanded={profileOpen}
                  onClick={() => setProfileOpen((prev) => !prev)}
                >
                  <span>{user.name}</span>
                  <RoleBadge role={user.role} />
                  <span className="user-chip-caret" aria-hidden="true">▾</span>
                </button>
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
              {isPublicLanding ? (
                LANDING_NAV_ITEMS.map(({ id, label }) => (
                  <a
                    key={id}
                    href={`#${id}`}
                    className="nav-link"
                    onClick={(e) => handleSectionClick(e, id, closeMenu)}
                  >
                    {label}
                  </a>
                ))
              ) : (
                <>
                  <a
                    href="/matches"
                    className={`nav-link${matchesActive ? ' active' : ''}`}
                    aria-current={matchesActive ? 'page' : undefined}
                    onClick={(e) => handleNavClick(e, '/matches', closeMenu)}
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
                </>
              )}
              {canInstall ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    closeMenu()
                    promptInstall()
                  }}
                >
                  Install app
                </button>
              ) : null}
              {user ? (
                <>
                  <button
                    ref={mobileProfileBtnRef}
                    type="button"
                    className="nav-link mobile-profile-btn"
                    aria-haspopup="dialog"
                    aria-expanded={profileOpen}
                    onClick={() => setProfileOpen((prev) => !prev)}
                  >
                    <span>{user.name} ({user.role})</span>
                    <span className="user-chip-caret" aria-hidden="true">Settings ▾</span>
                  </button>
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

      <main id="main-content" className={isFullBleed ? 'main-content main-full-bleed' : 'main-content container'}>
        {children}
      </main>

      <ProfileSettingsPopover
        open={profileOpen && Boolean(user)}
        anchorRef={activeProfileAnchorRef}
        user={user}
        theme={theme}
        onSetTheme={setTheme}
        canInstall={canInstall}
        onInstall={promptInstall}
        onLogout={handleLogout}
        onClose={closeProfile}
      />

      <footer className="site-footer">
        <div className="container footer-inner">
          <div className="footer-brand-col">
            <div className="footer-brand">
              <span className="brand-mark" aria-hidden="true">
                K
              </span>
              <span className="brand-wordmark">Krikbuzz Live</span>
            </div>
            <p className="footer-note">
              Fixtures labeled &ldquo;Simulated&rdquo; are local demo matches and do not
              represent live international cricket. Win probability is a heuristic estimate
              (heuristic-t20-v1), not calibrated AI.
            </p>
          </div>

          <nav className="footer-nav" aria-label="Footer navigation">
            {isPublicLanding ? (
              <>
                {LANDING_NAV_ITEMS.map(({ id, label }) => (
                  <a
                    key={id}
                    href={`#${id}`}
                    onClick={(e) => handleSectionClick(e, id)}
                  >
                    {label}
                  </a>
                ))}
                <a href="/auth" onClick={(e) => handleNavClick(e, '/auth')}>
                  Sign in
                </a>
              </>
            ) : (
              <>
                <a href="/matches" onClick={(e) => handleNavClick(e, '/matches')}>
                  Matches
                </a>
                <a href="/leaderboard" onClick={(e) => handleNavClick(e, '/leaderboard')}>
                  Leaderboard
                </a>
                <a href="/auth" onClick={(e) => handleNavClick(e, '/auth')}>
                  {user ? 'Account' : 'Sign in'}
                </a>
              </>
            )}
          </nav>

          <p className="footer-stack">
            React · Vite · Express · WebSockets · SQLite · Gemini API
          </p>
        </div>
      </footer>
    </div>
  )
}
