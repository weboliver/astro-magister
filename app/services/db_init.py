import logging
import os
import tempfile
from pathlib import Path
from typing import Optional

from fastapi_users import exceptions as fastapi_users_exceptions
from sqlalchemy import text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError

from app.config import get_env_setting
from app.db.models.users import Role, User, UserProfile
from app.db.session import Base, get_engine, get_session
from app.services.auth import create_user_with_username
from app.services.auth_security import validate_password_strength

logger = logging.getLogger(__name__)

DEFAULT_ROLES = [
    (1, 'Laie'),
    (2, 'Fortgeschritten'),
    (3, 'Experte'),
]

# Paths of the fresh marker (written by scripts/docker_init_postgres.sh) and of the
# bootstrap report read by /health (PR-03). Both live on the container's tmpfs /tmp.
DEFAULT_FRESH_MARKER = "/tmp/astronex-db-fresh"
DEFAULT_BOOTSTRAP_REPORT = "/tmp/astronex-bootstrap-report"

# ``app_settings`` key written after a finished bootstrap (WR-02). In the database, not
# on the tmpfs: it must outlive container restarts so an emptied ``users`` table cannot
# turn the old ADMIN_PASSWORD into a valid admin password again.
BOOTSTRAP_DONE_SETTING = "bootstrap_admin_done"

# Stable codes for /health instead of a raw exception text (WR-05). /health is public
# through nginx; driver errors carry hostnames, user names and statement fragments.
# The concrete cause goes to the log only.
#
# Two different failure classes (IN-03): ``BOOTSTRAP_FAILED`` belongs to the admin
# bootstrap inside ``_bootstrap_admin`` and nowhere else. Every other reason a start can
# fail — ``alembic upgrade``, role seeding, the database connection itself — is
# ``DB_INIT_FAILED``. Before that split an operator saw ``bootstrap_admin_failed`` after a
# failed ``alembic upgrade`` and looked for the problem in ``ADMIN_PASSWORD``.
BOOTSTRAP_FAILED = "bootstrap_admin_failed"
DB_INIT_FAILED = "db_init_failed"


def fresh_marker_path() -> str:
    """Return the path of the fresh-DB marker.

    Deliberately ``os.environ`` and not ``get_env_setting``: the admin-bootstrap test
    patches ``db_init.get_env_setting`` to feed ``ADMIN_PASSWORD``; a key missing there
    would yield ``""`` and fall back to the host default instead of the test path (PR-03).
    """
    return os.environ.get("ASTRONEX_FRESH_MARKER", DEFAULT_FRESH_MARKER)


def bootstrap_report_path() -> str:
    """Return the path of the cross-worker bootstrap report read by ``/health`` (PR-03)."""
    return os.environ.get("ASTRONEX_BOOTSTRAP_REPORT", DEFAULT_BOOTSTRAP_REPORT)


def _run_alembic_upgrade() -> None:
    """Run ``alembic upgrade head`` using the project's alembic.ini."""
    from alembic.config import Config
    from alembic import command as alembic_command

    ini_path = Path(__file__).resolve().parents[2] / "alembic.ini"
    alembic_cfg = Config(str(ini_path))
    alembic_command.upgrade(alembic_cfg, "head")


def _seed_roles(engine) -> None:
    """Insert the default roles if they are missing; safe with ``--workers 4``.

    The lifespan runs in every uvicorn worker. A plain ``count() == 0`` followed by
    three inserts loses the race on a fresh PostgreSQL database (``roles_pkey``): the
    losers aborted ``init_users_db`` and left ``/health`` degraded for good.
    ``ON CONFLICT DO NOTHING`` makes the seeding idempotent per worker; an
    ``IntegrityError`` is a lost race, never a reason to abort the start.
    """
    session = get_session()
    try:
        if getattr(engine.dialect, "name", "") == "postgresql":
            statement = (
                pg_insert(Role)
                .values(
                    [
                        {"role_id": role_id, "role_name": role_name}
                        for role_id, role_name in DEFAULT_ROLES
                    ]
                )
                .on_conflict_do_nothing(index_elements=["role_id"])
            )
            session.execute(statement)
        elif session.query(Role).count() == 0:
            session.add_all(
                Role(role_id=role_id, role_name=role_name)
                for role_id, role_name in DEFAULT_ROLES
            )
        session.commit()
    except IntegrityError:
        # Another worker inserted the same rows first (multi-worker start) — not fatal.
        session.rollback()
        logger.info(
            "[seed-roles] Standardrollen wurden parallel von einem anderen Worker angelegt"
        )
    finally:
        session.close()


def _reset_pg_sequences(engine) -> None:
    """Repair PostgreSQL sequences after bulk data imports.

    Every table is repaired on its own (IN-02): one shared ``try`` around the loop let
    a failure for the first table skip the remaining tables silently — exactly the
    state this function is supposed to repair. A sequence that could not be reset is a
    warning, never a reason to abort the start.
    """
    for table, col in [
        ("users", "id"),
        ("user_persons", "id"),
        ("refresh_tokens", "id"),
        ("roles", "role_id"),
    ]:
        try:
            with engine.begin() as conn:
                conn.execute(
                    text(
                        f"SELECT setval("
                        f"pg_get_serial_sequence('{table}', '{col}'), "
                        f"COALESCE((SELECT MAX({col}) FROM {table}), 1), true)"
                    )
                )
        except Exception as exc:
            logger.warning(
                "[reset-sequences] Sequenz fuer %s.%s konnte nicht gesetzt werden: %s",
                table,
                col,
                exc,
            )


def _consume_fresh_marker() -> bool:
    """Claim the fresh-DB marker atomically.

    The lifespan runs in every uvicorn worker (``--workers 4``), so ``is_file()``
    followed by ``unlink()`` is a race: two workers could both see the marker, and the
    loser would wrongly report the §2b collision after ``UserAlreadyExists``. The
    ``os.unlink`` call itself is the claim:

    * success -> this process is the only one that may create the admin
    * ``FileNotFoundError`` -> no marker, or another worker won: do nothing
    * any other ``OSError`` -> log and fail closed (no admin plus a degraded report is
      better than two attempts)
    """
    try:
        os.unlink(fresh_marker_path())
        return True
    except FileNotFoundError:
        return False
    except OSError as exc:
        logger.warning("[bootstrap-admin] Frisch-Marker konnte nicht gelesen werden: %s", exc)
        return False


def _users_table_is_empty() -> bool:
    """Return True when the database has no account at all (fallback fresh signal, PR-09).

    The marker lives on the tmpfs and is gone after a container restart; if the first
    start failed *before* ``init_users_db()``, no later start would ever create the admin.
    An installation with at least one account stays untouched.
    """
    session = get_session()
    try:
        return session.query(User).count() == 0
    finally:
        session.close()


def _bootstrap_already_done() -> bool:
    """Return True when a previous start recorded a finished admin bootstrap (WR-02).

    The "empty ``users`` table" fallback alone is re-armable: deleting every account
    (e.g. ``delete_old_users_with_empty_profile``, or a privacy cleanup) made the next
    start treat the installation as fresh and recreate ``admin`` with the old
    ``ADMIN_PASSWORD`` from the ``.env``. This flag lives in the database, so it survives
    container restarts and keeps the fallback a one-shot signal.
    """
    from app.db.models.settings import AppSetting

    session = get_session()
    try:
        return (
            session.query(AppSetting)
            .filter(AppSetting.setting_name == BOOTSTRAP_DONE_SETTING)
            .first()
            is not None
        )
    finally:
        session.close()


def _mark_bootstrap_done() -> None:
    """Persist the "bootstrap finished" signal, tolerating a concurrent worker (WR-02)."""
    from app.db.models.settings import AppSetting

    session = get_session()
    try:
        existing = (
            session.query(AppSetting)
            .filter(AppSetting.setting_name == BOOTSTRAP_DONE_SETTING)
            .first()
        )
        if existing is not None:
            return
        session.add(AppSetting(setting_name=BOOTSTRAP_DONE_SETTING, setting_value="1"))
        try:
            session.commit()
        except IntegrityError:
            # Another worker wrote the flag between the check and the insert.
            session.rollback()
    finally:
        session.close()


def _existing_admin_is_superuser() -> Optional[bool]:
    """Return whether an existing ``admin`` account has admin rights, or None if absent.

    PR-08: the collision text must not claim "ohne Admin-Rechte" for an account that in
    fact is an admin. The state is checked before the creation attempt, never derived
    from ``UserAlreadyExists``.
    """
    session = get_session()
    try:
        existing = session.query(User).filter(User.username == "admin").first()
        if existing is None:
            return None
        profile = (
            session.query(UserProfile)
            .filter(UserProfile.user_id == existing.id)
            .first()
        )
        return bool(profile is not None and profile.isadmin)
    finally:
        session.close()


def _write_bootstrap_report(messages: list[str], *, may_remove: bool) -> None:
    """Write (or remove) the cross-worker report file read by ``/health``.

    ``app.state`` is per worker, so the report additionally lives on the shared tmpfs
    (PR-03). Four uvicorn workers run this at the same time, so the write is atomic:
    every writer gets its *own* temporary file from ``tempfile.mkstemp`` in the target
    directory and publishes it with ``os.replace``. A shared, deterministic temp name
    would let two workers truncate and write the same inode — one of them would then
    publish a half-written report or fail its rename with ``FileNotFoundError``. With a
    private temp file the last complete write wins.

    **Writing and deleting are separate rights (WR-03).** Writing happens whenever there
    is something to report. Deleting happens only for a worker that reached a definitive
    result — ``fresh`` (it created or found the admin) or "nothing to report and the
    installation already has an admin" (``may_remove``). The unconditional delete made
    every non-fresh worker remove the report a fresh worker had just published, so
    ``/health`` flipped between ``ok`` and ``degraded`` depending on which of the four
    workers answered.

    **WR-04 stays satisfied:** a fresh worker (and an installation whose admin exists)
    still removes a report left over from an earlier failed start whose cause the
    operator fixed in the meantime — otherwise ``/health`` would stay ``degraded`` with a
    stale reason for good.

    Never a password, never a hash (T-54.2-08).
    """
    path = bootstrap_report_path()
    if messages:
        directory = os.path.dirname(path) or "."
        tmp_name = ""
        try:
            fd, tmp_name = tempfile.mkstemp(
                dir=directory, prefix="bootstrap-report.", suffix=".tmp"
            )
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write("\n".join(messages) + "\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_name, path)
        except OSError as exc:
            if tmp_name:
                try:
                    os.unlink(tmp_name)
                except FileNotFoundError:
                    pass
            logger.warning(
                "[bootstrap-admin] Report konnte nicht geschrieben werden: %s", exc
            )
        return

    if not may_remove:
        return
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def _report_collision(report: list[str]) -> None:
    """Report the §2b collision with an existing normal ``admin`` account (D-08).

    The German copy is the contract (UI-SPEC §2b). The account is never promoted: the
    message names the one documented SQL command instead.
    """
    lines = (
        'HINWEIS: Es existiert bereits ein Konto "admin", aber ohne Admin-Rechte.',
        'Es wurde kein Admin-Konto angelegt und nichts geändert.',
        'Zum Befördern genau den SQL-Befehl aus README.md, Abschnitt "Make admin user", ausführen.',
    )
    logger.warning("\n".join(lines))
    report.extend(lines)


async def _bootstrap_admin(report: list[str]) -> None:
    """Create the one bootstrap admin on a fresh database (D-06, D-08, D-09).

    The password is read through the module-level ``get_env_setting`` name so a test can
    steer exactly the input this function reads (``app.config.allsettings`` would be
    filled from the real ``.env`` on first access). The strength check runs before any
    database access; neither the password nor a shortened form ever reaches a log line
    or the report.
    """
    password = get_env_setting("ADMIN_PASSWORD") or ""
    if not password:
        message = (
            "[bootstrap-admin] ERROR: Admin-Konto konnte nicht angelegt werden: "
            "ADMIN_PASSWORD ist nicht gesetzt"
        )
        logger.error(message)
        report.append(message)
        return

    password_issue = validate_password_strength(password)
    if password_issue:
        message = (
            "[bootstrap-admin] ERROR: Admin-Konto konnte nicht angelegt werden: "
            f"{password_issue}"
        )
        logger.error(message)
        report.append(message)
        return

    existing_is_admin = _existing_admin_is_superuser()
    if existing_is_admin is True:
        # PR-08: an existing admin account is no collision — a single INFO line, no
        # report entry, /health stays ok.
        logger.info('Admin-Konto "admin" existiert bereits — nichts geändert.')
        return
    if existing_is_admin is False:
        _report_collision(report)
        return

    try:
        await create_user_with_username(
            "admin",
            password,
            is_superuser=True,
            must_change_password=True,
        )
    except fastapi_users_exceptions.UserAlreadyExists:
        # Multi-worker start in the fallback branch: another worker may have won between
        # the row count and the insert. An admin that now exists is no collision.
        if _existing_admin_is_superuser() is True:
            logger.debug(
                "[bootstrap-admin] Admin wurde von einem anderen Worker angelegt - nichts zu tun"
            )
            return
        _report_collision(report)
    except Exception as exc:
        # WR-05: the report line is published by the unauthenticated /health; the raw
        # driver text (host, user, statement fragment) stays in the log.
        logger.error(
            "[bootstrap-admin] ERROR: Admin-Konto konnte nicht angelegt werden: %s", exc
        )
        report.append(BOOTSTRAP_FAILED)


async def init_users_db() -> list[str]:
    """Initialise the database schema, seed reference data and create the admin.

    * **PostgreSQL**: delegates all schema management to Alembic
      (``alembic upgrade head``).  For an existing database that was
      previously managed without Alembic, run once:
      ``alembic stamp 0001``
      before the first deployment with this version.

    * **SQLite** (used by the test suite): falls back to
      ``Base.metadata.create_all`` so tests remain self-contained without
      needing a running Alembic environment.

    The admin bootstrap is an ``async def`` consumer of
    ``create_user_with_username`` (P-09: no ``asyncio.run`` inside the lifespan loop).
    It returns the report lines for ``app.state.db_init_report``; the same lines are
    written to the cross-worker report file (PR-03).
    """
    engine = get_engine()
    dialect = getattr(engine.dialect, "name", "")

    if dialect == "postgresql":
        _run_alembic_upgrade()
    else:
        # SQLite / other in-process engines (tests)
        Base.metadata.create_all(bind=engine)

    _seed_roles(engine)

    # Fresh decision (D-07 as of 2026-11-26, PR-09): the marker is claimed first; only
    # if that fails does an empty users table count as fresh — and only while no earlier
    # start has recorded a finished bootstrap (WR-02). Without that guard an installation
    # whose users table became empty would recreate ``admin`` with the old
    # ``ADMIN_PASSWORD``.
    fresh = _consume_fresh_marker()
    if not fresh:
        fresh = _users_table_is_empty() and not _bootstrap_already_done()

    report: list[str] = []
    if fresh:
        try:
            await _bootstrap_admin(report)
        except Exception as exc:
            # WR-05: stable code for the report, details only in the log.
            logger.error(
                "[bootstrap-admin] ERROR: Admin-Konto konnte nicht angelegt werden: %s",
                exc,
            )
            report.append(BOOTSTRAP_FAILED)

    # Writing is unconditional when there is something to report, deleting is not
    # (WR-03): four workers run this at the same time, and a non-fresh worker with
    # nothing to say must leave the shared file alone — otherwise it removes the report a
    # fresh worker just published and /health flips between ok and degraded. A *stale*
    # report from an earlier failed start is still removed by a worker that reached a
    # definitive result (WR-04): either it is fresh, or the installation already has an
    # admin and this worker has nothing to report.
    may_remove = fresh or (not report and _existing_admin_is_superuser() is True)
    _write_bootstrap_report(report, may_remove=may_remove)

    # Record a finished bootstrap in the database (WR-02). Also runs without ``fresh`` so
    # an existing installation is protected on its first start with this version.
    if not report and _existing_admin_is_superuser() is True:
        _mark_bootstrap_done()

    if dialect == "postgresql":
        _reset_pg_sequences(engine)

    return report
