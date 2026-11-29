<!-- generated-by: gsd-doc-writer -->
# Getting Started

Astronex is astrology software for the Huber method powered by Swiss Ephemeris 2025. It ships three
frontends around one ephemeris core: a GTK3 desktop app (`python nex.py`), a FastAPI REST backend
(`uvicorn app.main:app`), and a React/Vite web frontend (`app/frontend`). This guide takes you from a
fresh checkout to a running system.
For architecture and data flow see [ARCHITECTURE.md](ARCHITECTURE.md); for configuration details see
[CONFIGURATION.md](CONFIGURATION.md).

## Prerequisites

| Requirement | Version | Notes |
|-------------|---------|-------|
| Python | 3.12+ | The repository venv is Python 3.12 (`version = 3.12.3` in `.venv/pyvenv.cfg`); the Docker image is `ubuntu:24.04` (Python 3.12.3) |
| GTK 3 / GObject Introspection | — | System packages, **not** pip-installable (see below) |
| Node.js + npm | Node 24+ (LTS) | The frontend container uses `node:24-alpine` |
| Docker + Docker Compose | — | Only needed for PostgreSQL/Redis (see [docker/docker-compose.yml](../docker/docker-compose.yml)) |
| Build toolchain | — | `gcc`, `make`, `swig`, `pkg-config` for building the Swiss Ephemeris extension |
| git | — | To clone the repository |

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

### 2. Create the Python virtual environment

The venv **must** be created with `--system-site-packages` so it can see the system-installed GTK/GI
bindings:

```bash
python3 -m venv --system-site-packages .venv
source .venv/bin/activate
```

### 3. Install Python dependencies

```bash
pip install -r requirements.txt
```

### 4. Create the `.env` file

`app/main.py` refuses to start without a `.env` file at the repository root.

The Docker entry scripts (`docker/build.sh`, `docker/start.sh`, `docker/update.sh`) create a missing
`.env` from `.env.example` on their first run: atomically, with mode `600`, and with freshly generated
values for `SECRET_KEY`, `DB_PASSWORD` and the bootstrap admin's `ADMIN_PASSWORD`. The initial admin
password is printed exactly once. An existing `.env` is never modified.

For a native run without Docker, copy `.env.example` to `.env` by hand and adjust at least `SECRET_KEY`
(minimum 32 characters) if you run with `DEBUG=false`; that manual copy keeps the placeholders.

The owner of the repository must be UID 1000 (`id -u`) — the API reads the mode-`600` `.env` through
the bind mount as UID 1000. The first run goes through `docker/build.sh`; only that script repairs the
ownership of the two certificate volumes.

See [CONFIGURATION.md](CONFIGURATION.md) for the full variable reference.

### 5. The Swiss Ephemeris extension

The extension ships precompiled for x86-64 (`_pysw_ubuntu.so`) and aarch64/Raspberry Pi 5
(`_pysw_arm.so`). `_pysw.so` at the repository root is gitignored and therefore **absent in a fresh
clone**; without it the API fails at import. `docker/build.sh` (as well as `docker/start.sh` and
`docker/update.sh`) therefore provide it automatically from the matching variant before the stack
starts — `_pysw_ubuntu.so` on x86-64, `_pysw_arm.so` on aarch64 — and never overwrite an existing
`_pysw.so`.

Only build it yourself if no shipped variant matches your machine:

```bash
cd ext/ext64 && make && cp _pysw.so ../.. && cp pysw.py ../.. && cd ../..
```

`make` requires `gcc`, `swig`, `pkg-config` and the Python development headers (`python3-dev`).

### 6. Install the Astro-Nex font

The chart glyphs need the `Astro-Nex` font (shipped in `astronex/resources/Astro-Nex.ttf`):

```bash
mkdir -p ~/.fonts
cp astronex/resources/Astro-Nex.ttf ~/.fonts/
fc-cache -f -v
```

### 7. Fixed stars (optional)

`astronex/resources/sefstars.txt` is shipped with the repo. To update it from the Swiss Ephemeris
archive (needed for fixed-star calculations):

```bash
wget https://www.astro.com/ftp/swisseph/sefstars.txt -O astronex/resources/sefstars.txt
```

### 8. Start PostgreSQL (for the API/web frontend)

The database runs in Docker; the host port is mapped to **5433** (container port 5432). The desktop
GTK app does **not** need this — it talks to Swiss Ephemeris directly.

```bash
cd docker
docker compose --env-file ../.env up -d db redis
cd ..
```

Migrations and seed data are applied by the Docker API container (via
`scripts/docker_init_postgres.sh`, which runs Alembic migrations and optionally seeds users/locations).
Do **not** run Alembic migrations from the local venv — migrations run inside Docker only.

To apply schema + seed data without starting the full API, run the API service once:

```bash
cd docker
docker compose --env-file ../.env up --build api
```

The seed behavior is controlled by `SEED_USERS` (imports users from `~/.astronex/users.db`),
`SEED_LOCATIONS` (imports locations from `astronex/db/local.db`) and `SEED_E2E_USER`
(creates `e2e-test-user` / `Test1234!`); all default to off in `docker-compose.yml` except
`SEED_LOCATIONS=1`.

## First run

Once installed, you can start any of the three components independently.

### GTK desktop app

```bash
source .venv/bin/activate
python nex.py
```

The desktop app needs the system GTK/GI packages and the Swiss Ephemeris extension in place.

### API backend

```bash
source .venv/bin/activate
export SWISS_EPHE_PATH="$PWD/astronex/resources"
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

Verify it is up:

```bash
curl http://localhost:8000/health
# → {"status": "ok", ...}
```

The root endpoint (`GET /`) returns the API name/version; interactive API docs are not exposed
(`docs_url=None` in `app/main.py`), so use the endpoints directly or the frontend.

### Web frontend (dev server)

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

1. **Register a user** — open http://localhost:5173 and register, or call the API directly:
   ```bash
   curl -X POST http://localhost:8000/auth/register \
     -H "Content-Type: application/json" \
     -d '{"username":"myuser","password":"MyPassword123!"}'
   ```
   Turnstile captcha validation is only disabled by `BYPASS_CAPTCHA=true`; a placeholder
   `TURNSTILE_SECRET_KEY` (with or without `DEBUG=true`) does not bypass verification, so registration
   is rejected with a 400 captcha error.
2. **Admin account** — on a fresh database the first stack start creates the account `admin`
   automatically. Its initial password is the value of `ADMIN_PASSWORD` in the `.env`, which
   `docker/build.sh` prints exactly once; the first login forces a password change. The desktop app's
   `~/.astronex/users.db` and the Postgres `users` table share the auth model. If a **normal**
   (non-admin) account named `admin` already exists — possible on a database pre-filled with
   `SEED_USERS=1` — it is not promoted and no admin is created (D-08). In that one case, promote it
   manually inside the `astronex-db` container:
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
3. **Calculate your first chart** — in the web frontend use the horoscope page; via the API:
   ```bash
   curl -X POST http://localhost:8000/horoscope \
     -H "Content-Type: application/json" \
     -d '{"year":2026,"month":1,"day":26,"hour":12,"minute":0,"second":0,"latitude":48.0,"longitude":11.0}'
   ```
The test suite lives in the private repository this tree is mirrored from; this tree does not contain it.

## Common setup issues

| Issue | Cause | Fix |
|-------|-------|-----|
| `RuntimeError: Missing .env file at ...` | No `.env` at the repository root | Run `docker/build.sh` once — it creates the `.env` from `.env.example` with generated secrets (a hand copy keeps the placeholders) |
| `DB_PASSWORD is still the placeholder from .env.example` | The API refuses to start while `DB_PASSWORD` is `CHANGE_ME`, independent of `DEBUG` | Run `docker/build.sh` or set the value yourself; the message names only the variable, never a value |
| `ValueError: SECRET_KEY is missing or too short` | Placeholder/absent `SECRET_KEY` with `DEBUG=false` | Generate a 32+ char key (`python -c "import secrets; print(secrets.token_hex(32))"`) or set `DEBUG=true` |
| `ModuleNotFoundError: gi` / `Gtk` import failures | venv created without system site packages | Recreate with `python3 -m venv --system-site-packages .venv` and (re)install `python3-gi python3-gi-cairo` |
| `_pysw.so` build failure | Missing `gcc`/`swig`/`pkg-config`/Python headers | Install `build-essential swig pkg-config python3-dev`, then rebuild with `make` in `ext/ext64` |
| API cannot reach the database | Postgres container not running, or wrong host/port | `cd docker && docker compose --env-file ../.env up -d db`; the host port is **5433** — for local runs set `DATABASE_URL=postgresql+psycopg2://postgres:postgres@localhost:5433/astronex` |
| `/health` reports `degraded` with warning `Astro-Nex.ttf font not accessible — glyph PNGs will not render` | `Astro-Nex.ttf` is missing or unreadable at **both** lookup paths — `/usr/local/share/fonts/astronex/Astro-Nex.ttf` and `<repo>/astronex/resources/Astro-Nex.ttf` | Make sure `astronex/resources/Astro-Nex.ttf` exists and is readable (it ships with the repo), or copy it to `/usr/local/share/fonts/astronex/` in the container; `get_font_path()` only checks these two file paths, so `~/.fonts` and `fc-cache -f -v` will **not** clear the warning |
| Port already in use (8000 / 5173 / 5433) | Another process on the same port | Stop the conflicting process or change the port (API: `--port`, Vite: `server.port` in `vite.config.js`) |

## Next steps

- [README.md](../README.md) — project overview, API reference, Docker and deployment
- [ARCHITECTURE.md](ARCHITECTURE.md) — system overview, components and data flow
- [CONFIGURATION.md](CONFIGURATION.md) — environment variables, Docker and Nginx settings
