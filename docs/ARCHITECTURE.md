<!-- generated-by: gsd-doc-writer -->
# Astronex — Architecture

## System Overview

Astronex (product name "Astro-Magister") is an astrological web application that computes
planetary positions, houses, transits, synastry, solar returns, and age points using the
**Swiss Ephemeris** engine, and augments the raw calculations with AI-generated German-language
interpretations streamed to the browser over Server-Sent Events (SSE).

The system is layered:

- A **FastAPI backend** (`app/`) exposes a JSON + SSE API. It performs the ephemeris
  calculations through a SWIG-generated Python binding of Swiss Ephemeris (`pysw.py` /
  `_pysw.so`), reuses the GTK3 desktop app's chart and graphics core (`astronex/`), and
  calls external LLM providers (Perplexity, Mistral) for interpretation text.
- A **React/Vite single-page application** (`app/frontend/`) is the web frontend. Routing is
  `react-router` 7 (data router, `createBrowserRouter` in `src/main.jsx`): the route table lives
  in `src/routing/pages.js` (path, meta, access level, shell — the single source), `src/routes.jsx`
  derives the route objects from it, and `src/routing/pageFrame.jsx` provides the title/subtitle/
  action frame of the shell. It talks to the API through exactly one entrance — the dev server
  proxies `/api/`, nginx proxies `/api/` in production.
- A **GTK3 desktop application** (`astronex/`, "Astro-Nex") shares the same calculation core
  and is fully independent of the web stack.
- **PostgreSQL** is the primary datastore (schema managed by Alembic migrations); **Valkey**
  backs the JWT blacklist, rate limiting, and the AI provider response cache.
- **nginx** terminates TLS and routes traffic to the API, the Vite frontend, and the static
  Astro wiki under `/astro-wiki/`.

Primary inputs are birth data (date, time, coordinates) and optional person pairs for
synastry; primary outputs are computed chart data (JSON), chart images (PNG), glyph images,
and streamed interpretation text.

## Component Diagram

```mermaid
graph TD
    U[Browser] --> N[nginx :80/:443<br/>docker/nginx.*.conf]
    N -->|"/api/*"| API[FastAPI API :8000<br/>app/main.py]
    N -->|"/ (SPA)"| FE[Vite frontend :5173<br/>app/frontend]
    N -->|"/astro-wiki/*"| WIKIDIST[Astro wiki dist<br/>app/wiki/dist]

    API --> DB[(PostgreSQL 18.7<br/>port 5433:5432 host)]
    API --> RD[(Valkey 9.2.1<br/>jwt blacklist, AI cache)]
    API --> SWISS[Swiss Ephemeris<br/>pysw.py + _pysw.so<br/>ext/ext64 sources]
    API --> NEXCORE["Shared desktop core<br/>astronex/ (chart, drawing)"]
    API --> AI[AI providers<br/>Perplexity / Mistral]

    NEXCORE --> SWISS
    NEXCORE --> DESKDB[(SQLite<br/>astronex/db/local.db)]

    WIKIBUILDER[wiki-builder :9000<br/>docker/wiki-build-server.js] --> WIKIDIST
    NEXAPP["GTK3 desktop app<br/>astronex/ (Astro-Nex)"] --> SWISS
    NEXAPP --> DESKDB
```

The API container (docker-compose service `api`) mounts the whole repository read-write and
imports `astronex.chart` and `astronex` rendering code directly — which is why
`docker/api.Dockerfile` installs `python3-gi`, GTK3, and Cairo bindings alongside the API
dependencies.

## Data Flow

### Request lifecycle (JSON endpoints)

1. The browser calls an API path (e.g. `/api/horoscope`); in production nginx strips the `/api`
   prefix and proxies to the `api` service on port 8000
   (`docker/nginx.https.conf.template`, `location ^~ /api/`). In development the Vite server
   proxies the same single `/api/` prefix (and strips it) to `VITE_PROXY_TARGET`
   (default `http://localhost:8000`, `vite.config.js`). `/api/` is the only API entrance on both
   paths; there are no per-feature prefixes and no separate `/theme/` location.
2. **Middleware.** Two middlewares run, and neither owns a database session: the
   `CORSMiddleware` (origins from `CORS_ORIGINS`, credentials enabled only for a non-empty list)
   and the `log_requests` HTTP middleware (`app/main.py`), which records timing into
   `PerformanceMonitor` (exposed at `app.state.performance_monitor`) and adds an
   `X-Astronex-Process-Time` response header. Every caller opens and closes its own session.
3. The router validates the payload against Pydantic schemas in `app/schemas/`, calls a
   service, and returns the response model. Authentication is enforced at router level:
   the calculation routers (positions, houses, horoscope, transits, synastry, …) declare
   `dependencies=[Depends(require_authenticated_user)]`, admin-only surfaces (e.g. the cache
   router, the wiki home-curation endpoints) use `require_admin_user` — both defined in
   `app/routers/auth.py`.

### Startup sequence

In the `api` container, `scripts/docker_init_postgres.sh` runs before Uvicorn starts (see the
service `command` in `docker/docker-compose.yml`). After that, `app/main.py` registers a FastAPI
`lifespan` handler that runs once per worker at boot:

1. Resolves the repository root and `~/.astronex` writable home directory.
2. `app_config.init_swisseph_path()` — locates the Swiss Ephemeris data files
   (`sefstars.txt`, `seas_18.se1` in `astronex/resources/`) and calls `pysw.setpath`.
3. `init_users_db()` (`app/services/db_init.py`) — for PostgreSQL it runs
   `alembic upgrade head` and seeds the default roles (`Laie`, `Fortgeschritten`,
   `Experte`); for SQLite (tests) it falls back to `Base.metadata.create_all`.
4. Refreshes the glyph PNG cache with the accent colors stored in the DB and installs the
   German country-name translations (`astronex.countries.install('de')`).

A failed database bootstrap does not stop the boot: the lifespan stores the result in
`app.state.db_init_report`, and the public `GET /health` endpoint reports it (merged with the
shared bootstrap report file, since `app.state` is per worker) as warnings next to the glyph
font check.

### AI interpretation flow (SSE endpoints)

Endpoints such as `POST /horoscope/stream`, `/planets/stream`, `/houses/stream`,
`/transits/stream`, `/solar-return/stream`, `/age-points/stream`, `/nodes/stream` and
`/synastry/stream` share one pattern:

1. The router computes the chart facts (planet longitudes, houses, aspect positions) from
   the ephemeris layer and builds a text summary.
2. It asks `get_chat_provider(role_type)` (`app/services/providers/__init__.py`) for the
   active `ChatProvider`. Selection is DB-first: the `app_settings.chat_provider` row decides,
   the `CHAT_PROVIDER` env var (`perplexity` by default) is only the fallback for a readable
   database without that row. An unreadable setting or an unknown value fails closed — `503`
   with a fixed reason instead of an answer from the wrong provider (62.1 D-19).
3. The provider streams completion chunks back over SSE; responses are cached
   (`app/services/providers/_cache.py`) in the Valkey store or in-process memory. All AI endpoints
   respect `DISABLE_AI` (placeholder text) and AI-specific rate limits.
4. Interpretation sessions and their messages are persisted via
   `app/services/interpretation_store.py` (`user_interpretations`,
   `user_interpretation_messages` tables) and served back through
   `app/routers/interpretations.py`.

A saved interpretation is displayed as a thread of rounds: each round is derived from the `role`
and `position` columns (the concatenated text is never parsed), every completed round streams
live into the thread, and the German UI announces exactly one sentence per round — never one per
token.

### Chart image rendering

`POST /horoscope/graphic`, `/houses/graphic`, `/synastry/graphic`, `/transits/graphic`,
`/nodes/graphic` and `/solar-return/graphic` return PNG images: the router builds an
`astronex.chart.Chart` (`build_chart_from_request`), then `draw_chart_png` in
`app/services/horoscope_graphics.py` renders it with Cairo through the desktop drawing code.
The static age-point illustration is served without authentication at
`/age-points/ap-graphic` (`public_router` in `app/routers/age_points.py`). Zodiac/planet
glyphs are rendered separately by `app/services/glyph_renderer.py` (Pillow + `Astro-Nex.ttf`)
and served by `app/routers/glyphs.py` under the `/theme/glyph` prefix:
`/theme/glyph/sign/{index}` serves the sign glyph PNG. `/theme/glyph/planet/{index}` and `/theme/glyph/background`
are declared but not implemented and always return 404 "Not implemented".

### Article cover images (render-on-miss)

Wiki entries carry an optional cover selection in three columns — `cover_glyph`, `cover_bg`,
`cover_fg` (`app/db/models/wiki.py`). There is no stored file name: `app/services/wiki_covers.py`
derives the content-addressed URL `/static/wiki-covers/<hash>.webp` on every read
(`cover_url_for()`, exposed as `EntryOut.cover_url`), and the file name is a hash over the glyph,
the two preset hex values, the layout and the renderer version. The directory
`app/static/wiki-covers/` is a gitignored runtime artifact, not repository content.

Delivery is render-on-miss in two stages: nginx `location /static/wiki-covers/` serves the file
from the shared `/workspace` mount and falls back to the named `@cover_miss` location, which
proxies the unchanged path to the API. `app/routers/covers.py` answers it by rendering through
`ensure_cover()` — the single render entry, used by the write path, the bulk suggestion and the
miss endpoint alike — and answers 404 for a malformed name or a hash outside the whitelist
(35 glyphs × 50 allowed colour pairs), so a guessed URL costs one lookup instead of CPU time.

Entries without a usable selection fall back to one default image: `default_cover_url()` is an
ordinary whitelisted selection (glyph "Sonne" on the "Schiefer" background with the "Elfenbein"
symbol colour), not a file in the repository; the frontend mirrors it as `DEFAULT_COVER_URL` in
`src/services/covers.js`. It is delivered through the same render-on-miss path as every other
cover.

Besides glyph covers there is an aspect mode (`app/services/wiki_covers.py`): the key
`asp:<planetA>:<aspektwort>:<planetB>` (also `asp:<aspektwort>` for a lone aspect sign) names
Planet A, an aspect word and Planet B in that order. `parse_aspect_key()` is the single parser
every validation point goes through — the ten font planets, Earth excluded because it has no
font glyph and is never an aspect partner, and the seven aspect words. The order is kept (the
same planet may stand on both sides). Aspect covers use the `aspect` hash payload with
`ASPECT_LAYOUT` and the same `COVER_RENDER_VERSION = '4'`; a bump of the render version changes
all cover URLs at once, which is why an upgrade requires a wiki rebuild.

### Combin calculation

`app/services/combin.py` computes the Combin moment from two resolved UTC birth instants plus
their latitudes/longitudes (Typ-64 project rule, no astro.com matching): the time mean is the
arithmetic mean of the two UTC Julian days, the place mean is the arithmetic mean of latitude
and longitude separately (not spherical). The target MC is the shorter-arc midpoint of the two
radix MCs (each from `houses(jd, 0.0, longitude)[9]`); from a distance of 179.5 degrees the
midpoint is ambiguous and the candidate nearer 0 degrees Aries is chosen. An analytic start
value (ARMC and obliquity) is refined by at most three Newton steps, with bisection only inside
a plus/minus 30-minute window; non-convergence raises instead of returning a silent result.
`_utc_from_jd` applies the Julian calendar before `GREGORIAN_START_JD` (2299160.5). A missing
birth hour has already been resolved to 12:00 by the birth-data layer
(`app/services/birth_data.py`) before this pure function sees the instants; the function itself
takes no timezone strings and has no silent UTC fallback.

### Time conversion helper

All router local-to-UTC conversions go through `local_wall_to_utc` in
`app/services/tz_conversion.py` (`zoneinfo` on the packaged `tzdata`, not system zone data);
`utc_julday_components` in the same module wraps it for Julian-day callers so the UTC date
and hour always come as a pair. What an unknown or malformed zone does depends on the caller
(behaviour preserved per router, D-07): the Combin endpoints reject it — `UnknownZoneError`
(a `ValueError` subclass) is answered with 422 before the generic 400 path for other invalid
birth data; a few callers silently fall back to the wall time read as UTC (`/ascendant`,
`birth_data._birth_time_utc`, `horoscope_graphics._decimal_hour`); the remaining routers
keep the local wall time unchanged. Ambiguous and nonexistent wall times follow the former
`pytz` `is_dst=True` rule. Before 1902 this differs from the former `pytz` result because the
old library used local mean time: measured on 1901-06-15 12:00, the helper is 7 minutes
(Europe/Berlin) and 26 minutes (Europe/Zurich) away from the `pytz` value — these amounts are
pinned by the dedicated tz-helper comparison test. From 1902 to 2037 the helper matches the `pytz` oracle, and the
2038 case (2040-07-01 12:00 Europe/Berlin = 10:00 UTC) is correct.

### Home page curation

The public start page is not a static component: `GET /wiki/home-cards` returns the curated
entries, and `app/frontend/src/pages/Dashboard.jsx` renders exactly that answer. Curation lives
on the entry itself — `home_featured` (the flag survives unpublishing) and `home_order` (dense
`1..n`), indexed as `ix_entries_home_curated`. The CMS side is admin-only: the
`GET /wiki/home-selection` endpoint returns the complete marked set including private and inactive entries
(so a label, not a silent disappearance), and `PUT /wiki/home-order` writes the whole dense order
in one call — the server, not CMS discipline, rules out duplicate `home_order` values.

## Key Abstractions

| Abstraction | Location | Purpose |
| --- | --- | --- |
| `FastAPI` app | `app/main.py` | Application entry point; lifespan, CORS, request logging, router registration |
| `APIRouter` modules | `app/routers/*.py` | Per-feature HTTP surface (positions, houses, auth, wiki, …) |
| `Base`, `engine`, `SessionLocal` | `app/db/session.py` | SQLAlchemy declarative base, engine and session factory; `get_session()` returns a new session the caller closes; `DATABASE_URL` built from env (`DATABASE_URL` or `DB_HOST`/`DB_NAME`/`DB_USER`/`DB_PASSWORD`, port 5432) |
| `pysw` module | `pysw.py` (+ `_pysw.so`) | SWIG binding of Swiss Ephemeris: `julday`, `revjul`, `sidtime`, `calc`, `calc_ut`, `calc_ut_with_speed`, `houses`, `fixstar`, `setpath`; planet/house calls are LRU-cached (maxsize 16384) |
| `app.services.ephemeris` | `app/services/ephemeris.py` | Thin re-export of `pysw` functions used by routers |
| `ChatProvider` ABC | `app/services/providers/__init__.py` | Interface for AI providers (`stream_completion`, `chat_completion`, caching, prompt resolution); implemented by `PerplexityClient` (`app/services/perplexity.py`) and `MistralClient` (`app/services/providers/mistral_client.py`) |
| `PerformanceMonitor` | `app/services/performance.py` | Thread-safe per-route timing statistics on `app.state.performance_monitor` |
| `Chart` | `astronex/chart.py` | Shared chart computation core used by both the API and the desktop app |
| Auth helpers | `app/services/auth.py`, `auth_security.py`, `jwt_blacklist.py` | JWT issue/verify (HS256), refresh-token handling, login rate limiting/lockout, Turnstile captcha verification, Valkey-backed token blacklist |
| `init_users_db` | `app/services/db_init.py` | Startup schema bootstrap via Alembic (PostgreSQL) or `create_all` (SQLite); role seeding; sequence repair |

## Directory Structure Rationale

```
astronex/
├── app/                 # Web application (backend + frontend) — the "app-only" edit zone
│   ├── main.py          # FastAPI app factory, lifespan, middleware
│   ├── config.py        # .env loading, provider selection, Swiss Ephemeris path setup
│   ├── routers/         # One module per API feature; all registered in main.py
│   ├── services/        # Business logic: ephemeris, auth, AI providers, rendering, DB init
│   ├── db/              # SQLAlchemy engine/session + ORM models (users, locations, wiki, …)
│   ├── schemas/         # Pydantic request/response models
│   ├── static/          # Sign/planet/aspect name tables (English templates + German names)
│   ├── frontend/        # React/Vite SPA (src/pages, src/services, src/contexts, …) + Playwright e2e
│   └── wiki/            # Plain Astro 7 wiki site (astro.config.mjs, layouts, pages, services, styles) — content via CMS
├── astronex/            # GTK3 desktop app "Astro-Nex" — shares chart core with the API
│   ├── nex.py           # Desktop application bootstrap (GTK main window / console)
│   ├── boss.py          # Component manager for the desktop UI
│   ├── chart.py         # Chart computation core, reused by app/services
│   ├── drawing/         # Chart rendering surfaces
│   ├── gui/             # GTK windows, panels, dialogs
│   ├── db/local.db      # Bundled SQLite location database (reflected read-only by app/db/models/local.py)
│   └── resources/       # Fonts (Astro-Nex.ttf), images, charts.db, Swiss Ephemeris data (sefstars.txt, *.se1)
├── ext/ext64/           # Swiss Ephemeris C sources + SWIG interface (pysw.i) → _pysw.so
├── alembic/             # Database migrations (alembic.ini at repo root; revision files in versions/)
├── docker/              # docker-compose services, Dockerfiles, nginx templates, build/start/update scripts, backup/ (pg_dump backup + restore scripts)
└── scripts/             # DB bootstrap and migration helper scripts (docker_init_postgres.sh, …)
```

The split exists because the web API and the desktop application share one calculation and
rendering core: `app/services/` imports `astronex.chart` (`app/services/horoscope_graphics.py`)
and the country translation tables (`app/services/astro_env.py`) directly, while
`astronex.nexdate` is imported by `app/routers/positions.py` and `app/routers/solar.py`; the
desktop app never touches the FastAPI code.
The `app/` tree is deliberately kept separate so the desktop application (and its
`astronex/drawing/` module) can evolve without breaking the web stack.

### Deployment topology (docker-compose)

Services defined in `docker/docker-compose.yml` on a private bridge network
(default `astronex_internal`, subnet `172.28.0.0/16`; overridable via `NETWORK_NAME` /
`NETWORK_SUBNET` / `NETWORK_IP_PREFIX` in the `.env`):

| Service | Image | Fixed IP | Role |
| --- | --- | --- | --- |
| `db` | postgres:18.7-alpine | `<NETWORK_IP_PREFIX>.10` | Primary datastore; host port 5433 → container 5432 |
| `valkey` | valkey/valkey:9.2.1-alpine | `…​.11` | Token blacklist, AI response cache, rate-limit state |
| `api` | astronex-api:dev | `…​.12` | Uvicorn on 8000 (4 workers; `--reload` when `DEBUG=true`) |
| `frontend` | node:24-alpine | `…​.13` | Vite dev server or built preview on 5173 |
| `wiki-builder` | node:24-alpine | `…​.14` | HTTP build server on 9000 (`POST /build` → `npm run build` in `app/wiki`) |
| `nginx` | astronex-nginx:letsencrypt | `…​.15` | TLS termination, rate limiting, reverse proxy (host ports 80/443) |

<!-- VERIFY: deployment-time values are not verifiable from the repository alone — production: the Let's Encrypt domains, NGINX_SERVER_NAME and the certificate paths, the latter derived from PRIMARY_DOMAIN by docker/nginx-entrypoint.sh (/etc/letsencrypt/live/$PRIMARY_DOMAIN/fullchain.pem + privkey.pem) after LETSENCRYPT_DOMAINS is rendered; development only: DEV_SSL_CERT_PATH / DEV_SSL_KEY_PATH for the mkcert certificates used in the DEBUG=true branch -->

The `api` service sets `DATABASE_URL=postgresql+psycopg2://...@db:5432/...` and
`VALKEY_URL=redis://valkey:6379/0` explicitly; the `frontend` service passes
`VITE_PROXY_TARGET=http://api:8000` to the Vite proxy.

The `api` and `nginx` containers run hardened: the process identity is `USER 1000:1000` in
the respective Dockerfile and both drop every capability (`cap_drop: [ALL]`);
`no-new-privileges:true` is set for all six services; and the `api` root filesystem is `read_only: true` with explicit `tmpfs` mounts for every
path it writes to (`/tmp`, `/run`, `/var/tmp`, `/home/app/.astronex`, `/home/app/.cache`).
The repository bind mount (`../:/workspace`) stays writable for `api`, `frontend` and
`wiki-builder`; `nginx` mounts it read-only to serve the wiki build and the cover images.
Certificates live in the named volumes `letsencrypt_data` and `certbot_webroot`.
