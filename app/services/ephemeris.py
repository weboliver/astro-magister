from pysw import (
    julday,
    revjul,
    sidtime,
    calc,
    calc_ut,
    calc_ut_with_speed,
    houses,
    planets,
    delta,
    fixstar as _pysw_fixstar,
    setpath,
    clear_calc_cache,
    swe_houses,
)

__all__ = [
    "julday",
    "revjul",
    "sidtime",
    "calc",
    "calc_ut",
    "calc_ut_with_speed",
    "houses",
    "koch_houses",
    "planets",
    "delta",
    "fixstar",
    "setpath",
    "clear_calc_cache",
]


def koch_houses(jd: float, latitude: float, longitude: float) -> list[float] | None:
    """Koch-Häuser mit Status; ``None`` bei ungültigem Ergebnis (D-03).

    Der Wrapper ``houses`` in ``pysw.py`` verwirft den Status von
    ``swe_houses``: nördlich des Polarkreises liefert er Ersatzspitzen, die wie
    echte Häuser aussehen. Deshalb hier der direkte Aufruf mit Hauskennung
    ``ord('K')``; ein negativer Status bedeutet ungültige Häuser.
    """
    status, cusps = swe_houses(jd, latitude, longitude, ord('K'))
    if status < 0:
        return None
    return list(cusps)


# SE_MAX_STNAME (ext/ext64/swephexp.h): the buffer size the C library expects for a star name.
_STAR_NAME_BUFFER = 256


def fixstar(star: str, jd: float, epheflag: int = 4):
    """Calculate a fixed star position without overflowing the name buffer.

    ``swe_fixstar_ut`` writes the full catalogue name back into its input string ("torc" becomes
    "Torcularis Septentrionalis,omiPsc"), but the SWIG binding only allocates ``len(star) + 1``
    bytes. A short search term therefore corrupts the heap and can kill the API process. Padding
    with spaces makes the buffer large enough; the library strips whitespace from the search name.

    Args:
        star: Star name, Bayer designation (",alCMa") or sequential number.
        jd: Julian day (UT).
        epheflag: Swiss Ephemeris flag (4 = Moshier).

    Returns:
        Tuple of (flag, catalogue name, coordinates, error text) as returned by ``pysw.fixstar``.
    """
    flag, name, coords, error = _pysw_fixstar(star.ljust(_STAR_NAME_BUFFER), jd, epheflag)
    return flag, name.rstrip(), coords, error


# Try to set Swiss Ephemeris path to local resources directories if available.
from pathlib import Path
import logging

logger = logging.getLogger(__name__)

try:
    repo_root = Path(__file__).resolve().parents[1].parent
    candidates = [repo_root / "resources", repo_root / "astronex" / "resources"]
    for c in candidates:
        if c.exists() and c.is_dir():
            try:
                setpath(str(c))
                # G-50-01: the calculation cache is keyed on (jd, planet, epheflag) only —
                # the path is not part of it and failures are cached too. Every path change
                # therefore has to discard the cache, here right after the import-time setpath.
                clear_calc_cache()
                break
            except Exception as e:
                logger.debug(f"Failed to set Swiss Ephemeris path to {c}: {e}")
except Exception as e:
    logger.debug(f"Failed to initialize Swiss Ephemeris paths: {e}")
