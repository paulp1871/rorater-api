# Rorater API

A production-oriented **Express + TypeScript** backend that powers Rorater, a web app for
searching Roblox users and rating their avatars. It wraps the Roblox platform APIs behind a
clean, cached, rate-limited service layer, adds first-party user accounts via **Roblox OAuth
2.0 (OIDC + PKCE)**, and persists a ratings system with live leaderboards.

The companion frontend (React + TypeScript + Vite) lives in a sibling repo and talks to this
API over a single origin via a dev proxy.

> **Frontend repo:** _<https://github.com/paulp1871/rorater>_

---

## What it does

- **User search & profiles** — search Roblox users by keyword and assemble rich profile
  cards (username, display name, 2D + 3D avatar thumbnails, currently-worn assets), stitched
  together from several Roblox endpoints in one response.
- **Authentication** — "Sign in with Roblox" using OAuth 2.0 / OpenID Connect with PKCE,
  CSRF `state`, and replay-protected `nonce`. Identity is read from the signed ID token, so no
  extra userinfo round-trip is needed.
- **Ratings** — authenticated users rate other users 1–5. Ratings are upserted (one per
  rater/ratee pair), editable, and deletable. Self-rating is rejected.
- **Leaderboards** — public "top rated" (7-day window, minimum-sample filtered) and
  "recently rated" boards, computed with SQL aggregation and enriched with Roblox profile data.

---

## Tech stack

| Concern            | Choice |
| ------------------ | ------ |
| Runtime / language | Node.js, TypeScript (ES modules, strict, no semicolons) |
| HTTP framework     | Express 5 |
| Database           | PostgreSQL (Neon serverless) via Prisma 7 |
| Cache / sessions   | Redis (`node-redis`) |
| Auth               | Roblox OAuth 2.0 / OIDC, PKCE, `jose` for JWT verification |
| External API       | Roblox platform APIs via `rozod` (typed, Zod-validated endpoints) |
| Validation         | Zod (request params/query/body **and** environment) |
| Security           | `helmet`, `cors`, origin checks, Redis-backed `express-rate-limit` |

---

## Architecture

The codebase follows a deliberate, layered request flow that keeps HTTP, business logic, and
external I/O separate:

```
route → controller → service → client / db / store
```

- **`routes/`** — declare paths and compose middleware (auth, validation, rate limiting, origin checks).
- **`controllers/`** — HTTP only: read validated input off `res.locals`, call a service, shape the response.
- **`services/`** — own application behavior: combine Roblox calls, DB aggregates, caching, and token refresh.
- **`clients/`** — talk to external systems (Roblox); no knowledge of Express, sessions, or DB rows.
- **`db/`** — Prisma data access with JSON-safe normalization (BigInt → string, Date → ISO).
- **`stores/`** — Redis-backed state: sessions, OAuth state, OAuth tokens, and the Roblox cache.
- **`middleware/`** — sessions, Zod validation, rate limiting, origin enforcement, and centralized error mapping.

### Data model

Two tables (Prisma + Postgres): `users` keyed by Roblox ID (`BigInt`), and `ratings` with a
unique `(rater_id, rated_id)` constraint and a `(rated_id, created_at)` index that backs the
leaderboard aggregations.

---

## Notable engineering decisions

- **Standards-correct OAuth, server-side.** PKCE verifier, CSRF `state`, and `nonce` are all
  generated server-side and stored in Redis with short TTLs. OAuth `state` is consumed with an
  atomic Redis `GETDEL` so an authorization response can't be replayed. Login is crash-safe: a
  new session and token record are created and verified *before* the previous session is
  deleted, so a failure mid-login never logs the user out.

- **Opaque cookie sessions.** The browser only ever holds a random opaque session ID in an
  HTTP-only cookie; all user data and OAuth access/refresh tokens stay server-side in Redis,
  with TTLs handling expiry. Token refresh is transparent, with a 60s pre-expiry buffer.

- **Caching with stampede protection.** A `withCache` helper serves Roblox data from Redis and
  collapses concurrent misses on the same key into a single in-flight fetch, so a hot key
  expiring doesn't trigger a thundering herd against Roblox. TTLs are tuned per data type
  (profiles 12h, search 4h, leaderboards 60s). Fast-changing rating stats are intentionally
  kept *out* of the cached blob and merged per request, so a new rating shows up immediately
  with no cache-invalidation hook to forget.

- **Resilient upstream calls.** A single `callRoblox` entry point retries transient failures
  (429 + 5xx) with exponential backoff, full jitter, and respect for `Retry-After`, surfacing
  exhausted rate limits as a typed error that the error middleware maps to a clean HTTP status.

- **Defense in depth.** Redis-backed rate limiting (so counters are shared across instances),
  a tighter limiter on auth endpoints, `Origin` checks on every cookie-authenticated mutation
  (CORS alone doesn't stop cross-site form posts), and `helmet` headers.

- **Validated configuration.** Environment variables are parsed through a Zod schema at boot
  that, in production, *enforces* HTTPS on public URLs and TLS (`rediss://`) on Redis since it
  stores plaintext tokens. The server fails fast on a bad config or an unreachable Redis/Postgres.

- **Correct big-integer handling.** Roblox user IDs can exceed `Number.MAX_SAFE_INTEGER`, so
  rating IDs are carried as `BigInt` end to end and normalized to strings at the JSON boundary.

---

## API overview

All routes are mounted under `/api`. Endpoints marked 🔒 require an authenticated session.

### Auth — `/api/auth`
| Method | Path                | Description |
| ------ | ------------------- | ----------- |
| POST   | `/login`            | Begin OAuth; returns the Roblox authorization URL |
| GET    | `/roblox/callback`  | OAuth redirect handler; sets the session cookie |
| GET    | `/me` 🔒            | Current authenticated user |
| POST   | `/logout`           | Destroy the session |

### Roblox — `/api/roblox`
| Method | Path                  | Description |
| ------ | --------------------- | ----------- |
| GET    | `/users/search?keyword=` 🔒 | Search users, with avatar thumbnails |
| GET    | `/users/:id` 🔒       | Full profile: avatars, worn assets, rating stats |

### Ratings — `/api/ratings`
| Method | Path                | Description |
| ------ | ------------------- | ----------- |
| GET    | `/users/:userId` 🔒 | Your rating for a user |
| PUT    | `/users/:userId` 🔒 | Create/update a rating (`{ "score": 1–5 }`) |
| DELETE | `/users/:userId` 🔒 | Remove your rating |

### Leaderboard — `/api/leaderboard` (public)
| Method | Path                | Description |
| ------ | ------------------- | ----------- |
| GET    | `/top?limit=`       | Top-rated users over the last 7 days |
| GET    | `/recent?limit=`    | Most recently rated users |

---

## Running locally

### Prerequisites
- Node.js, a PostgreSQL database, and a Redis instance
- A Roblox OAuth application (client ID/secret, redirect URI, scopes)

### Setup
```sh
npm install
npx prisma migrate deploy   # apply the schema
npm run dev                 # start with nodemon
```

### Environment
Configuration is validated by `src/schemas/env.schema.ts`. Provide:

```
NODE_ENV=development
PORT=3000

# Roblox OAuth
CLIENT_ID=...
CLIENT_SECRET=...
REDIRECT_URI=http://localhost/api/auth/roblox/callback
SCOPES=openid profile thumbnail:read
FRONTEND_URL=http://localhost:5173

# Infrastructure
REDIS_URL=redis://localhost:6379
DATABASE_URL=postgresql://...   # pooled (Neon)
DIRECT_URL=postgresql://...     # direct connection for migrations
DATABASE_ADAPTER=neon           # optional: neon (default) or pg
```

Note: `CLIENT_ID`, `CLIENT_SECRET`, `REDIRECT_URI`, and `SCOPES` must be obtained/configured on your ROBLOX OAuth 2.0 app's page. In production the schema additionally requires HTTPS URLs and a TLS (`rediss://`) Redis URL.

`DATABASE_ADAPTER` picks the Prisma driver adapter. `neon` uses Neon's serverless
driver, which tunnels Postgres over WebSockets and therefore **only works against
Neon**. `pg` uses node-postgres and works with any standard Postgres (Docker, CI,
local installs).

### Docker (development)

`compose.yaml` runs the API from source behind an nginx reverse proxy, with its own
Postgres 17 and Redis 8:

```sh
cp .env.example .env    # fill in CLIENT_ID / CLIENT_SECRET
docker compose up --build --watch
```

With `--watch`, edits under `src/` restart the API, and changes to dependencies or the
Prisma schema rebuild it. After adding a migration, run `docker compose up -d --build`
to apply it.

nginx serves the API on `http://localhost/api/` (host port configurable via
`NGINX_PORT`) and returns 404 for everything else. The API container is not published
on the host, and nginx is not attached to the `backend` network that holds Postgres and
Redis. Register `http://localhost/api/auth/roblox/callback` as the Roblox redirect URI
(include the port if you change `NGINX_PORT`). Postgres and Redis are also published on
`127.0.0.1` (ports configurable via `POSTGRES_PORT` / `REDIS_PORT`). Compose always uses
its own database and Redis, so a Neon `DATABASE_URL` in `.env` is ignored.

### Docker (production)

`compose.prod.yaml` runs nginx with HTTPS, the compiled API, and automatic Let's Encrypt
renewal on one server (e.g. EC2). Postgres and Redis are hosted services, such as AWS RDS
and ElastiCache, configured in `.env.production`.

Before the first deploy, point the domain's DNS record at the server, open ports 80 and
443 to everyone, allow the server to reach the database (5432) and Redis (6379), and
register `https://<DOMAIN>/api/auth/roblox/callback` on the Roblox OAuth app. Then:

```sh
cp .env.production.example .env.production    # fill in
alias dcp='docker compose -f compose.prod.yaml --env-file .env.production'

dcp run --rm --service-ports certbot-init     # first deploy only: get the certificate
dcp build && dcp run --rm migrate && dcp up -d
```

For later deploys, `git pull` and repeat the last line. A failed migration stops it there,
leaving the running API untouched.

### Testing

- **Unit tests** (`tests/unit`) cover schemas, middleware, OAuth/PKCE/ID-token
  verification, token refresh, rating rules, the Roblox retry/backoff client, the
  stampede-protected cache, and leaderboard/profile assembly. They need no services.
- **Integration tests** (`tests/integration`) drive the real Express app with
  Supertest against real Postgres and Redis (migrations applied automatically).
  Only the outbound Roblox HTTP clients are mocked.

```sh
npm run test:unit
docker compose up -d postgres redis   # integration tests need these
npm run test:integration              # uses DB rorater_test and Redis DB 15
```

The integration tests wipe their database between cases. They use a separate
`rorater_test` database and Redis DB 15, and refuse to run against a Neon host.
Override the targets with `TEST_DATABASE_URL` / `TEST_REDIS_URL`.

CI (`.github/workflows/ci.yml`) runs typecheck + build + unit tests, integration tests
against Postgres/Redis service containers, and a smoke test of each compose file.

`tests/smoke/prod.sh` starts the production stack against local stand-ins (TLS-only
Postgres and Redis, and Let's Encrypt's test server), checks it, and removes it. It can
run beside the development stack.

### Scripts
- `npm run dev` — local server with reload (`nodemon`)
- `npm run build` — type-check and compile to `dist/`
- `npm start` — run the compiled server
- `npm run typecheck` — type-check the app and the tests
- `npm test` — run all tests (`test:unit` / `test:integration` for one suite)
