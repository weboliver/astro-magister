"""Gemeinsamer Helfer für die Ortszeit-Umrechnung (71-01, D-05 bis D-08).

Alle Aufrufer rechnen über ``local_wall_to_utc`` mit ``zoneinfo`` auf den
Zonendaten des Pakets ``tzdata`` — nie über die Systemdaten. Die Semantik folgt dem bisherigen Verhalten mit Sommerzeit-Annahme
(``is_dst=True``): Bei doppelter Stunde gewinnt der Kandidat mit
Sommerzeit-Etikett, sonst der größere Versatz (siehe ``local_wall_to_utc``).
"""

from __future__ import annotations

import logging
import zoneinfo
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import MappingProxyType

import tzdata

logger = logging.getLogger(__name__)

__all__ = ["UnknownZoneError", "local_wall_to_utc", "utc_julday_components"]


class UnknownZoneError(ValueError):
    """Unbekannte oder ungültige Zeitzone.

    Eigener Typ, damit strikte Aufrufer die Zone (422) vor dem allgemeinen
    ``ValueError`` (z. B. ungültiges Datum, 400) fangen können (D-07).
    """


def _tzdata_zoneinfo_dir() -> str:
    """Verzeichnis ``zoneinfo`` im installierten Paket ``tzdata`` (nie Systempfad)."""
    return str(Path(tzdata.__file__).resolve().parent / "zoneinfo")


# Beim Import zuerst den Suchpfad auf genau das Paket-``tzdata`` setzen und
# direkt danach den Objekt-Cache leeren: Bereits erzeugte ``ZoneInfo``-Objekte
# würden sonst weiter die vorherigen (System-)Daten liefern.
zoneinfo.reset_tzpath([_tzdata_zoneinfo_dir()])
zoneinfo.ZoneInfo.clear_cache()

# Case-insensitive Kanonisierung (A1): einmal aufgebaute, danach unveränderliche
# Karte aus den nach dem Reset verfügbaren Namen.
_TIMEZONE_BY_LOWER = MappingProxyType(
    {name.lower(): name for name in zoneinfo.available_timezones()}
)


def _is_dst_label(aware: datetime) -> bool:
    dst_value = aware.dst()
    return dst_value is not None and dst_value != timedelta(0)


def local_wall_to_utc(naive: datetime, tz_name: str) -> datetime:
    """Rechnet eine naive Wandzeit in der Zone ``tz_name`` in UTC um.

    Die Rückgabe ist eine bewusste UTC-``datetime``. Unbekannte, leere,
    malformed oder Verzeichnis-Zonennamen ergeben ``UnknownZoneError``; eine
    bereits bewusste Eingabe ergibt einen einfachen ``ValueError`` (wie das
    bisherige ``localize``).

    Sommerzeit-Regel (D-07, zweistufig): Ist die Stunde doppelt (Versatz bei
    ``fold=0`` größer als bei ``fold=1``) und trägt genau einer der beiden
    Kandidaten ein ``dst()`` ungleich 0, gewinnt dieser. Sonst gewinnt der
    größere ``utcoffset()``, bei Gleichstand ``fold=0``. Weder ein festes
    ``fold`` noch die reine Größer-Versatz-Regel trifft das Orakel überall.
    """
    if getattr(naive, "tzinfo", None) is not None:
        raise ValueError("naive datetime expected")

    canonical = _TIMEZONE_BY_LOWER.get(tz_name.lower()) if isinstance(tz_name, str) else None
    if canonical is None:
        raise UnknownZoneError("Unbekannte Zeitzone")
    try:
        zone = zoneinfo.ZoneInfo(canonical)
    except Exception:
        raise UnknownZoneError("Unbekannte Zeitzone") from None

    candidate0 = naive.replace(tzinfo=zone, fold=0)
    candidate1 = naive.replace(tzinfo=zone, fold=1)
    offset0 = candidate0.utcoffset()
    offset1 = candidate1.utcoffset()

    if offset0 is not None and offset1 is not None and offset0 > offset1:
        dst0 = _is_dst_label(candidate0)
        dst1 = _is_dst_label(candidate1)
        if dst0 != dst1:
            chosen = candidate0 if dst0 else candidate1
        else:
            chosen = candidate0
    elif offset1 is not None and (offset0 is None or offset1 > offset0):
        chosen = candidate1
    else:
        chosen = candidate0
    return chosen.astimezone(timezone.utc)


def utc_julday_components(
    year: int, month: int, day: int, hour: int, minute: int, second: int, tz_name: str | None
) -> tuple[int, int, int, float]:
    """UTC-Kalenderdatum und UTC-Dezimalstunde als zusammengehoeriges Paar (WR-07, D-31).

    Ein Julianisches Datum darf nie das lokale Kalenderdatum mit der
    UTC-Stunde verbinden: Kippt die Umrechnung ueber Mitternacht (z. B. 00:30
    Europe/Berlin -> 22:30 UTC am Vortag), gehoert das UTC-Datum zum Ergebnis,
    sonst liegt die Rechnung einen Tag daneben.

    Rueckgabe: ``(year, month, day, decimal_hour)`` in UTC. Ohne Zone oder wenn
    die Umrechnung scheitert, bleiben die Eingabewerte unveraendert (D-07). Das
    gilt auch fuer Daten, die ``datetime`` nicht darstellen kann (30.02., Jahr 0):
    ``julday`` rechnet damit weiter, deshalb nimmt der Helfer Einzelwerte an und
    baut das ``datetime`` erst im ``try`` (WR-08).
    """
    if tz_name:
        try:
            utc_dt = local_wall_to_utc(datetime(year, month, day, hour, minute, second), tz_name)
            year, month, day = utc_dt.year, utc_dt.month, utc_dt.day
            hour, minute, second = utc_dt.hour, utc_dt.minute, utc_dt.second
        except (ValueError, OverflowError) as exc:
            # Nur die Fehlerart: Datum und Zone sind Geburtsdaten.
            logger.warning(
                "Zeitzone nicht umrechenbar (%s), Ortszeit wird unveraendert verwendet",
                type(exc).__name__,
            )
    return year, month, day, hour + minute / 60.0 + second / 3600.0
