/* Krikbuzz Live — Service Worker (App Shell & Offline Navigation)
 *
 * Security & caching contract:
 * - Caches ONLY same-origin GET app-shell & static build assets in `krikbuzz-shell-v2`.
 * - Hashed Vite build assets (`/assets/*`) use cache-first.
 * - Unhashed public assets (`/manifest.webmanifest`, `/theme-init.js`, icons, etc.)
 *   use stale-while-revalidate so updates never stay stale indefinitely.
 * - Navigation requests use network-first with cached app-shell (`/`) offline fallback.
 * - NEVER caches POST/PUT/PATCH/DELETE, `/ws`, `/api/*`, Authorization-bearing requests,
 *   no-store responses, JWTs, chat messages, admin operations, predictions, or Ask Match responses.
 * - Does NOT force skipWaiting mid-session when an active controller exists, avoiding
 *   disrupting unsaved work or active sessions.
 */

const SHELL_CACHE_NAME = 'krikbuzz-shell-v2'
const PRECACHE_URLS = [
  '/',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/theme-init.js',
]

function isHashedAssetPath(pathname) {
  return pathname.startsWith('/assets/')
}

function isUnhashedPublicAssetPath(pathname) {
  return /\.(?:js|css|svg|png|jpg|jpeg|webp|ico|woff2|webmanifest)$/i.test(pathname)
}

function isCacheableResponse(request, response) {
  if (!response || response.status !== 200 || response.type !== 'basic') {
    return false
  }
  if (request.headers.has('authorization')) {
    return false
  }
  const cacheControl = response.headers.get('cache-control') || ''
  if (/\bno-store\b/i.test(cacheControl)) {
    return false
  }
  return true
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_URLS.map((url) =>
            fetch(new Request(url, { cache: 'reload' })).then((response) => {
              if (response.ok && response.type === 'basic') {
                return cache.put(url, response)
              }
              return undefined
            }),
          ),
        ),
      ),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})

self.addEventListener('fetch', (event) => {
  const { request } = event

  // Strictly ignore non-GET requests (POST/PUT/PATCH/DELETE)
  if (request.method !== 'GET') return

  let url
  try {
    url = new URL(request.url)
  } catch {
    return
  }

  // Strictly ignore cross-origin requests (e.g., fonts or external APIs)
  if (url.origin !== self.location.origin) return

  // Strictly NEVER cache WebSocket upgrades, API routes, or authenticated requests
  if (url.pathname === '/ws' || url.pathname.startsWith('/api/') || url.pathname === '/api') {
    return
  }
  if (request.headers.has('authorization')) return

  // SPA navigation requests: network-first, falling back to cached app shell (`/`)
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (isCacheableResponse(request, response)) {
            const copy = response.clone()
            caches.open(SHELL_CACHE_NAME).then((cache) => cache.put('/', copy)).catch(() => {})
          }
          return response
        })
        .catch(() =>
          caches.open(SHELL_CACHE_NAME).then((cache) =>
            cache.match('/').then((cached) => {
              if (cached) return cached
              return new Response(
                '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Krikbuzz Live — Offline</title><style>body{font-family:system-ui,sans-serif;background:#181a17;color:#f3efe6;display:grid;place-items:center;min-height:100vh;margin:0;padding:1.5rem;text-align:center}main{max-width:420px;border:1px solid #333730;background:#232621;padding:1.75rem;border-radius:8px}h1{margin:0 0 .5rem;font-size:1.5rem}p{color:#a8a29e;line-height:1.5;margin:0}</style></head><body><main><h1>You are offline</h1><p>Reconnect to the internet to load Krikbuzz Live and save scorecards for offline viewing.</p></main></body></html>',
                {
                  status: 503,
                  headers: { 'Content-Type': 'text/html; charset=utf-8' },
                },
              )
            }),
          ),
        ),
    )
    return
  }

  // Hashed Vite build assets (/assets/*): cache-first (immutable)
  if (isHashedAssetPath(url.pathname)) {
    event.respondWith(
      caches.open(SHELL_CACHE_NAME).then((cache) =>
        cache.match(request).then((cached) => {
          if (cached) return cached
          return fetch(request).then((response) => {
            if (isCacheableResponse(request, response)) {
              cache.put(request, response.clone()).catch(() => {})
            }
            return response
          })
        }),
      ),
    )
    return
  }

  // Unhashed public assets (manifest, icons, theme-init.js, hero image): stale-while-revalidate
  if (isUnhashedPublicAssetPath(url.pathname)) {
    event.respondWith(
      caches.open(SHELL_CACHE_NAME).then((cache) =>
        cache.match(request).then((cached) => {
          const networkFetch = fetch(request)
            .then((response) => {
              if (isCacheableResponse(request, response)) {
                cache.put(request, response.clone()).catch(() => {})
              }
              return response
            })
            .catch(() => cached || Response.error())

          return cached || networkFetch
        }),
      ),
    )
  }
})
