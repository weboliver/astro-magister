"""Aufbewahrungsfristen und täglicher Cleanup-Sweep (Phase 62.1, D-18).

Die Datenschutzerklärung nennt Fristen, die die Technik bis hierhin nicht einhielt:
abgelaufene Refresh-Tokens wurden nie geprunt, und die drei vorhandenen Aufräumfunktionen
in ``app/services/auth.py`` hatten gar keine Zeitplanung (``grep`` nach
``create_task|scheduler|periodic`` über ``app/`` war leer). Dieses Modul schließt beide
Lücken und bleibt bewusst frei von FastAPI-Abhängigkeiten, damit es ohne ``lifespan``
testbar ist.

* :func:`purge_expired_refresh_tokens` — Token-Bereinigung. ``refresh_tokens.expires_at``
  ist eine ``String``-Spalte; geparst wird mit ``datetime.fromisoformat`` (wie
  ``verify_refresh_token``), nie lexikografisch verglichen. Ein unlesbarer Wert wird
  gezählt und gewarnt, aber **nicht** gelöscht — ein Formatfehler darf keine Zeile
  vernichten.
* :func:`run_daily_cleanup` — alle drei Fristen in einem Lauf: leere Profile 1 Monat,
  Audit-Log 3 Monate, abgelaufene Refresh-Token. Es sind genau die Funktionen, die auch
  der Admin-Endpunkt nutzt (keine zweite Wahrheit).
* :func:`run_locked_cleanup` / :func:`advisory_lock` — höchstens ein Prozess von vier
  räumt gleichzeitig auf. Der Lock ist ein Postgres-**Sitzungs**-Lock
  (``pg_try_advisory_lock``, kein Warten), kein Valkey-Lock: ``VALKEY_URL=""`` ist der
  dokumentierte lokale Modus, ein Lock dort wäre still abgeschaltet. Nacheinander folgende
  Läufe sind unschädlich, weil alle drei Aufräumfunktionen idempotent sind.
* :func:`sweep_loop` — der Task, den ``app/main.py::lifespan`` startet. Fehler werden
  geloggt und beenden den Prozess nicht.
* :func:`cleanup_enabled` — Kill-Switch ``ASTRONEX_CLEANUP_ENABLED`` (Default an).

Tests: ``scripts/test-spec.sh tests/test_retention.py``.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Iterator, Optional

from sqlalchemy import text

from app import config as app_config
from app.db.models.users import RefreshToken
from app.db.session import get_engine, get_session
from app.services import auth as auth_service

logger = logging.getLogger(__name__)

# Schlüssel des Postgres-Sitzungs-Locks. Eine Konstante, damit alle vier Worker denselben
# Schlüssel meinen; die Zahl ist die Phasenkennung (62.1, Plan 08, laufende Nummer).
ADVISORY_LOCK_KEY = 6201001
# Ein Lauf pro Tag. Die Startverzögerung hält den Sweep aus dem Startpfad der vier
# gleichzeitig hochfahrenden Worker heraus (RESEARCH § D-18, Fallstrick 3).
CLEANUP_INTERVAL_SECONDS = 86400
CLEANUP_START_DELAY_SECONDS = 60
# Fristen — dieselben Werte, die die Datenschutzerklärung nennt (D-18).
EMPTY_PROFILE_MONTHS = 1
AUDIT_LOG_MONTHS = 3


def purge_expired_refresh_tokens(*, now: Optional[datetime] = None) -> dict:
    """Lösche abgelaufene Refresh-Token, ohne bei Formatfehlern Daten zu verlieren.

    ``refresh_tokens.expires_at`` ist eine ``String``-Spalte, gefüllt von genau einer
    Stelle (``auth.create_refresh_token`` mit ``datetime.isoformat()``). Ein
    lexikografischer Vergleich wäre nur so lange richtig, wie diese Invariante hält —
    deshalb parst diese Funktion in Python, genau wie ``verify_refresh_token`` es tut.
    Werte ohne gültiges ISO-Datum werden gezählt, gewarnt und **behalten** (T-62.1-25).

    Args:
        now: Bezugszeitpunkt; Default ist ``datetime.now(timezone.utc)``. Ein
            zeitzonennaiver Wert wird als UTC behandelt.

    Returns:
        Dict mit ``deleted_count``, ``skipped_invalid`` und ``cutoff``.
    """
    reference = now or datetime.now(timezone.utc)
    if reference.tzinfo is None:
        reference = reference.replace(tzinfo=timezone.utc)

    session = get_session()
    deleted_count = 0
    skipped_invalid = 0
    try:
        for row in session.query(RefreshToken).all():
            try:
                expires_at = datetime.fromisoformat(row.expires_at)
            except (TypeError, ValueError) as exc:
                skipped_invalid += 1
                logger.warning(
                    "Refresh-Token %s hat kein lesbares expires_at (%r): %s — bleibt erhalten",
                    row.id,
                    row.expires_at,
                    exc,
                )
                continue
            if expires_at.tzinfo is None:
                expires_at = expires_at.replace(tzinfo=timezone.utc)
            if expires_at < reference:
                session.delete(row)
                deleted_count += 1
        session.commit()
    finally:
        session.close()

    return {
        'deleted_count': deleted_count,
        'skipped_invalid': skipped_invalid,
        'cutoff': reference,
    }


def run_daily_cleanup() -> dict:
    """Führe alle drei Aufbewahrungsfristen in einem Lauf aus.

    Es sind genau die Funktionen, die auch der Admin-Endpunkt nutzt
    (``DELETE /auth/users/cleanup-empty-profile`` und der Audit-Endpunkt) — eine zweite
    Löschwahrheit gibt es nicht. Reihenfolge: erst die Refresh-Token (die Nutzer-Löschung
    entfernt die Token ihrer Nutzer ohnehin mit), dann die leeren Profile, zuletzt das
    Audit-Log.

    Returns:
        Dict mit den drei Ergebnis-dicts unter ``refresh_tokens``, ``empty_profiles`` und
        ``audit_logs`` — ``sweep_loop`` loggt deren Zählungen auf INFO.
    """
    return {
        'refresh_tokens': purge_expired_refresh_tokens(),
        'empty_profiles': auth_service.delete_old_users_with_empty_profile(
            older_than_months=EMPTY_PROFILE_MONTHS
        ),
        'audit_logs': auth_service.delete_old_auth_audit_logs(
            older_than_months=AUDIT_LOG_MONTHS
        ),
    }


def run_locked_cleanup() -> dict:
    """Ein Lauf unter dem Advisory-Lock; ohne Lock wird nur ``skipped`` gemeldet.

    Der Lock verhindert **gleichzeitige** Läufe. Vier Worker mit eigenem 24-h-Takt können
    nacheinander je einen Lauf machen — das ist unschädlich, weil alle drei
    Aufräumfunktionen idempotent sind (ihr Kriterium ist ein Datum, nicht ein Zähler).
    """
    with advisory_lock() as acquired:
        if not acquired:
            logger.info(
                "Cleanup-Sweep übersprungen: Advisory-Lock %s hält ein anderer Worker",
                ADVISORY_LOCK_KEY,
            )
            return {'skipped': True, 'reason': 'lock_not_acquired'}
        return run_daily_cleanup()


@contextmanager
def advisory_lock() -> Iterator[bool]:
    """Kontextmanager um den Postgres-Sitzungs-Lock (D-18, K-03).

    ``pg_try_advisory_lock`` wartet nicht: ist der Schlüssel belegt, liefert er ``False``
    und der Lauf endet als ``skipped`` — die anderen Worker sollen nicht blockieren. Auf
    SQLite (Tests) gibt es keinen Lock; dort liefert der Kontextmanager immer ``True``.

    **K-03 — der Unlock ist Pflicht.** „Verbindung schließen gibt den Sitzungs-Lock frei"
    stimmt mit dem SQLAlchemy-``QueuePool`` nicht: ``close()`` gibt die DBAPI-Verbindung
    nur in den Pool zurück (Reset = ``ROLLBACK``, kein ``pg_advisory_unlock_all``), die
    Postgres-Sitzung lebt weiter und **hält den Lock**. Ohne den expliziten
    ``pg_advisory_unlock`` auf derselben Verbindung bekämen ab dem zweiten Tag alle vier
    Worker ``f`` und der Sweep wäre still abgeschaltet. Scheitert der Unlock, verwirft
    ``invalidate()`` die physische Verbindung; damit endet die Sitzung und der Lock fällt
    auf jeden Fall.
    """
    engine = get_engine()
    if engine.dialect.name != "postgresql":
        yield True
        return

    connection = engine.connect()
    acquired = False
    try:
        acquired = bool(
            connection.execute(
                text("SELECT pg_try_advisory_lock(:key)"),
                {"key": ADVISORY_LOCK_KEY},
            ).scalar()
        )
        yield acquired
    finally:
        try:
            if acquired:
                connection.execute(
                    text("SELECT pg_advisory_unlock(:key)"),
                    {"key": ADVISORY_LOCK_KEY},
                )
                connection.commit()
        except Exception:
            logger.exception(
                "Advisory-Lock %s ließ sich nicht freigeben — Verbindung wird verworfen",
                ADVISORY_LOCK_KEY,
            )
            connection.invalidate()
        finally:
            connection.close()


async def sweep_loop(stop_event: asyncio.Event) -> None:
    """Ein Task pro Worker: verzögert starten, dann täglich einmal aufräumen.

    Die Startverzögerung hält den Sweep aus dem Startpfad der vier gleichzeitig
    hochfahrenden Worker heraus. Jede Ausnahme wird geloggt (``logger.exception``) und
    beendet den Prozess nicht (T-62.1-24) — nur ``CancelledError`` läuft weiter, damit
    das Herunterfahren nicht hängt. Das Stop-Signal bricht beide Wartezeiten ab.
    """
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=CLEANUP_START_DELAY_SECONDS)
        return
    except asyncio.TimeoutError:
        pass

    while not stop_event.is_set():
        try:
            result = await asyncio.to_thread(run_locked_cleanup)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Cleanup-Sweep fehlgeschlagen — nächster Lauf in 24 h")
        else:
            if result.get('skipped'):
                logger.info("Cleanup-Sweep ohne Arbeit: %s", result.get('reason'))
            else:
                refresh = result.get('refresh_tokens') or {}
                profiles = result.get('empty_profiles') or {}
                audits = result.get('audit_logs') or {}
                logger.info(
                    "Cleanup-Sweep fertig: refresh_tokens=%s (unlesbar %s), "
                    "empty_profiles=%s, audit_logs=%s",
                    refresh.get('deleted_count'),
                    refresh.get('skipped_invalid'),
                    profiles.get('deleted_count'),
                    audits.get('deleted_count'),
                )
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=CLEANUP_INTERVAL_SECONDS)
        except asyncio.TimeoutError:
            continue
        break


def cleanup_enabled() -> bool:
    """Kill-Switch ``ASTRONEX_CLEANUP_ENABLED`` — Default **an**.

    Betreiber schalten den Sweep ohne Rebuild ab; nur ``0/false/no/off`` schalten aus.
    Ein fehlender oder leerer Wert bedeutet „an" — die Auswertung übernimmt
    ``app_config._parse_bool``, damit es keine zweite Wahrheit über Bool-Schreibweisen
    gibt. ``.env.example`` bleibt unverändert: die Dokumentation des Schalters gehört zu
    Phase 63.
    """
    raw = app_config.get_env_setting("ASTRONEX_CLEANUP_ENABLED")
    if raw is None or not str(raw).strip():
        return True
    return app_config._parse_bool(raw, True)
