<!-- generated-by: gsd-doc-writer -->
# Configuration

Astronex is configured primarily through a single `.env` file at the repository root plus
Docker Compose service definitions and a set of Nginx templates. This document covers every
configuration surface: environment variables (from `.env.example` and `app/config.py`),
Docker Compose settings, Nginx/HTTPS/Let's Encrypt setup, the Vite frontend build/dev
configuration, and the Astro wiki configuration.

## Environment variables

All environment variables live in `.env` at the repository root. The canonical reference is
`.env.example`; `app/config.py` loads the file via `dotenv_values` (with a plain-text parser
fallback) and merges it with the process environment. `app/main.py` refuses to start if the
`.env` file does not exist.

Rotation procedures for these values and what a rotation invalidates are documented in
[SECRETS.md](SECRETS.md); this table stays the variable reference.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DEBUG` | Optional | `false` | Boolean (`1`/`true`/`yes`/`on`). In dev mode relaxes `SECRET_KEY` validation, accepts placeholder Turnstile keys, runs the Vite dev server (Docker) and uses local mkcert HTTPS certificates (Nginx). On the first run that creates `.env`, `docker/build.sh` asks once at a terminal (Enter/unknown = `true`, `n`/`nein`/`no` = `false`); `--production`/`--debug=false` skip the question for unattended runs, and without a TTY the default is `true`. |
| `SECRET_KEY` | **Required** | — | JWT signing secret, minimum 32 characters after trimming whitespace. The `.env.example` placeholder `CHANGE_ME` (and the older placeholder `replace-this-with-a-secure-random-key`) is rejected case-insensitively before the length check. Startup fails with `ValueError` if the key is a placeholder, missing or too short and `DEBUG` is not `true`; in debug mode it only logs a warning. The message reports the length, never the value. `docker/build.sh` generates a 64-hex-character key when it creates a fresh `.env`. Generate one manually with `python -c "import secrets; print(secrets.token_hex(32))"`. |
| `ADMIN_PASSWORD` | **Required for the initial setup** | — | Initial password of the bootstrap account `admin`; used only on a fresh database. `docker/build.sh` generates it and prints it exactly once. After the first password change the stored value is stale. If the key is missing from an existing `.env`, the admin stays absent and `/health` reports `degraded` (see [SECRETS.md](SECRETS.md)). |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | Optional | `60` | JWT access-token lifetime in minutes. Declared in `.env.example`, but the current code uses the module constant `ACCESS_TOKEN_EXPIRE_MINUTES = 60` in `app/config.py` (consumed by `app/services/auth.py` and `app/routers/auth.py`) and does not read the variable. |
| `REFRESH_TOKEN_EXPIRE_SECONDS` | Optional | `604800` | Max-age of the refresh-token cookie in seconds (`7 * 24 * 3600` in `app/routers/auth.py`). |
| `AUTH_COOKIE_SECURE` | Optional | `1` | `Secure` flag on the auth cookies (`app/routers/auth.py:50`; `1`/`true`/`yes`/`on` enables it). Any other value drops the flag. With the flag set the cookies only travel over HTTPS, so a login on a real host over plain HTTP fails; Chromium tolerates it on `http://localhost` (trustworthy origin), Safari does not. Documented in [API.md](API.md) as well. |
| `AUTH_COOKIE_SAMESITE` | Optional | `lax` | `SameSite` attribute of the auth cookies (`app/routers/auth.py`). |
| `AUTH_COOKIE_DOMAIN` | Optional | *(unset)* | `Domain` attribute of the auth cookies; empty means host-only cookies. |
| `AUTH_ACCESS_COOKIE_NAME` | Optional | `astronex_access_token` | Name of the access-token cookie. |
| `AUTH_REFRESH_COOKIE_NAME` | Optional | `astronex_refresh_token` | Name of the refresh-token cookie. |
| `LOG_LEVEL` | Optional | `INFO` | Log level for the `app`, `uvicorn` and `uvicorn.access` loggers (`app/main.py`). `DEBUG` additionally logs per-request timing lines to stdout. |
| `API_HOST` | Optional | `0.0.0.0` | Declared in `.env.example` for manual uvicorn runs. The Docker Compose API container hardcodes `--host 0.0.0.0`, so this variable is not consumed there. |
| `API_PORT` | Optional | `8000` | Declared in `.env.example` for manual uvicorn runs. The Docker Compose API container hardcodes `--port 8000`. |
| `API_WORKERS` | Optional | `1` | Declared in `.env.example`. Docker Compose hardcodes `--workers 4` in production mode (4 is not configurable there). |
| `API_RELOAD` | Optional | `true` | Declared in `.env.example`. Docker Compose switches reload on/off from the `DEBUG` variable instead. |
| `EPHEMERIS_PATH` | Optional | — | Path to the Swiss Ephemeris resources; assigned to `EPHE_PATH` in `app/config.py`. |
| `SWISS_EPHE_PATH` | Optional | — | Alternative environment variable read directly from `os.environ` by `init_swisseph_path()` in `app/config.py`. Candidate paths are tried in order: `SWISS_EPHE_PATH`, `astronex/resources`, root `resources`, repo root. |
| `EPHEMERIS_YEAR_START` | Optional | `1900` | Declared in `.env.example`; not consumed by the FastAPI app code (legacy desktop-component setting). |
| `EPHEMERIS_YEAR_END` | Optional | `2100` | Declared in `.env.example`; not consumed by the FastAPI app code (legacy desktop-component setting). |
| `API_KEY` | Optional | — | Perplexity API key (`app/services/perplexity.py`). Requests fail at runtime if unset. |
| `API_BASE_URL` | Optional | `https://api.perplexity.ai/chat/completions` | Declared in `.env.example`. The Perplexity client currently uses a hardcoded URL constant (`PERPLEXITY_API_URL`) and does not read this variable. |
| `MISTRAL_API_KEY` | Optional | — | Mistral API key, required when `CHAT_PROVIDER=mistral` (`app/services/providers/mistral_client.py`). |
| `CHAT_PROVIDER` | Optional | `perplexity` | AI provider selection: `perplexity` or `mistral`. Resolution order: DB `app_settings.chat_provider` row → `CHAT_PROVIDER` env var → `perplexity`. Fail-closed (D-19): an unreadable setting, an unknown value or a missing Mistral SDK yields HTTP `503` (`ProviderUnavailable`) instead of a silent switch to another provider. |
| `DISABLE_AI` | Optional | `false` | Boolean. When true, AI providers yield a German placeholder text instead of calling external APIs (used by E2E tests). |
| `BYPASS_CAPTCHA` | Optional | `false` | Boolean. Skips Turnstile captcha validation — intended for Playwright tests only. In a freshly generated `.env`, `DEBUG=true` sets it to `true`; `DEBUG=false` leaves it `false` and then makes real Turnstile keys blocking (without them neither login nor registration is possible). |
| `MISTRAL_CACHE_TTL` | Optional | `604800` | Mistral response cache TTL in seconds (`7 * 24 * 3600` in code). |
| `MISTRAL_CACHE_MAXSIZE` | Optional | `256` | Max entries in the Mistral local LRU cache. |
| `PERPLEXITY_CACHE_BACKEND` | Optional | `local` | Cache backend for provider responses: `local` (in-process LRU) or `redis` (requires `VALKEY_URL`). Valkey failures degrade to the local fallback. |
| `PERPLEXITY_CACHE_TTL` | Optional | `604800` | Perplexity response cache TTL in seconds (code default `7 * 24 * 3600`; `.env.example` sets `86400`). |
| `PERPLEXITY_CACHE_MAX` | Optional | `256` | Max entries in the Perplexity local LRU cache (`.env.example` sets `10000`). |
| `PERPLEXITY_CACHE_PREFIX` | Optional | `perplexity` | Store key prefix for the Perplexity cache namespace. |
| `VALKEY_URL` | Optional | — | Store connection URL, e.g. `redis://valkey:6379/0` (Docker Compose always sets exactly this value for the `api` container). `VALKEY_URL` is the **only** source; there is no fallback to the retired variable of the pre-Valkey stack. Used for the `redis` cache backend, the auth rate-limit store and the JWT blacklist. Three modes: (1) empty or unset = local mode — rate limits, lockout and blacklist live inside the process and no `503` is produced (dev, tests, single process); (2) set and reachable = Valkey carries the counters, the blacklist and the lockout; (3) set but **not** reachable = the auth paths fail closed with `503` + `Retry-After`, while the daily AI budget degrades fail-open with one log line per call. The value is read at **import** time, so a change needs a container restart. Store keys: rate-limit counters use the form `{scope}:{subject}:{date}`, e.g. `login:ip:1.2.3.4:20261119`; the failed-login lockout uses its own pair `auth:fail:{username}` / `auth:lock:{username}`. |
| `TURNSTILE_SECRET_KEY` | **Required when `DEBUG` is not `true`** | — | Cloudflare Turnstile server secret. An empty value, `changeme`/`change_me`, or a value starting with `replace-with-your-turnstile` or `your-turnstile-secret-key` (the `.env.example` placeholder) raises `ValueError` at startup (`app/main.py`) unless `DEBUG=true`, where it only logs a warning and disables the captcha. |
| `VITE_TURNSTILE_SITE_KEY` | Optional | — | Turnstile site key passed to the Vite frontend (`import.meta.env.VITE_TURNSTILE_SITE_KEY` in `InvisibleTurnstile.jsx`). |
| `VITE_ALLOWED_HOSTS` | Optional | `localhost,127.0.0.1` | Comma-separated hosts the Vite dev/preview server accepts (otherwise `403 "Blocked request"`), read by `app/frontend/vite.config.js`. Compose passes it through to the `frontend` container; add local names such as `astro-magister.local` here. |
| `BASE_URL` | Optional | request base URL | Absolute site URL used for the entries in `/sitemap.xml` (`app/routers/seo.py`). Unset falls back to the request's base URL; an `astro-magister.de` apex is rewritten to `https://www.astro-magister.de`. The scheme must match what nginx actually serves (`http` without mkcert certificates, `https` with them). |
| `VITE_LOCALE` | Optional | `de` | Flatpickr locale for all four date pickers: `de` (Monday, German month/weekday names), `en` (Sunday, English names), `en-gb` (Monday, English names). Build-time value; missing, empty or unknown falls back to `de`. A change needs `docker/build.sh frontend --force-recreate`. Native `datetime-local`/`date` inputs are not affected. |
| `TURNSTILE_VERIFY_URL` | Optional | `https://challenges.cloudflare.com/turnstile/v0/siteverify` | Turnstile server-side verification endpoint (`app/services/auth_security.py`). |
| `LOGIN_RATE_LIMIT_ATTEMPTS` | Optional | `5` | Max login attempts per window per client IP. |
| `LOGIN_RATE_LIMIT_WINDOW_SECONDS` | Optional | `900` | Login rate-limit window in seconds. |
| `REGISTER_RATE_LIMIT_ATTEMPTS` | Optional | `5` | Max registration attempts per window. |
| `REGISTER_RATE_LIMIT_WINDOW_SECONDS` | Optional | `3600` | Registration rate-limit window in seconds. |
| `REFRESH_RATE_LIMIT_ATTEMPTS` | Optional | `30` | Max token-refresh attempts per window. |
| `REFRESH_RATE_LIMIT_WINDOW_SECONDS` | Optional | `300` | Refresh rate-limit window in seconds. |
| `FAILED_LOGIN_LOCKOUT_THRESHOLD` | Optional | `5` | Consecutive failed logins before **that username** is locked out — the lockout is per account, not per client IP (`app/services/auth_security.py`, keys `auth:fail:{username}` / `auth:lock:{username}`). |
| `FAILED_LOGIN_LOCKOUT_SECONDS` | Optional | `3600` | Lockout duration in seconds after the threshold is reached. |
| `AI_DAILY_LIMIT_DEFAULT` | Optional | `5` | Daily AI-interpretation quota for regular users. |
| `AI_DAILY_LIMIT_POWERUSER` | Optional | `50` | Daily AI-interpretation quota for power users. |
| `AI_RATE_LIMIT_ATTEMPTS` | Optional | `6` | Declared in `.env.example`. Not read by the current app code — the runtime daily AI quota is controlled by `AI_DAILY_LIMIT_*`. |
| `AI_RATE_LIMIT_WINDOW_SECONDS` | Optional | `1800` | Declared in `.env.example`; not read by the current app code. |
| `DB_HOST` | Optional | `localhost` | PostgreSQL host used by SQLAlchemy when `DATABASE_URL` is not set. |
| `DB_NAME` | Optional | `astronex` | PostgreSQL database name. |
| `DB_USER` | Optional | `postgres` | PostgreSQL user. |
| `DB_PASSWORD` | **Required** unless `DATABASE_URL` is set | — | PostgreSQL password. No default: `app/db/session.py` raises `ValueError` when neither `DATABASE_URL` nor `DB_PASSWORD` is set. The `.env.example` placeholder `CHANGE_ME` aborts startup in **every** mode, `DEBUG` included (`app/config.py:db_password_problem`). `docker/build.sh` generates a 48-hex-character password when it creates a fresh `.env`, and refuses to do so if the Postgres volume already exists (a new password would lock the API out of the existing database). Compose also uses it as `POSTGRES_PASSWORD` for the `db` service. |
| `DATABASE_URL` | Optional | — | Full SQLAlchemy override, e.g. `postgresql+psycopg2://postgres:<password>@localhost/astronex`. Wins over the `DB_*` variables; a `CHANGE_ME` inside the URL is rejected at startup like the `DB_PASSWORD` placeholder. Docker Compose builds it for the API container from `DB_USER`/`DB_PASSWORD`/`DB_NAME` (host `db`), and `scripts/docker_init_postgres.sh` requires it. |
| `DB_WAIT_TIMEOUT_SECONDS` | Optional | `120` | Seconds the DB init script waits for PostgreSQL to become reachable (Docker Compose sets `180`). |
| `SEED_USERS` | Optional | `1` | When `1`, imports users/profiles/persons/tokens from `~/.astronex/users.db` (Docker Compose sets `0`). |
| `SEED_LOCATIONS` | Optional | `1` | When `1`, imports locations from `astronex/db/local.db` on first start. |
| `MIGRATE_IF_EMPTY_ONLY` | Optional | `1` | When `1`, migrations/seeding only run for tables with zero rows. |
| `FORCE_MIGRATIONS` | Optional | `0` | When `1`, runs migrations even on non-empty tables. |
| `SEED_E2E_USER` | Optional | `0` | When `1`, creates the `e2e-test-user` poweruser account on startup. |
| `ASTRONEX_HOME` | Optional | `~/.astronex` | Writable home directory for user DBs and charts (`scripts/docker_init_postgres.sh`, `scripts/migrate_users_sqlite_to_sqlalchemy.py`). |
| `ASTRONEX_FRESH_MARKER` | Optional | `/tmp/astronex-db-fresh` | Path of the fresh-database marker written by `scripts/docker_init_postgres.sh` and claimed by the API during the admin bootstrap (`app/services/db_init.py`). Read from the process environment only. Compose sets it explicitly to the same path on the `api` container's `/tmp` tmpfs. |
| `ASTRONEX_BOOTSTRAP_REPORT` | Optional | `/tmp/astronex-bootstrap-report` | Path of the cross-worker bootstrap report that `/health` reads (`app/services/db_init.py`). Read from the process environment only. |
| `CORS_ORIGINS` | Optional | *(empty)* | Comma-separated allow-list for CORS. When unset, no origins are allowed and `allow_credentials` is disabled (`app/main.py`). |
| `TRUSTED_PROXIES` | Optional | `<NETWORK_IP_PREFIX>.15` (default `172.28.0.15`) | Comma-separated IPs trusted to set `X-Real-IP` (default is the Nginx container IP in the compose network; Docker Compose sets it to `<NETWORK_IP_PREFIX>.15` from the `.env`). `X-Forwarded-For` is only logged and never decides a rate limit, lockout or audit entry. Connections outside the compose network count with their direct peer IP — headers are ignored. |
| `NETWORK_NAME` | Optional | `astronex_internal` | Name of the bridge network the Compose stack uses (`docker/docker-compose.yml`). |
| `NETWORK_SUBNET` | Optional | `172.28.0.0/16` | Subnet of the Compose network. Change it when the range is already taken on the host (e.g. `10.99.0.0/24`). |
| `NETWORK_IP_PREFIX` | Optional | first three octets of `NETWORK_SUBNET` | Address block for the static container IPs `.10`–`.15`. If unset, `docker/build.sh`, `docker/start.sh` and `docker/update.sh` derive it from `NETWORK_SUBNET` and validate it. |
| `LETSENCRYPT_DOMAINS` | Optional | — | Comma-separated domains for Let's Encrypt certificates, e.g. `yourdomain.com,www.yourdomain.com`. |
| `LETSENCRYPT_DOMAIN` | Optional | — | Legacy single-domain name; `docker/nginx-entrypoint.sh` only reads it as a fallback when `LETSENCRYPT_DOMAINS` is empty. |
| `LETSENCRYPT_EMAIL` | Optional | — | Email used for Let's Encrypt registration and renewal. |
| `LETSENCRYPT_STAGING` | Optional | `0` | `1` uses the Let's Encrypt staging environment (set to `0` for production). |
| `NGINX_SERVER_NAME` | Optional | `_` | Nginx `server_name` for the rendered config; falls back to `LETSENCRYPT_DOMAINS`. |
| `NGINX_CANONICAL_SOURCES` | Optional | `astro-magister.de` | Host(s) that get 301-redirected to the canonical host (comma-separated). The redirect blocks are **omitted when `DEBUG=true`**, so local hosts (e.g. `astro-magister.local`) are served directly instead of being redirected to production. |
| `NGINX_CANONICAL_HOST` | Optional | `www.astro-magister.de` | Redirect target of the canonical redirect (production only, see above). |
| `DEV_HTTPS_HOSTS` | Optional | `localhost` | Hosts used for local mkcert HTTPS in dev mode (`DEBUG=true`). |
| `DEV_SSL_CERT_PATH` | Optional | `/etc/nginx/dev-certs/localhost.local.pem` | mkcert certificate path inside the Nginx container. |
| `DEV_SSL_KEY_PATH` | Optional | `/etc/nginx/dev-certs/localhost.local-key.pem` | mkcert key path inside the Nginx container. |

### Pinned API stack

`requirements.lock.txt` pins the API dependencies and `docker/api.Dockerfile` installs exactly that
file, so the image carries **FastAPI 0.165.0**, **Pydantic 2.14.4**, **pydantic-core 2.50.5** and
**starlette 1.10.0** (uvicorn 0.55.0 completes the set). These four belong together: they are upgraded
only as one set, by regenerating the lock and rebuilding the `api` image — a container that runs a
mixture of the old and the new set is not a supported state.

### Operator notes: client IP resolution behind the proxy

The API reads the client IP exactly once (`app/services/auth_security.py:get_client_ip()`) and
reuses it for the login/registration/refresh rate limits, the failed-login lockout, the audit log
and the Turnstile verification:

- **Trusted peer → `X-Real-IP`.** nginx sets `X-Real-IP: $remote_addr` and overwrites any
  client-supplied header. After the nginx `real_ip` module has unwrapped the Cloudflare edge (only
  Cloudflare ranges are in `set_real_ip_from`), `$remote_addr` is the real client address. The value
  is validated with `ipaddress.ip_address()`; an invalid value falls back to the peer IP.
- **No trusted peer → direct connection IP.** Headers are ignored completely, so a client outside
  `TRUSTED_PROXIES` cannot choose its own identifier.
- **`X-Forwarded-For` is log information only.** nginx still forwards
  `$proxy_add_x_forwarded_for` for debugging, but it never decides a rate limit, lockout or audit
  entry.

Do **not** set uvicorn's `FORWARDED_ALLOW_IPS` / `--forwarded-allow-ips` to the compose network or
`*`. If uvicorn rewrites `request.client.host` from `X-Forwarded-For`, the peer is never the nginx
container IP, `TRUSTED_PROXIES` never matches, and the `X-Real-IP` branch silently becomes dead
code. The compose command runs uvicorn without that flag, so the default (`127.0.0.1`) applies.

### Operator notes: HTTPS cookies and the visible CAPTCHA fallback

**HTTPS is a login prerequisite.** `AUTH_COOKIE_SECURE` defaults to `1`, so the auth cookies carry
the `Secure` flag and are only sent over TLS. Serve the site through the HTTPS nginx template
(`docker/nginx.https.conf.template`) before letting users log in; on a real host over plain HTTP the
browser drops the session cookie right after a successful login. Chromium accepts `Secure` cookies on
`http://localhost` because it treats `localhost` as a trustworthy origin — Safari does not, so a local
plain-HTTP setup may look fine in Chrome and still fail in Safari.

**The visible Turnstile fallback needs the right widget mode.** The fallback area renders only a real
interactive challenge when the widget mode of the Turnstile site key is `Managed` or `Non-Interactive`
(Cloudflare → Turnstile → Widget → Settings). In the mode `Invisible` the frontend still opens the
fallback and shows the instruction, but Cloudflare renders no interactive widget, so the text sits
above an empty area. That is a pure dashboard setting — no deploy and no code change.

### One-time loss when moving from Redis to Valkey

The store runs as **Valkey 9.2.1** on a **fresh** volume since this change; the previous data
directory was deliberately not carried over. The pre-Valkey volume `docker_redis_data` must not be re-attached
— its files carry `REDIS0012`, and Valkey 9.2.1 rejects foreign RDB versions 12–79 with the default
`rdb-version-check strict`, so the container would never become healthy and the API (which waits for
that healthcheck) would never start. Measured on 2026-12-01, the old store held **0 keys** (`DBSIZE` 0,
empty keyspace), so nothing was lost in this move. What such a move *can* cost is the JWT blacklist:
access tokens revoked before the switch are no longer listed and become valid again until they expire
(`60` minutes — the module constant `ACCESS_TOKEN_EXPIRE_MINUTES` in `app/config.py`, not an
environment variable). Refresh-token revocation is not affected: it lives in the `refresh_tokens`
table in PostgreSQL, not in the store. The old volume itself is left untouched and is not mounted anywhere;
deleting it stays a deliberate, separate `docker volume rm`, not part of this change. The retired
store container of the pre-Valkey stack still holds the static store address `.11` and must be stopped
before the first start of the new service set; the measured order and the reason (a `compose up`
without `--remove-orphans`) are in
[DEPLOYMENT.md](DEPLOYMENT.md#upgrading-an-existing-installation-to-the-valkey-store). The retired
store-URL variable of the pre-Valkey stack can be deleted from the operator `.env`: compose passes that
file into the `api` container (`env_file: ../.env`), but no code path reads the old name any more.

### Operator notes: Valkey failure behaviour (fail-closed auth)

With `VALKEY_URL` set, the API treats an unreachable store as an outage instead of silently falling
back to process-local counters (an earlier version of this document promised such a fallback; it no
longer exists).
`scripts/check-auth-resilience.sh` measures the behaviour live: it stops and restarts only the
`valkey` service, leaves the API running, and creates and removes its own throwaway user.

- **Fail-closed, no silent weakening.** While the store is unreachable, `POST /api/auth/login`,
  `/api/auth/register`, `/api/auth/refresh`, `/api/auth/logout` and every route behind
  `require_authenticated_user` answer `503` with `Retry-After: <seconds>` (at least `1`). The
  message is fixed (`Authentifizierung ist vorübergehend nicht verfügbar`) and names no
  infrastructure — no store host, no port, no exception text.
- **Optional-auth public reads fail closed as well.** Five read routes accept an optional session:
  `GET /api/wiki/entries`, `GET /api/wiki/by-slug/{slug}`, `GET /api/wiki/entries/{id}`,
  `GET /api/wiki/{category_slug}/{entry_slug}` and `GET /api/wiki/page-entries`. A request that
  carries a session (access cookie or bearer token) is checked against the JWT blacklist; while the
  store is unreachable it answers `503` with `Retry-After` and the fixed message
  `Authentifizierung ist vorübergehend nicht verfügbar`. An anonymous request to the same URL
  still answers `200` — it has nothing to check. This is the deliberate fail-closed decision
  (variant A, 2026-11-20), not a bug: the alternative would be a silent degradation to the
  anonymous view, so an operator who needs the public page without `503` during an outage has to
  drop the session. `/chart-data` is not an optional-auth path — its router depends on
  `require_authenticated_user`, so its `503` is the ordinary fail-closed rule.
- **Auth beats AI — “Auth schlägt KI” (override 1).** Because the AI and calculation routes hang on
  `require_authenticated_user`, they are **not** reachable during an outage; the daily AI budget
  degradation below only ever applies on the rate-limit layer. That is the deliberate consequence
  of “never let anything through silently”, not a gap.
- **The AI budget degrades visibly.** A degraded call writes exactly one
  WARNING `ai_rate_limit_degraded reason=redis_unavailable scope=<scope> user=<id>` per call and is
  **not** counted. There is no local counter fallback in the configured mode, so the quota does not
  silently shrink or grow while the store is down.
- **Time budget.** 250 ms connect timeout, 500 ms read timeout, 2 s circuit breaker per worker.
  Each worker logs the transition once: WARNING `auth_store_unavailable` when the breaker opens,
  INFO `auth_store_recovered` when it closes. Limit: with several workers (the compose default when
  `DEBUG` is off) the recovery can look mixed for up to about 2 s — the live check therefore polls
  instead of trusting a single request.
- **Local mode is not an outage.** An empty `VALKEY_URL` means rate limits, lockout and blacklist
  live inside the process and no `503` is produced. That mode is meant for development and tests,
  not for a multi-worker deployment.
- **Limit of `/auth/logout-refresh`.** It has no auth dependency, stays reachable (`200`) during an
  outage and clears the cookies, but it does **not** invalidate the access token — that token stays
  valid until it expires. Only `/auth/logout` writes the blacklist and therefore answers `503`.
- **No cleanup of old keys.** Keys written before the fail-closed store was introduced (`auth:rate:*`,
  `ai:<date>:*`) expire through their TTL. A `FLUSHDB` would also wipe the JWT blacklist and the provider cache, so it is
  deliberately not part of the migration.

Do **not** read the local mode as an outage fallback in production, and do **not** expect
`VALKEY_URL` to change at runtime: like the rate-limit numbers it is read when the module is
imported, so a change needs a container restart.

### Docker-only environment variables

These are set inside `docker/docker-compose.yml`. Values in the `environment` block override the
same key from `.env` for the respective container, so the hardcoded ones below cannot be changed via
`.env`:

| Variable | Service | Value | Description |
|----------|---------|-------|-------------|
| `DB_HOST` | `api` | `db` | Compose service name of PostgreSQL. |
| `DATABASE_URL` | `api` | `postgresql+psycopg2://${DB_USER}:${DB_PASSWORD}@db:5432/${DB_NAME}` | Built from the `.env` DB values. |
| `VALKEY_URL` | `api` | `redis://valkey:6379/0` | Always set in Docker, so the stack runs in the Valkey-backed (fail-closed) auth mode. |
| `DB_WAIT_TIMEOUT_SECONDS` | `api` | `180` | Wait time of the DB init script. |
| `TRUSTED_PROXIES` | `api` | `${TRUSTED_PROXIES:-${NETWORK_IP_PREFIX:-172.28.0}.15}` | Follows the nginx container IP unless set explicitly in `.env`. |
| `SEED_USERS` / `SEED_LOCATIONS` | `api` | `0` / `1` | No legacy user import; location import on first start. |
| `MIGRATE_IF_EMPTY_ONLY` / `FORCE_MIGRATIONS` | `api` | `1` / `0` | Seed only empty tables. |
| `SEED_E2E_USER` | `api` | `${SEED_E2E_USER:-0}` | Pass-through from `.env`. |
| `BYPASS_CAPTCHA` | `api` | `${BYPASS_CAPTCHA:-false}` | Pass-through from `.env`. |
| `ASTRONEX_FRESH_MARKER` | `api` | `/tmp/astronex-db-fresh` | Fresh-DB marker on the `/tmp` tmpfs (the root filesystem is read-only). |
| `PYTHONPATH` | `api` | `/workspace` | Python import path in the API container. |
| `PYTHONUNBUFFERED` | `api` | `1` | Unbuffered Python output. |
| `WATCHFILES_FORCE_POLLING` | `api` | `true` | Forces watchfiles polling for uvicorn reload under Docker. |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | `db` | `${DB_NAME}` / `${DB_USER}` / `${DB_PASSWORD}` | PostgreSQL image initialisation, interpolated from `.env`. |
| `DEBUG` | `frontend`, `nginx` | `${DEBUG:-false}` | Selects dev vs. production start branch. |
| `CHOKIDAR_USEPOLLING` | `frontend` | `true` | Forces chokidar polling for the Vite dev server under Docker. |
| `VITE_PROXY_TARGET` | `frontend` | `http://api:8000` | API upstream used by the Vite dev/preview proxy inside Docker. |
| `VITE_TURNSTILE_SITE_KEY` | `frontend` | `${VITE_TURNSTILE_SITE_KEY:-}` | Pass-through of the Turnstile site key to the frontend. |
| `VITE_ALLOWED_HOSTS` | `frontend` | `${VITE_ALLOWED_HOSTS:-}` | Pass-through of the Vite host allow-list. |
| `DEV_*`, `LETSENCRYPT_*`, `NGINX_*` | `nginx` | `${VAR:-}` (`LETSENCRYPT_STAGING` defaults to `0`) | Pass-through of the nginx entrypoint settings listed in the table above. |

### Shell-only variables for the helper scripts

These are read from the calling shell by `docker/compose-project.sh` (sourced by `docker/build.sh`,
`docker/start.sh`, `docker/stop.sh` and `docker/update.sh`) **before** `.env` is involved, so set
them on the command line, e.g. `ASTRONEX_PROJECT_NAME=uat docker/build.sh`:

| Variable | Default | Description |
|----------|---------|-------------|
| `ASTRONEX_PROJECT_NAME` | `astronex` | Compose project name; must match `^[a-z0-9][a-z0-9_-]*$`. Container names (`<name>-api`, …) are derived from it. A non-default name gives a second, fully separate stack with its own network (`<name>_internal`, unless `NETWORK_NAME` is set in the shell) and its own volumes. See `docker/README.md`. |
| `ASTRONEX_VOLUME_PREFIX` | `docker` for the default project, otherwise the project name | Prefix of the named volumes (`<prefix>_postgres_data`, `<prefix>_valkey_data`, `<prefix>_letsencrypt_data`, `<prefix>_certbot_webroot`). The historical `docker_*` names stay for the default project so existing installations keep their data. |
| `ENV_SETUP_VOLUME_NAME` | `<prefix>_postgres_data` | Volume checked by the first-run `.env` generation (`docker/env-setup.sh`); if it exists, no new `.env` is generated. |

## Config file format

### `.env` (repository root)

Plain `KEY=VALUE` lines; `#` starts a comment. Loaded by:
- `app/config.py` — `dotenv_values()` with a manual parser fallback
- `app/main.py` — `load_dotenv(env_path)`; startup **fails** with `RuntimeError` if `.env` is missing
- Docker Compose — `env_file: ../.env` on the `api` service; `db`, `frontend` and `nginx` get explicit `environment` allowlists (no full secret set)
- Vite (`app/frontend/vite.config.js`) — `envDir: '../..'`, so `import.meta.env.VITE_*` reads from the repo root

### `alembic.ini`

Alembic migration config. The `sqlalchemy.url` is intentionally empty — `alembic/env.py` injects the
real URL at runtime from `DATABASE_URL`. Migration revisions are timestamped via
`file_template = %%(year)d%%(month).2d%%(day).2d_%%(rev)s_%%(slug)s`.

### `app/frontend/vite.config.js`

No config file is required beyond the process environment variables `VITE_PROXY_TARGET`
(default `http://localhost:8000`) and `VITE_ALLOWED_HOSTS` (default `localhost,127.0.0.1`). The config
reads both from `process.env`, not from the `.env` file; in Docker, Compose sets `VITE_PROXY_TARGET`
and passes `VITE_ALLOWED_HOSTS` through from `.env` via interpolation.
The dev server runs on port `5173` (the `preview` block sets no port, so `vite preview` uses Vite's
default `4173`; the container command passes `--port 5173` explicitly) and proxies a single API
entry `^/api/` to the target,
rewriting the prefix away (`rewrite: (path) => path.replace(/^\/api/, '')`), so the boundary matches
nginx `location /api/` and the backend stays prefix-less.

### `app/wiki/astro.config.mjs`

The Astro 7 wiki is configured for static output only:

```js
export default defineConfig({
  output: 'static',
})
```

No runtime server is configured; the wiki is built to `dist/` and served by Nginx under
`/astro-wiki/`. The `wiki-builder` container runs `docker/wiki-build-server.js`, which listens on
port `9000` and rebuilds on `POST /build` (`npm ci` + `npm run build`).

## Required vs optional settings

Settings that fail at startup when missing or invalid:

- **`.env` file must exist** — `app/main.py` raises `RuntimeError` if the file is absent (the
  message points to `docker/build.sh`, which creates it on a fresh checkout).
- **`SECRET_KEY`** — must not be a placeholder and must be at least 32 characters; `app/config.py`
  raises `ValueError` otherwise unless `DEBUG` is `true`.
- **`DB_PASSWORD` / `DATABASE_URL`** — one of them must be set (`app/db/session.py` raises
  `ValueError`), and the placeholder `CHANGE_ME` in either aborts startup in every mode, `DEBUG`
  included (`app/config.py`).
- **`TURNSTILE_SECRET_KEY`** — an empty or placeholder value raises `ValueError` at startup in
  `app/main.py` unless `DEBUG=true` (dev mode logs a warning and disables captcha).
- **`ADMIN_PASSWORD`** — not a startup failure, but on a fresh database without it no `admin`
  account is created and `/health` reports `degraded` (see [SECRETS.md](SECRETS.md)).
- **`DATABASE_URL`** — required by `scripts/docker_init_postgres.sh` (`:?` expansion fails the
  script if unset); Docker Compose always provides it for the API container.

Everything else has a default or degrades gracefully (e.g. missing `API_KEY`/`MISTRAL_API_KEY`
only fails when the respective AI provider is actually called).

## Defaults

Defaults not already listed in the environment-variable table above:

| Setting | Default | Where defined |
|---------|---------|---------------|
| Swiss Ephemeris search path | `SWISS_EPHE_PATH` → `astronex/resources` → `resources` → repo root | `app/config.py:init_swisseph_path()` |
| Nginx rate-limit zones `api` and `coverpreview` | `api`: `10r/s`, `burst=50`, `nodelay` (derived from the measured 1-s peak of API requests per client — 24 req/s → 2× = 48, rounded to 50, min 40, cap 50 — `nodelay` retained); also applies to `/api/health`. Since Phase 71 (D-10) a second zone `coverpreview` (`10r/s`, `burst=100`, `nodelay`) serves only `/api/wiki/cover-preview` — the longest `^~` prefix — so opening the cover picker (35 tiles) does not exhaust the `api` burst; every other API path keeps the `api` zone | `docker/nginx.conf`, `docker/nginx.https.conf.template`, `docker/nginx.http.conf.template` |
| Nginx `client_max_body_size` | `20m` | `docker/nginx.https.conf.template`, `docker/nginx.http.conf.template` |
| Nginx TLS versions | `TLSv1.2 TLSv1.3` | `docker/nginx.https.conf.template` |
| Nginx HSTS | `max-age=31536000; includeSubDomains` | `docker/nginx.https.conf.template` |
| Docker Compose network | `astronex_internal`, subnet `172.28.0.0/16` (both overridable via `NETWORK_NAME` / `NETWORK_SUBNET`) | `docker/docker-compose.yml` |
| Named volumes | `docker_postgres_data`, `docker_valkey_data`, `docker_letsencrypt_data`, `docker_certbot_webroot` | `docker/docker-compose.yml`, `docker/compose-project.sh` |
| Auth cookie names / `SameSite` | `astronex_access_token`, `astronex_refresh_token` / `lax` | `app/routers/auth.py` |
| Refresh-cookie max-age | `604800` s (7 days) | `app/routers/auth.py` |
| Fresh-DB marker / bootstrap report | `/tmp/astronex-db-fresh` / `/tmp/astronex-bootstrap-report` | `app/services/db_init.py`, `scripts/docker_init_postgres.sh` |
| Host DB port mapping | `5433:5432` | `docker/docker-compose.yml` |
| Vite dev/preview port | `5173` | `app/frontend/vite.config.js` |
| Wiki build server port | `9000` (container-internal) | `docker/wiki-build-server.js` |
| Certbot renew schedule | initial run after `sleep 60`, then every 12 h (`sleep 43200`) | `docker/nginx-entrypoint.sh` |

The nginx rate-limit zones key on `$binary_remote_addr` **after** the `real_ip` module has run, so
`limit_req` counts per real client IP — not per Cloudflare edge and not per proxy hop. The zone is
only the volume brake in front of the API; the authoritative login protection is the backend limit
plus lockout (see `TRUSTED_PROXIES` above).

## Per-environment overrides

Astronex does not ship `.env.development` / `.env.production` files. Environment switching is done
through variables in the single `.env` file:

- **Development vs production API/frontend:** `DEBUG=true` runs uvicorn with `--reload` and the
  Vite dev server (`npm run dev -- --host 0.0.0.0 --port 5173`); `DEBUG=false` runs uvicorn with
  `--workers 4` and a built frontend (`npm run build && npm run preview`).
- **HTTPS mode:** with `DEBUG=true`, Nginx uses local mkcert certificates from
  `DEV_SSL_CERT_PATH`/`DEV_SSL_KEY_PATH` (hosts from `DEV_HTTPS_HOSTS`). In production it requests
  Let's Encrypt certificates for `LETSENCRYPT_DOMAINS`; `LETSENCRYPT_STAGING=1` switches to the
  staging CA for testing. Without mkcert files the entrypoint falls back to HTTP only.
- **Local host names:** with `DEBUG=true` the canonical `apex → www` redirect blocks are not
  rendered, so `http(s)://astro-magister.local` (or any host in `DEV_HTTPS_HOSTS` /
  `VITE_ALLOWED_HOSTS`) is served directly. With `DEBUG=false` the same requests are 301-redirected
  to `NGINX_CANONICAL_HOST` (default `www.astro-magister.de`).
- **Certificate bootstrap:** the Nginx entrypoint starts with HTTP-only, requests a certificate via
  `certbot certonly --webroot`, then renders the HTTPS config. If the request fails it keeps running
  in HTTP-only mode.
- **E2E testing:** set `DISABLE_AI=true`, `BYPASS_CAPTCHA=true`, `SEED_E2E_USER=1` and start the
  Docker stack; the browser suite and its configuration live in the private repository.

### Docker Compose

The `api` service reads `../.env` via `env_file`; `db`, `frontend` and `nginx` receive only an
explicit `environment` allowlist of the values they actually read (so no service except `api` gets the
complete secret set). Compose interpolation (`${VAR}`) resolves against the
same file. The stack (`docker/docker-compose.yml`, project name `${ASTRONEX_PROJECT_NAME:-astronex}`,
containers named `<project>-<service>`) consists of:

- `db` — `postgres:18.7-alpine`, static IP `<NETWORK_IP_PREFIX>.10` (default `172.28.0.10`), host port
  `5433`, data volume mounted at `/var/lib/postgresql`
- `valkey` — `valkey/valkey:9.2.1-alpine`, static IP `…​.11`, append-only persistence
- `api` — built from `docker/api.Dockerfile` (image `astronex-api:dev`), static IP `…​.12`, health
  check against `http://localhost:8000/health`, runs `scripts/docker_init_postgres.sh` before
  uvicorn; read-only root filesystem with tmpfs mounts for `/tmp`, `/run`, `/var/tmp`,
  `/home/app/.astronex` and `/home/app/.cache`, all capabilities dropped
- `frontend` — `node:24-alpine`, static IP `…​.13`, Vite dev or preview server on `5173`
- `wiki-builder` — `node:24-alpine`, static IP `…​.14`, build server on port `9000`
- `nginx` — built from `docker/nginx.Dockerfile` (`alpine:3.24` + certbot + curl, image
  `astronex-nginx:letsencrypt`), static IP `…​.15`, exposes ports `80` and `443`, mounts
  `docker/certs` read-only as `/etc/nginx/dev-certs`

All six services run with `no-new-privileges`.

Network name, subnet and IP block come from `NETWORK_NAME` / `NETWORK_SUBNET` / `NETWORK_IP_PREFIX`
in the `.env`; the defaults are `astronex_internal`, `172.28.0.0/16` and `172.28.0`.

The helper scripts `docker/build.sh`, `docker/start.sh`, `docker/stop.sh` and `docker/update.sh`
all wrap `docker compose --project-name "${ASTRONEX_PROJECT_NAME}" --env-file <repo>/.env -f
docker/docker-compose.yml` (project name from `docker/compose-project.sh`); `docker/restart.sh`
calls `stop.sh` and then `start.sh`. `build.sh`, `start.sh` and `update.sh` additionally source
`docker/compose-network-env.sh`, which derives `NETWORK_IP_PREFIX` from `NETWORK_SUBNET` (if not
set) and validates that the static IPs lie inside the subnet. On a fresh checkout `build.sh`,
`start.sh` and `update.sh` (via `docker/env-setup.sh`) generate `.env` from `.env.example` with mode `600`, fresh `SECRET_KEY`,
`DB_PASSWORD` and `ADMIN_PASSWORD` values and the chosen `DEBUG`/`BYPASS_CAPTCHA` pair.

### Nginx routing

- `/api/` → `http://api:8000` (rate limit `burst=50 nodelay`, `/api/` prefix stripped, buffering
  off, 300 s read/send timeout, `Connection ""` to the upstream)
- `/sitemap.xml` → `http://api:8000/sitemap.xml` (both templates)
- `/astro-wiki/` and `/astro-wiki/{slug}/` → static files from `/workspace/app/wiki/dist`
- `/_astro` and `/astro-wiki/_astro` → immutable, 1-year cache
- `/` → `http://frontend:5173` (WebSocket upgrade headers forwarded)
- HTTP port 80 → 301 redirect to HTTPS; `/.well-known/acme-challenge/` served from `/var/www/certbot`
- `@ratelimited` → JSON `429` response with `Retry-After: 60`

<!-- VERIFY: Production DNS records (astro-magister.de / www.astro-magister.de) must point to this host; the Nginx templates hardcode the redirect target www.astro-magister.de. -->
<!-- VERIFY: The Cloudflare IP ranges listed in docker/nginx.conf are the official published ranges at the time of writing and should be kept in sync with https://www.cloudflare.com/ips/. -->
<!-- VERIFY: Ports 80 and 443 must be publicly reachable for Let's Encrypt issuance. -->
