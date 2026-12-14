from typing import Optional
from pathlib import Path
from urllib.parse import unquote, urlparse
import os
import logging

logger = logging.getLogger(__name__)

try:
    from dotenv import dotenv_values
except Exception:
    dotenv_values = None

from app.services.ephemeris import setpath, clear_calc_cache

EPHE_PATH: Optional[str] = None

ACCESS_TOKEN_EXPIRE_MINUTES: int = 60

allsettings = {}

repo_root = Path(__file__).resolve().parent.parent
global env_path
env_path = repo_root / ".env"

def _read_env_file() -> dict:
    if dotenv_values:
        return {k: v for k, v in dotenv_values(get_env_path()       ).items() if k}
    if not get_env_path().exists():
        return {}
    data = {}
    for line in get_env_path().read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        data[key.strip()] = value.strip().strip('"').strip("'")
    return data


def get_env_settings(exclude_keys: Optional[set] = None) -> dict:
    exclude = exclude_keys or set()
    raw = _read_env_file()
    if DEBUG:
        sensitive_keys = {'SECRET_KEY', 'API_KEY', 'MISTRAL_API_KEY', 'DB_PASSWORD', 'ADMIN_PASSWORD', 'TURNSTILE_SECRET_KEY', 'TURNSTILE_VERIFY_URL'}
        redacted = {k: '***REDACTED***' if k in sensitive_keys else v for k, v in raw.items()}
        logger.debug(f"Env settings loaded: {redacted}")
    settings = {}
    for key in raw:
        if key in exclude:
            continue
        settings[key] = os.getenv(key, raw.get(key))
    return settings

def get_all_env_settings() -> dict:
    raw = _read_env_file()
    if not allsettings:
        for key in raw:
            allsettings[key] = os.getenv(key, raw.get(key))
    return allsettings


def get_env_setting(key: str) -> Optional[str]:
    """Return a single value from the merged env/table data."""
    settings = get_all_env_settings()
    if key in settings:
        return settings[key]
    return os.getenv(key, "")


_STORE_URL_SCHEME_ALIASES = {"valkey": "redis", "valkeys": "rediss"}


def get_store_url() -> str:
    """Return the resolved store URL — the ONE place that reads ``VALKEY_URL``.

    ``VALKEY_URL`` is the only source (D-09: the pre-Valkey variable name is deliberately
    not read as a fallback). The value is whitespace-trimmed; an empty result is the
    documented local mode (``""``), not an error and not a 503. redis-py accepts only
    ``redis://``, ``rediss://`` and
    ``unix://`` and raises ``ValueError`` for anything else *before* any I/O (measured in
    the api container, redis 8.1.0), so ``valkey://``/``valkeys://`` are rewritten to
    ``redis://``/``rediss://`` (D-08). ``auth_store.call()`` does not catch that error —
    it would escape as an unhandled 500 on every authenticated path (T-58-01).

    IN-02: the scheme comparison is case-insensitive. ``VALKEY://`` (or any mixed
    spelling) from an operator ``.env`` is the same alias — a case-sensitive lookup let it
    through unchanged and redis-py raised ``ValueError`` on every auth path. Only the
    scheme is lowercased; ``rest`` stays byte-identical so host and path keep their case.
    """
    raw = (get_env_setting("VALKEY_URL") or "").strip()
    if not raw:
        return ""
    scheme, sep, rest = raw.partition("://")
    aliased = _STORE_URL_SCHEME_ALIASES.get(scheme.lower()) if sep else None
    if aliased is not None:
        return f"{aliased}://{rest}"
    return raw


def get_env_path() -> Path:
    """Expose the resolved .env file Path used throughout this module."""
    return env_path


def _parse_bool(value: Optional[str], default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")


MIN_SECRET_KEY_LENGTH = 32
# Shipped verbatim in .env.example (D-01). It must not start production; it is rejected with
# its own message before the length check runs.
PLACEHOLDER_SECRET_KEY = "CHANGE_ME"
# Placeholder of older .env.example copies: long enough for the length check, so an existing
# .env copied from it must still be caught.
LEGACY_PLACEHOLDER_SECRET_KEY = "replace-this-with-a-secure-random-key"
_PLACEHOLDER_SECRET_KEYS = frozenset(
    key.lower() for key in (PLACEHOLDER_SECRET_KEY, LEGACY_PLACEHOLDER_SECRET_KEY)
)
_SECRET_KEY_GENERATE_HINT = (
    'Generate one with: python -c "import secrets; print(secrets.token_hex(32))"'
)


def secret_key_problem(key: Optional[str]) -> Optional[str]:
    """Say what is wrong with ``key``, or None when it is usable.

    Only the length is reported - the value itself never appears in the message (T-54-10).
    Placeholders (current and legacy .env.example) are rejected first, compared after
    ``strip()`` and case-insensitively (D-01, D-10, T-54-11).

    R-04: one normalized value is used for the placeholder comparison *and* for the
    length check. Measuring ``len()`` on the raw value let a 30-character key with two
    leading and trailing spaces pass the 32-character threshold.
    """
    normalized = (key or "").strip()
    if normalized.lower() in _PLACEHOLDER_SECRET_KEYS:
        return (
            "SECRET_KEY is still the placeholder from .env.example. "
            + _SECRET_KEY_GENERATE_HINT
        )
    length = len(normalized)
    if length >= MIN_SECRET_KEY_LENGTH:
        return None
    return (
        f"SECRET_KEY is missing or too short: at least {MIN_SECRET_KEY_LENGTH} "
        f"characters required, got {length}. " + _SECRET_KEY_GENERATE_HINT
    )


def _url_password(database_url: Optional[str]) -> Optional[str]:
    """Return the password component of ``database_url``, or None when it has none.

    IN-01: the placeholder check has to look at the credential that is actually used, not
    at the whole URL string. Parsing separates scheme, userinfo, host and path, so a host
    or database whose name merely *contains* the placeholder no longer aborts the start.
    An unparsable URL yields None here; the caller keeps its own rules for that case.
    """
    raw = (database_url or "").strip()
    if not raw:
        return None
    try:
        password = urlparse(raw).password
    except ValueError:
        return None
    if not password:
        return None
    return unquote(password)


def db_password_problem(
    db_password: Optional[str],
    database_url: Optional[str],
) -> Optional[str]:
    """Say what is wrong with the database credentials, or None when they are usable.

    R-05: ``DB_PASSWORD=CHANGE_ME`` is the placeholder from ``.env.example`` and must
    never start the process - the database port is published. A set ``DATABASE_URL``
    without a placeholder wins (``scripts/test-db.sh`` and the container migration set
    one without ``DB_PASSWORD``); a placeholder inside the *URL password* is the effective
    credential and is rejected just the same. The message names the variable and the
    way out, never a value.

    IN-01: both comparisons are exact matches on the normalized credential. The previous
    substring test over the whole URL mistook a host or database named e.g.
    ``exchange_metrics`` for a placeholder and made the API unstoppable in every mode.
    """
    placeholder = PLACEHOLDER_SECRET_KEY.lower()
    password_placeholder = (db_password or "").strip().lower() == placeholder
    url_placeholder = (_url_password(database_url) or "").strip().lower() == placeholder
    if not (password_placeholder or url_placeholder):
        return None
    if (database_url or "").strip() and not url_placeholder:
        return None
    return (
        "DB_PASSWORD is still the placeholder from .env.example. "
        "docker/build.sh creates a .env on a fresh checkout; otherwise set DB_PASSWORD "
        "yourself. The value is never printed."
    )


DEBUG = _parse_bool(get_env_setting("DEBUG"), False)
SECRET_KEY = get_env_setting("SECRET_KEY")

_secret_key_issue = secret_key_problem(SECRET_KEY)
if _secret_key_issue:
    if not DEBUG:
        raise ValueError(_secret_key_issue)
    logger.warning("%s Insecure, acceptable only in DEBUG mode.", _secret_key_issue)

# R-05 (user decision 2026-11-26): the DB placeholder aborts the start in every mode,
# DEBUG included. A placeholder-free DATABASE_URL still wins (see db_password_problem).
_db_password_issue = db_password_problem(
    get_env_setting("DB_PASSWORD"),
    get_env_setting("DATABASE_URL"),
)
if _db_password_issue:
    raise ValueError(_db_password_issue)

API_KEY = get_env_setting("API_KEY")
EPHE_PATH = get_env_setting("EPHEMERIS_PATH")
DISABLE_AI = _parse_bool(get_env_setting("DISABLE_AI"), False)
BYPASS_CAPTCHA = _parse_bool(get_env_setting("BYPASS_CAPTCHA"), False)

# Provider selection (per D-04)
CHAT_PROVIDER = get_env_setting("CHAT_PROVIDER") or "perplexity"

# Mistral AI configuration (per D-11) — added alongside existing PERPLEXITY_* vars
MISTRAL_API_KEY = get_env_setting("MISTRAL_API_KEY")
MISTRAL_CACHE_TTL = int(get_env_setting("MISTRAL_CACHE_TTL") or 7 * 24 * 3600)
MISTRAL_CACHE_MAXSIZE = int(get_env_setting("MISTRAL_CACHE_MAXSIZE") or 256)

logger.info(
    "Chat provider configured: %s (set CHAT_PROVIDER env var to change)",
    CHAT_PROVIDER,
)

def init_swisseph_path() -> None:
    """Initialize Swiss Ephemeris search path.

    Tries in order:
    - Environment variable SWISS_EPHE_PATH
    - Project path astronex/resources
    - Project root directory
    Sets module-level EPHE_PATH if successfully configured.
    """
    global EPHE_PATH
    candidates: list[str] = []
    env = os.environ.get("SWISS_EPHE_PATH")
    if env:
        candidates.append(env)
    base = Path(__file__).resolve().parent.parent
    candidates.append(str(base / "astronex" / "resources"))
    # Also consider a top-level `resources` directory in the project root
    candidates.append(str(base / "resources"))
    candidates.append(str(base))

    for p in candidates:
        try:
            p_path = Path(p)
            has_stars = p_path.joinpath("sefstars.txt").exists()
            # Accept the candidate if it explicitly contains sefstars.txt
            # or if the path exists and is a directory (useful for project resources)
            if has_stars or (p_path.exists() and p_path.is_dir()) or p == env:
                setpath(str(p_path))
                # G-50-01: the retry in calculate_api_planet_entries runs only after this
                # call; without the clear it would return the cached failure of the previous
                # path for the same julian day (the cache key has no path component).
                clear_calc_cache()
                EPHE_PATH = str(p_path)
                break
        except Exception:
            continue
