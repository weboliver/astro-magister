#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

export PYTHONPATH="${ROOT_DIR}:${PYTHONPATH:-}"

PYTHON_BIN=""
if [[ -x "/opt/venv/bin/python" ]]; then
  PYTHON_BIN="/opt/venv/bin/python"
fi

for candidate in python python3; do
  if [[ -n "$PYTHON_BIN" ]]; then
    break
  fi
  if command -v "$candidate" >/dev/null 2>&1; then
    if "$candidate" -c "import sqlalchemy" >/dev/null 2>&1; then
      PYTHON_BIN="$candidate"
      break
    fi
  fi
done

if [[ -z "$PYTHON_BIN" ]]; then
  echo "[init-postgres] no usable python interpreter with sqlalchemy found (tried: python, python3)"
  exit 1
fi

: "${DATABASE_URL:?DATABASE_URL is required (e.g. postgresql+psycopg2://user:pass@db:5432/astronex)}"

DB_WAIT_TIMEOUT_SECONDS="${DB_WAIT_TIMEOUT_SECONDS:-120}"
SEED_USERS="${SEED_USERS:-1}"
SEED_LOCATIONS="${SEED_LOCATIONS:-1}"
USERS_DB_PATH="${ASTRONEX_HOME:-$HOME/.astronex}/users.db"
MIGRATE_IF_EMPTY_ONLY="${MIGRATE_IF_EMPTY_ONLY:-1}"
FORCE_MIGRATIONS="${FORCE_MIGRATIONS:-0}"
SEED_E2E_USER="${SEED_E2E_USER:-0}"

table_row_count() {
  local table_name="$1"
  TABLE_NAME="$table_name" "$PYTHON_BIN" - <<'PY'
import os
import re
from sqlalchemy import text
from app.db.session import get_engine

table = os.getenv("TABLE_NAME", "").strip()
if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", table):
    raise SystemExit("Invalid table name")

engine = get_engine()
with engine.connect() as conn:
    count = conn.execute(text(f"SELECT COUNT(*) FROM {table}")).scalar() or 0
print(int(count))
PY
}

should_run_migration_for_table() {
  local table_name="$1"

  if [[ "$FORCE_MIGRATIONS" == "1" ]]; then
    return 0
  fi

  if [[ "$MIGRATE_IF_EMPTY_ONLY" != "1" ]]; then
    return 0
  fi

  local row_count
  row_count="$(table_row_count "$table_name")"
  if [[ "$row_count" == "0" ]]; then
    return 0
  fi

  echo "[init-postgres] table '$table_name' already has $row_count rows -> skipping migration"
  return 1
}

echo "[init-postgres] waiting for database ..."
"$PYTHON_BIN" - <<'PY'
import os
import time
from sqlalchemy import text
from app.db.session import get_engine

timeout = int(os.getenv("DB_WAIT_TIMEOUT_SECONDS", "120"))
deadline = time.time() + timeout
last_error = None

while time.time() < deadline:
    try:
        engine = get_engine()
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        print("[init-postgres] database is reachable")
        break
    except Exception as exc:
        last_error = exc
        time.sleep(2)
else:
    raise SystemExit(f"[init-postgres] database not reachable after {timeout}s: {last_error}")
PY

# Frisch-Erkennung VOR create_all (Phase 54.2, D-07/P-04a): create_all legt `users` an,
# danach sieht jede Pruefung die Tabelle immer. Der Marker liegt als Datei auf dem tmpfs
# des read_only-Containers; der Pfad kommt aus einer Quelle (ASTRONEX_FRESH_MARKER,
# identischer Default in docker/docker-compose.yml). Kein Volume wird beruehrt.
FRESH_MARKER="${ASTRONEX_FRESH_MARKER:-/tmp/astronex-db-fresh}"
export ASTRONEX_FRESH_MARKER="$FRESH_MARKER"
"$PYTHON_BIN" - <<'PY'
import os

from sqlalchemy import inspect

from app.db.session import get_engine

marker = os.environ["ASTRONEX_FRESH_MARKER"]
inspector = inspect(get_engine())
if inspector.has_table("users"):
    # WR-09: the alembic block below uses the marker as the proof that this database was
    # empty before create_all. A leftover marker from an earlier run must not survive —
    # UNLESS that run died between create_all and the alembic stamp: then the tables exist
    # without an ``alembic_version``, and keeping the marker lets the next run finish with
    # ``stamp head`` instead of blocking as a "legacy installation" it is not.
    if inspector.has_table("alembic_version"):
        try:
            os.unlink(marker)
        except FileNotFoundError:
            pass
    print("[init-postgres] existing database -> no admin bootstrap")
else:
    with open(marker, "w", encoding="utf-8") as handle:
        handle.write("fresh\n")
    print(f"[init-postgres] fresh database -> marker {marker}")
PY

# Die Entscheidung des Blocks oben an den Alembic-Block weiterreichen (WR-09). Bewusst
# eine eigene Variable statt des Marker-Pfads: der Auslese-Test in
# tests/test_phase542_infra.py erwartet genau EINEN Heredoc, der
# ASTRONEX_FRESH_MARKER nennt.
FRESH_DATABASE=0
if [[ -f "$FRESH_MARKER" ]]; then
  FRESH_DATABASE=1
fi
export FRESH_DATABASE

echo "[init-postgres] creating SQLAlchemy tables ..."
"$PYTHON_BIN" - <<'PY'
from app.db.session import Base, get_engine
import app.db.models  # ensure all ORM models are imported

engine = get_engine()
Base.metadata.create_all(bind=engine)
print("[init-postgres] schema ready")
PY

echo "[init-postgres] running Alembic migrations ..."
"$PYTHON_BIN" - <<'PY'
import os

from alembic import command
from alembic.config import Config
from sqlalchemy import inspect

from app.db.session import get_engine

cfg = Config('/workspace/alembic.ini')
inspector = inspect(get_engine())
tables = set(inspector.get_table_names())
has_alembic_version = 'alembic_version' in tables
# create_all() above may already have created the full current schema (fresh path).
# In that case revision 0001 would fail with DuplicateTable, so the schema is marked
# as up to date instead of being re-created by the historical revisions.
schema_pre_created = not has_alembic_version and bool(tables)
fresh_database = os.environ.get("FRESH_DATABASE") == "1"

if schema_pre_created and fresh_database:
    print("[init-postgres] fresh database -> create_all matches the current schema; alembic stamp head")
    command.stamp(cfg, 'head')
elif schema_pre_created:
    # WR-09: tables without an alembic_version on a database that existed BEFORE
    # create_all is a legacy installation managed without Alembic. `stamp head` would
    # skip the open revisions (e.g. the two Phase-54.2 columns on user_profiles), and
    # every profile query would then fail with UndefinedColumn. Guessing the right
    # baseline is worse than stopping with an instruction.
    raise SystemExit(
        "[init-postgres] FEHLER: Die Datenbank enthaelt Tabellen, aber keine "
        "alembic_version. Sie wurde ohne Alembic verwaltet; 'stamp head' wuerde die "
        "offenen Revisionen ueberspringen (fehlende Spalten -> 500 auf geschuetzten "
        "Endpunkten). Bitte einmalig den passenden Stand stempeln (z. B. "
        "'alembic stamp 0001') und danach 'alembic upgrade head' ausfuehren."
    )
else:
    command.upgrade(cfg, 'head')
print("[init-postgres] alembic ready")
PY

if [[ "$SEED_USERS" == "1" ]]; then
  if [[ -f "$USERS_DB_PATH" ]] && should_run_migration_for_table "users"; then
    echo "[init-postgres] migrating users/profile/persons/tokens ..."
    "$PYTHON_BIN" scripts/migrate_users_sqlite_to_sqlalchemy.py || {
      echo "[init-postgres] users migration failed"
      exit 1
    }
  elif [[ ! -f "$USERS_DB_PATH" ]]; then
    echo "[init-postgres] users DB not found at $USERS_DB_PATH -> skipping users migration"
  else
    echo "[init-postgres] skipping users migration"
  fi
else
  echo "[init-postgres] skipping users migration (SEED_USERS=$SEED_USERS)"
fi

if [[ "$SEED_LOCATIONS" == "1" ]]; then
  if should_run_migration_for_table "locations"; then
    echo "[init-postgres] migrating location metadata/cities ..."
    "$PYTHON_BIN" scripts/migrate_localdb_to_postgres.py || {
      echo "[init-postgres] locations migration failed"
      exit 1
    }
  else
    echo "[init-postgres] skipping locations migration"
  fi
else
  echo "[init-postgres] skipping locations migration (SEED_LOCATIONS=$SEED_LOCATIONS)"
fi

if [ "$SEED_E2E_USER" = "1" ]; then
    echo "[init-postgres] seeding E2E test user..."
    "$PYTHON_BIN" scripts/seed_e2e_user.py
fi

echo "[init-postgres] done"
