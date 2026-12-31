"""Reine Combin-Rechnung nach Projektregel (Typ 64, „Davison Relationship Chart, corrected“).

Die Rechnung folgt der Projektregel aus Phase 66 (kein astro.com-Abgleich, D-01):

- Zeitmittel: arithmetisches Mittel der beiden UTC-Julian-Days.
- Ortsmittel: arithmetisches Mittel von Breite und Länge — getrennt und nicht
  sphärisch.
- Ziel-MC: kürzerer-Bogen-Mittelpunkt der beiden Radix-MCs. Der Radix-MC wird
  immer über ``houses(jd, 0.0, longitude)[9]`` geholt (Breite 0.0, damit der
  Polar-Rückfall von ``pysw`` nicht greift). Ab einem MC-Abstand von
  ``MC_AMBIGUITY_THRESHOLD_DEG`` = 179,5° ist der Mittelpunkt mehrdeutig: gewählt
  wird der Kandidat näher an 0° Widder, bei Gleichstand der numerisch kleinere
  Wert; die gewählte Kante heißt ``'lower'`` oder ``'upper'`` (D-04, D-05).
- MC-Korrektur: analytischer Startwert aus ARMC und Schiefe der Ekliptik, danach
  höchstens drei Newton-Schritte mit finiter Ableitung. Schlägt Newton fehl, wird
  ausschließlich im ±30-Minuten-Fenster um den Startwert bisektiert; bleibt das
  Ergebnis außerhalb der Toleranz, wird ein expliziter Fehler geworfen statt ein
  stilles Ergebnis zu liefern.
- Zeitbasis ist durchgehend UT (``calc_ut``, ``sidtime``, ``houses(jd, 0.0, lon)``);
  es gibt keine Zeitzonen-Strings und keinen stillen UTC-Rückfall. Die
  Combin-Funktion erhält bereits aufgelöste, zeitzonenbewusste UTC-Zeitpunkte.

Die Funktionen sind rein: kein Request, keine Datenbank, kein Env- oder
Zufallszugriff und keine Ausgaben auf stdout.
"""

import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from app.services.ephemeris import calc_ut, houses, revjul, sidtime
from app.services.birth_data import _julday_from_utc


MC_AMBIGUITY_THRESHOLD_DEG = 179.5
MC_TOLERANCE_DEG = 1e-7
SIDEREAL_RATE_DEG_PER_DAY = 360.98564736629
MC_NEWTON_MAX_STEPS = 3
MC_FINITE_DIFF_DAYS = 1e-4
MC_BISECTION_WINDOW_DAYS = 30.0 / 1440.0
#: Kalendergrenze wie in ``pysw.julday``: davor gilt der julianische Kalender.
GREGORIAN_START_JD = 2299160.5

_MC_HOUSE_ERROR = "Combin: Swiss Ephemeris konnte Häuser/MC nicht berechnen"
_OBLIQUITY_ERROR = "Combin: Swiss Ephemeris konnte die Schiefe der Ekliptik nicht berechnen"
_MC_CONVERGENCE_ERROR = "Combin: MC-Korrektur ist nicht konvergiert"


@dataclass(frozen=True)
class CombinResult:
    """Ergebnis der Combin-Rechnung (D-04, D-05, D-06).

    ``shift_minutes`` ist vorzeichenbehaftet: positiv bedeutet, der korrigierte
    Combin-Zeitpunkt liegt nach dem einfachen Zeitmittel, negativ davor.
    """

    jd_combin: float
    utc_combin: datetime
    latitude: float
    longitude: float
    shift_minutes: float
    jd_mean: float
    utc_mean: datetime
    target_mc: float
    mc_midpoint_ambiguous: bool
    mc_midpoint_edge: str | None


def _wrap180(angle: float) -> float:
    """Winkeldifferenz auf [-180, 180) normieren."""
    return (angle + 180.0) % 360.0 - 180.0


def mc_midpoint(mc_a: float, mc_b: float) -> tuple[float, bool, str | None]:
    """Kürzerer-Bogen-Mittelpunkt zweier MC-Längen (D-04, D-05).

    Ab einem Abstand von ``MC_AMBIGUITY_THRESHOLD_DEG`` (inklusiv) gibt es zwei
    gleichberechtigte Mittelpunkte; gewählt wird der Kandidat näher an 0° Widder,
    bei Gleichstand der numerisch kleinere. Die Rückgabe ist
    ``(ziel_mc, mehrdeutig, kante)`` mit ``kante`` = ``'lower'``/``'upper'`` oder
    ``None``. Die Regel ist bei vertauschten Argumenten identisch.
    """
    d = _wrap180(mc_b - mc_a)
    dist = abs(d)
    mid = (mc_a + d / 2.0) % 360.0
    if dist < MC_AMBIGUITY_THRESHOLD_DEG:
        return mid, False, None

    c1 = mid
    c2 = (mid + 180.0) % 360.0

    def _distance_to_zero(angle: float) -> float:
        return min(angle, (360.0 - angle) % 360.0)

    z1 = _distance_to_zero(c1)
    z2 = _distance_to_zero(c2)
    if (z1, c1) <= (z2, c2):
        chosen = c1
    else:
        chosen = c2
    edge = "lower" if chosen == min(c1, c2) else "upper"
    return chosen, True, edge


def _obliquity_radians(jd: float) -> float:
    """Schiefe der Ekliptik in Radiant über den UT-Pfad (``calc_ut``)."""
    flag, obliquity, error = calc_ut(jd, -1, 4)
    if flag < 0 or error:
        raise RuntimeError(_OBLIQUITY_ERROR)
    return math.radians(obliquity)


def _mc_longitude(jd: float, longitude: float) -> float:
    """Analytische MC-Länge aus ARMC und Schiefe der Ekliptik (UT)."""
    armc = (sidtime(jd) * 15.0 + longitude) % 360.0
    eps = _obliquity_radians(jd)
    a = math.radians(armc)
    return math.degrees(math.atan2(math.sin(a), math.cos(a) * math.cos(eps))) % 360.0


def _mc_from_houses(jd: float, longitude: float) -> float:
    """MC über ``houses(jd, 0.0, longitude)[9]`` — immer mit Breite 0.0."""
    hs = houses(jd, 0.0, longitude)
    if hs is None or len(hs) < 10:
        raise RuntimeError(_MC_HOUSE_ERROR)
    return hs[9]


def _utc_from_jd(jd: float) -> datetime:
    """UTC-aware ``datetime`` zu einem Julian Day (über ``revjul``).

    Der Kalenderflag folgt ``pysw.julday``: unterhalb von
    ``GREGORIAN_START_JD`` gilt der julianische Kalender (WR-01). Der Tag wird
    über den Monatsersten plus ``timedelta`` gebaut, weil ``datetime`` den
    julianischen 29. Februar (z. B. 1500) nicht kennt und sonst ``ValueError``
    werfen würde.
    """
    gregflag = 0 if jd < GREGORIAN_START_JD else 1
    year, month, day, decimal_hour = revjul(jd, gregflag)
    total_us = round(decimal_hour * 3600.0 * 1_000_000)
    return (
        datetime(year, month, 1, tzinfo=timezone.utc)
        + timedelta(days=day - 1, microseconds=total_us)
    )


def _validate_utc(label: str, value) -> datetime:
    """Aware UTC-Zeitpunkt erzwingen und nach UTC normalisieren (T-66-10)."""
    if not isinstance(value, datetime) or value.tzinfo is None or value.utcoffset() is None:
        raise ValueError(f"{label} muss ein zeitzonenbewusster Zeitpunkt sein")
    return value.astimezone(timezone.utc)


def _validate_latitude(label: str, value) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} muss eine endliche Zahl sein")
    if value < -90.0 or value > 90.0:
        raise ValueError(f"{label} liegt außerhalb von [-90, 90]")
    if not math.isfinite(value):
        raise ValueError(f"{label} muss endlich sein")


def _validate_longitude(label: str, value) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} muss eine endliche Zahl sein")
    if value < -180.0 or value > 180.0:
        raise ValueError(f"{label} liegt außerhalb von [-180, 180]")
    if not math.isfinite(value):
        raise ValueError(f"{label} muss endlich sein")


def _bisect_mc_longitude(
    target_mc: float,
    longitude: float,
    jd_start: float,
    jd0: float,
) -> float:
    """Rückfall-Bisektion nur im ±30-Minuten-Fenster um den Startwert ``jd0``.

    Sucht auf dem stetigen Zweig von ``_wrap180(target_mc - MC(jd))``. Ohne
    Vorzeichenwechsel im Fenster wird ``jd_start`` zurückgegeben; die
    abschließende Toleranzprüfung in :func:`combin_moment` scheitert dann laut.
    """
    lo = jd0 - MC_BISECTION_WINDOW_DAYS
    hi = jd0 + MC_BISECTION_WINDOW_DAYS
    f_lo = _wrap180(target_mc - _mc_longitude(lo, longitude))
    f_hi = _wrap180(target_mc - _mc_longitude(hi, longitude))
    if f_lo == 0.0:
        return lo
    if f_hi == 0.0:
        return hi
    if f_lo * f_hi > 0.0:
        return jd_start

    a, b = lo, hi
    fa = f_lo
    for _ in range(60):
        mid = (a + b) / 2.0
        fm = _wrap180(target_mc - _mc_longitude(mid, longitude))
        if fm == 0.0 or abs(b - a) <= 1e-12:
            return mid
        if fa * fm <= 0.0:
            b = mid
        else:
            a = mid
            fa = fm
    return (a + b) / 2.0


def combin_moment(
    utc_a: datetime,
    utc_b: datetime,
    latitude_a: float,
    longitude_a: float,
    latitude_b: float,
    longitude_b: float,
) -> CombinResult:
    """Combin-Zeitpunkt, -Ort, Ziel-MC und Verschiebung aus zwei UTC-Geburten.

    Args:
        utc_a: Zeitzonenbewusster UTC-Zeitpunkt der ersten Geburt.
        utc_b: Zeitzonenbewusster UTC-Zeitpunkt der zweiten Geburt.
        latitude_a: Breite der ersten Geburt in Grad ([-90, 90]).
        longitude_a: Länge der ersten Geburt in Grad ([-180, 180]).
        latitude_b: Breite der zweiten Geburt in Grad ([-90, 90]).
        longitude_b: Länge der zweiten Geburt in Grad ([-180, 180]).

    Returns:
        Frozen :class:`CombinResult` mit Zeit-/Ortsmittel, Ziel-MC, der
        Korrektur um ``shift_minutes`` (positiv = nach dem Zeitmittel) und den
        D-05-Feldern ``mc_midpoint_ambiguous``/``mc_midpoint_edge``.

    Raises:
        ValueError: Bei naiven/nicht-Datetime-Zeitpunkten oder ungültigen
            Koordinaten (nicht endlich, außerhalb des gültigen Bereichs).
        RuntimeError: Wenn Swiss Ephemeris Häuser/MC oder die Schiefe nicht
            liefern kann oder die MC-Korrektur nicht konvergiert.
    """
    utc_a = _validate_utc("Zeitpunkt A", utc_a)
    utc_b = _validate_utc("Zeitpunkt B", utc_b)
    _validate_latitude("Breite A", latitude_a)
    _validate_longitude("Länge A", longitude_a)
    _validate_latitude("Breite B", latitude_b)
    _validate_longitude("Länge B", longitude_b)

    jd_a = _julday_from_utc(utc_a)
    jd_b = _julday_from_utc(utc_b)
    jd_mean = (jd_a + jd_b) / 2.0
    utc_mean = _utc_from_jd(jd_mean)
    latitude_c = (latitude_a + latitude_b) / 2.0
    longitude_c = (longitude_a + longitude_b) / 2.0

    mc_a = _mc_from_houses(jd_a, longitude_a)
    mc_b = _mc_from_houses(jd_b, longitude_b)
    target_mc, ambiguous, edge = mc_midpoint(mc_a, mc_b)

    eps = _obliquity_radians(jd_mean)
    lam = math.radians(target_mc)
    armc_target = math.degrees(
        math.atan2(math.sin(lam) * math.cos(eps), math.cos(lam))
    ) % 360.0
    armc_mid = (sidtime(jd_mean) * 15.0 + longitude_c) % 360.0
    jd0 = jd_mean + _wrap180(armc_target - armc_mid) / SIDEREAL_RATE_DEG_PER_DAY

    jd = jd0
    for _ in range(MC_NEWTON_MAX_STEPS):
        mc = _mc_longitude(jd, longitude_c)
        error = _wrap180(target_mc - mc)
        if abs(error) <= MC_TOLERANCE_DEG:
            break
        derivative = (
            _wrap180(_mc_longitude(jd + MC_FINITE_DIFF_DAYS, longitude_c) - mc)
            / MC_FINITE_DIFF_DAYS
        )
        if not math.isfinite(derivative) or derivative == 0.0:
            break
        jd = jd + error / derivative

    residual = abs(_wrap180(target_mc - _mc_longitude(jd, longitude_c)))
    if residual > MC_TOLERANCE_DEG:
        jd = _bisect_mc_longitude(target_mc, longitude_c, jd, jd0)

    actual_mc = _mc_from_houses(jd, longitude_c)
    if abs(_wrap180(target_mc - actual_mc)) > 1e-6:
        raise RuntimeError(_MC_CONVERGENCE_ERROR)

    jd_combin = jd
    shift_minutes = (jd_combin - jd_mean) * 1440.0
    utc_combin = _utc_from_jd(jd_combin)

    return CombinResult(
        jd_combin=jd_combin,
        utc_combin=utc_combin,
        latitude=latitude_c,
        longitude=longitude_c,
        shift_minutes=shift_minutes,
        jd_mean=jd_mean,
        utc_mean=utc_mean,
        target_mc=target_mc,
        mc_midpoint_ambiguous=ambiguous,
        mc_midpoint_edge=edge,
    )
