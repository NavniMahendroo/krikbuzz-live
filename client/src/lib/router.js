import { useEffect, useState } from 'react'

const NAVIGATION_EVENT = 'krikbuzz:navigate'

export function matchPath(matchId, tab = null) {
  const base = `/matches/${encodeURIComponent(matchId)}`
  if (!tab) return base
  return `${base}?tab=${encodeURIComponent(tab)}`
}

export function parseRoute(pathname) {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname

  if (clean === '/' || clean === '') {
    return { name: 'home', path: '/', params: {} }
  }
  if (clean === '/matches') {
    return { name: 'matches', path: '/matches', params: {} }
  }
  if (clean === '/leaderboard') {
    return { name: 'leaderboard', path: '/leaderboard', params: {} }
  }
  if (clean === '/auth') {
    return { name: 'auth', path: '/auth', params: {} }
  }

  const matchRoute = clean.match(/^\/matches\/([^/]+)$/)
  if (matchRoute) {
    try {
      const id = decodeURIComponent(matchRoute[1])
      if (id.trim()) {
        return { name: 'match', path: clean, params: { id } }
      }
    } catch {
      return { name: 'not_found', path: clean, params: {} }
    }
  }

  return { name: 'not_found', path: clean, params: {} }
}

export function navigate(to, { replace = false } = {}) {
  if (typeof window === 'undefined') return
  const current = window.location.pathname + window.location.search
  if (current === to && !replace) return

  if (replace) {
    window.history.replaceState({}, '', to)
  } else {
    window.history.pushState({}, '', to)
  }
  window.dispatchEvent(new Event(NAVIGATION_EVENT))
  window.scrollTo({ top: 0 })
}

export function useRoute() {
  const [pathname, setPathname] = useState(() =>
    typeof window === 'undefined' ? '/' : window.location.pathname,
  )

  useEffect(() => {
    const sync = () => setPathname(window.location.pathname)
    window.addEventListener('popstate', sync)
    window.addEventListener(NAVIGATION_EVENT, sync)
    return () => {
      window.removeEventListener('popstate', sync)
      window.removeEventListener(NAVIGATION_EVENT, sync)
    }
  }, [])

  return parseRoute(pathname)
}
