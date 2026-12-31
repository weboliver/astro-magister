import os as _os

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from pathlib import Path
import datetime
from contextlib import asynccontextmanager
from time import perf_counter
import asyncio
import logging

try:
    from dotenv import load_dotenv
except Exception:
    load_dotenv = None

repo_root = Path(__file__).resolve().parent.parent
env_path = repo_root / ".env"
env_example = repo_root / ".env.example"
if not env_path.exists():
    raise RuntimeError(
        f"Missing .env file at {env_path}. Run docker/build.sh once — it creates the .env "
        f"with generated secrets. A hand copy of {env_example} keeps the CHANGE_ME "
        "placeholders and fails the startup check."
    )
if load_dotenv:
    load_dotenv(env_path)

from app import config as app_config
from app.version import APP_VERSION
from app.services.auth_security import _is_placeholder_secret
from app.routers.date_time import router as date_time_router
from app.routers.positions import router as positions_router
from app.routers.houses import router as houses_router
from app.routers.ascendant import router as ascendant_router
from app.routers.fixed_stars import router as fixed_stars_router
from app.routers.solar import router as solar_router
from app.routers.age_points import router as age_points_router, public_router as age_points_public_router
from app.routers.horoscope import router as horoscope_router
from app.routers.nodes import router as nodes_router
from app.routers.synastry import router as synastry_router
from app.routers.theme import router as theme_router, public_router as theme_public_router
from app.routers.glyphs import router as glyphs_router
from app.routers.transits import router as transits_router
from app.routers.combin_transits import router as combin_transits_router
from app.routers.chart_data import router as chart_data_router
from app.routers.auth import router as auth_router
from app.routers.locations import router as locations_router
from app.routers.timezone import router as timezone_router
from app.routers.persons import router as persons_router
from app.routers.cache import router as cache_router
from app.routers.wiki import router as wiki_router, public_router as wiki_public_router
from app.routers.seo import router as seo_router
from app.routers.covers import router as covers_router
from app.routers.interpretations import router as interpretations_router
from app.services.performance import PerformanceMonitor
from app.services.db_init import DB_INIT_FAILED, bootstrap_report_path, init_users_db


def _configure_logging() -> logging.Logger:
    level_name = (app_config.get_env_setting("LOG_LEVEL") or "INFO").upper()
    level = getattr(logging, level_name, None)
    if not isinstance(level, int):
        level = logging.INFO

    root_logger = logging.getLogger()
    if not root_logger.handlers:
        logging.basicConfig(level=level)
    root_logger.setLevel(level)

    for logger_name in ("app", "uvicorn", "uvicorn.error", "uvicorn.access"):
        logging.getLogger(logger_name).setLevel(level)

    # Enable access logging to stdout for docker visibility
    logging.getLogger("uvicorn.access").setLevel(logging.INFO)

    return logging.getLogger("uvicorn.error")

@asynccontextmanager
async def lifespan(app: FastAPI):
    # set application paths used across legacy and API components
    repo_root = Path(__file__).resolve().parent.parent
    app.appath = str(repo_root)
    # Use a per-user home directory for writable DBs (default ~/.astronex)
    home_dir = Path.home().joinpath('.astronex')
    home_dir.mkdir(parents=True, exist_ok=True)
    app.home_dir = str(home_dir)
    # initialize Swiss Ephemeris path and SQLAlchemy schema at startup
    app_config.init_swisseph_path()
    try:
        app.state.db_init_report = await init_users_db()
    except Exception as e:
        # WR-05/IN-03: /health is public; expose the stable code only, details go to the
        # log. This handler covers every failure that is *not* the admin bootstrap —
        # alembic, role seeding, the connection — so the code must not claim the
        # bootstrap failed.
        app.state.db_init_report = [DB_INIT_FAILED]
        LOGGER.warning(f"Database initialization failed: {e}")
    # Refresh glyph cache with DB accent colors
    try:
        from app.routers.glyphs import refresh_glyph_cache
        refresh_glyph_cache()
        LOGGER.info("Glyph cache warmed with DB colors")
    except Exception as e:
        LOGGER.warning(f"Glyph cache refresh failed (non-fatal): {e}")

    # D-18: täglicher Cleanup-Sweep (leere Profile 1 Monat, Audit-Log 3 Monate,
    # abgelaufene Refresh-Token). Ein Task pro Worker; der Postgres-Advisory-Lock
    # entscheidet, welcher Worker tatsächlich aufräumt, und die Startverzögerung hält den
    # Sweep aus dem Startpfad der vier gleichzeitig hochfahrenden Worker. Fehler im Sweep
    # sind nicht fatal (der Task loggt sie und läuft weiter). ASTRONEX_CLEANUP_ENABLED=0
    # schaltet ihn ohne Rebuild ab; der Import bleibt lokal wie beim Glyph-Cache daneben.
    cleanup_stop = None
    cleanup_task = None
    try:
        from app.services import retention
        if retention.cleanup_enabled():
            cleanup_stop = asyncio.Event()
            cleanup_task = asyncio.create_task(retention.sweep_loop(cleanup_stop))
            LOGGER.info("Cleanup sweep scheduled (start delay %ss)", retention.CLEANUP_START_DELAY_SECONDS)
        else:
            LOGGER.info("Cleanup sweep disabled via ASTRONEX_CLEANUP_ENABLED")
    except Exception as e:
        LOGGER.warning(f"Cleanup sweep not started (non-fatal): {e}")

    # ensure country translations use German labels in the UI
    try:
        from app.services.astro_env import install_country_translations
        install_country_translations('de')
    except Exception as e:
        LOGGER.debug(f"Country translations not available: {e}")
    print(f"INIT Done in: {home_dir}")
    try:
        yield
    finally:
        # D-18: Sweep sauber beenden — Stop-Signal setzen, Task abbrechen und auf ihn
        # warten (return_exceptions=True), damit beim Shutdown kein Task hängen bleibt.
        if cleanup_task is not None:
            cleanup_stop.set()
            cleanup_task.cancel()
            await asyncio.gather(cleanup_task, return_exceptions=True)

# Create FastAPI app with lifespan handler
app = FastAPI(
    title="Astronex API",
    description="Ephemeris and astrological calculations using Swiss Ephemeris 2025",
    version=APP_VERSION,
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)
cors_origins_env = app_config.get_env_setting("CORS_ORIGINS")
cors_origins_list = [o.strip() for o in cors_origins_env.split(",")] if cors_origins_env else []
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins_list,
    allow_credentials=bool(cors_origins_list),
    allow_methods=["*"],
    allow_headers=["*"],
)
performance_monitor = PerformanceMonitor()
app.state.performance_monitor = performance_monitor
LOGGER = _configure_logging()
# Ensure app paths exist before initializing DB at import time (supports TestClient)
repo_root = Path(__file__).resolve().parent.parent
app.appath = str(repo_root)
# Default writable home dir for charts/custom locations
home_dir = Path.home().joinpath('.astronex')
home_dir.mkdir(parents=True, exist_ok=True)
app.home_dir = str(home_dir)
app.config_file = 'cfg.ini'
app.version = APP_VERSION

turnstile_secret = app_config.get_env_setting("TURNSTILE_SECRET_KEY")
if _is_placeholder_secret(turnstile_secret):
    if not app_config.DEBUG:
        raise ValueError(
            "Turnstile configuration error: TURNSTILE_SECRET_KEY is a placeholder. "
            "Set a valid key or set DEBUG=true for development."
        )
    LOGGER.warning("Turnstile: using placeholder secret - captcha disabled in dev mode")

@app.middleware("http")
async def log_requests(request: Request, call_next):
    import sys
    start = perf_counter()
    response = await call_next(request)
    elapsed = perf_counter() - start
    log_level = app_config.get_env_setting("LOG_LEVEL") or "INFO"
    if log_level.upper() == "DEBUG":
        sys.stdout.write(f"{request.method} {request.url.path} -> {response.status_code} {elapsed*1000:.1f}ms\n")
        sys.stdout.flush()
    performance_monitor.record(request.url.path, elapsed)
    response.headers["X-Astronex-Process-Time"] = f"{elapsed:.6f}s"
    loop = asyncio.get_running_loop()
    loop.call_soon(LOGGER.info, "performance %s %.3fms", request.url.path, elapsed * 1000)
    return response
# Include routers
app.include_router(date_time_router)
app.include_router(positions_router)
app.include_router(houses_router)
app.include_router(ascendant_router)
app.include_router(fixed_stars_router)
app.include_router(solar_router)
app.include_router(age_points_router)
app.include_router(age_points_public_router)
app.include_router(horoscope_router)
app.include_router(nodes_router)
app.include_router(synastry_router)
app.include_router(transits_router)
app.include_router(combin_transits_router)
app.include_router(chart_data_router)
app.include_router(auth_router)
app.include_router(locations_router)
app.include_router(timezone_router)
app.include_router(persons_router)
app.include_router(cache_router)
app.include_router(wiki_router)
app.include_router(wiki_public_router)
app.include_router(seo_router)
app.include_router(covers_router)
app.include_router(theme_router)
app.include_router(theme_public_router)
app.include_router(glyphs_router)
app.include_router(interpretations_router)

@app.get("/", tags=["root"])
def read_root():
    return {
        "name": "Astro-Magister API",
        "version": APP_VERSION,
        "description": "Ephemeris and astrological calculations"}

@app.get("/health", tags=["system"])
def health_check(request: Request):
    font_ok = False
    try:
        from app.services.glyph_renderer import get_font_path
        font_path = get_font_path()
        font_ok = _os.path.exists(font_path) and _os.access(font_path, _os.R_OK)
    except Exception:
        pass

    # Bootstrap report (Phase 54.2, PR-03): app.state is per worker, so /health must also
    # read the shared report file. The file is the cross-worker bootstrap truth and is
    # read first; the per-worker state follows because it alone carries a worker's own
    # init failure (``db_init_failed``, IN-03) — that code never reaches the file, so
    # treating the state as a mere OSError fallback would hide a failed ``alembic
    # upgrade`` behind any report an earlier worker had written (Plan-Review K-07). Both
    # sources are united, order preserved, duplicates removed. The getattr keeps a
    # TestClient without lifespan at "ok"; a missing or unreadable file contributes
    # nothing.
    report_lines: list[str] = []
    try:
        with open(bootstrap_report_path(), encoding="utf-8") as handle:
            for raw_line in handle:
                text = raw_line.strip()
                if text and text not in report_lines:
                    report_lines.append(text)
    except OSError:
        pass
    state_report = getattr(request.app.state, "db_init_report", None) or []
    for line in state_report:
        text = str(line).strip()
        if text and text not in report_lines:
            report_lines.append(text)

    warnings: list[str] = []
    if not font_ok:
        warnings.append("Astro-Nex.ttf font not accessible — glyph PNGs will not render")
    warnings.extend(report_lines)

    response = {
        "status": "ok" if not warnings else "degraded",
        "timestamp": datetime.datetime.now().isoformat(),
        "version": APP_VERSION,
    }
    if font_ok:
        response["font_accessible"] = True
    if warnings:
        response["warnings"] = warnings
    return response
