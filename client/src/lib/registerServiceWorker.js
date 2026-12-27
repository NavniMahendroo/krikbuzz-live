/**
 * Register the Krikbuzz Live native service worker for app-shell caching and offline navigation.
 * Updates activate safely without forcibly interrupting or reloading an active user session.
 */
export function registerServiceWorker() {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return
  }

  const isSecureContextOrLocal =
    window.isSecureContext ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1'

  if (!isSecureContextOrLocal) return

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              // Notify listeners cleanly without forcing mid-session skipWaiting or page reload
              window.dispatchEvent(
                new CustomEvent('krikbuzz:sw-update-ready', { detail: { registration } }),
              )
            }
          })
        })
      })
      .catch(() => {
        // Ignore registration errors gracefully (e.g., private browsing restrictions)
      })
  })

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // Intentionally avoid auto-reloading so unsaved forms, chat drafts, or sessions are never lost.
    window.dispatchEvent(new CustomEvent('krikbuzz:sw-controller-changed'))
  })
}
