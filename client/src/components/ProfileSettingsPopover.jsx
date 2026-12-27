import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  clearAllOfflineScorecards,
  listOfflineScorecards,
} from '../lib/offlineScorecardStore.js'
import { navigate } from '../lib/router.js'
import { RoleBadge } from './StatusPill.jsx'

function getInitials(name) {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (parts.length === 0) return 'K'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase()
}

/**
 * Bubbly pop-out Profile & Settings card opened from the user profile chip
 * (desktop masthead or mobile menu drawer).
 * Uses strictly real, working settings and locked Editorial Matchday tokens.
 */
export function ProfileSettingsPopover({
  open,
  anchorRef,
  user,
  theme,
  onSetTheme,
  canInstall,
  onInstall,
  onLogout,
  onClose,
}) {
  const panelRef = useRef(null)
  const [coords, setCoords] = useState(null)
  const [cachedCount, setCachedCount] = useState(null)
  const [cacheMessage, setCacheMessage] = useState('')
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    if (!open) return undefined

    let active = true
    listOfflineScorecards()
      .then((list) => {
        if (active) {
          setCachedCount(list.length)
          setCacheMessage('')
        }
      })
      .catch(() => {
        if (active) setCachedCount(0)
      })

    const updatePosition = () => {
      const vw = window.innerWidth
      if (vw < 768 || !anchorRef?.current) {
        setCoords({ mobile: true })
        return
      }
      const rect = anchorRef.current.getBoundingClientRect()
      const panelWidth = 320
      const right = Math.max(16, Math.min(vw - panelWidth - 16, vw - rect.right))
      setCoords({
        mobile: false,
        top: Math.round(rect.bottom + 12),
        right: Math.round(right),
      })
    }

    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, { passive: true })

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
        anchorRef?.current?.focus?.()
      }
    }

    const onPointerDown = (event) => {
      const target = event.target
      if (
        panelRef.current?.contains(target) ||
        anchorRef?.current?.contains(target)
      ) {
        return
      }
      onClose()
    }

    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('touchstart', onPointerDown)

    return () => {
      active = false
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition)
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('touchstart', onPointerDown)
    }
  }, [open, anchorRef, onClose])

  if (!open || !user || typeof document === 'undefined') return null

  const handleClearCache = async () => {
    if (clearing) return
    setClearing(true)
    setCacheMessage('')
    try {
      await clearAllOfflineScorecards()
      setCachedCount(0)
      setCacheMessage('Offline scorecards cleared.')
    } catch {
      setCacheMessage('Could not clear offline storage.')
    } finally {
      setClearing(false)
    }
  }

  const handleNavigate = (to) => {
    onClose()
    navigate(to)
  }

  const style =
    coords && !coords.mobile
      ? { top: `${coords.top}px`, right: `${coords.right}px` }
      : undefined

  return createPortal(
    <div className={`profile-pop-backdrop${coords?.mobile ? ' is-mobile' : ''}`}>
      <div
        ref={panelRef}
        className={`profile-pop-card${coords?.mobile ? ' is-mobile' : ''}`}
        style={style}
        role="dialog"
        aria-modal={coords?.mobile ? 'true' : undefined}
        aria-label="Profile and settings"
      >
        {!coords?.mobile ? <span className="profile-pop-caret" aria-hidden="true" /> : null}

        <div className="profile-pop-header">
          <div className="profile-pop-avatar" aria-hidden="true">
            {getInitials(user.name)}
          </div>
          <div className="profile-pop-id">
            <div className="profile-pop-name-row">
              <strong className="profile-pop-name">{user.name}</strong>
              <RoleBadge role={user.role} />
            </div>
            <span className="profile-pop-email">{user.email}</span>
          </div>
          <button
            type="button"
            className="profile-pop-close"
            onClick={() => {
              onClose()
              anchorRef?.current?.focus?.()
            }}
            aria-label="Close profile settings"
          >
            ×
          </button>
        </div>

        <p className="profile-pop-role-note">
          {user.role === 'admin'
            ? 'Admin controls enabled for starting and simulating matches.'
            : 'Predictions, streaks, and live leaderboard tracking active.'}
        </p>

        <div className="profile-pop-section">
          <span className="profile-pop-label">Appearance</span>
          <div className="profile-pop-segmented" role="group" aria-label="Theme mode">
            <button
              type="button"
              className={`profile-pop-seg-btn${theme === 'light' ? ' active' : ''}`}
              aria-pressed={theme === 'light'}
              onClick={() => onSetTheme('light')}
            >
              Day (Light)
            </button>
            <button
              type="button"
              className={`profile-pop-seg-btn${theme === 'dark' ? ' active' : ''}`}
              aria-pressed={theme === 'dark'}
              onClick={() => onSetTheme('dark')}
            >
              Night (Dark)
            </button>
          </div>
        </div>

        <div className="profile-pop-section">
          <span className="profile-pop-label">Offline Scorecards</span>
          <div className="profile-pop-row">
            <span className="profile-pop-hint">
              {cachedCount === null
                ? 'Checking saved scorecards…'
                : cachedCount === 0
                  ? 'No scorecards cached yet.'
                  : `${cachedCount} saved ${cachedCount === 1 ? 'scorecard' : 'scorecards'} ready offline.`}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm profile-pop-pill-btn"
              onClick={handleClearCache}
              disabled={clearing || !cachedCount}
            >
              {clearing ? 'Clearing…' : 'Clear'}
            </button>
          </div>
          {cacheMessage ? <span className="profile-pop-feedback">{cacheMessage}</span> : null}
        </div>

        <div className="profile-pop-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm profile-pop-pill-btn"
            onClick={() => handleNavigate('/matches')}
          >
            Matches
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm profile-pop-pill-btn"
            onClick={() => handleNavigate('/leaderboard')}
          >
            Leaderboard
          </button>
          {canInstall ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm profile-pop-pill-btn"
              onClick={() => {
                onClose()
                onInstall()
              }}
            >
              Install app
            </button>
          ) : null}
        </div>

        <button
          type="button"
          className="btn btn-primary btn-sm profile-pop-signout"
          onClick={() => {
            onClose()
            onLogout()
          }}
        >
          Sign out
        </button>
      </div>
    </div>,
    document.body,
  )
}
