"""Service für Geburtsdaten-Lookup und Validierung.

Nimmt ``db`` als Parameter an und öffnet selbst keine Session; kein Request- oder
FastAPI-Routing. Der Lookup ist eigentümergebunden (CR-01): „existiert nicht" und
„gehört dir nicht" liefern dieselbe 400-Meldung.
"""
from __future__ import annotations
from typing import Optional

from fastapi import HTTPException

from app.services.tz_conversion import local_wall_to_utc

from app.db.models.users import UserPerson
from app.services import auth as auth_service
from app import config as app_config
from app.services.ephemeris import julday, calc_ut as _calc_ut, houses
from app.services.astro_env import Chart


_BIRTH_DATE_FIELDS = ('year', 'month', 'day', 'hour', 'minute', 'second')


def _missing_birth_fields(birth_data: dict) -> list[str]:
    """Return the birth-date fields that are missing or unset.

    Args:
        birth_data: Birth data dict as returned by ``_lookup_person_birth_data``.

    Returns:
        List of field names without a usable value.
    """
    return [field for field in _BIRTH_DATE_FIELDS if birth_data.get(field) is None]


def _require_birth_date(birth_data: dict, label: str) -> dict:
    """Validate that a birth data dict can be turned into a chart.

    Args:
        birth_data: Birth data dict.
        label: Human readable source (e.g. "Person 3") for the error message.

    Returns:
        The unchanged birth data dict.

    Raises:
        HTTPException: If year, month or day are missing.
    """
    missing = [field for field in ('year', 'month', 'day') if birth_data.get(field) is None]
    if missing:
        raise HTTPException(
            status_code=400,
            detail=f"Unvollständige Geburtsdaten für {label}: {', '.join(missing)} fehlt",
        )
    return birth_data


def _load_raw_birth_row(db, person_id: Optional[int], user_id: int) -> dict:
    """Lädt die unveränderten Geburtsrohwerte einer eigenen Person.

    Die Suche ist **eigentümergebunden** (``UserPerson.user_id == user_id``):
    „existiert nicht" und „gehört dir nicht" liefern bewusst dieselbe 400-Meldung
    (CR-01). Für das eigene Profil (``person_id is None``) ist ``name`` ``None``,
    weil dort kein Name gespeichert ist.

    Returns:
        Rohwerte year..second, timezone, latitude, longitude und name.
    """
    if person_id is None:
        profile = auth_service.get_profile(user_id)
        if not profile:
            raise HTTPException(status_code=400, detail="Own profile not found")
        return {
            'year': profile.get('birth_year'),
            'month': profile.get('birth_month'),
            'day': profile.get('birth_day'),
            'hour': profile.get('birth_hour'),
            'minute': profile.get('birth_minute'),
            'second': profile.get('birth_second'),
            'timezone': profile.get('birth_timezone'),
            'latitude': profile.get('birth_latitude'),
            'longitude': profile.get('birth_longitude'),
            'name': None,
        }
    person = (
        db.query(UserPerson)
        .filter(UserPerson.id == person_id, UserPerson.user_id == user_id)
        .first()
    )
    if not person:
        raise HTTPException(status_code=400, detail=f"Person {person_id} not found")
    return {
        'year': person.birth_year,
        'month': person.birth_month,
        'day': person.birth_day,
        'hour': person.birth_hour,
        'minute': person.birth_minute,
        'second': person.birth_second,
        'timezone': person.birth_timezone,
        'latitude': person.birth_latitude,
        'longitude': person.birth_longitude,
        'name': person.name,
    }


def _lookup_person_birth_data(db, person_id: Optional[int], user_id: int) -> dict:
    """Look up a person's birth data from user_persons table or own profile.

    Eigentümerbindung und Fehlertexte liegen in :func:`_load_raw_birth_row`
    (CR-01). Die Bestands-Ersatzwerte bleiben unverändert (D-18): fehlende
    Stunde 12, Minute/Sekunde 0, Zeitzone UTC, Koordinaten 0.0. Eine echte
    Geburtsstunde 0 bleibt 0 (D-15).
    """
    raw = _load_raw_birth_row(db, person_id, user_id)
    return _require_birth_date({
        'year': raw['year'],
        'month': raw['month'],
        'day': raw['day'],
        'hour': 12 if raw['hour'] is None else raw['hour'],
        'minute': raw['minute'] or 0,
        'second': raw['second'] or 0,
        'timezone': raw['timezone'] or 'UTC',
        'latitude': raw['latitude'] or 0.0,
        'longitude': raw['longitude'] or 0.0,
    }, 'das eigene Profil' if person_id is None else f"Person {person_id}")


def lookup_required_birth_data(db, person_id: Optional[int], user_id: int) -> dict:
    """Pflicht-Lader nur für Combin (D-16, D-17, D-18).

    Prüft mit ``is None``, damit echte Nullwerte (0.0) gültig bleiben. Fehlende
    Breite, Länge oder Zeitzone ergeben eine feste 400-Meldung, die die
    fehlenden Felder nennt. Eine fehlende Stunde wird zu 12:00:00 (Stunde 12,
    Minute 0, Sekunde 0) und als ``birth_time_missing`` gekennzeichnet; bei
    vorhandener Stunde werden Minute und Sekunde nur bei None 0.
    """
    raw = _load_raw_birth_row(db, person_id, user_id)
    label = 'das eigene Profil' if person_id is None else f"Person {person_id}"
    _require_birth_date(raw, label)
    missing = []
    if raw['latitude'] is None:
        missing.append('geografische Breite')
    if raw['longitude'] is None:
        missing.append('geografische Länge')
    timezone = raw['timezone']
    if timezone is None or not str(timezone).strip():
        missing.append('Zeitzone')
    if missing:
        raise HTTPException(
            status_code=400,
            detail=f"Unvollständige Geburtsdaten für {label}: {', '.join(missing)} fehlt",
        )
    hour_missing = raw['hour'] is None
    if hour_missing:
        hour, minute, second = 12, 0, 0
    else:
        hour = raw['hour']
        minute = 0 if raw['minute'] is None else raw['minute']
        second = 0 if raw['second'] is None else raw['second']
    return {
        'year': raw['year'],
        'month': raw['month'],
        'day': raw['day'],
        'hour': hour,
        'minute': minute,
        'second': second,
        'timezone': str(timezone).strip(),
        'latitude': raw['latitude'],
        'longitude': raw['longitude'],
        'name': raw['name'],
        'birth_time_missing': hour_missing,
    }


def _birth_time_utc(birth_data: dict):
    """Return the UTC time base of a birth data dict as ``(decimal_hour, utc_dt)``.

    Same shape as ``_decimal_hour`` in ``app/services/horoscope_graphics.py``: the local
    wall clock time is localized through the IANA timezone and rotated to UTC. Chart
    graphic and interpretive calculation therefore share one time base (D-21).

    Args:
        birth_data: dict with year, month, day, hour, minute, second, timezone

    Returns:
        Tuple of the UTC decimal hour and the UTC datetime.
    """
    from datetime import datetime, timezone

    naive_dt = datetime(
        birth_data['year'],
        birth_data['month'],
        birth_data['day'],
        birth_data['hour'],
        birth_data['minute'],
        birth_data['second'],
    )
    tz_name = birth_data.get('timezone') or 'UTC'
    try:
        utc_dt = local_wall_to_utc(naive_dt, tz_name)
    except (ValueError, OverflowError):
        utc_dt = naive_dt.replace(tzinfo=timezone.utc)
    decimal_hour = utc_dt.hour + utc_dt.minute / 60.0 + utc_dt.second / 3600.0
    return decimal_hour, utc_dt


def _julday_from_utc(utc_dt) -> float:
    """Julian Day from a UTC datetime — date and time both come from the UTC instant.

    Using the local calendar date with the UTC decimal hour is off by exactly 24 h
    whenever the rotation crosses midnight (e.g. 00:30 Europe/Berlin → 22:30 UTC on
    the previous day), which moves the Moon by roughly 13° (CR-01).
    """
    decimal_hour = utc_dt.hour + utc_dt.minute / 60.0 + utc_dt.second / 3600.0
    return julday(utc_dt.year, utc_dt.month, utc_dt.day, decimal_hour)


def _utc_julian_day(birth_data: dict) -> float:
    """Julian Day on the UTC time base — the single time reference for positions (D-21)."""
    _decimal_hour, utc_dt = _birth_time_utc(birth_data)
    return _julday_from_utc(utc_dt)


def _build_chart_from_birth_data(birth_data: dict) -> Chart:
    """Build a Chart instance from a birth data dict.

    Args:
        birth_data: dict with year, month, day, hour, minute, second, timezone, latitude, longitude

    Returns:
        Chart instance with populated planets, houses, and metadata.

    Raises:
        ValueError: If the birth date fields are incomplete.
    """
    missing = _missing_birth_fields(birth_data)
    if missing:
        raise ValueError(f"Unvollständige Geburtsdaten: {', '.join(missing)} fehlt")
    timezone = birth_data['timezone']
    latitude = birth_data['latitude']
    longitude = birth_data['longitude']

    app_config.init_swisseph_path()

    decimal_hour, utc_dt = _birth_time_utc(birth_data)

    jd = _julday_from_utc(utc_dt)

    chart = Chart()
    chart.first = ''
    chart.last = ''
    chart.city = ''
    chart.country = ''
    chart.region = ''
    chart.latitud = latitude
    chart.longitud = longitude
    chart.zone = timezone or 'UTC'
    chart.date = utc_dt.strftime('%Y-%m-%dT%H:%M:%S%zUTC')

    from app.services.planet_positions import calculate_api_planet_longitudes
    chart.planets = calculate_api_planet_longitudes(jd, _calc_ut, epheflag=4)
    chart.houses = houses(jd, latitude, longitude) or chart.calc(
        (utc_dt.year, utc_dt.month, utc_dt.day, decimal_hour),
        type('loc', (), {'latdec': latitude, 'longdec': longitude, 'zone': timezone or 'UTC'})(),
        4
    )[1]
    return chart
