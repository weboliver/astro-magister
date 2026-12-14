<!-- generated-by: gsd-doc-writer -->
# Getting Started

Astronex is astrology software for the Huber method powered by Swiss Ephemeris 2025. It ships three
frontends around one ephemeris core: a GTK3 desktop app (`python nex.py`), a FastAPI REST backend
(`uvicorn app.main:app`), and a React/Vite web frontend (`app/frontend`). This guide takes you from a
fresh checkout to a running system.
For architecture and data flow see [ARCHITECTURE.md](ARCHITECTURE.md); for configuration details see
[CONFIGURATION.md](CONFIGURATION.md).

There are two ways to run the web stack:

- **Docker stack (recommended)** — `docker/build.sh` creates the `.env`, provides the Swiss Ephemeris
  extension, builds the images and starts PostgreSQL, Valkey, API, frontend, wiki builder and Nginx.
  The app is then reachable at http://localhost/. Steps 1, 4, 5 and 8 below are enough for this path.
- **Native processes** — API (`uvicorn`) and frontend (`npm run dev`) run from the checkout, with only
  PostgreSQL and Valkey in Docker. The GTK desktop app always runs natively. This path needs all steps.

## Prerequisites

| Requirement | Version | Notes |
|-------------|---------|-------|
| Python | 3.12+ | The repository venv is Python 3.12 (`version = 3.12.3` in `.venv/pyvenv.cfg`); the Docker image is `ubuntu:24.04` (Python 3.12.3) |
| GTK 3 / GObject Introspection | — | System packages, **not** pip-installable (see below); only for native runs |
| Node.js + npm | Node 24+ (LTS) | The frontend container uses `node:24-alpine`; only needed natively for the Vite dev server |
| Docker + Docker Compose | — | For the full stack, or only for PostgreSQL/Valkey (see [docker/docker-compose.yml](../docker/docker-compose.yml)) |
| Build toolchain | — | `gcc`, `make`, `swig`, `pkg-config` — only if no shipped Swiss Ephemeris build matches your machine |
| `openssl` | — | Used by the `.env` generation for random secrets (falls back to `/dev/urandom`) |
| git | — | To clone the repository |

The owner of the repository checkout must be **UID 1000** (`id -u`): the containers run without root
and the API reads the mode-`600` `.env` through the bind mount as UID 1000.

### Ubuntu/Debian system dependencies

```bash
sudo apt update
sudo apt install -y \
  python3 python3-pip python3-venv \
  python3-gi python3-gi-cairo libgtk-3-dev libgirepository1.0-dev gobject-introspection \
  libcairo2-dev pkg-config python3-dev build-essential swig
```

GTK/GI bindings (`PyGObject`, `pycairo`) are provided by the system packages `python3-gi` and
`python3-gi-cairo` — that is why the virtual environment must be created with
`--system-site-packages` (see below). Fedora/RHEL equivalents: `gtk3-devel gobject-introspection-devel`.

## Installation steps

### 1. Clone the repository

```bash
git clone <repository-url> astronex
cd astronex
```

### 2. Create the Python virtual environment (native runs only)

The venv **must** be created with `--system-site-packages` so it can see the system-installed GTK/GI
bindings:

```bash
python3 -m venv --system-site-packages .venv
source .venv/bin/activate
```

### 3. Install Python dependencies (native runs only)

```bash
pip install -r requirements.txt
```

The Docker image installs its own dependencies; this step is not needed for the Docker stack.

### 4. Create the `.env` file

`app/main.py` refuses to start without a `.env` file at the repository root.

The Docker entry scripts (`docker/build.sh`, `docker/start.sh`, `docker/update.sh`, all via
`docker/env-setup.sh`) create a missing `.env` from `.env.example` on their first run:

- atomically and with mode `600`;
- with freshly generated values for `SECRET_KEY` (64 hex characters), `DB_PASSWORD` (48 hex
  characters) and the bootstrap admin's `ADMIN_PASSWORD` — every value that is exactly `CHANGE_ME`
  in `.env.example` is replaced;
- with a `DEBUG`/`BYPASS_CAPTCHA` pair you choose: at a terminal the script asks once
  (`DEBUG=true` is the default, `n`/`no`/`nein` selects `DEBUG=false`); without a terminal it uses
  `DEBUG=true`. The flags `--debug=true`, `--debug=false` and `--production` (same as
  `--debug=false`) skip the question. `DEBUG=true` also sets `BYPASS_CAPTCHA=true`, so the admin can
  log in without Turnstile keys; `DEBUG=false` sets `BYPASS_CAPTCHA=false`.

```bash
docker/build.sh                   # asks for DEBUG at the terminal
docker/build.sh --debug=true      # development setup, no question
docker/build.sh --production      # DEBUG=false, BYPASS_CAPTCHA=false
```

At the end the script prints the initial admin password exactly once, together with a list of
external values still to fill in (`API_KEY`, Turnstile keys, Let's Encrypt). An existing `.env` is
never read or modified. If the `.env` is missing but the Postgres volume already exists, the script
writes nothing and stops — a new `DB_PASSWORD` would lock the API out of the existing database;
restore the old `.env` or enter the known `DB_PASSWORD` yourself.

For a native setup without the Docker scripts, copy `.env.example` to `.env` by hand. That copy keeps
the `CHANGE_ME` placeholders, so you must set at least:

- `DB_PASSWORD` — the placeholder aborts startup in **every** mode, `DEBUG=true` included;
- `SECRET_KEY` — 32+ characters; the placeholder is only tolerated (with a warning) when `DEBUG=true`;
- `ADMIN_PASSWORD` — needed for the automatic admin account on a fresh database;
- `TURNSTILE_SECRET_KEY` — a real key when `DEBUG=false` (the placeholder aborts startup).

See [CONFIGURATION.md](CONFIGURATION.md) for the full variable reference.

### 5. The Swiss Ephemeris extension

The extension ships precompiled for x86-64 (`_pysw_ubuntu.so`) and aarch64/Raspberry Pi 5
(`_pysw_arm.so`). `_pysw.so` at the repository root is gitignored and therefore **absent in a fresh
clone**; without it the API fails at import. `docker/build.sh` (as well as `docker/start.sh` and
`docker/update.sh`) therefore provide it automatically from the matching variant before the stack
starts — `_pysw_ubuntu.so` on x86-64, `_pysw_arm.so` on aarch64 — and never overwrite an existing
`_pysw.so`. For a purely native setup that never runs these scripts, copy the matching variant
yourself, e.g. `cp _pysw_ubuntu.so _pysw.so`.

Only build it yourself if no shipped variant matches your machine:

```bash
cd ext/ext64 && make && cp _pysw.so ../.. && cp pysw.py ../.. && cd ../..
```

`make` requires `gcc`, `swig`, `pkg-config` and the Python development headers (`python3-dev`).

### 6. Install the Astro-Nex font (desktop app)

The desktop app's chart glyphs need the `Astro-Nex` font (shipped in
`astronex/resources/Astro-Nex.ttf`):

```bash
mkdir -p ~/.fonts
cp astronex/resources/Astro-Nex.ttf ~/.fonts/
fc-cache -f -v
```

The API does not use the system font cache; it reads the file directly (see Common setup issues).

### 7. Fixed stars (optional)

`astronex/resources/sefstars.txt` is shipped with the repo. To update it from the Swiss Ephemeris
archive (needed for fixed-star calculations):

```bash
wget https://www.astro.com/ftp/swisseph/sefstars.txt -O astronex/resources/sefstars.txt
```

### 8. Start the Docker stack

Always use the helper scripts — they set the Compose project name, the `--env-file` and the compose
file. A plain `docker compose` call without those parameters can create a second container set. The
**first** run on a machine must be `docker/build.sh`: only that script repairs the ownership of the two
certificate volumes (`docker_letsencrypt_data`, `docker_certbot_webroot` → `1000:1000`).

```bash
docker/build.sh            # build and start all services
docker/build.sh api        # rebuild/start a single service (plus its dependencies)
```

On startup the API container runs `scripts/docker_init_postgres.sh`, which waits for PostgreSQL,
applies the Alembic migrations and optionally seeds data. Run migrations only this way — not with
Alembic from the local venv. The seed behaviour is controlled by `SEED_USERS` (imports users from
`~/.astronex/users.db`), `SEED_LOCATIONS` (imports locations from `astronex/db/local.db`) and
`SEED_E2E_USER` (creates `e2e-test-user` / `Test1234!`); `docker-compose.yml` sets `SEED_USERS=0`,
`SEED_LOCATIONS=1` and passes `SEED_E2E_USER` through from `.env` (default `0`).

For the native path you only need the database and Valkey once the stack has been built once. PostgreSQL
is published on host port **5433** (container port 5432); Valkey is not published to the host:

```bash
docker/start.sh db valkey
```

The GTK desktop app does **not** need any of this — it talks to Swiss Ephemeris directly.

## First run

Once installed, you can start any of the components independently.

### Docker stack

After `docker/build.sh` the stack is reachable through Nginx:

- App: http://localhost/
- API: http://localhost/api/ — check it with `curl http://localhost/api/health`

With `DEBUG=true` the frontend container runs the Vite dev server and the API runs with `--reload`;
source changes under `app/` are picked up without restarting the containers.

### GTK desktop app

```bash
source .venv/bin/activate
python nex.py
```

The desktop app needs the system GTK/GI packages and the Swiss Ephemeris extension in place.

### API backend (native)

`app/db/session.py` always uses port 5432 when it builds the URL from `DB_*`, so point a native API at
the Docker database (host port 5433) with `DATABASE_URL`:

```bash
source .venv/bin/activate
export DATABASE_URL="postgresql+psycopg2://postgres:<DB_PASSWORD from .env>@localhost:5433/astronex"
export SWISS_EPHE_PATH="$PWD/astronex/resources"   # optional, this is also the built-in fallback
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

The API's startup (`init_users_db` in `app/services/db_init.py`) also calls `alembic upgrade head`.
Against a database the API container has already migrated this is a no-op; let the container apply new
migrations first (`docker/build.sh api`).

Verify it is up:

```bash
curl http://localhost:8000/health
# → {"status": "ok", ...}
```

The root endpoint (`GET /`) returns the API name/version; interactive API docs are not exposed
(`docs_url=None` in `app/main.py`), so use the endpoints directly or the frontend.

### Web frontend (native dev server)

```bash
cd app/frontend
npm ci             # installs exactly the versioned package-lock.json
npm run dev        # Vite dev server on http://localhost:5173
```

The Vite dev server proxies everything under `/api/` to the backend — one proxy key `^/api/`, with the
`/api` prefix stripped by `rewrite` — at `http://localhost:8000` by default (`VITE_PROXY_TARGET` in
`app/frontend/vite.config.js`); the frontend calls the API through `API_BASE = '/api'`
(`app/frontend/src/services/api.js`), so start the API first. Make sure `.env` is ready before testing
the frontend.

### First-use steps

1. **Log in as admin** — on a fresh database the first API start creates the account `admin`
   automatically. Its initial password is the value of `ADMIN_PASSWORD` in the `.env`, which
   `docker/build.sh` prints exactly once; the first login forces a password change. If a **normal**
   (non-admin) account named `admin` already exists — possible on a database pre-filled with
   `SEED_USERS=1` — it is not promoted and no admin is created. In that one case, promote it manually
   inside the database container (`astronex-db` for the default project name):
   ```bash
   docker exec -it astronex-db sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
   INSERT INTO user_profiles (user_id, isadmin)
   SELECT id, TRUE
   FROM users
   WHERE username = '\''admin'\''
   ON CONFLICT (user_id)
   DO UPDATE SET isadmin = EXCLUDED.isadmin;
   "'
   ```
   The desktop app's `~/.astronex/users.db` and the Postgres `users` table share the auth model.
2. **Register a user** — open the app (http://localhost/ for Docker, http://localhost:5173 for the
   native dev server) and register, or call the API directly:
   ```bash
   curl -X POST http://localhost:8000/auth/register \
     -H "Content-Type: application/json" \
     -d '{"username":"myuser","password":"MyPassword123!"}'
   ```
   Login and registration both verify a Cloudflare Turnstile token. Only `BYPASS_CAPTCHA=true` skips
   that check (set automatically when the `.env` was generated with `DEBUG=true`); with a placeholder
   `TURNSTILE_SECRET_KEY` and `BYPASS_CAPTCHA=false` the request is rejected with a captcha error —
   with or without `DEBUG=true`.
3. **Calculate your first chart** — in the web frontend use the horoscope page; via the API:
   ```bash
   curl -X POST http://localhost:8000/horoscope \
     -H "Content-Type: application/json" \
     -d '{"year":2026,"month":1,"day":26,"hour":12,"minute":0,"second":0,"latitude":48.0,"longitude":11.0}'
   ```
   Through the Docker stack use `http://localhost/api/...` instead of `http://localhost:8000/...`.
The test suite lives in the private repository this tree is mirrored from; this tree does not contain it.

## Common setup issues

| Issue | Cause | Fix |
|-------|-------|-----|
| `RuntimeError: Missing .env file at ...` | No `.env` at the repository root | Run `docker/build.sh` once — it creates the `.env` from `.env.example` with generated secrets (a hand copy keeps the placeholders) |
| `FEHLER: .env fehlt, aber das Volume "docker_postgres_data" existiert bereits.` | `.env` deleted while the database volume still exists | Restore the old `.env`, or create one with the known `DB_PASSWORD`; the script deliberately writes nothing here |
| `FEHLER: Docker-Daemon nicht erreichbar …` during `.env` setup | Docker is not running, so the volume check cannot run | Start Docker and rerun the script; nothing was written |
| `DB_PASSWORD is still the placeholder from .env.example` | `DB_PASSWORD` (or a `DATABASE_URL`) still contains `CHANGE_ME`; enforced independent of `DEBUG` | Run `docker/build.sh` or set the value yourself; the message names only the variable, never a value |
| `ValueError: SECRET_KEY is still the placeholder …` / `… is missing or too short` | Placeholder, absent or short `SECRET_KEY` with `DEBUG=false` | Generate a 32+ char key (`python -c "import secrets; print(secrets.token_hex(32))"`) or set `DEBUG=true` |
| `Turnstile configuration error: TURNSTILE_SECRET_KEY is a placeholder` | Placeholder Turnstile secret with `DEBUG=false` | Enter real Cloudflare Turnstile keys or set `DEBUG=true` for development |
| Login/registration rejected with a captcha error | `BYPASS_CAPTCHA=false` and no valid Turnstile keys | Set real Turnstile keys, or `BYPASS_CAPTCHA=true` for local development only |
| `ModuleNotFoundError: gi` / `Gtk` import failures | venv created without system site packages | Recreate with `python3 -m venv --system-site-packages .venv` and (re)install `python3-gi python3-gi-cairo` |
| API fails at import because `_pysw.so` is missing | Fresh clone, no Docker script has run yet | Run `docker/build.sh`, or copy `_pysw_ubuntu.so` / `_pysw_arm.so` to `_pysw.so` |
| `_pysw.so` build failure | Missing `gcc`/`swig`/`pkg-config`/Python headers | Install `build-essential swig pkg-config python3-dev`, then rebuild with `make` in `ext/ext64` |
| Native API cannot reach the database | Postgres container not running, or the URL uses port 5432 | `docker/start.sh db valkey`; set `DATABASE_URL=postgresql+psycopg2://postgres:<DB_PASSWORD>@localhost:5433/astronex` (the `DB_*` path always uses port 5432) |
| API cannot write to the checkout / `.env` ownership warning | Repository not owned by UID 1000 | Run the scripts as the repository owner with UID 1000 (`id -u`); see `docker/README.md` |
| `/health` reports `degraded` with an `[bootstrap-admin] ERROR` warning | `ADMIN_PASSWORD` empty or too weak on a fresh database | Set a valid `ADMIN_PASSWORD` in `.env` and restart the API; see [SECRETS.md](SECRETS.md) |
| `/health` reports `degraded` with warning `Astro-Nex.ttf font not accessible — glyph PNGs will not render` | `Astro-Nex.ttf` is missing or unreadable at **both** lookup paths — `/usr/local/share/fonts/astronex/Astro-Nex.ttf` and `<repo>/astronex/resources/Astro-Nex.ttf` | Make sure `astronex/resources/Astro-Nex.ttf` exists and is readable (it ships with the repo), or copy it to `/usr/local/share/fonts/astronex/` in the container; `get_font_path()` only checks these two file paths, so `~/.fonts` and `fc-cache -f -v` will **not** clear the warning |
| Port already in use (80 / 443 / 5433 / 8000 / 5173) | Another process on the same port | Stop the conflicting process; for native runs change the port (API: `--port`, Vite: `server.port` in `vite.config.js`) |
| Docker network subnet already taken | Another Compose project uses `172.28.0.0/16` | Set a free `NETWORK_SUBNET` in `.env` and recreate the stack with `docker/build.sh` |

## Next steps

- [README.md](../README.md) — project overview, API reference, Docker and deployment
- [ARCHITECTURE.md](ARCHITECTURE.md) — system overview, components and data flow
- [CONFIGURATION.md](CONFIGURATION.md) — environment variables, Docker and Nginx settings
- [SECRETS.md](SECRETS.md) — where each secret comes from and how to rotate it
- [DEPLOYMENT.md](DEPLOYMENT.md) — production deployment
