<!-- Public edition of this guide for the mirror tree. The development repository keeps
     the fuller original; what differs here are only pointers to private check scripts,
     lock tooling, test documents and agent rules. Everything an operator needs —
     containers, images, volumes, ownership, certificates, ports, build/update entry
     points — carries the same facts as the original, in its own wording. -->

# Running the stack with Docker: the extended guide

The [main README](../README.md) shows the everyday Docker commands. This document goes
past that: the nginx reverse proxy, TLS certificates from Let's Encrypt, and why the
containers run without root.

## Getting a first stack running

Everything starts through `docker/build.sh` — please do not invent a first start of your
own. The script looks for `.env` and, finding none, writes one from `.env.example`.
Three properties of that file are worth knowing:

- it appears in one atomic step (write to a scratch file in the same directory, then
  rename over the target) and lands with permissions `600`;
- `SECRET_KEY`, `DB_PASSWORD` and `ADMIN_PASSWORD` inside it are newly invented on the
  spot, not copied from anywhere;
- you see the initial administrator password exactly once, on your terminal. Miss it and
  you are resetting it.

A `.env` that already exists is left exactly as it is — even a placeholder value such as
`CHANGE_ME` survives untouched. You change that file by hand, never the script for you.

Two situations make the script stop with exit 1 instead of creating anything:

1. There is no `.env`, yet the Postgres volume is already there. The message tells you
   what happened and how to get out (bring the old `.env` back, or supply the database
   password you already know). Neither a file nor a volume is touched. With a named
   second stack the same check looks at that stack's own volume,
   `<project>_postgres_data` — see [A second stack](#a-second-stack-astronex_project_name).
2. Docker itself cannot be reached. Again exit 1, again no writes: without the daemon
   the script simply does not know whether your data volume exists.

`docker/start.sh` and `docker/update.sh` reuse the same creation helper, so they follow
the same rules. `docker/stop.sh` never creates a configuration file; called without a
`.env` it exits 1.

Ownership matters here: the checkout must belong to UID 1000 (check with `id -u`). The
API process enters through the bind mount as that same UID and reads the `600` file —
any other owner would make the file unreadable to it.

## A second stack (`ASTRONEX_PROJECT_NAME`)

One host, two complete stacks — for instance a disposable environment in which you rehearse
a genuine first start. That works because almost every name in the stack is derived from
the project name. Set `ASTRONEX_PROJECT_NAME` (its default is `astronex`) and the Compose
project, the container names, the network and every volume follow:

```bash
ASTRONEX_PROJECT_NAME=uat docker/build.sh
ASTRONEX_PROJECT_NAME=uat docker/start.sh
ASTRONEX_PROJECT_NAME=uat docker/stop.sh
```

`docker/compose-project.sh` performs the derivation, literally from the value you pass:

| Object | `astronex` (default) | `uat` |
|---|---|---|
| Compose project | `astronex` | `uat` |
| Containers | `astronex-api`, `astronex-db`, … | `uat-api`, `uat-db`, … |
| Network | `astronex_internal` | `uat_internal` |
| Postgres volume | `docker_postgres_data` | `uat_postgres_data` |
| Valkey volume | `docker_valkey_data` | `uat_valkey_data` |
| Certificate volumes | `docker_letsencrypt_data`, `docker_certbot_webroot` | `uat_letsencrypt_data`, `uat_certbot_webroot` |
| Log volume | `docker_nginx_logs` | `uat_nginx_logs` |

The default keeps its historical `docker_*` volume names because they grew out of the
directory name; renaming them to `astronex_*` would orphan every existing installation
from its data. Any other name gets the prefix treatment instead — otherwise the second
stack would mount the first one's database by accident.

The two data services are pinned regardless of the project name: `db` runs
`postgres:18.7-alpine`, `valkey` runs `valkey/valkey:9.2.1-alpine` with AOF persistence
on a named volume at `/data`.

Two things the name does **not** move:

- **Ports.** Postgres listens on `5433`, nginx on `80` and `443`, always. Two stacks
  therefore cannot live side by side on one host unless you run separate Docker daemons
  (Docker-in-Docker, a second host, a VM) or change the ports in
  `docker/docker-compose.yml`. `NETWORK_SUBNET` behaves the same way: two stacks need
  two different subnets.
- **Image tags.** `astronex-api:dev` and `astronex-nginx:letsencrypt` are shared build
  output. Both stacks may use the same image; images are not runtime state.

Keep `ASTRONEX_PROJECT_NAME` in the process environment. The scripts hand it to Compose
as `--project-name` and export the derived values themselves. A line in `.env` would do
nothing for the project name and would only install a second, misleading source of truth.

## The compiled Swiss Ephemeris module (`_pysw.so`)

A fresh clone does not contain `_pysw.so` — it is gitignored — and the API dies on
import without it. `docker/build.sh` (like `start.sh` and `update.sh`) puts the module in
place from the variants shipped with the tree before anything starts: `_pysw_ubuntu.so`
on x86-64, `_pysw_arm.so` on aarch64. A module you built yourself, for example with
`make` inside `ext/ext64`, is never replaced.

## The Docker network

All services share one private bridge. Its name, its subnet and its address block are
settings in `.env`:

```bash
# Docker network name
NETWORK_NAME=astronex_internal
# Subnet — change it when the range is already taken on the host
NETWORK_SUBNET=172.28.0.0/16
# First three octets of NETWORK_SUBNET; optional (derived automatically when empty)
NETWORK_IP_PREFIX=172.28.0
```

Fixed addresses inside that block go to the services in order: `db` ends in `.10`,
`valkey` `.11`, `api` `.12`, `frontend` `.13`, `wiki-builder` `.14`, `nginx` `.15`.
From the prefix the API also derives `TRUSTED_PROXIES` (`<NETWORK_IP_PREFIX>.15`), which
is what keeps rate limiting honest when you move to another subnet.

Before you choose a range, look at what the host already uses:

```bash
docker network ls
docker network inspect <net> --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}'
ip -4 addr show          # host interfaces (LAN/VPN/Docker bridges)
```

Overlapping ranges will bite later, so pick a free one (say `10.99.0.0/24`, giving
`NETWORK_IP_PREFIX=10.99.0`) and recreate the stack:

```bash
docker/build.sh          # build.sh/start.sh/update.sh derive the IP block from the subnet
```

The scripts double-check that the whole `.10`–`.15` span sits inside `NETWORK_SUBNET`
and stop with a plain message when it does not.

---

## Running without root, and who owns what

### Which process runs as which user

Two services deliberately run as **UID 1000**, the numeric UID of this checkout's owner
on the host: `api` and `nginx`. The bind mount `../:/workspace` sits at the centre of
that decision — the API writes cover images and caches into `app/static/wiki-covers/`
through it, and UID 1000 means those files appear on the host as yours, editable without
`sudo`. Only the Dockerfiles pin this identity (`USER 1000:1000`); Compose carries no
`user:` key on purpose, so `up`, `run` and `exec` cannot end up disagreeing about the user.

Measurements on the live stack (2026-12-02) fill in the rest of the picture:
`valkey-server` itself runs as **uid 999** — its image entrypoint fixes `/data` and drops
privileges via `setpriv`, while PID 1 in that container stays `tini` under root — and
the database process runs as **uid 70**, the `postgres` user of the Alpine image. Only
`frontend` and `wiki-builder` still have a root main process, because their entrypoints
(`npm ci` into the bind mount, the Vite and wiki build steps) expect one. Even there,
`npm ci` rewrites `node_modules` inside the mount but never the lockfile. That restraint
is a conscious postponement, not a gap nobody noticed.

Every one of the six services — `api`, `nginx`, `frontend`, `db`, `valkey`,
`wiki-builder` — carries `security_opt: [no-new-privileges:true]`, so no setuid or
setcap binary can climb back to privileges it no longer has.

### Clearing out root-owned leftovers once

Older builds ran the API as root, and root-owned files may still sit inside the checkout.
Remove them in one sweep instead of `chown`-ing file by file: the wiki covers are
rendered again on demand (render-on-miss) from the database and are gitignored, so
deleting them loses nothing.

```bash
sudo rm -rf app/static/wiki-covers
```

The same goes, optionally, for stale bytecode caches the root-run API left behind:

```bash
sudo find app -name __pycache__ -exec rm -rf {} +
```

### A read-only root filesystem, and where bytecode goes

`read_only: true` is switched on for the `api` service alone. The remaining services
still need writable roots for their entrypoints; extending the flag is its own project
with its own inventory of write paths. Note what the flag is: **container settings, not
an image layer**. Rebuilding the image changes nothing — the container must be recreated,
and for that there is exactly one sanctioned command:

```bash
docker/build.sh api
```

Reaching for Compose directly is unsupported. Such a call lacks the project name and the
`.env` handling the scripts supply, so instead of operating your stack it would quietly
spawn a second, parallel set of containers. A whole-stack direct call would also skip
the certificate-volume ownership repair explained under
[HTTPS with Let's Encrypt](#https-with-lets-encrypt); a service-scoped `api` call has no
such step of its own, since `docker/build.sh` runs it only when `nginx` is involved.

Each writable path is listed expressly — nothing is left to a kernel or Docker default.
What the recreated container actually needed (measured 2026-11-08):

| Path | Options | Measured need |
|------|---------|---------------|
| `/tmp` | `rw,size=256m,mode=1777` | 31 MB bytecode mirror (`/tmp/pycache`, 1280 `.pyc`) plus the heredoc temp files of the init script |
| `/run` | `rw,size=8m,mode=0755` | 0 B |
| `/var/tmp` | `rw,size=8m,mode=1777` | 0 B |
| `/home/app/.astronex` | `rw,size=8m,mode=0750,uid=1000,gid=1000` | 1 KB (`cfg.ini`, written on the first config read) |
| `/home/app/.cache` | `rw,size=16m,mode=0700,uid=1000,gid=1000` | 40 KB fontconfig cache, 0 B until the first cache scan (`fc-cache -f` writes 36 KB in 6 files) |

Read `size=` as a ceiling, not a booking: tmpfs grows only with what is really written,
so these numbers are headroom over measured demand, not memory set aside. The
option-string spelling above is also the only Compose form able to carry `uid`/`gid` —
the `volumes:` long form rejects both and does not show up in `HostConfig.Tmpfs` at all,
which is precisely where the hardening check looks.

**About `~/.astronex` being empty.** That emptiness is intended, restart after restart.
`cfg.ini` is written anew on the first configuration read (`astronex/config.py`,
`read_config` → `conf.write()`), while `charts.db` and `customloc.db` never occur during
web operation because `app/services/astro_env.py` swaps `astronex.database.connect` for
a no-op adapter. Whatever vanishes can be regenerated, so losing it costs nothing. An
operator who wants that directory to persist must put it on a named volume **and** add
an ownership step to `docker/build.sh` — the same pattern the certificate volumes use,
described below.

**`~/.cache` earns its keep.** fontconfig insists on a writable per-user cache from its
first scan onward; without the mount every scan complains
`Fontconfig error: No writable cache directories`. The container itself keeps running
(exit 0), which makes the line easy to miss in a noisy log.

**Bytecode belongs in tmpfs, not in the checkout.** `PYTHONPYCACHEPREFIX=/tmp/pycache`
is baked into `docker/api.Dockerfile` — an image property, so `docker inspect` and
`printenv` cannot tell different stories. The mirror lives on the `/tmp` tmpfs; the
bind-mounted tree stays free of bytecode even though it remains writable for covers
and caches.

`PYTHONDONTWRITEBYTECODE` is consciously **not** set: it beats any prefix (measured with
both set → 0 `.pyc` files; with the prefix alone → 72), and setting it would turn
"bytecode in tmpfs" into "no bytecode anywhere" — a sham instead of the requirement.
Check the environment like this:

```bash
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' astronex-api | grep PYTHON
# Expected: PYTHONPYCACHEPREFIX=/tmp/pycache
# PYTHONDONTWRITEBYTECODE has to be ABSENT — otherwise no bytecode is produced at all
```

**Removing bytecode from the working tree.** Host-side runs of the local `.venv`
(Python 3.12) sprinkled `__pycache__` directories and `.pyc` files through the tree.
Telling those apart from container output is impossible by version alone — the container
also runs Python 3.12.3 (`ubuntu:24.04`, since Phase 48) — but the prefix above means
the container neither reads nor writes them. Delete the host artefacts once; the prune
paths in these commands are mandatory, because without them the commands would take
`.venv` and every `node_modules` with them:

```bash
# Repository-wide; .venv and node_modules must stay pruned or the command destroys the local environment
find . -path ./.venv -prune -o -path '*/node_modules' -prune -o -name __pycache__ -type d \
  -exec rm -rf {} + 2>/dev/null
find . -name '*.pyc' -not -path './.venv/*' -not -path '*/node_modules/*' -delete
```

What disappears that way is `cpython-312` output of the host `.venv` (measured
2026-11-08: 6 directories, 38 files, 1.3 MB); the next host-side import simply rebuilds
what it needs.

**Optional, stricter mounts.** Appending `noexec`, `nosuid` and `nodev` to the tmpfs
options is possible. That goes beyond the default on purpose: the extra hardening sits
outside this change's scope, and `noexec` can ambush third-party tooling that stages an
executable in `/tmp`.

### Certificate volumes: fixing their ownership

Both certificate volumes remain named volumes with their contents intact; only the
ownership is aligned with the container user. Explicit `name:` keys in
`docker/docker-compose.yml` tie them to the same prefix rule as every other volume:
`docker_letsencrypt_data` and `docker_certbot_webroot` for the default stack,
`<project>_letsencrypt_data` and `<project>_certbot_webroot` for a second one (see
"A second stack" above).

`docker/build.sh` performs that repair, idempotently, **before** any container starts.
A call scoped to a service other than `nginx` (say `docker/build.sh api`) skips the step,
because it has no nginx to prepare for. The repair itself always runs `chown -R 1000:1000`
and announces each volume (`[build] <volume>: setze Ownership auf 1000:1000`). Checking
only the volume root's UID would miss the half-repaired case where `live/` and
`archive/` still belong to root.

If you ever must repair by hand — same image, same mechanism, only when `docker/build.sh`
is not an option (shown for the default stack; with `ASTRONEX_PROJECT_NAME` set, swap in
the `<project>_` volume names):

```bash
docker run --rm -u 0 --mount type=volume,source=docker_letsencrypt_data,target=/mnt,volume-nocopy \
  --entrypoint chown astronex-nginx:letsencrypt -R 1000:1000 /mnt
docker run --rm -u 0 --mount type=volume,source=docker_certbot_webroot,target=/mnt,volume-nocopy \
  --entrypoint chown astronex-nginx:letsencrypt -R 1000:1000 /mnt
```

`volume-nocopy` carries weight here: without it, Docker resets an **empty** named
volume's root metadata to that of the container path on every mount, and the repair
would neither show nor stick. On a filled production volume that reset does not happen,
but the repair is needed there just the same.

Neither `docker/update.sh` nor `docker/start.sh` repairs this ownership — they pull,
rebuild and recreate, nothing more. After a pure update the ownership is right only
because an earlier `docker/build.sh` run set it. When it is wrong, production nginx
refuses to start with
`[nginx] FEHLER: /etc/letsencrypt ist nicht schreibbar (Volume-Ownership nicht 1000:1000)`
instead of quietly downgrading to HTTP. The cure is `docker/build.sh`.

### Rolling this out on a host that already runs the stack

1. Confirm the checkout belongs to UID 1000 (`id -u`). Any other owner and the API
   cannot write into the bind mount.
2. Make the **first** run after this change a `docker/build.sh` run — not `update.sh`,
   not `start.sh`. Only `build.sh` repairs the volume ownership.

Afterwards, once, inside the running container and against the real certificate
inventory:

```bash
docker exec -it astronex-nginx certbot renew --dry-run
```

Should that answer `Another instance of Certbot is already running.`, the entrypoint's
renewal loop held the lock (`/var/lib/letsencrypt/.certbot.lock`) at that moment — its
first pass runs roughly a minute after container start. Wait a moment and retry; this
is not a permissions problem.

This path cannot be exercised on a development host: there is no certificate inventory
here, and issuing real certificates is off-limits for rate-limit reasons.

### How certificates renew themselves

`crond` no longer does the renewing. Busybox `crond` cannot run jobs as a non-root user
— measured: a root-owned crontab earns `Permission denied`, a user-owned one has its
jobs silently ignored, and a root-owned world-readable one fails with
`can't set groups` because `initgroups()` needs `CAP_SETGID`. A background loop in the
nginx entrypoint takes its place:

```sh
( sleep 60; while :; do /usr/local/bin/certbot-renew.sh || true; sleep 43200; done ) &
```

So the first `certbot renew` fires about a minute after the container comes up, then
every 12 hours. The short lead-in is load-bearing: with the 12-hour sleep first, a
container recreated more often than that (`docker/build.sh --force-recreate`) would
never reach a first renewal. The minute of grace also keeps `exec nginx` ahead of the
loop's `--deploy-hook 'nginx -s reload'`, which presupposes a running master.

The loop starts only when both `LETSENCRYPT_DOMAINS` and `LETSENCRYPT_EMAIL` are set.
Its log, `/var/log/certbot-renew.log`, belongs to the container user (UID 1000) because
the file is created in the image *before* the recursive `chown`. Read it with:

```bash
docker exec -it astronex-nginx tail -n 50 /var/log/certbot-renew.log
```

### Binding the privileged ports 80 and 443

To let nginx bind ports below 1024 without a root process, the Compose file sets the
sysctl `net.ipv4.ip_unprivileged_port_start=0` explicitly — valid only inside the
container's network namespace. Trusting the kernel default would be fragile: without
the Compose key, `HostConfig.Sysctls` comes back `null` and the binding would rest on
whatever default the Docker daemon happens to carry, not on this repository's Compose
file.

`cap_add: [NET_BIND_SERVICE]` is declared because the requirements state it literally.
For a non-root process under `no-new-privileges` it acts purely as the bounding set —
the effective capability set remains empty (measured: `CapEff=0`). `setcap` is therefore
deliberately **not** used: the kernel ignores file capabilities under
`no-new-privileges`, and without `cap_add` the `execve` would fail on top of that.

### Verifying the hardening

The maintainers' local check run verifies all of the above mechanically — `ReadonlyRootfs`,
the five tmpfs options, both write probes and the bytecode prefix — and stands as the
automated evidence for the container-hardening requirements. It lives in the private
repository this tree is mirrored from.

Its exit contract: `0` — every check green; `1` — at least one deviation; `2` — the
check cannot run at all (Docker unreachable, a service never created, or nginx
deliberately HTTP-only).

The target state is `DEBUG=true` with mkcert certificates. Without a certificate the
nginx entrypoint renders the HTTP template only, and the check stops with exit code `2` —
`Server` header and HTTPS health cannot be measured then.

### Logs, privacy and how long they live

nginx writes access and error logs as files below `/var/log/nginx`, on the named volume
`docker_nginx_logs`
(or `<project>_nginx_logs` for a second stack). What lands in the access log is the
complete client IP address, ISO time, method, path without query string, status, bytes
sent, referer and user agent; `X-Forwarded-For` is not among the fields. The error log
keeps nginx's stock format and may therefore carry the full request URL, query
parameters included, for error and rate-limit entries. A daily
`logrotate` inside the nginx container removes the files after at most 90 days. Behind
it stands a `find` fallback in the entrypoint that deletes aged rotated files when
logrotate itself did not run; rotation recreates the active files
(`create 0644 1000 1000`) and retries a failed reopen before reporting failure — and if
reopening keeps failing, the loop warns and retries hourly until it succeeds. Keep the
`docker_nginx_logs` volume (or `<project>_nginx_logs`) out of long-term backups: a backup
would stretch the 90-day retention beyond its limit.

The API's own access-log shape comes from `docker/uvicorn-log-config.json`, which
`docker/docker-compose.yml` hands to both Uvicorn invocations via `--log-config`. Time,
method, path without query and status make it into those lines; a client address does
not. The formatter is `app/access_log.py`. One wrinkle: the logging configuration in
`alembic.ini` currently switches the `uvicorn.access` logger off at startup, so
`docker logs` shows no Uvicorn access lines; with `LOG_LEVEL=DEBUG` the application
writes its own request lines — again without address or query.

Certificate renewal logging sits outside Docker's log rotation entirely:
`/var/log/certbot-renew.log` is container-local, outside the `json-file` 50 MB cap and
not size-rotated; certbot's own `/var/log/letsencrypt/letsencrypt.log` rotates through
its internal handler; container recreation loses both.

On top of that, all six services log through Docker's `json-file` driver with
`max-size: 10m` and `max-file: "5"` — size-based rotation, no age limit, 50 MB per
service. Apart from the nginx files these container logs hold no client IPs. Every
logging and log-volume change, the nginx files included, takes effect only after
`docker/build.sh --force-recreate`.

To inspect the configuration, look at `HostConfig.LogConfig` via `docker inspect`;
read log files filtered, never in full.

---

## Dependencies: two ecosystems, two locks

One rule governs both sides: locks are generated and checked by scripts, never edited
by hand.

### Python

`requirements.txt` states intent — hand-written `>=` lower bounds, three entries with no
version at all, and deliberately no `--require-hashes` (the milestone requirements
rejected it). The image no longer installs from that file.

`requirements.lock.txt` is the binding truth now: 84 exact `name==version` pins, the
single version source the API image installs from. Hands off by hand — the maintainers'
lock tooling in the private repository this tree is mirrored from produces and checks
it. That generator runs `pip-compile` inside a throwaway `ubuntu:24.04` container and
feeds the existing pins back as a `--constraint`, so an ordinary re-run cannot silently
lift anything. A targeted bump raises the lower bound in `requirements.txt` for exactly
one package, regenerates the lock, and the diff gets reviewed; a sweeping upgrade is a
deliberate act of its own, not routine maintenance. A `requirements.txt` change that
would exclude a pin a lock still carries ends with exit `1` — in the generator as in the
checker — until one of the two upgrade switches is used.

The checker looks from both directions: pin format, a pin for every requirement name,
byte-identical re-creation, and `pip freeze` of the image set against the lock with the
two apt names left out. Generator and checker share the `--constraint` mechanics.

`PyGObject` and `pycairo` stay out of the lock on purpose: they arrive via apt through
`--system-site-packages` (`/usr/lib/python3/dist-packages`). Without them the API will
not start, since `astronex/config.py:3-5` imports `Gtk`/`Gdk` at module level. The
checker matches them by name, prints their versions and never compares them.

### npm

Touching a frontend dependency takes three steps against the locked install:

```bash
cd app/frontend
npm install --package-lock-only <package>   # host: update package.json + package-lock.json only
# review and commit package.json + package-lock.json
docker/build.sh frontend --force-recreate
```

Measurements from 2026-11-18/19 explain the middle step: `app/frontend/node_modules`
belongs to `root:root` (the container's `npm ci` writes it into the bind mount), so a
plain host `npm install <package>` cannot write there — a test `touch` inside the
directory fails with `Permission denied`. The `--package-lock-only` flag confines the
host run to the two files it is meant to touch.

Skipping `--force-recreate` is equally pointless: a plain `docker/build.sh frontend`
leaves a container whose Compose configuration did not change untouched, so `npm ci`
never runs again. `docker/build.sh` simply forwards the flag to `up -d` — the same
mechanism the mkcert flow below relies on. `npm ci` reads `package-lock.json` only,
never writes it, and aborts when `package.json` and the lock disagree; measured
2026-11-23 in `node:24-alpine`: `added 179 packages, and audited 180 packages in 6s`,
`node_modules` 82 MB (`du -sm`).

There is, on purpose, **no** guard and **no** named volume for `node_modules`. Either
would reintroduce exactly the stale class this work removes: a guard needs its own
trust decision, and a named volume would outlive a lock change with outdated packages
inside. Since `npm ci` wipes `node_modules` on every start, recreating the container
after a lock commit is mandatory rather than cosmetic.

### The dependency audit

The dependency audit belongs to the maintainers' local gate: exit `0` means green,
exit `1` at least one finding (reported lines start with `python:` or `npm:`), exit `2`
a missing precondition. Python-side, the audit inspects the image's site-packages in a
throwaway container. The npm side runs the complete `npm audit` — development
dependencies included — against the checked-in locks of both npm trees,
`app/frontend` and `app/wiki`. One named exception is carved out and printed on every
run: `pillow` 13.0.0 under `CVE-2026-137940`, for which no patched release exists yet.
Anything else the audit reports still turns the gate red. The audit's scope is documented in
the private repository this tree is mirrored from.

---

## HTTPS with Let's Encrypt

Prerequisites:

- `LETSENCRYPT_DOMAINS=example.com,www.example.com`
- `LETSENCRYPT_EMAIL=admin@example.com`
- Ports 80 and 443 publicly reachable
- A domain that resolves to this host (not `localhost`/`.local`)

For the first HTTPS start:

```bash
docker/build.sh nginx
```

That script is the documented way in: it builds, repairs the ownership of both
certificate volumes, and only then starts the service. A direct Compose call would
skip the ownership step — precisely the failure mode laid out under
[Running without root](#running-without-root-and-who-owns-what).

Certificates live on in Docker volumes and are reused whenever the stack starts.

---

## Local HTTPS for development

With `DEBUG=true` the nginx container serves mkcert certificates of its own making
instead of Let's Encrypt ones:

```bash
mkdir -p docker/certs
mkcert -key-file docker/certs/yourserver.local-key.pem \
       -cert-file docker/certs/yourserver.local.pem \
       yourserver.local localhost 127.0.0.1 ::1
docker/build.sh nginx --force-recreate
```

Run these from the repository root: `docker/build.sh` resolves its own paths, and the
mkcert files belong under `docker/certs`. `--force-recreate` is required here — a plain
rebuild yields the same image hash, so a mere restart would keep serving from the
container whose `default.conf` was rendered from the *old* certificates. Recreating it
runs the entrypoint again and picks up the freshly generated mkcert files.

The `.env` values this mode needs:

```bash
DEBUG=true
DEV_HTTPS_HOSTS=yourserver.local localhost
DEV_SSL_CERT_PATH=/etc/nginx/dev-certs/yourserver.local.pem
DEV_SSL_KEY_PATH=/etc/nginx/dev-certs/yourserver.local-key.pem
# Vite must accept the host as well, otherwise the dev server answers with 403:
VITE_ALLOWED_HOSTS=localhost,127.0.0.1,yourserver.local
# Optional, matches BASE_URL of the frontend:
BASE_URL=https://yourserver.local
```

Under `DEBUG=true` the canonical `apex → www` redirect blocks from the templates are
not rendered, so a local name like `astro-magister.local` is served directly instead of
being 301-redirected to the production domain. In production the redirect target comes
from `NGINX_CANONICAL_HOST` (default `www.astro-magister.de`) and the matched hosts
from `NGINX_CANONICAL_SOURCES` (default `astro-magister.de`).

Trust the mkcert CA in your browser (on the host, not in the container). Missing
certificate files mean nginx starts with HTTP only in dev mode.

---

## Migration notes

- By default migrations touch empty tables only (`MIGRATE_IF_EMPTY_ONLY=1`,
  `FORCE_MIGRATIONS=0`).
- The seed import for users reads `~/.astronex/users.db`, and only when `SEED_USERS=1`.
- Locations likewise come from `astronex/db/local.db`, only when `SEED_LOCATIONS=1`.
- All three values are pinned inside the `environment:` block of
  `docker/docker-compose.yml`; prefixing a shell command with them never reaches the
  container. Forcing a migration therefore means: set `FORCE_MIGRATIONS` to `"1"` there
  temporarily, run `docker/build.sh api`, put the value back, and run
  `docker/build.sh api` once more. A schema-only start follows the same pattern with
  `SEED_USERS` and `SEED_LOCATIONS` set to `"0"`.

### Upgrading from 1.2 to 1.3

Release 1.3 replaces both data services in a single move: the database switches to
`postgres:18.7-alpine` mounted at its new `/var/lib/postgresql`, and the token store
switches to `valkey/valkey:9.2.1-alpine` on a brand-new, empty volume. Plan a maintenance
window for that — it is not an `up -d` over a running stack. Every step in its binding
order (your own backup, `docker/pg-upgrade.sh dump`, `docker/pg-upgrade.sh apply`,
`docker/build.sh`, cleanup, verification), the `PG_VERSION` guard that keeps a 1.2 volume
away from the new stack, and the route back are written out in
[docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md#upgrading-12--13). Two one-time losses are
deliberate: the JWT blacklist of the pre-Valkey store (tokens revoked there remain valid
until they expire; refresh-token revocation lives in PostgreSQL and is untouched by the
move), and the token store's old data volume, which the new store does not reuse — it
starts empty.

Once the update is done, confirm the stack reports release 1.3: the health endpoint's
`version` field has to contain `"1.3"` (the full procedure:
[docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md#upgrading-12--13)):

```bash
curl -fsS https://<your-host>/api/health | grep -E '"version":\s*"1\.3"'
```

### Upgrading from 1.3 to 1.4

1.4 keeps the running stack where it is — no data-service replacement — and the upgrade
path works from 1.3 just as it does from 1.3.1. Your own backup comes first. Then
recreate the stack through `docker/build.sh`; only that recreation switches on the daily
nginx log rotation (full client IP in the access and error logs, files deleted after at
most 90 days). The two thinking-block migrations
(`20261228_thinking_blocks`, `20261228_thinking_blocks_unique`) apply themselves when
the API starts, existing databases included — nothing manual there. Rebuild the wiki
afterwards so the new cover URLs (render version 4) resolve again, and enter both
privacy texts into the CMS, the log text and the thinking-block addendum. One warning
about going backwards: a password converted to Argon2id at its next successful login is
illegible to older releases, so after a downgrade those accounts need a password reset.
[docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md#upgrading-13--14) documents the complete
procedure step by step.

Finally, check that the stack now reports release 1.4: the health endpoint's `version`
field must contain `"1.4"`:

```bash
curl -fsS https://<your-host>/api/health | grep -E '"version":\s*"1\.4"'
```



