import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

const SWEEP_DURATION_MS = 1250

/**
 * Editorial Matchday animated theme toggle:
 * - Light mode: Sun rises above the pitch horizon (day match).
 * - Dark mode: Sun sets, crescent moon rises, and twin stadium floodlight towers illuminate.
 * - On click: triggers a subtle, non-blocking floodlight / horizon sweep overlay
 *   (strictly using locked Editorial Matchday tokens; respects prefers-reduced-motion).
 */
export function ThemeToggleButton({ isDark, onToggle }) {
  const [sweep, setSweep] = useState(null) // { id, target: 'dark' | 'light' }
  const timerRef = useRef(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
      }
    }
  }, [])

  const handleClick = () => {
    const nextTheme = isDark ? 'light' : 'dark'
    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    if (!prefersReduced) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
      }
      setSweep({ id: Date.now(), target: nextTheme })
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        setSweep(null)
      }, SWEEP_DURATION_MS)
    }

    onToggle()
  }

  return (
    <>
      <button
        type="button"
        className={`btn btn-ghost btn-sm theme-toggle-btn${isDark ? ' is-night' : ' is-day'}`}
        onClick={handleClick}
        aria-pressed={isDark}
        aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
      >
        <svg
          className="theme-scene-icon"
          viewBox="0 0 28 20"
          width="24"
          height="17"
          aria-hidden="true"
          focusable="false"
        >
          <defs>
            <clipPath id="kb-horizon-clip">
              <rect x="0" y="0" width="28" height="16" />
            </clipPath>
          </defs>

          {/* Clipped sky above the pitch horizon */}
          <g clipPath="url(#kb-horizon-clip)">
            {/* Sun (rises in day/light mode, sets in night/dark mode) */}
            <g className="scene-sun">
              <circle cx="14" cy="11" r="4" className="scene-sun-core" />
              <g className="scene-sun-rays">
                <line x1="14" y1="3.8" x2="14" y2="5.6" />
                <line x1="8.7" y1="6.1" x2="10" y2="7.4" />
                <line x1="19.3" y1="6.1" x2="18" y2="7.4" />
                <line x1="6.8" y1="11" x2="8.5" y2="11" />
                <line x1="21.2" y1="11" x2="19.5" y2="11" />
              </g>
            </g>

            {/* Crescent Moon (rises in night/dark mode, sets in day/light mode) */}
            <g className="scene-moon">
              <path
                className="scene-moon-shape"
                d="M16.2 5.2A4.2 4.2 0 1 0 19 12.1a3.4 3.4 0 1 1-2.8-6.9Z"
              />
            </g>

            {/* Subtle stadium floodlight cones (visible in night/dark mode) */}
            <polygon className="scene-beam scene-beam-left" points="3.5,6.8 11.5,16 4.5,16" />
            <polygon className="scene-beam scene-beam-right" points="24.5,6.8 23.5,16 16.5,16" />
          </g>

          {/* Twin mini stadium floodlight towers */}
          <g className="scene-towers">
            <line x1="2.8" y1="16" x2="2.8" y2="6.6" />
            <rect x="1.2" y="5.1" width="3.2" height="1.7" rx="0.4" className="scene-lamp" />
            <line x1="25.2" y1="16" x2="25.2" y2="6.6" />
            <rect x="23.6" y="5.1" width="3.2" height="1.7" rx="0.4" className="scene-lamp" />
          </g>

          {/* Stadium / pitch horizon line */}
          <line x1="1" y1="16" x2="27" y2="16" className="scene-horizon" />
        </svg>
        <span className="theme-toggle-label">{isDark ? 'Light' : 'Dark'}</span>
      </button>

      {sweep && typeof document !== 'undefined'
        ? createPortal(
            <div
              key={sweep.id}
              className={`theme-sweep-overlay is-${sweep.target}`}
              aria-hidden="true"
            >
              {sweep.target === 'dark' ? (
                <>
                  <span className="sweep-beam sweep-beam-left" />
                  <span className="sweep-beam sweep-beam-right" />
                </>
              ) : (
                <span className="sweep-dawn" />
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
