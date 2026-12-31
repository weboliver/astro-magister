<!-- generated-by: gsd-doc-writer -->
# Deployment

This document describes how the Astronex web stack (API, frontend, wiki, nginx) is deployed. The deployment is a Docker Compose stack orchestrated through helper scripts in [`docker/`](../docker/), optionally managed as a systemd service on the host. Advanced topics (non-root hardening, second stack, dependency locks) are covered in [`docker/README.md`](../docker/README.md).

## Deployment Targets

### Docker Compose stack (primary)

The whole stack runs from [`docker/docker-compose.yml`](../docker/docker-compose.yml) with the compose project name `astronex` (default; `ASTRONEX_PROJECT_NAME` in the process environment — not in `.env` — selects a second, fully separate stack with its own containers, network and volumes, see [`docker/compose-project.sh`](../docker/compose-project.sh)). All services join the internal bridge network (default name `astronex_internal`, default subnet `172.28.0.0/16`) with fixed IP addresses. Name, subnet and IP block are configurable in the `.env`:

| Variable | Default | Meaning |
|----------|---------|---------|
| `NETWORK_NAME` | `astronex_internal` | Docker network name |
| `NETWORK_SUBNET` | `172.28.0.0/16` | Subnet — change it when the range is already used on the host (`docker network ls`, `ip -4 addr show`) |
| `NETWORK_IP_PREFIX` | first three octets of `NETWORK_SUBNET` | Block for the static container IPs `.10`–`.15`; may be left empty, `docker/build.sh` / `start.sh` / `update.sh` derive and validate it ([`docker/compose-network-env.sh`](../docker/compose-network-env.sh)) |

`TRUSTED_PROXIES` for the API follows `NETWORK_IP_PREFIX` automatically (`<NETWORK_IP_PREFIX>.15`), so client-IP rate limiting keeps working after a subnet change.

| Service | Image / Build | Container name | Fixed IP | Exposed ports |
|---------|---------------|----------------|----------|---------------|
| `db` | `postgres:18.7-alpine` | `astronex-db` | `<NETWORK_IP_PREFIX>.10` | `5433:5432` (host:container) |
| `valkey` | `valkey/valkey:9.2.1-alpine` (AOF enabled) | `astronex-valkey` | `….11` | — |
| `api` | built from `docker/api.Dockerfile` → `astronex-api:dev` | `astronex-api` | `….12` | — |
| `frontend` | `node:24-alpine` (Vite) | `astronex-frontend` | `….13` | — |
| `wiki-builder` | `node:24-alpine` | `astronex-wiki-builder` | `….14` | — |
| `nginx` | built from `docker/nginx.Dockerfile` → `astronex-nginx:letsencrypt` | `astronex-nginx` | `….15` | `80:80`, `443:443` |

Container names are `<project>-<service>`; the table shows the default project `astronex`. The ports `5433`, `80` and `443` are fixed, so two stacks cannot run side by side on the same host without editing the compose file.

Persistent data lives in named volumes: `docker_postgres_data` (mounted at `/var/lib/postgresql`), `docker_valkey_data` (mounted at `/data`), `docker_letsencrypt_data`, `docker_certbot_webroot`, `docker_nginx_logs` (mounted at `/var/log/nginx`; excluded from long-term backups). The `docker_` prefix is the historical default (`ASTRONEX_VOLUME_PREFIX`); a stack with a different project name uses `<project>_` instead. The pre-Valkey volume docker_redis_data must not be re-attached: its files carry `REDIS0012`, which Valkey 9.2.1 rejects under the default `rdb-version-check strict`, so the container would never become healthy; the store starts empty instead (measured 2026-12-01: 0 keys), and tokens revoked before the switch stay valid until they expire.

Key wiring between services:

- The **api** container mounts the repository root at `/workspace`, waits for `db` and `valkey` healthchecks, then runs `scripts/docker_init_postgres.sh` (schema creation, Alembic migrations, optional seeding) before starting uvicorn (`app.main:app` on port 8000; `--reload` when `DEBUG` is truthy, otherwise 4 workers).
- The **frontend** container runs `npm ci`, which installs strictly from the versioned `app/frontend/package-lock.json`, then either the Vite dev server or `npm run build && npm run preview` (port 5173) depending on `DEBUG`.
- The **wiki-builder** container runs [`docker/wiki-build-server.js`](../docker/wiki-build-server.js), a small HTTP server on port 9000 that rebuilds the Astro wiki (`app/wiki`) when it receives `POST /build`. The API triggers it from `app/routers/wiki.py`.
- **nginx** terminates HTTP/HTTPS, serves the wiki static build from `/workspace/app/wiki/dist`, and reverse-proxies `/api/` and `/sitemap.xml` while forwarding everything else to the frontend container.

### Upgrading an existing installation to the Valkey store

The service name changed, the **static IP did not**: the store keeps `.11`. The compose project name is unchanged, so the retired store container of the pre-Valkey stack is an orphan of the *same* project — and `docker/build.sh` and `docker/update.sh` run `compose up -d` without `--remove-orphans`, which leaves orphans running. While that container holds `.11`, creating the new one fails in the Docker IPAM (`Address already in use`) and the API never starts. The measured order (2026-12-02) is:

```bash
# 1. the retired store container is the one whose name ends in "-redis"; stopping it frees .11
retired="$(docker ps -a --format '{{.Names}}' | grep -- '-redis$')"
docker stop "$retired"

# 2. build and start the new service set; the api is re-created because VALKEY_URL changed
docker/build.sh valkey
docker/build.sh api

# 3. remove the old container for good — its data volume is not touched
docker rm "$retired"
```

The retired store-URL variable of the pre-Valkey stack may still be present in the operator `.env`.
Compose passes that file into the `api` container (`env_file: ../.env`), but no code path reads the old
name any more and nothing rewrites `.env` for you — the line can be deleted at any time.

### Upgrading 1.2 → 1.3

Release 1.3 changes both data services in one step: the database moves to `postgres:18.7-alpine` with
the new `/var/lib/postgresql` mount, and the pre-Valkey store is replaced by
`valkey/valkey:9.2.1-alpine` on a fresh, empty volume. That is a maintenance window, not a restart of
the running stack — a plain image swap would initialise an empty PostgreSQL cluster next to the old
tree instead of reading it. The order below is binding; steps 4 to 6 are the reason `db` keeps running
while its replacement is prepared:

```bash
# 1. an extra backup of your own on top of the automated rotation (docker/backup/RESTORE.md)
./docker/backup/backup.sh

# 2. fetch the 1.3 code and start nothing yet — no build.sh/start.sh/update.sh,
#    the 1.2 containers keep running
git checkout <1.3-tag-or-commit>

# 3. check .env: rename the retired store-URL variable to VALKEY_URL — 1.3 reads only the new name
grep -n 'VALKEY_URL' .env

# 4. stop the writes, not the stack: only api and nginx go down; db (PostgreSQL 16) keeps
#    running, otherwise there is nothing to dump
docker/stop.sh api nginx

# 5. dump from the running PostgreSQL 16 — the dry run checks the preconditions and changes nothing
docker/pg-upgrade.sh dump --dry-run
docker/pg-upgrade.sh dump

# 6. swap the volume (copy plus copy-check first), then apply it live and replay the dump
docker/pg-upgrade.sh apply
docker/pg-upgrade.sh apply --apply

# 7. free the store's static IP FIRST: the retired store container is an orphan of the same
#    compose project, and `compose up -d` (inside build.sh) runs without --remove-orphans —
#    while the orphan holds .11 the new valkey container fails with `Address already in use`.
#    Then bring up the rest: Valkey starts on an empty volume, the API runs alembic upgrade head.
#    The PG_VERSION guard in build.sh/start.sh/update.sh aborts with exit 2 if steps 4-6 were skipped
retired="$(docker ps -a --format '{{.Names}}' | grep -- '-redis$')"
[ -n "$retired" ] && docker stop "$retired"
docker/build.sh

# 8. clean up: remove the now stopped orphan of the pre-Valkey store with `docker rm "$retired"`
#    and never re-attach its data volume; keep docker_postgres_data_pg16_backup until 1.3 has
#    run stable for a while (docker ps -a shows what is left)
docker ps -a

# 9. verify: /health answers with the running release version, login works, persons and interpretations are present
curl -fsS https://<your-host>/api/health | grep -E '"version":\s*"1\.3"'
```

The way back is the PostgreSQL 16 rollback section below: revert the Compose file to the 1.2 image
**and** mount, then run `docker/pg-upgrade.sh rollback --apply`; every write that reached the
database after the live restore is lost, and the PostgreSQL 18 state itself is discarded. Two
deliberate one-time losses come with the move: the JWT blacklist of the pre-Valkey store — tokens
revoked before the switch stay valid until they expire, while refresh-token revocation lives in the
`refresh_tokens` table in PostgreSQL and is not affected — and the store's data volume, which is not
reused; the new store starts empty (measured 2026-12-01: 0 keys), exactly as the one-time-loss note in
[CONFIGURATION.md](CONFIGURATION.md#one-time-loss-when-moving-from-redis-to-valkey) records.

### Upgrading 1.3 → 1.4

Release 1.4 is a regular update of the same stack — no data-service swap like 1.2 → 1.3 — and
this runbook applies from 1.3 as well as from 1.3.1. The API still runs its migrations at
start-up, and the nginx log rotation only takes effect once the stack is recreated:

```bash
# 1. an extra backup of your own on top of the automated rotation (docker/backup/RESTORE.md)
./docker/backup/backup.sh

# 2. fetch the 1.4 code, then recreate the stack — only this activates the log rotation
#    (full client IP in the nginx access/error logs, deletion after at most 90 days)
git checkout <1.4-tag-or-commit>
docker/build.sh

# 3. the two thinking-block migrations (20261228_thinking_blocks and
#    20261228_thinking_blocks_unique) run automatically at API start — also on an
#    existing database; nothing to run by hand
docker ps --filter name=astronex-

# 4. rebuild the wiki: the cover URLs changed (COVER_RENDER_VERSION 4). There is no shell
#    command for this: sign in as admin and use "Build starten" in the CMS (Wiki Build).

# 5. take both privacy texts into the CMS: the log text (full IP, deletion after at most
#    90 days) and the thinking-block addendum — operator steps in the CMS, see CHANGELOG.md
#    ("Beim Upgrade beachten")

# 6. Argon2id note: passwords converted at their next successful login cannot be read by
#    an older release — after a downgrade those accounts need a password reset

# 7. verify: /health answers with the running release version, login works
curl -fsS https://<your-host>/api/health | grep -E '"version":\s*"1\.4"'
```

### Container identity and host prerequisites

- `api` and `nginx` run as **UID 1000** (`USER 1000:1000` in their Dockerfiles), with `cap_drop: [ALL]` and `no-new-privileges`; the `api` root filesystem is read-only with explicit tmpfs mounts for the paths it writes. PID 1 of the `valkey` container is `tini` running as root, `valkey-server` runs as uid 999, `db` runs as uid 70, and `frontend` and `wiki-builder` are the only services whose main processes run as root, all under `no-new-privileges`.
- The owner of the repository on the host must be **UID 1000** (`id -u`), otherwise the API cannot write into the `/workspace` bind mount or read the mode-`600` `.env`.
- nginx binds ports 80/443 as a non-root user via the sysctl `net.ipv4.ip_unprivileged_port_start=0` set in the compose file.
- The compiled Swiss Ephemeris extension `_pysw.so` is gitignored. `build.sh`, `start.sh` and `update.sh` copy it from `_pysw_ubuntu.so` (x86-64) or `_pysw_arm.so` (aarch64) into the repository root if it is missing; an existing `_pysw.so` is never overwritten. Without it the API fails at import.

### systemd unit (host service)

[`docker/astronex.service`](../docker/astronex.service) wraps the compose stack as a `Type=oneshot` systemd service (`RemainAfterExit=yes`, `Requires=docker.service`):

- `ExecStart` → `docker/start.sh`
- `ExecStop` → `docker/stop.sh`
- `ExecReload` → `docker/start.sh`

The unit file pins `User=oliver`, `Group=docker`, and `WorkingDirectory=~/Projects/Python/astronex/docker`. Install it with:

```bash
sudo cp docker/astronex.service /etc/systemd/system/astronex.service
sudo systemctl daemon-reload
sudo systemctl enable astronex.service
sudo systemctl start astronex.service
```

Run `docker/build.sh` once before enabling the unit: `start.sh` neither builds images nor repairs the certificate-volume ownership, and without an existing `.env` it would generate one non-interactively with the default `DEBUG=true`.

<!-- VERIFY: The systemd unit hardcodes user `oliver` and path `~/Projects/Python/astronex` — adjust both if deploying under a different user or directory. -->

## Build Pipeline

There is no external CI/CD deployment pipeline in the repository. Image builds and container updates are done locally on the host with the helper scripts in `docker/`.

### Base images

- **api** ([`docker/api.Dockerfile`](../docker/api.Dockerfile)): `ubuntu:24.04` with Python 3, a virtualenv at `/opt/venv` (`--system-site-packages` for the apt-provided GTK/GI/Cairo bindings), `requirements.lock.txt` installed via pip, the Astro-Nex font registered via `fc-cache`, and a non-root user `app` (UID/GID 1000).
- **nginx** ([`docker/nginx.Dockerfile`](../docker/nginx.Dockerfile)): `alpine:3.24` with `nginx`, `certbot`, `curl` and `logrotate`, running as UID 1000.
- **db / valkey / frontend / wiki-builder**: stock upstream images (`postgres:18.7-alpine`, `valkey/valkey:9.2.1-alpine`, `node:24-alpine`).

### Scripts

| Script | What it does |
|--------|--------------|
| [`build.sh`](../docker/build.sh) | First-start setup → `compose build` (service names only) → repair certificate-volume ownership (all services or when `nginx` is named) → `compose up -d` with all remaining arguments |
| [`start.sh`](../docker/start.sh) | First-start setup → `compose up -d` — starts containers, no build, no ownership repair |
| [`stop.sh`](../docker/stop.sh) | `compose stop` — stops containers (data volumes persist); aborts with exit 1 if `.env` is missing |
| [`restart.sh`](../docker/restart.sh) | `stop.sh` + `start.sh`, optionally restricted to specific service names |
| [`update.sh`](../docker/update.sh) | First-start setup → pull (excluding `api`/`nginx`) → rebuild with `--no-cache --pull` → `up -d --force-recreate`; pull/build errors are ignored, only `up` fails the run |
| [`pg-upgrade.sh`](../docker/pg-upgrade.sh) | Dump/volume-copy/restore tooling for the PostgreSQL major upgrade and its rollback (see [Rollback Procedure](#rollback-procedure)) |

All compose calls use the canonical long form `docker compose --project-name <project> --env-file <repo>/.env -f <repo>/docker/docker-compose.yml`, with paths resolved from the script location — so the scripts can be called from any directory. Calling `docker compose` directly without these parameters creates a second, parallel container set.

"First-start setup" means: provide `_pysw.so` (see above), and if `.env` is missing, create it from `.env.example` ([`docker/env-setup.sh`](../docker/env-setup.sh)):

- written atomically with mode `600`, with freshly generated `SECRET_KEY`, `DB_PASSWORD` and `ADMIN_PASSWORD` (every other value that is exactly `CHANGE_ME` gets a random value too);
- `DEBUG` comes from `--production` / `--debug=false` / `--debug=true` (these flags are stripped before compose sees them), otherwise from a one-time terminal question, otherwise `true`; `BYPASS_CAPTCHA` follows `DEBUG`;
- the initial admin password is printed **once** at the end of the run, together with a checklist of external values still to fill in (Turnstile keys, Let's Encrypt settings, AI API keys);
- it refuses (exit 1, nothing written) when the `docker_postgres_data` volume already exists — a new `DB_PASSWORD` would lock the API out of the existing database — or when the Docker daemon is unreachable.

An existing `.env` is never read or modified by this step.

### First start / build

```bash
docker/build.sh --production   # production: generates .env with DEBUG=false if it is missing
docker/build.sh                # development (asks for DEBUG on a terminal if .env is missing)
```

After the first build, `docker/start.sh` is enough to start existing containers. For fine-grained control, pass service names and `up` flags as arguments, e.g. `docker/build.sh --no-deps nginx` or `docker/build.sh nginx --force-recreate`.

## Environment Setup

The stack reads configuration from the `.env` file in the project root: compose interpolation receives it via `--env-file`, the `api` service loads it with `env_file: ../.env`, and `db`, `frontend` and `nginx` get explicit `environment` allowlists instead of the full secret set. `build.sh`, `start.sh` and `update.sh` generate a missing `.env` as described above; `stop.sh` and the backup scripts expect it to exist.

For production, at minimum set:

| Variable | Purpose |
|----------|---------|
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | PostgreSQL database name/credentials (used by `db` and injected into `DATABASE_URL`) |
| `SECRET_KEY` | JWT signing secret — must be a long random value |
| `ADMIN_PASSWORD` | Initial password of the `admin` account |
| `DEBUG` | `false` for production (uvicorn workers + built frontend, canonical redirect active) |
| `BYPASS_CAPTCHA` | `false` for production (a generated `.env` with `DEBUG=true` sets it to `true`) |
| `LETSENCRYPT_DOMAINS` | Comma-separated public domains (e.g. `example.com,www.example.com`) |
| `LETSENCRYPT_EMAIL` | Email address for Let's Encrypt certificate issuance/renewal |
| `LETSENCRYPT_STAGING` | `0` for production, `1` to use the Let's Encrypt staging environment (`.env.example` ships `1`) |
| `NGINX_SERVER_NAME` | `server_name` for the nginx virtual host (falls back to `LETSENCRYPT_DOMAINS`) |
| `NGINX_CANONICAL_SOURCES`, `NGINX_CANONICAL_HOST` | Hosts redirected to the canonical host and the canonical host itself (see [HTTPS](#https)) |
| `VITE_TURNSTILE_SITE_KEY` | Cloudflare Turnstile site key for the frontend |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile secret key for the API |

Before deploying, run `bash scripts/check-env-defaults.sh` from the repository root. It compares `.env` against `.env.example` and exits `1` as long as a value is still the shipped example; it prints **only variable names** — never a value — and it does **not** check for missing variables. It is not wired into the build scripts or the systemd unit. Rotation steps for every secret are in [SECRETS.md](SECRETS.md).

Migrations run on the api container's startup and are controlled by `MIGRATE_IF_EMPTY_ONLY` (default `1`) and `FORCE_MIGRATIONS` (default `0`); seeding is controlled by `SEED_E2E_USER` (interpolated from `.env`, default `0`), while `SEED_USERS` (`0`) and `SEED_LOCATIONS` (`1`) are pinned in the compose file and override any value in `.env`. `MIGRATE_IF_EMPTY_ONLY` and `FORCE_MIGRATIONS` are pinned in the compose file as well; to force a migration, change the value in the `environment:` block, run `docker/build.sh api`, then revert it.

See [CONFIGURATION.md](CONFIGURATION.md) for the full environment variable reference, including rate-limit tuning and AI-provider settings.

## HTTPS

**HTTPS is not optional for logins.** `AUTH_COOKIE_SECURE` defaults to `1` (`app/routers/auth.py:50`), so the auth cookies are `Secure` and the browser only sends them back over TLS. Over plain HTTP the session cookie is lost directly after the login and the user lands logged out. Chromium tolerates `Secure` cookies on `http://localhost` because it treats `localhost` as a trustworthy origin; real hosts and Safari do not. Use the HTTPS configuration below for anything users actually log in to.

**Visible CAPTCHA fallback:** for the fallback area in the login/register forms to show a real challenge, the widget mode of the Turnstile site key must be `Managed` or `Non-Interactive` (Cloudflare → Turnstile → Widget → Settings). With the mode `Invisible` the frontend still opens the fallback, but Cloudflare renders no interactive widget and the instruction sits above an empty area. This is a dashboard setting only — no redeploy required.

### Let's Encrypt (production)

The nginx container's entrypoint ([`docker/nginx-entrypoint.sh`](../docker/nginx-entrypoint.sh)) orchestrates certificate handling:

1. It checks that `/etc/letsencrypt` and `/var/www/certbot` are writable for UID 1000 when `LETSENCRYPT_DOMAINS` is set. If not, it aborts with `[nginx] FEHLER: … ist nicht schreibbar (Volume-Ownership nicht 1000:1000)` instead of silently serving HTTP only — the remedy is `docker/build.sh`, the only script that repairs the volume ownership.
2. If certificates for the first domain already exist, it renders the HTTPS config directly.
3. Otherwise it starts nginx with the HTTP-only config so the ACME webroot (`/var/www/certbot`, volume `docker_certbot_webroot`) is reachable, and runs `certbot certonly --webroot` for all domains in `LETSENCRYPT_DOMAINS` (using `LETSENCRYPT_EMAIL`; `LETSENCRYPT_STAGING=1` adds `--staging`).
4. On success it renders the HTTPS config from [`docker/nginx.https.conf.template`](../docker/nginx.https.conf.template) (TLS 1.2/1.3, HTTP/2, HSTS); on failure it stays on HTTP and logs `Starte ohne HTTPS-Zertifikat; HTTP bleibt aktiv.`
5. Certificates persist in the `docker_letsencrypt_data` volume and are reused on subsequent starts.

Renewal is automatic: the nginx entrypoint starts a background loop that runs [`docker/certbot-renew.sh`](../docker/certbot-renew.sh) after about a minute and then every 12 hours; the script renews via webroot and reloads nginx via a deploy hook. A `crond` job is not used — busybox `crond` cannot run jobs as a non-root user. The renew log is written to `/var/log/certbot-renew.log` inside the container. After the first deployment on a host, `docker exec -it astronex-nginx certbot renew --dry-run` checks renewal against the real certificate inventory.

Requirements for Let's Encrypt: public domain(s) resolving to the host, ports 80 and 443 reachable from the internet, and `LETSENCRYPT_DOMAINS` + `LETSENCRYPT_EMAIL` set. It does not work for `localhost` or `.local` domains.

> Note: both nginx templates contain a canonical redirect block (apex → www) built from the placeholders `__CANONICAL_SOURCES__` and `__CANONICAL_HOST__`; the templates themselves hold no domain names. The defaults `astro-magister.de` → `https://www.astro-magister.de` are set in [`docker/nginx-entrypoint.sh`](../docker/nginx-entrypoint.sh) (`NGINX_CANONICAL_SOURCES` / `NGINX_CANONICAL_HOST`, lines 22-23) and injected by `render_http_conf`/`render_https_conf`, so set those environment variables in `.env` if your production domain differs — editing the templates is the wrong place. With `DEBUG=true` the entrypoint removes the redirect blocks. <!-- VERIFY: `astro-magister.de` / `www.astro-magister.de` are the live production hostnames; DNS and public IP records for this host are not in the repository. -->

### mkcert (local development HTTPS)

With `DEBUG=true`, the entrypoint uses locally generated mkcert certificates from `docker/certs/` (mounted read-only at `/etc/nginx/dev-certs`) instead of Let's Encrypt. Run from the repository root:

```bash
mkdir -p docker/certs
mkcert -key-file docker/certs/yourserver.local-key.pem \
       -cert-file docker/certs/yourserver.local.pem \
       yourserver.local localhost 127.0.0.1 ::1
docker/build.sh nginx --force-recreate
```

`--force-recreate` is required: the rebuild produces the same image hash, so without it the container whose config was rendered from the old certificates keeps running.

Required `.env` values for dev HTTPS:

```bash
DEBUG=true
DEV_HTTPS_HOSTS=yourserver.local localhost
DEV_SSL_CERT_PATH=/etc/nginx/dev-certs/yourserver.local.pem
DEV_SSL_KEY_PATH=/etc/nginx/dev-certs/yourserver.local-key.pem
# Vite must accept the host as well, otherwise the dev server answers with 403:
VITE_ALLOWED_HOSTS=localhost,127.0.0.1,yourserver.local
```

Without `DEV_SSL_CERT_PATH`/`DEV_SSL_KEY_PATH` the entrypoint looks for `/etc/nginx/dev-certs/localhost.local.pem` and `localhost.local-key.pem`; `.env.example` points to `astro-magister.local.pem`. The certificate files are local, untracked files — `docker/certs/` content is not in the repository. The mkcert CA must be trusted in the browser (run on the host, not inside the container). If the certificate files are missing, nginx falls back to plain HTTP even in dev mode.

Nginx also trusts Cloudflare's published IP ranges as the source for the real client IP (`set_real_ip_from` in [`docker/nginx.conf`](../docker/nginx.conf)) and applies rate limits: 10 r/s per client IP on the `api` zone (`burst=50 nodelay`, used by `/api/` and the cover fallback); only the cover previews (`/api/wiki/cover-preview`) use their own `coverpreview` zone (`10r/s`, `burst=100 nodelay`, Phase 71 D-10) so that opening the cover picker does not hit the `api` burst. Excess requests receive a JSON `429` response with `Retry-After: 60`. The request body limit is `client_max_body_size 20m`.

## Nginx Routing

Both server templates ([`docker/nginx.https.conf.template`](../docker/nginx.https.conf.template) for TLS, [`docker/nginx.http.conf.template`](../docker/nginx.http.conf.template) for the HTTP-only start) declare the same locations; the shared directives (`limit_req_zone`, the `$robots_tag` map, the SPA cache maps, `set_real_ip_from`, `server_tokens off`) live in [`docker/nginx.conf`](../docker/nginx.conf).

### One API entrance: `location ^~ /api/`

```nginx
location ^~ /api/ {
    limit_req zone=api burst=50 nodelay;
    rewrite ^/api/(.*)$ /$1 break;
    proxy_pass http://api:8000;
    …
}
```

The `^~` modifier locks the namespace against future regex locations; it is functionally inert today, because the only regex locations match `/astro-wiki/`. The `rewrite` strips the `/api` prefix, so `POST /api/horoscope` reaches the API as `POST /horoscope` — the backend stays prefix-free and the Vite dev proxy (`^/api/` with the same strip, `app/frontend/vite.config.js`) is byte-identical to the edge. The one second API location is `location ^~ /api/wiki/cover-preview` (Phase 71, D-10): as the longest `^~` prefix it wins over `/api/`, repeats the same proxy block, but limits via the `coverpreview` zone (`burst=100`); it carries no own header directive and inherits the server-level header set like `/api/`. There is no separate `/theme/` location: theme requests are `/api/theme/...` like every other API path.

`/sitemap.xml` is the one exception: `location = /sitemap.xml` proxies explicitly to `http://api:8000/sitemap.xml`, because the sitemap is generated by the API but has to live at the root for crawlers.

### Security headers

The main server block sets `Content-Security-Policy` (enforced, with a per-request nonce `$request_id` that `sub_filter` injects into every `<script` tag of HTML responses), `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `X-Frame-Options: DENY` and `X-Robots-Tag`; the HTTPS template adds `Strict-Transport-Security`. HTML documents of the SPA get `Cache-Control: private, no-cache`. `scripts/check-security-headers.sh` checks these headers against the running stack.

### `robots.txt` and `X-Robots-Tag`

`robots.txt` has no location of its own — it is served by the SPA fallback `location /` from the frontend container, i.e. from `app/frontend/public/robots.txt`. Its content allows everything and only disallows `/api/` (there is no crawlable content there; blocking a page would cancel its `noindex`), and points to the absolute `Sitemap:` URL.

The `X-Robots-Tag` header comes from exactly one map in `docker/nginx.conf` (`map $uri $robots_tag`): default `noindex, nofollow`, with `index, follow` for `/`, for `^/astro-wiki(/|$)` and for `/sitemap.xml`. The server block freezes the value with `set $robots_header $robots_tag` before `add_header` reads it, because `add_header` is evaluated in the header filter — after `try_files` has rewritten `$uri` to a file path (`/astro-wiki/` → `/index.html`), which would otherwise mark the whole wiki `noindex`. Every location that declares its own `add_header` (the wiki HTML locations, `/_astro`, `/astro-wiki/_astro`, `/static/wiki-covers/`, `@cover_miss`, `location /`, `@ratelimited`) repeats the complete server-level set — the security headers, `X-Robots-Tag` and, in the HTTPS template, `Strict-Transport-Security` — because nginx replaces the inherited set completely in that case.

### Redirects and static paths

| Rule | Target | Purpose |
|---|---|---|
| apex → canonical host (301) | `https://<NGINX_CANONICAL_HOST>$request_uri` | `canonical-redirect` block, rendered from `NGINX_CANONICAL_SOURCES`/`NGINX_CANONICAL_HOST`; the entrypoint removes the block when `DEBUG=true` |
| `http://` → `https://` (301) | `https://$host$request_uri` | the port-80 server block of the HTTPS template (ACME challenges under `/.well-known/acme-challenge/` are served before the redirect) |
| `= /astro-wiki` (301) | `https://$host/astro-wiki/` | missing trailing slash on the wiki index |
| `~ ^/astro-wiki/([^/]+)$` (301) | `https://$host/astro-wiki/$1/$is_args$args` | slug without trailing slash. The target is a fixed path — `$host` appears only as the host part and `$request_uri` never as the target, so it is not an open redirect; the query survives. The regex does not match `_astro/...` (further slashes) and loses against the exact `=` locations |
| `= /houses` (301) | `https://$host/` | the removed house chart page. The client-side `<Navigate replace>` in `app/frontend/src/routes.jsx` stays as the second line of defence |

Static delivery: `= /astro-wiki/` serves `dist/index.html`, the exact locations `= /astro-wiki/impressum/`, `…/datenschutz/`, `…/kontakt/` serve their `index.html`, and `~ ^/astro-wiki/([^/]+)/$` maps an entry to `dist/wiki/<slug>/index.html`. `/_astro` and `/astro-wiki/_astro` are cached for a year as `immutable`; `/static/wiki-covers/` serves the article covers and falls back to the named `@cover_miss` location, which lets the API render a missing (but whitelisted) cover. Everything else falls through to `location /` → `http://frontend:5173`, and `error_page 429` answers with the JSON `@ratelimited` handler.

<!-- VERIFY: which of these locations is live depends on the deployment mode — DEBUG=true renders the HTTP template with mkcert certificates, production renders the HTTPS template via certbot. The statements above are read from the two templates in the repository. -->

## Update Process

[`docker/update.sh`](../docker/update.sh) performs a full stack update:

1. Pulls new images for all services **except** `api` and `nginx` (those are always rebuilt from source).
2. Rebuilds all buildable services with `--no-cache --pull`.
3. Recreates containers with `docker compose up -d --force-recreate`.

```bash
docker/update.sh
```

To update a single service, pass its name: `docker/update.sh frontend`. `update.sh` does **not** repair the certificate-volume ownership — after the switch to non-root containers the first run on a host must go through `docker/build.sh`. For everyday changes (Dockerfile or dependencies changed) use `docker/build.sh`; reserve `update.sh` for refreshing base/external images or a suspect build cache. After updating the API, the container's startup migration logic decides whether Alembic migrations are applied (`MIGRATE_IF_EMPTY_ONLY`/`FORCE_MIGRATIONS`).

## Backups

Backup tooling lives in [`docker/backup/`](../docker/backup/) and backs up the PostgreSQL database using `docker exec astronex-db pg_dump` (custom format, gzip-compressed), so no host-side PostgreSQL client or network credentials are needed. The container name `astronex-db` is fixed in `backup.sh`, so it targets the default stack only.

| Script | Purpose |
|--------|---------|
| [`backup.sh`](../docker/backup/backup.sh) | Creates a timestamped `astronex-YYYYMMDD-HHMMSS.sql.gz` backup in `backups/{daily,weekly,monthly}/` and prunes old files. Tier selection: 1st of month → monthly, Sunday → weekly, otherwise daily. Retention is age-based per tier: 7 days (daily), 4 weeks (weekly), 12 × 30 days (monthly). Sources `DB_*` variables from `.env` only. |
| [`verify-backup.sh`](../docker/backup/verify-backup.sh) | Validates a backup (or the latest of a tier) via file-size check, gzip validity, and a `pg_restore --list` dry run. |
| [`restore.sh`](../docker/backup/restore.sh) | Restores a backup to `astronex_test` (default, `--target=test`) or to `DB_NAME` from `.env` (`--target=production`, fallback `astronex`). Detects custom-format dumps and plain SQL, gzipped or not (`--format=auto`). Terminates connections, drops/recreates the target database, restores, and reports the table count. The container defaults to `astronex-db` (`DB_CONTAINER` overrides it). |

Manual backup (from the project root):

```bash
./docker/backup/backup.sh
```

Automated daily backup (recommended cron entry):

```bash
0 2 * * * cd /path/to/astronex && ./docker/backup/backup.sh >> /var/log/backup.log 2>&1
```

<!-- VERIFY: /path/to/astronex is the checkout location on the production host; it is not recorded in the repository (the systemd unit uses ~/Projects/Python/astronex). -->

Backup directories are created relative to the project root (`backups/daily`, `backups/weekly`, `backups/monthly`) and are not Docker volumes — copy them off the host for off-site storage. Detailed restore steps and troubleshooting are in [`docker/backup/RESTORE.md`](../docker/backup/RESTORE.md).

`docker_nginx_logs` / `<project>_nginx_logs` must not be included in long-term backups, because that would extend the 90-day retention.

## Rollback Procedure

There is no automated deployment and no automated rollback; the local check run checks the stack, it does not deploy or revert it. To revert a bad deployment:

1. **Stop the application** — `docker/stop.sh` (do not run `docker compose down` on a failed DB restore; that would remove the container, and data volumes persist only if untouched).
2. **Revert the code** — checkout the previous release on the host (e.g., `git checkout <previous-tag-or-commit>`), then rebuild and restart:
   ```bash
   docker/build.sh
   ```
   `build.sh` rebuilds the images and starts the stack (`up -d`). The api/nginx images are always tagged `astronex-api:dev` / `astronex-nginx:letsencrypt`, so a rebuild from the reverted sources reproduces the previous stack.
3. **Restore the database if data was affected** — verify a known-good backup first, then restore:
   ```bash
   ./docker/backup/verify-backup.sh backups/weekly/astronex-<timestamp>.sql.gz
   ./docker/backup/restore.sh --filename=backups/weekly/astronex-<timestamp>.sql.gz --target=production
   ```
4. **Restart and sanity-check** — `docker/start.sh`, then check `docker ps --filter name=astronex-` and the API health endpoint (`/api/health`).

**Password hashes after a downgrade.** Since release 1.4, new and converted password hashes are stored as Argon2id (`$argon2id$`). Older releases cannot verify them. After a rollback, accounts whose password was set since then or was converted by a successful login need a password reset; there is no way back for these hashes.

### PostgreSQL 16 → 18.7 rollback

The move to `postgres:18.7-alpine` used copy-and-swap, so the pre-upgrade cluster is no longer "one hunk away": the canonical `docker_postgres_data` volume was recreated empty under its unchanged name and the dump was restored into it. The previous cluster survives as the separate, label-free volume `docker_postgres_data_pg16_backup`. Both ways back were measured on 2026-11-30 — command lines, row counts and exit codes are in the evidence log that `docker/pg-upgrade.sh` writes (file `pg-upgrade.txt` in the evidence directory configured at the top of the script via `PG_UPGRADE_EVIDENCE_DIR`; section `--- rollback-proof ---`). Nothing below is automated end to end; a rollback is a deliberate manual decision.

**Path (a) — replay the dump into a server of the previous major version.** The dump `backups/pre-pg18-<UTC>.dump` is a complete custom-format dump, so it loads into the previous major version as well: `pg_restore --no-owner --no-privileges --exit-on-error --single-transaction` into a throwaway PostgreSQL 16 container exited 0, and the measured result was row counts identical to the pre-swap image (22 tables), sequence states identical (17 sequences) and `alembic_version` identical (`20261126_must_change_password`). This is the path to use when the live volume itself is gone or suspect.

**Path (b) — start the previous cluster from the backup volume.** A copy of `docker_postgres_data_pg16_backup` placed in a throwaway volume and started by a container of the previous major version from its `PG_VERSION` answered on the first `select 1` and also returned row counts identical to the pre-swap image; the signature of source and copy matched (1402 files, 147236110 bytes, 28 directories, owner `70:70`, mode `700`). This is the path to use when you want the previous cluster back as it was, without replaying a dump.

**The tool.** `docker/pg-upgrade.sh rollback` performs Path (b) mechanically and presupposes the Compose revert instead of writing it: it refuses with exit 2 unless the compose configuration names the image of the major version found in the backup volume **and** mounts the volume on that major version's data directory (`/var/lib/postgresql/data` for 16, where the PostgreSQL 18 configuration mounts `/var/lib/postgresql`) — with the PostgreSQL 18 mount the entrypoint would initialise an empty cluster next to the restored tree and every readiness check would be green (checked via `docker compose … config`, never patched; a revert that only flips the image line is refused). With the revert in place it derives that image from `PG_VERSION` of the backup volume, measures the backup volume with an image that is already present (a plain `rollback` therefore never pulls), inspects the derived image locally and pulls it only in a real `--apply` run, stops `api` and `db`, removes the `db` container, discards the live `docker_postgres_data` volume and recreates it empty under the same name — so the PostgreSQL 18 tree cannot survive next to the restored PostgreSQL 16 tree and the first-start volume guard keeps working — copies the backup volume back, re-runs the same five source/copy equalities, starts `db` and proves the restored tree is the live cluster (`PGDATA` equal to the volume's mount destination, `PG_VERSION` of that directory, non-empty `public` schema and `alembic_version`) before `api` is started. Without `--apply` it prints that plan and changes nothing.

**Loss boundary.** Every write that reached the database **after** the live restore is lost when you switch back, and with `rollback --apply` the PostgreSQL 18 state itself is discarded. The swap itself is timestamped by the `swap_utc=` line at the head of `--- swap ---`, and the last live verification sits under `--- live-verify ---`; compare them before you decide. (In evidence written before that line existed, the `pre-pg18-<UTC>.dump` named in the same section is the dump time — the swap happened *after* it.) Everything up to the dump is covered by both the dump and the backup volume; writes **between the dump and the volume copy** exist only in the backup volume — the dump cannot replay them (`copy_volume` stops `api` first, which closes the write window, then measures that window against the pre-dump row counts while `db` still runs and refuses with **exit 1** on drift — `api` is already stopped at that point, so exit 2 ("nothing changed") would no longer be true; writes that happened before an already stopped database remain invisible). The loss boundary is therefore in time, not in content.

**Lifetime of the backup volume.** `docker_postgres_data_pg16_backup` stays as long as you keep it. `docker compose down -v` cannot remove it because it carries no Compose labels. Its measured size is about 140 MB (absolute numbers in `--- copy-check ---`). Deleting it is a deliberate act that removes the last PostgreSQL 16 copy on this host:

```bash
docker volume rm docker_postgres_data_pg16_backup
```

**Resuming an interrupted restore.** `pg_restore --single-transaction` either commits or leaves nothing behind, so after an aborted restore the database is simply empty — there is no half-written schema to clean up. Keep `api` stopped until the replay has succeeded: a started `api` runs `scripts/docker_init_postgres.sh`, migrates the empty database, and the replay then fails on existing objects (`--exit-on-error`). Replay the same dump:

```bash
docker cp backups/pre-pg18-<UTC>.dump astronex-db:/tmp/pre-pg18.dump
docker exec astronex-db pg_restore -U <user> -d <db> \
  --no-owner --no-privileges --exit-on-error --single-transaction /tmp/pre-pg18.dump
```

The dump in `backups/` is a one-off file that does not match the rotation pattern of `backup/backup.sh`, so it is neither rotated nor deleted; treat it like every other backup and copy it off the host for off-site storage, as the Backups section above already requires.

## Monitoring

No dedicated APM/error-tracking SDK (Sentry, Datadog, New Relic, OpenTelemetry) is configured in `requirements.txt` or the Docker images. Runtime observability relies on:

- **Docker healthchecks** — `db` (`pg_isready`), `valkey` (`valkey-cli ping`), `api` (HTTP GET `http://localhost:8000/health`), `wiki-builder` (`nc -z localhost 9000`). `nginx` waits for the api healthcheck and the frontend container before starting. Check state with `docker ps --filter name=astronex-`.
- **API health endpoint** — `GET /health` on the API (exposed via nginx at `/api/health`, GET only). It answers `{"status": "ok"}` or `"degraded"` with a `warnings` list (e.g. the Astro-Nex font is not readable, or entries from the database bootstrap report), and a `version` field with the running release version from `app/version.py`.
- **Logs** — `docker logs -f astronex-<service>` for the other services; nginx access and error logs are files under `/var/log/nginx` on the volume `docker_nginx_logs`. The access log records the full client IP, ISO time, method, path without query string, status, bytes, referer and user agent (no `X-Forwarded-For`). The error log keeps nginx's default format and can contain the full request URL including attached query parameters for error and rate-limit entries. Daily `logrotate` inside the nginx container deletes them after at most 90 days (plus a `find` fallback; rotation recreates the active log files with `create 0644 1000 1000` and retries a failed reopen before the loop reports it; if the reopen keeps failing, the loop warns and retries it hourly until it succeeds). The api's access-log format is defined in `docker/uvicorn-log-config.json`, which `docker/docker-compose.yml` passes to both Uvicorn invocations with `--log-config`. It records time, method, path without query and status, and no client address; the formatter lives in `app/access_log.py`. All six services additionally use `json-file` with `max-size: 10m`, `max-file: "5"` (size-based, no age limit). These settings become effective after `docker/build.sh --force-recreate`. Certbot logs to `/var/log/certbot-renew.log` inside the nginx container (container-local, not part of the json-file 50 MB cap and not size-rotated); certbot's own `/var/log/letsencrypt/letsencrypt.log` uses certbot's internal rotating handler; both are lost when the container is recreated.
- **Check scripts** — the hardening check (non-root, read-only rootfs, tmpfs, capabilities) and `scripts/check-security-headers.sh` (response headers, HTTPS health, 429 handling) verify a running stack; both exit `0` green, `1` on a finding, `2` when the check is not possible.
- **systemd** — `sudo journalctl -u astronex.service` and `systemctl status astronex.service` for host-level service state.

<!-- VERIFY: No external monitoring dashboards, alerting endpoints, or uptime services are referenced in the repository. -->
