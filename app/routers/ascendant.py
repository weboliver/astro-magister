"""Public ascendant endpoint — computes ascendant sign via Swiss Ephemeris."""
from fastapi import APIRouter, HTTPException, Query
from app.services.ephemeris import julday, houses
from app.static.zodiac_names import get_zodiac_name
from app.services.tz_conversion import local_wall_to_utc

router = APIRouter(tags=["ascendant"])


@router.get("/ascendant")
def get_ascendant(
    birth_year: int = Query(...),
    birth_month: int = Query(...),
    birth_day: int = Query(...),
    birth_hour: float = Query(12.0),
    birth_minute: float = Query(0),
    birth_second: int = Query(0),
    birth_timezone: str = Query("UTC"),
    birth_latitude: float = Query(0.0),
    birth_longitude: float = Query(0.0),
):
    """Public — compute ascendant sign from birth data via Swiss Ephemeris."""
    from datetime import datetime, timezone

    naive_dt = datetime(birth_year, birth_month, birth_day, int(birth_hour), int(birth_minute), birth_second)
    try:
        utc_dt = local_wall_to_utc(naive_dt, birth_timezone)
    except (ValueError, OverflowError):
        utc_dt = naive_dt.replace(tzinfo=timezone.utc)
    decimal_hour = utc_dt.hour + utc_dt.minute / 60.0 + utc_dt.second / 3600.0

    jd = julday(utc_dt.year, utc_dt.month, utc_dt.day, decimal_hour)
    h = houses(jd, birth_latitude, birth_longitude)
    if not h or len(h) < 1:
        raise HTTPException(status_code=400, detail="Could not compute houses")
    asc_sign_idx = int(h[0] / 30) % 12
    return {"ascendant_sign_index": asc_sign_idx, "ascendant_sign": get_zodiac_name(asc_sign_idx)}
