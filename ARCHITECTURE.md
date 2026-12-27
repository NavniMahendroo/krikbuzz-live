# Krikbuzz Live — Architecture

Krikbuzz Live is a single-service full-stack live cricket match centre built with **React 19 + Vite**, **Node.js 26 + Express 5**, **WebSockets (`ws`)**, **SQLite (`better-sqlite3`)**, and the **Google Gemini API**.

---

## High-Level Overview

```mermaid
flowchart LR
  Browser["React 19 SPA / PWA\n(client/dist)"]
  Express["Express 5 HTTP Server\n(server/src/app.js)"]
  WS["WebSocket Server /ws\n(server/src/ws/wsServer.js)"]
  Bus["In-Memory MatchEventBus"]
  Sim["Demo Simulator\n(id: 'demo', every 2.5s)"]
  DB[("SQLite (WAL)\n/tmp/krikbuzz.sqlite")]
  Gemini["Google Gemini REST API\n(v1beta generateContent)"]

  Browser <-->|HTTPS /api/*| Express
  Browser <-->|WSS /ws?matchId=...| WS
  Express --> DB
  Express --> Bus
  Sim --> DB
  Sim --> Bus
  Bus --> WS
  Express -->|Moderation / Ask Match| Gemini
  Bus -->|Commentary / Innings Summary| Gemini
```

In production (`NODE_ENV=production`), a single Express process serves both the API/WebSocket backend and the built `client/dist` SPA with Helmet CSP headers and SPA fallback routing.

---

## Directory Structure

```text
krikbuzz-live/
├── client/                    # React 19 + Vite SPA & installable PWA
│   ├── public/                # manifest.webmanifest, sw.js, theme-init.js, icons
│   └── src/
│       ├── components/        # Layout, ThemeToggleButton, StatusPill, match/* panels
│       ├── context/           # AuthContext, ThemeContext
│       ├── hooks/             # useMatchStream (WS replay + live updates)
│       ├── lib/               # api.js, format.js, router.js
│       ├── pages/             # LandingPage, MatchesPage, MatchCentrePage, LeaderboardPage, AuthPage
│       └── styles/            # tokens.css, global.css
├── server/                    # Node.js 26 + Express 5 + ws + better-sqlite3
│   └── src/
│       ├── config/env.js      # Strict Zod environment validation
│       ├── db/                # connection.js, migrate.js, migrations/, seed.js, seedFixtures.js
│       ├── middleware/        # auth.js (JWT + RBAC), rateLimit.js
│       ├── routes/            # authRoutes, matchRoutes, predictionRoutes, chatRoutes
│       ├── services/          # scoreboard, demoSimulator, prediction, chat, moderation,
│       │                      # analytics, geminiClient, commentaryService, askMatchService,
│       │                      # inningsSummaryService, wsTicketService, matchEventBus, adminProvisioner
│       ├── ws/wsServer.js     # Ordered replay & fanout WebSocket server
│       ├── app.js             # Express app, Helmet CSP, routes, static SPA serving
│       └── index.js           # Startup lifecycle, graceful SIGINT/SIGTERM shutdown
├── render.yaml                # Render Blueprint (Free Web Service)
├── .env.example               # Environment variable template
└── package.json               # Root orchestration scripts
```

---

## Startup Lifecycle

`server/src/index.js` executes the following sequence on boot:

1. **Validate environment** (`loadConfig()` via Zod in `server/src/config/env.js`).
2. **Open SQLite** in WAL mode with foreign keys enabled (`openDatabase`).
3. **Run migrations** (`runMigrations(db)`).
4. **Seed fixtures idempotently** (`seedDatabase(db)`) — ensures all 4 demo fixtures exist on fresh/ephemeral filesystems:
   - `demo` (`live`, auto-advancing)
   - `ind-vs-aus-t20-live` (`live`)
   - `eng-vs-sa-t20-upcoming` (`upcoming`)
   - `nz-vs-pak-t20-completed` (`completed`)
5. **Provision bootstrap admin** (`provisionAdmin`) if both `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set.
6. **Create Express app & attach WebSocket server** on `0.0.0.0:$PORT`.
7. **Start background Demo Simulator** (when `NODE_ENV !== 'test'` and `DEMO_SIMULATOR_ENABLED=true`), bowling one delivery every `2.5s` in `demo`.

---

## Realtime Streaming (`/ws`)

- Connections use `/ws?matchId=<id>&since=<seq>[&ticket=<ticket>]`.
- In production, the WebSocket `Origin` header is validated against `CLIENT_ORIGIN`.
- Each client runs a race-free replay state machine:
  `BUFFERING -> REPLAYING -> FLUSHING -> LIVE`
- Uses a single `matchEventBus.onAny` subscription for the server.
- Supports duplicate suppression, gap detection, `cursor_ahead_of_head` resync recovery, heartbeat pings, and slow-consumer termination.
- Side-channel events (`chat`, `chat_deleted`, `analytics`, `commentary`) are broadcast alongside ordered `ball` events.

---

## API Surface

| Prefix | Purpose |
|---|---|
| `GET /api/health` | Exact liveness contract: `{"status":"ok"}` |
| `GET /api/ready` | Database connectivity, WAL/FK status, and migration version |
| `/api/auth/*` | Signup (`fan` only), login, `me`, logout, single-use WS ticket |
| `/api/matches/*` | Match list/detail, balls, analytics, commentary, Ask Match, admin start/simulate |
| `/api/matches/:id/predictions/*` | Over-run bucket predictions and locking/settlement |
| `/api/matches/:id/chat` | Public chat history, fail-closed AI-moderated `POST`, admin soft-delete |
| `/api/leaderboard/*` | Deterministic rankings and exact-hit streaks |

---

## AI & Gemini Integration

All AI features share a fail-closed Gemini REST client (`x-goog-api-key` header, explicit `GEMINI_MODEL`, timeout via `AbortSignal.timeout`, Zod response validation):

- **Chat Moderation (`moderationService.js`)** — Moderates every `POST /api/matches/:id/chat` before persistence. Fails closed (`422` rejected, `503` unavailable).
- **Ask Match (`askMatchService.js`)** — Grounded match Q&A (`POST /api/matches/:id/ask`) with server-side citation allowlist validation against stored match facts and heuristic estimates.
- **Innings Summaries (`inningsSummaryService.js`)** — Generates and persists verified 3-highlight summaries when an innings completes.
- **Ball-by-Ball Commentary (`commentaryService.js`)** — Runs asynchronously for newly bowled live deliveries.
  - Skips the looping `demo` match and disables startup historical backfill (`runRecovery: false`) to protect free-tier Gemini quota.

---

## Authentication & Security

- Passwords hashed with `bcrypt` (12 rounds, 72-byte UTF-8 boundary check).
- HS256 JWTs with live SQLite role lookup (`fan` / `admin`).
- Per-user and per-IP rate limiting with explicit `TRUST_PROXY_HOPS` (never blind `trust proxy = true`).
- Narrow Helmet CSP aligned with bundled assets, Google Fonts, and same-origin WebSockets.
- Single-use, short-lived opaque WebSocket tickets for authenticated WS connections.
- Production error handler masks unexpected `500` errors while preserving intentional `503 Service Unavailable` messages.

---

## Deployment (Render Free)

Configured in `render.yaml` for a single-instance **Render Free** Web Service:

- **Build command:** `npm --prefix server ci && npm --prefix client ci --include=dev && npm run build`
- **Start command:** `npm start`
- **Health check:** `/api/health`
- **Database path:** `/tmp/krikbuzz.sqlite` (ephemeral filesystem; auto-migrated and auto-seeded on every boot).
- **Required env vars:** `NODE_ENV=production`, `DATABASE_PATH=/tmp/krikbuzz.sqlite`, `CLIENT_ORIGIN=https://<service>.onrender.com`, `TRUST_PROXY_HOPS=1`, `JWT_SECRET` (32+ chars).
- **Optional env vars:** `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`, `GEMINI_API_KEY`, `GEMINI_MODEL`.
