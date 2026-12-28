# Krikbuzz Live

**Live Demo:** [https://krikbuzz-live-a4os.onrender.com/](https://krikbuzz-live-a4os.onrender.com/)

An **Editorial Matchday** full-stack live cricket match centre featuring ordered WebSocket ball-by-ball replay, over-run predictions with exact-hit streaks and leaderboard rankings, AI-moderated live fan chat, heuristic win probability and match momentum analytics, async AI commentary, and grounded match Q&A.

> **Important Notice — Simulated Fixtures**
> All seeded matches in this repository are **simulated local demo fixtures** (`is_simulated = 1`) and are clearly labeled as such in the UI and API responses. They do not represent live international cricket feeds.

### AI innings summaries
Open the completed match **New Zealand vs Pakistan** (`nz-vs-pak-t20-completed`) to see an AI summary with 3 highlights for each innings. Summaries are generated when an innings ends. They are turned off for the looping `demo` match to save AI quota.

---

## Features

- **Flagship Editorial Landing Page (`/`)** — Full-width dusk cricket stadium hero (original locally bundled artwork), smooth-scroll section navigation (`Live`, `Analytics`, `Commentary`, `Predictions`, `Community`), real API-backed previews, and clean auth flow (public CTAs → `/auth`; login/signup → `/matches` dashboard; sign out → `/`).
- **Match Centre & Scoring Engine** — Ball-by-ball commentary feed, innings scorecards, batters/bowlers stats, fall of wickets, extras (wides, no-balls, byes, leg-byes), strike rotation, free-hit state machine, deterministic bowler selection, and `?tab=` deep linking.
- **Always-Live Looping Demo Match (`id: "demo"`)** — Background simulator bowling 1 simulated delivery every `2.5s` (≤ `3s`) through the normal scoring, analytics, commentary, and WebSocket pipeline, automatically restarting a fresh match cycle (`current_cycle + 1`) when completed while preserving monotonic `match_events.seq` history and full `/balls` history (never runs in `NODE_ENV=test`).
- **Race-Free Realtime Streaming** — WebSocket `/ws` fanout using a `BUFFERING -> REPLAYING -> FLUSHING -> LIVE` state machine emitting **`"type": "ball"`** with increasing integer `"seq"` for every delivery (live and replayed), gap detection, duplicate suppression, slow-consumer termination, no-`Origin` support for non-browser/CLI clients (unknown browser origins still blocked with `403`), and isolated side-channel broadcasting (`chat`, `chat_deleted`, `analytics`, `commentary`, `innings_summary`).
- **Authentication & Role-Based Access Control (RBAC)** — Fan signup (strictly `fan`; rejects client-supplied `role`), bcrypt hashing (12 rounds, 72-byte UTF-8 boundary, dummy-hash login comparison), HS256 JWT with issuer/audience, live SQLite role lookup, safe env-based admin bootstrap, and single-use opaque 30-second WebSocket tickets.
- **Admin Match Simulation** — Server-enforced admin-only match start and random/manual delivery simulation with non-idempotent safety (never auto-retried on ambiguous errors).
- **Predictions, Streaks & Leaderboard** — Fan over-run bucket predictions (`0-5`, `6-10`, `11+`), atomic lock on the first ball of an over (including illegal deliveries), settlement (`10` exact / `3` adjacent / `0` miss), innings-end voiding, exact-hit streak tracking, deterministic leaderboard ranking (`totalPoints DESC`, `exactCount DESC`, `bestStreak DESC`, `userId ASC`), and both `GET /api/leaderboard` and `GET /api/matches/:id/leaderboard`.
- **Realtime Moderated Chat** — Public history with `beforeId` scrollback and paginated `afterId` catch-up, fail-closed Gemini moderation before persistence (`422` rejected, `503` unavailable), `5 messages / 10s` per-user rate limiting, and admin-only soft deletion broadcast over WebSocket.
- **Analytics & Win Probability** — Deterministic `heuristic-t20-v1` win probability and over-by-over momentum SVG chart (with keyboard navigation and screen-reader table).
- **Async AI Commentary, Grounded Ask Match & Innings Summaries** — Non-blocking, bounded, crash-recoverable Gemini commentary worker with fallback commentary and `429` cooldown circuit breaker; grounded `POST /api/matches/:id/ask` with server-side citation allowlist validation; and **"THE INNINGS, DECODED"** — persisted 3-highlight AI innings summaries generated automatically when an innings completes, validated strictly against stored match facts with live WebSocket updates and admin-only retry recovery.
- **Installable Offline Scorecard PWA** — Web App Manifest, native `beforeinstallprompt` install support, service worker (`krikbuzz-shell-v2`) with cache-first hashed assets, stale-while-revalidate public files, and network-first SPA fallback (excluding `/api/*`, `/ws`, and authenticated requests), plus versioned IndexedDB (`SNAPSHOT_VERSION = 2`) storing public scorecards and completed 3-highlight AI summaries with offline `/matches` discovery.
- **Match Centre & UI Polish** — React 19 + Vite frontend with animated sun/moon rise-and-set + stadium floodlight Light/Dark theme toggle (zero-flash `/theme-init.js`), bubbly pop-out Profile & Settings card (`fan`/`admin`), Barlow Condensed & DM Sans typography, accessible keyboard tab navigation (`ArrowLeft`/`ArrowRight`/`Home`/`End`), and responsive layouts from `320px` to desktop.

---

## Architecture

Single-service full-stack architecture optimized for a single Render Web Service with a Persistent Disk:

```text
krikbuzz-live/
├── client/                  # React 19 + Vite SPA
│   ├── public/              # favicon.svg, hero-stadium.jpg, icon-192.png, icon-512.png, manifest.webmanifest, sw.js, theme-init.js
│   └── src/
│       ├── components/      # Layout, ThemeToggleButton, ProfileSettingsPopover, StatusPill, AsyncState, match/* panels
│       ├── context/         # AuthContext, ThemeContext
│       ├── hooks/           # useMatchStream (WS replay + side-channels)
│       ├── lib/             # api.js, format.js, router.js
│       ├── pages/           # LandingPage, MatchesPage, MatchCentrePage, LeaderboardPage, AuthPage
│       └── styles/          # tokens.css, global.css
├── server/                  # Node.js 26 + Express 5 + ws + better-sqlite3
│   ├── scripts/             # benchmark-ws.js (50-client WS latency & replay benchmark)
│   ├── src/
│   │   ├── config/          # env.js (strict Zod validation)
│   │   ├── db/              # connection.js, migrate.js, migrations/, seed.js, seedFixtures.js
│   │   ├── middleware/      # auth.js, rateLimit.js
│   │   ├── routes/          # authRoutes, matchRoutes, predictionRoutes, chatRoutes
│   │   ├── services/        # scoreboard, match, demoSimulator, prediction, chat, moderation, analytics, gemini, commentary, askMatch, wsTicket, eventBus, adminProvisioner
│   │   ├── ws/              # wsServer.js
│   │   ├── app.js           # Express app, Helmet CSP, static serving + SPA fallback
│   │   └── index.js         # Lifecycle, 0.0.0.0 bind, graceful SIGINT/SIGTERM shutdown
│   └── test/                # 12+ isolated node:test suites (:memory: / tmpdir)
├── .env.example             # Environment variable template (no secrets)
├── render.yaml              # Render Blueprint (1 Web Service + Persistent Disk)
└── package.json             # Root scripts orchestrating server & client
```

In production (`NODE_ENV=production`), Express serves the built `client/dist` bundle with narrow Helmet CSP directives and SPA fallback for `/`, `/auth`, `/matches`, `/matches/:id`, and `/leaderboard`, while keeping `/api/*` returning JSON 404s and `/ws` dedicated to WebSocket upgrades.

---

## Prerequisites

- **Node.js `>=26.0.0 <27.0.0`** (verified locally on `v26.3.0`; Render supports Node `26.x`, pinned to `26.15.1` in `render.yaml`).
- **npm** (`11.x` verified locally).
- Optional: A Google Gemini API key and model name if enabling live AI commentary, chat moderation, or Ask Match.

---

## Local Setup & Development

```bash
# 1. Install dependencies for both workspaces
npm --prefix server ci
npm --prefix client ci

# 2. Create local environment file from template
cp .env.example .env

# 3. Run database migrations and deliberately seed the 4 simulated demo fixtures
npm run migrate
npm run seed

# 4. Run backend (http://localhost:3001) and frontend (http://localhost:5173)
npm run dev:server
# In a second terminal:
npm run dev:client
```

The Vite dev server proxies `/api` and `/ws` directly to `http://localhost:3001` / `ws://localhost:3001`.

### Admin Bootstrap (Local or Production)

Public signup always creates a `fan` account and rejects requests containing a `role` field (`400`). To provision an admin account, set both `ADMIN_EMAIL` and `ADMIN_PASSWORD` (and optionally `ADMIN_NAME`) in `.env` or Render environment variables before starting the server. Admin provisioning:
- Runs automatically before the server accepts traffic.
- Is idempotent for an existing admin email (does not overwrite passwords).
- Refuses to silently promote an existing `fan` account matching `ADMIN_EMAIL`.

---

## Environment Variables

All secrets must be supplied via `.env` (gitignored) locally or via the Render dashboard in production. Never commit secrets.

| Variable | Required in Prod? | Default / Bounds | Description |
|---|---|---|---|
| `NODE_ENV` | Yes (`production`) | `development \| test \| production` (`development`) | Enables strict production validation and static SPA serving |
| `PORT` | Managed by Render | `1–65535` (`3001`) | HTTP + WebSocket listen port (binds `0.0.0.0`) |
| `DATABASE_PATH` | **Yes** | `./server/data/krikbuzz.sqlite` | Must be an absolute path in production (e.g. `/var/data/krikbuzz.sqlite`) |
| `CLIENT_ORIGIN` | **Yes** | `http://localhost:5173` | Comma-separated origins; must be `https://` and non-loopback in production. Drives both CORS and WS `Origin` checks |
| `TRUST_PROXY_HOPS` | Recommended (`1` on Render) | Integer `0–5` (`0`) | Exact reverse-proxy hop count for `req.ip` rate limiting. Never set blind `true` |
| `JWT_SECRET` | **Yes** | `>= 32` chars in prod | Ephemeral random per-process secret generated in dev/test when unset |
| `JWT_EXPIRES_IN` | Optional | `/^[1-9]\d*[smhd]$/` (`24h`) | Compact token expiry duration (`15m`, `1h`, `24h`, `7d`) |
| `ADMIN_EMAIL` | Recommended | Optional pair | Bootstrap admin email (must be set with `ADMIN_PASSWORD`) |
| `ADMIN_PASSWORD` | Recommended | `8+` chars, `<= 72` UTF-8 bytes | Bootstrap admin password (must be set with `ADMIN_EMAIL`) |
| `ADMIN_NAME` | Optional | `Match Admin` | Display name for bootstrap admin |
| `GEMINI_API_KEY` | For AI features | Optional pair | Sent only in `x-goog-api-key` header (must be paired with `GEMINI_MODEL`) |
| `GEMINI_MODEL` | For AI features | Optional pair | Explicit model name, no hardcoded fallback (must be paired with `GEMINI_API_KEY`) |
| `CHAT_MODERATION_TIMEOUT_MS` | Optional | Integer `500–15000` (`5000`) | Fail-closed timeout for chat moderation Gemini requests |
| `AI_REQUEST_TIMEOUT_MS` | Optional | Integer `500–20000` (`8000`) | Timeout for async commentary and Ask Match Gemini requests |
| `DEMO_SIMULATOR_ENABLED` | Optional | `'true' \| 'false'` (`true`; forced `false` in `test`) | Enables the always-live looping `demo` match simulator |
| `DEMO_SIMULATOR_INTERVAL_MS` | Optional | Integer `500–3000` (`2500`) | Interval between automated deliveries on `demo` |

---

## Database Migrations & Seeding

- **Migrations run automatically on every server startup** via `runMigrations(db)` inside `server/src/index.js` and are idempotent (`schema_migrations` table).
- **Seeding runs idempotently on server startup** (`seedDatabase(db)` inside `server/src/index.js`) so ephemeral filesystems (such as Render Free `/tmp/krikbuzz.sqlite`) always come back with all 4 simulated T20 matches (`demo`, `ind-vs-aus-t20-live`, `eng-vs-sa-t20-upcoming`, and completed archive fixture `nz-vs-pak-t20-completed`). You can also run `npm run seed` manually.
- SQLite runs with `journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`, and `synchronous = NORMAL`.

---

## API & WebSocket Overview

### Mandatory & Core HTTP Endpoints
- `GET /api/health` → exactly `{"status":"ok"}`
- `GET /api/ready` → SQLite connectivity & migration status (`200` / `503`)
- `POST /api/auth/signup` → `{ email, password, name }` → `201 { token, user }` (fan-only; rejects `role`)
- `POST /api/auth/login` → `{ email, password }` → `200 { token, user }`
- `GET /api/auth/me` / `POST /api/auth/logout` (stateless)
- `POST /api/auth/ws-ticket` → Bearer auth → `200 { ticket, expiresInSeconds, expiresAt }` (user-rate-limited, `30s`, single-use)
- `GET /api/matches` / `GET /api/matches/:id`
- `GET /api/matches/:id/balls?since=<seq>&limit=<1..10000>[&currentCycle=1]` (reads append-only `match_events` so past `demo` cycles remain available; default `limit = 10000`; `?currentCycle=1` filters to the active cycle)
- `GET /api/matches/:id/analytics`
- `GET /api/matches/:id/commentary?sinceSeq=<seq>&limit=<1..100>`
- `GET /api/matches/:id/summaries` / `GET /api/matches/:id/innings/:inningsNumber/summary`
- `POST /api/matches/:id/innings/:inningsNumber/summary/retry` (admin-only; recovers failed summaries without resetting attempt history or overwriting completed summaries)
- `POST /api/matches/:id/ask` → `{ question }` → `{ answer, supported, basedOn, citations, evidence, ... }` (`10 / 60s`)
- `POST /api/matches/:id/start` (admin-only)
- `POST /api/matches/:id/simulate` (admin-only; non-idempotent)
- `POST /api/matches/:id/predictions` (fan-only) & `GET /api/matches/:id/predictions/me` (fan-only)
- `GET /api/matches/:id/leaderboard?limit=<1..100>` & `GET /api/leaderboard?limit=<1..100>&matchId=<id>` & `GET /api/leaderboard/me?matchId=<id>` (fan-only)
- `GET /api/matches/:id/chat?limit=<1..100>&afterId=<id>|beforeId=<id>`
- `POST /api/matches/:id/chat` → `{ text }` (fan/admin; AI moderated; `5 / 10s` per user)
- `DELETE /api/matches/:id/chat/:messageId` (admin-only soft delete)

### WebSocket Stream
`WS /ws?matchId=<id>&since=<seq>[&ticket=<opaqueTicket>]`
- Anonymous public viewing is allowed; authenticated users obtain a short-lived opaque ticket via `POST /api/auth/ws-ticket` so JWTs are never placed in URLs.
- Ball delivery frames emit **`"type": "ball"`** with strictly increasing integer **`"seq"`** (both live and replayed). Non-ball lifecycle/prediction frames emit `"type": "event"` with `"eventType"`.
- Side-channel frames (`chat`, `chat_deleted`, `analytics`, `commentary`, `innings_summary`) never affect `match_events.seq` or replay buffers.
- Read-only stream: client writes are rejected with `READ_ONLY_STREAM`.

---

## AI Features & Guardrails

- **Async AI Commentary** — Triggered after a delivery commits on a bounded in-memory worker queue (`maxConcurrency: 2`, `maxQueueSize: 100`, `maxAttempts: 2`) with a `30s` HTTP `429` cooldown circuit breaker. Historical backfill on startup is disabled (`runRecovery: false`) to protect free-tier quota. For the looping `demo` match, commentary is **viewer-aware, daily-capped (`120/day`), and batched** (1 Gemini call covers up to 30 waiting balls every `60s`; `0` calls when nobody is watching `demo`). Deterministic fallback commentary always displays immediately.
- **AI Innings Summary (3 Highlights)** — Automatically triggered on `innings_change` and `match_completed` events using a bounded, deterministic SQLite snapshot (batting, bowling, partnerships, fall of wickets, phase splits, over progression). Strict server-side validation enforces **exact length `3`**, distinct headlines, verbatim `evidenceAllowlist` keys, over bounds, and innings run/wicket numeric sanity checks. Supports bounded `429` cooldown retry, immutable `completed` rows, and deliberate admin-only retry (`attempts` preserved for auditability).
- **Chat Moderation (Fail-Closed)** — Every chat POST passes Gemini moderation *outside* SQLite transactions before insertion. Rejected messages (`422`) are never stored. Missing config, timeouts, safety errors, or malformed verdicts fail closed with `503`.
- **Grounded Ask Match** — Uses a bounded SQLite read snapshot and strict server-side citation allowlist validation, answering strictly from stored facts and refusing unsupported questions.
- **Win Probability & Momentum** — Computed deterministically by the `heuristic-t20-v1` formula from persisted match state for fast, transparent over-by-over analytics.

---

## Offline Scorecard PWA

- **Manifest & Icons:** `client/public/manifest.webmanifest` (`display: standalone`, `start_url: /matches`, `192×192` and `512×512` PNG icons + `favicon.svg`).
- **Service Worker (`krikbuzz-shell-v2`):** Hash-versioned `/assets/*` served `cache-first`, unhashed public files (`/manifest.webmanifest`, `/theme-init.js`, icons) served `stale-while-revalidate`, and navigation requests served `network-first` with cached `/` app-shell fallback. Non-`GET` requests, cross-origin requests, `/ws`, `/api/*`, `Authorization` headers, and `no-store` responses are strictly excluded from Cache Storage.
- **Public-Only IndexedDB Store (`SNAPSHOT_VERSION = 2`):** Stores only allowlisted public cricket scorecard fields and **completed, validated 3-highlight AI innings summaries** (keyed by `matchId`, backward-compatible with v1 snapshots). Offline mode displays `OFFLINE` status, `Last synced` timestamp, stale-data notice, and saved match discovery cards on `/matches` while pausing background polling and WebSocket updates.

---

## Production Deployment (Render)

A Blueprint file ([render.yaml](./render.yaml)) is provided for **one Render Web Service + one Persistent Disk**:

1. **Plan:** Persistent disks require a paid Render Web Service plan (e.g., `starter`).
2. **Runtime:** Node `26.15.1` (`NODE_VERSION=26.15.1`, compatible with `>=26.0.0 <27.0.0`).
3. **Build command:** `npm --prefix server ci && npm --prefix client ci --include=dev && npm run build`
4. **Start command:** `npm start`
5. **Health check path:** `/api/health`
6. **Persistent Disk:** Mount `krikbuzz-data` at `/var/data` (`DATABASE_PATH=/var/data/krikbuzz.sqlite`).
7. **Proxy trust:** `TRUST_PROXY_HOPS=1` matches Render's single edge proxy layer so Express extracts client IPs from `X-Forwarded-For` without blindly trusting arbitrary forwarded headers.
8. **Dashboard environment variables:** Set `CLIENT_ORIGIN=https://<your-service>.onrender.com`, optional `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME`, and optional paired `GEMINI_API_KEY` / `GEMINI_MODEL`. `JWT_SECRET` is auto-generated by the Blueprint on first sync.
9. **First-time fixture seeding:** Open the Render Shell for the service and run `npm run seed` once if you want all 4 simulated demo fixtures populated on the persistent disk.

### SQLite WAL Backup & Restore

Because SQLite runs in **WAL mode**, do **not** copy only the `.sqlite` file while the server is running (uncheckpointed changes in `.sqlite-wal` would be lost or corrupt).

- **Safe online backup (from Render Shell or local terminal):**
  ```bash
  sqlite3 /var/data/krikbuzz.sqlite ".backup /var/data/backups/krikbuzz-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
  ```
- **Restore:** Stop the service (or ensure no active writers), replace `/var/data/krikbuzz.sqlite` with the backup file, remove stale `-wal` and `-shm` files if restoring an older snapshot, and restart the service.

---

## Security & Architecture Notes

- **Single-Instance Deployment Design:** Designed as a lean single-service Node.js + SQLite (WAL mode) application with zero external infrastructure dependencies. In-process event bus, sliding-window rate limiters, single-use WebSocket ticket store, and background AI workers run inside the same process for low-latency (`< 10ms` p99 local) fanout. Multi-instance horizontal scaling can be added by swapping shared state to PostgreSQL + Redis pub/sub.
- **Auth & Token Handling:** Bearer JWT authentication (`HS256`, issuer/audience validation, live SQLite role lookup) with short-lived single-use opaque WebSocket tickets (`30s`) so JWTs are never exposed in WebSocket URLs. Stateless `POST /api/auth/logout` clears the client session token immediately.
- **Strict Content Security Policy:** Production Helmet CSP explicitly restricts `default-src`, `script-src`, `manifest-src`, and `worker-src` to `'self'`, permits Google Fonts (`fonts.googleapis.com` / `fonts.gstatic.com`), `data:` images, `ws:`/`wss:` upgrades, and `style-src-attr 'unsafe-inline'` for dynamic React width styles (blocking `<style>` injection and all inline scripts).

---

## Testing, Lint & Build

```bash
# Lint both server and client
npm run lint

# Run isolated server test suite (123/123 passing across 26 suites; uses :memory: / os.tmpdir() — never touches server/data/)
npm test

# Run isolated 50-client WebSocket latency & reconnect replay benchmark
node server/scripts/benchmark-ws.js

# Build client production bundle (client/dist)
npm run build
```

### Measured 50-Client WebSocket Benchmark

Executed via `node server/scripts/benchmark-ws.js` against an isolated in-memory SQLite database (`40` continuous live clients + `10` clients disconnected after ball `10` and reconnected with `?since=10`, across `20` ball deliveries):

| Metric | Result |
|---|---|
| Live frames measured | `800` |
| Replayed frames verified | `100` (`replayed: true`) |
| Sequence gaps / duplicates / missing | `0` / `0` / `0` |
| Fanout latency (min / avg / p50) | `4.01 ms` / `6.46 ms` / `6.14 ms` |
| Fanout latency (p95 / p99 / max) | `10.56 ms` / `11.28 ms` / `11.65 ms` |
| `< 1000 ms` SLA | **PASS** |

---

## Evaluator Demo Walkthrough (15–20 Minutes)

1. **Matches Slate (2 min):** Open `/` in Light mode, toggle **Dark** theme (animated sun/moon + floodlights), verify zero flash on refresh, and confirm all 4 seeded fixtures are labeled **Simulated**.
2. **Auth & RBAC (3 min):** Register a new **fan** account on `/auth`. Open a live match and confirm Admin Controls are hidden. Sign out and sign in as the configured bootstrap **admin** to verify Start/Simulate controls appear.
3. **Live Match & Ordered Replay (4 min):** Open the live match in a second incognito window. As admin, simulate a few legal balls, a wide/no-ball, and a wicket. Watch the second window update live, refresh the page, and confirm zero missing or duplicate deliveries in the ball feed and accurate scorecard/overs/free-hit indicators.
4. **Predictions & Leaderboard (4 min):** As a **fan**, open **Predictions**, pick an unstarted over (`0–5`, `6–10`, or `11+`), submit, simulate the first delivery to observe `locked`, complete 6 legal balls to observe `settled`, and open `/leaderboard` to verify ranking, points, streaks, self-row highlight, and independent `Refresh` buttons.
5. **Moderated Chat (3 min):** Open the **Chat** tab, send a valid message (appears live in both tabs), test a rejected/rate-limited/unavailable response if Gemini is configured, and soft-delete a message as **admin** (confirm immediate removal across connected clients).
6. **Analytics & Ask Match (3 min):** Open **Analytics** to inspect the heuristic win probability bar, momentum SVG chart (keyboard Tab across overs), and the completed archive match's `Final result` state. Open **Ask Match**, submit a factual question, an estimate question, and an unsupported question to verify citation allowlisting and server-provided evidence.
7. **Health & Readiness (1 min):** Check `GET /api/health` (`{"status":"ok"}`) and `GET /api/ready` (`"status": "ready"`).
