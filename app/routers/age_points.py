from datetime import datetime
import asyncio
import json
import logging
import math
import re

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from typing import List, Optional
from pathlib import Path
import app.config as app_config
from app.schemas.age_points import *
from app.services.ephemeris import julday, houses, calc
from app.services.astro_env import Chart
from app.services.tz_conversion import utc_julday_components
from app.routers.transits import TransitRequest, DateObject, Location, transits
from app.services import prompts
from app.services.providers import get_chat_provider
from app.services.perplexity import append_additional_question
from app.services import auth as auth_service
from app.routers.auth import _get_user_from_request, require_authenticated_user
from app.routers._sse_utils import STREAM_ERROR_DETAIL, _save_stream_result_sync, iter_with_thinking_status, missing_chart_data_event, stream_error_event
from app.services.auth_security import build_ai_rate_limit_error_detail, check_ai_rate_limit, get_client_ip, log_auth_event
from app.db.session import get_session
from app.services import interpretation_store as _istore
from app.schemas.interpretations import InterpretationCreate, MessageCreate as InterpMessageCreate

# Protected router (requires authentication for most age-points endpoints)
router = APIRouter(tags=["age-points"], dependencies=[Depends(require_authenticated_user)])
# Public router for endpoints that must not require authentication (static graphics, etc.)
public_router = APIRouter()

logger = logging.getLogger(__name__)

AGE_POINTS_SYSTEM_PROMPT = "age_points"


def _resolve_role_name_for_age_points(request: Request, payload: AgePointsRequest) -> str:
    """Resolve the role name for age points interpretation based on user and person.

    Args:
        request: The FastAPI request object.
        payload: The AgePointsRequest containing person_id.

    Returns:
        The role name string (e.g., "Laie", "Fortgeschritten", "Experte").
    """
    user = _get_user_from_request(request)
    if not user:
        return "Laie"
    return auth_service.get_role_name_for_subject(user['id'], getattr(payload, 'person_id', None))

AGE_POINT_PREFIX_TRANSLATIONS = {
    "Cc ": "Bewusstseinszentrum / Haus: ",
    "CC ": "Bewusstseinszentrum / Haus: ",
    "Pi ": "Persoenlichkeitsintegration / Haus: ",
    "PI ": "Persoenlichkeitsintegration / Haus: ",
    "Pr ": "Projektion / Haus: ",
    "PR ": "Projektion / Haus: ",
}

AGE_POINT_TERM_TRANSLATIONS = {
    "cuad": "Quadrat",
    "opos": "Opposition",
    "conj": "Konjunktion",
    "trig": "Trigon",
    "sext": "Sextil",
    "cc": "Bewusstseinszentrum",
    "pi": "Persoenlichkeitsintegration",
    "pr": "Projektion",
}

AGE_POINT_PLANET_TRANSLATIONS = {
    "north node": "Mondknoten",
    "south node": "Suedknoten",
    "node": "Mondknoten",
    "sun": "Sonne",
    "moon": "Mond",
    "mercury": "Merkur",
    "venus": "Venus",
    "mars": "Mars",
    "jupiter": "Jupiter",
    "saturn": "Saturn",
    "uranus": "Uranus",
    "neptune": "Neptun",
    "pluto": "Pluto",
    "lilith": "Lilith",
    "chiron": "Chiron",
}


def _sse_event(event: str, data: dict) -> str:
    """Format a Server-Sent Events message.

    Args:
        event: The event type string.
        data: The data dictionary to serialize as JSON.

    Returns:
        A formatted SSE string with event and data fields.
    """
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _translate_age_point_text(value: Optional[str]) -> str:
    """Translate German age point terms and planet names to German.

    Args:
        value: The text string to translate.

    Returns:
        The translated text with German terms and planet names.
    """
    if not value:
        return ""

    translated = str(value)
    for short, full in AGE_POINT_PREFIX_TRANSLATIONS.items():
        translated = translated.replace(short, full)

    for short, full in AGE_POINT_TERM_TRANSLATIONS.items():
        translated = re.sub(rf"\b{re.escape(short)}\b", full, translated, flags=re.IGNORECASE)

    for short, full in AGE_POINT_PLANET_TRANSLATIONS.items():
        translated = re.sub(rf"\b{re.escape(short)}\b", full, translated, flags=re.IGNORECASE)

    translated = re.sub(r"\s{2,}", " ", translated).strip()
    return translated


def _normalize_age_point(point):
    """Normalize an age point to a consistent dictionary format with translated text.

    Args:
        point: An age point as either a dict or object with day, mon, year, lab, cl fields.

    Returns:
        A normalized dictionary with translated labels and descriptions.
    """
    if isinstance(point, dict):
        normalized = dict(point)
    else:
        normalized = {
            "day": getattr(point, "day", None),
            "mon": getattr(point, "mon", None),
            "year": getattr(point, "year", None),
            "lab": getattr(point, "lab", ""),
            "cl": getattr(point, "cl", ""),
        }

    normalized["lab"] = _translate_age_point_text(normalized.get("lab"))
    normalized["cl"] = _translate_age_point_text(normalized.get("cl"))
    return normalized


def _normalize_age_points(age_points):
    """Normalize a list of age points.

    Args:
        age_points: A list of age point objects or dictionaries.

    Returns:
        A list of normalized age point dictionaries.
    """
    return [_normalize_age_point(point) for point in age_points or []]


def _build_plan_from_planets(planets_list):
    """Build a sorted planet plan from a list of planet positions.

    Args:
        planets_list: List of planet longitude degrees.

    Returns:
        A list of dicts with 'degree' (0-360) and 'ix' (index), sorted by degree.
    """
    plan = []
    for ix, deg in enumerate(planets_list):
        plan.append({"degree": deg % 360.0, "ix": ix})
    plan = sorted(plan, key=lambda p: p["degree"])
    return plan


def _compute_utc_components(request: AgePointsRequest) -> tuple[int, int, int, float]:
    """UTC-Datum und UTC-Dezimalstunde als Paar (WR-07); unbekannte Zone -> lokal (D-07).

    Args:
        request: The AgePointsRequest with year, month, day, hour, minute, second, timezone.

    Returns:
        Tuple ``(utc_year, utc_month, utc_day, decimal_hour)``.
    """
    utc_year, utc_month, utc_day, decimal_hour = utc_julday_components(
        request.year, request.month, request.day,
        request.hour, request.minute, request.second,
        getattr(request, 'timezone', None),
    )
    return utc_year, utc_month, utc_day, decimal_hour


def _compute_decimal_hour(request: AgePointsRequest) -> float:
    """Compute decimal hour from request (Rueckwaerts-kompatibler Wrapper)."""
    return _compute_utc_components(request)[3]


def _compute_age_points_planets(jd: float):
    """Compute planetary positions for age points calculation using Swiss Ephemeris.

    Args:
        jd: Julian day number for the birth date.

    Returns:
        A list of 13 planet longitudes (Sun through Pluto, Node, Lilith, Chiron).

    Raises:
        HTTPException: If planet calculation fails.
    """
    from app import config as app_config

    # API/Chart order: Sun..Pluto, Node, Lilith, Chiron
    # Keep canonical API order so labels in age-point lists are not swapped.
    ephe_map = {
        0: 0,
        1: 1,
        2: 2,
        3: 3,
        4: 4,
        5: 5,
        6: 6,
        7: 7,
        8: 8,
        9: 9,
        10: 10,
        11: 13,
        12: 15,
    }
    result = []
    for idx in range(13):
        ephe_id = ephe_map.get(idx, idx)
        s, lon_val, err = calc(jd, ephe_id, 4)
        if s < 0 and ephe_id == 15:
            try:
                app_config.init_swisseph_path()
                s, lon_val, err = calc(jd, ephe_id, 4)
            except Exception:
                pass
        if s < 0 and idx in (11, 12) and ephe_id != idx:
            try:
                s, lon_val, err = calc(jd, idx, 4)
            except Exception:
                pass
        if s < 0:
            logger.error("Berechnung eines Planeten fehlgeschlagen (Index %s): %s", idx, err)
            raise HTTPException(status_code=500, detail="Ein Planet konnte nicht berechnet werden.")
        result.append(lon_val)
    return result


def _prepare_age_points_chart(request: AgePointsRequest) -> Chart:
    """Prepare a Chart object for age points calculation from the request.

    Args:
        request: The AgePointsRequest with birth date, time, and location.

    Returns:
        A Chart object populated with planets and houses.
    """
    ut_year, ut_month, ut_day, _decimal_hour = _compute_utc_components(request)
    jd = julday(ut_year, ut_month, ut_day, _decimal_hour)
    pls = _compute_age_points_planets(jd)
    if not pls or len(pls) < 13:
        raise HTTPException(status_code=500, detail="Fehler beim Berechnen der Planeten")
    houses_list = houses(jd, request.latitude, request.longitude) or [None] * 12
    chart = Chart()
    chart.planets = pls[:]
    chart.houses = houses_list[:]
    chart.date = f"{request.year:04d}-{request.month:02d}-{request.day:02d}T{request.hour:02d}:{request.minute:02d}"
    chart.latitud = request.latitude
    chart.longitud = request.longitude
    chart.zone = getattr(request, 'timezone', '')
    return chart


def _calculate_age_points(chart: Chart, request: AgePointsRequest):
    """Calculate age points based on the chart and request kind.

    Args:
        chart: The Chart object with planetary positions.
        request: The AgePointsRequest specifying the kind (radix, local, soul, nodal).

    Returns:
        A list of age points.

    Raises:
        HTTPException: If the kind is invalid.
    """
    if request.kind == "radix":
        plan = _build_plan_from_planets(chart.planets)
        return chart.calc_agep(plan, local=False)
    if request.kind == "local":
        plan = _build_plan_from_planets(chart.planets)
        return chart.calc_agep(plan, local=True)
    if request.kind == "soul":
        splan = chart.soulplan()
        plan = _build_plan_from_planets(splan)
        return chart.calc_agep(plan, local=False)
    if request.kind == "nodal":
        uplan = chart.urnodplan()
        plan = _build_plan_from_planets(uplan)
        return chart.calc_nodal_agep(plan)
    raise HTTPException(status_code=400, detail=f"Unbekannter kind: {request.kind}")


def _calculate_age_points_for_request(request: AgePointsRequest):
    """Calculate age points from an AgePointsRequest.

    Args:
        request: The AgePointsRequest with birth data and calculation parameters.

    Returns:
        A list of age points.

    Raises:
        HTTPException: If calculation fails.
    """
    chart = _prepare_age_points_chart(request)
    try:
        return _calculate_age_points(chart, request)
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Alterspunkte konnten nicht berechnet werden")
        raise HTTPException(status_code=500, detail="Die Alterspunkte konnten nicht berechnet werden.")


def _filter_age_points(age_points, target_year: Optional[int], target_month: Optional[int], target_day: Optional[int]):
    """Filter age points by optional year, month, and day.

    Args:
        age_points: List of age point dictionaries.
        target_year: Optional year to filter by.
        target_month: Optional month to filter by.
        target_day: Optional day to filter by.

    Returns:
        Filtered list of age points.
    """
    if target_year is None:
        return age_points

    try:
        year_value = int(target_year)
    except Exception:
        return age_points

    filtered = [ap for ap in age_points if int(ap.get('year', -1)) == year_value]

    if target_month is None or target_day is None:
        return filtered

    try:
        month_value = int(target_month)
        day_value = int(target_day)
    except Exception:
        return filtered

    exact_matches = [
        ap for ap in filtered
        if int(ap.get('mon', -1)) == month_value and int(ap.get('day', -1)) == day_value
    ]
    return exact_matches


def _build_transit_sections_for_summary(age_points, req: AgePointsRequest, http_request: Request):
    """Build transit sections for age points summary.

    Args:
        age_points: List of age points to get transits for.
        req: The original AgePointsRequest.
        http_request: The FastAPI request for auth and context.

    Returns:
        List of transit section strings for the summary.
    """
    if not age_points:
        return []

    def _point_value(point, key):
        if isinstance(point, dict):
            return point.get(key)
        try:
            return getattr(point, key)
        except Exception:
            return None

    sections = []
    birth_date = DateObject(
        year=req.year,
        month=req.month,
        day=req.day,
        hour=req.hour,
        minute=req.minute,
        second=req.second,
        timezone=req.timezone,
    )
    birth_location = Location(latitude=req.latitude, longitude=req.longitude)
    transit_location = Location(latitude=req.latitude, longitude=req.longitude)

    for age_point in age_points:
        try:
            transit_year = int(_point_value(age_point, "year"))
            transit_month = int(_point_value(age_point, "mon"))
            transit_day = int(_point_value(age_point, "day"))
        except Exception:
            continue

        transit_date = DateObject(
            year=transit_year,
            month=transit_month,
            day=transit_day,
            hour=12,
            minute=0,
            second=0,
            timezone=req.timezone,
        )
        transit_request = TransitRequest(
            birthday=birth_date,
            birth_location=birth_location,
            transitdate=transit_date,
            transit_location=transit_location,
        )

        aspects = []
        try:
            transit_response = transits(transit_request, http_request)
            aspects = transit_response.aspects or []
        except Exception:
            aspects = []

        date_label = f"{transit_day:02d}.{transit_month:02d}.{transit_year}"
        if not aspects:
            sections.append(f"Transite für {date_label}: Keine Aspekte verfügbar.")
            continue

        lines = []
        for idx, aspect in enumerate(aspects, start=1):
            left = aspect.get("transit_name") or aspect.get("p1_name") or "-"
            right = aspect.get("natal_name") or aspect.get("p2_name") or "-"
            asp = aspect.get("aspect") or "Aspect"
            orb_value = aspect.get("orb")
            try:
                orb = f"{float(orb_value):.2f}"
            except Exception:
                orb = "-"
            lines.append(f"{idx}. {asp}: {left} → {right} (Orb: {orb})")

        sections.append(f"Transite für {date_label}:\n" + "\n".join(lines))

    return sections


def _build_target_year_summary(age_points, target_year: Optional[int], transit_sections: Optional[List[str]] = None):
    """Build the AI summary prompt for age points interpretation.

    Args:
        age_points: List of age points.
        target_year: Optional target year for the interpretation.
        transit_sections: Optional list of transit sections to include.

    Returns:
        A prompt string for the AI interpretation.
    """
    if not age_points:
        return None
    parts = []
    for a in age_points:
        day = a.get("day")
        mon = a.get("mon")
        year = a.get("year")
        lab = _translate_age_point_text(a.get("lab") or a.get("label") or "")
        try:
            parts.append(f"{int(day):02d}.{int(mon):02d}.{int(year)}: {lab}")
        except Exception:
            parts.append(f"{day}.{mon}.{year}: {lab}")
    if target_year:
        header = f"Alterspunkte im Jahr {target_year}:\n"
    else:
        header = "Alterspunkt:\n"

    transit_block = ""
    if transit_sections:
        transit_block = "\n\nTransite:\n\n" + "\n\n".join(transit_sections)

    return header + "\n".join(parts) + transit_block + "\n"


def _build_age_points_response(req: AgePointsRequest, http_request: Request) -> AgePointsResponse:
    """Build the full AgePointsResponse with calculated points and summary prompt.

    Args:
        req: The AgePointsRequest with calculation parameters.
        http_request: The FastAPI request for auth context.

    Returns:
        An AgePointsResponse with age_points and summary prompt.
    """
    age_points = _calculate_age_points_for_request(req)
    filtered_points = _normalize_age_points(
        _filter_age_points(age_points, req.target_year, req.target_month, req.target_day)
    )

    transit_sections = None
    if filtered_points:
        transit_sections = _build_transit_sections_for_summary(filtered_points, req, http_request)

    summary_prompt = _build_target_year_summary(filtered_points, req.target_year, transit_sections)
    return AgePointsResponse(
        kind=req.kind,
        target_year=req.target_year,
        age_points=filtered_points,
        summary=summary_prompt,
    )


@router.post("/age-points", response_model=AgePointsResponse)
def get_age_points(req: AgePointsRequest, http_request: Request):
    """Calculate age points using Chart.calc_agep for the given birth chart.

    Args:
        req: AgePointsRequest with birth date, time, location, and kind (radix, local, soul, nodal).
        http_request: FastAPI request for authentication and context.

    Returns:
        AgePointsResponse with calculated age points and AI summary.
    """

    result = _build_age_points_response(req, http_request)
    if result.summary:
        try:
            user = _get_user_from_request(http_request)
            role_name = _resolve_role_name_for_age_points(http_request, req)
            summary_prompt = prompts.summary_prompt("age_points", result.summary, role_name)
            summary_prompt = append_additional_question(
                summary_prompt, getattr(req, 'additional_question', None)
            )
            provider = get_chat_provider(role_type=role_name)
            cached_summary = provider.get_cached(summary_prompt, AGE_POINTS_SYSTEM_PROMPT)
            if cached_summary is not None:
                result.summary = cached_summary
            else:
                rate_limit = check_ai_rate_limit(http_request, user_id=user['id'] if user else None, feature='age-points')
                if not rate_limit.allowed:
                    log_auth_event(
                        event_type='ai_rate_limited',
                        success=False,
                        username=user.get('username') if user else None,
                        user_id=user.get('id') if user else None,
                        ip_address=get_client_ip(http_request),
                        user_agent=http_request.headers.get('user-agent'),
                        detail='Age-points interpretation rate limit exceeded',
                    )
                    raise HTTPException(
                        status_code=429,
                        detail=build_ai_rate_limit_error_detail(rate_limit),
                        headers={'Retry-After': str(rate_limit.retry_after_seconds)},
                    )
                result.summary = provider.chat_completion(summary_prompt, AGE_POINTS_SYSTEM_PROMPT)
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception("Error getting AI summary for /age-points")
            raise HTTPException(status_code=502, detail="Die KI-Antwort konnte nicht abgerufen werden.")
    return result


@router.post("/age-points/stream")
async def get_age_points_stream(req: AgePointsRequest, http_request: Request):
    """Stream age points calculation with real-time AI summary generation.

    Args:
        req: AgePointsRequest with birth data and calculation parameters.
        http_request: FastAPI request for authentication and context.

    Returns:
        StreamingResponse with SSE events for age points and AI summary.
    """
    cached_summary = None
    provider = None
    summary_prompt = ""
    user = None
    try:
        result = await asyncio.to_thread(_build_age_points_response, req, http_request)
        response_data = result.model_dump()
        summary_data = response_data.pop("summary")
        if summary_data:
            user = _get_user_from_request(http_request)
            role_name = _resolve_role_name_for_age_points(http_request, req)
            summary_prompt = prompts.summary_prompt("age_points", summary_data, role_name)
            summary_prompt = append_additional_question(
                summary_prompt, getattr(req, 'additional_question', None)
            )
            provider = get_chat_provider(role_type=role_name)
            cached_summary = provider.get_cached(summary_prompt, AGE_POINTS_SYSTEM_PROMPT)
            if cached_summary is None:
                rate_limit = await asyncio.to_thread(check_ai_rate_limit, http_request, user_id=user['id'] if user else None, feature='age-points')
                if not rate_limit.allowed:
                    log_auth_event(
                        event_type='ai_rate_limited',
                        success=False,
                        username=user.get('username') if user else None,
                        user_id=user.get('id') if user else None,
                        ip_address=get_client_ip(http_request),
                        user_agent=http_request.headers.get('user-agent'),
                        detail='Age-points stream interpretation rate limit exceeded',
                    )
                    raise HTTPException(
                        status_code=429,
                        detail=build_ai_rate_limit_error_detail(rate_limit),
                        headers={'Retry-After': str(rate_limit.retry_after_seconds)},
                    )
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Error preparing /age-points/stream")
        raise HTTPException(status_code=400, detail="Die Alterspunkte konnten nicht berechnet werden.")

    async def event_stream():
        summary_parts = []

        yield _sse_event("meta", response_data)

        if not summary_prompt:
            yield missing_chart_data_event("age_points")
            return

        if cached_summary is not None and cached_summary.strip():
            yield _sse_event("done", {"summary": cached_summary})
            if summary_prompt and user:
                try:
                    _interp_id = await asyncio.to_thread(
                        _save_stream_result_sync,
                        _istore,
                        get_session,
                        user_id=user['id'],
                        interpretation_id=getattr(req, 'interpretation_id', None),
                        user_question=getattr(req, 'additional_question', None) or "",
                        query_content=summary_prompt or "",
                        assistant_content=cached_summary,
                        user_persons_id=getattr(req, 'person_id', None),
                        context_type="age_points",
                        model=provider.model_name,
                        interp_year=getattr(req, 'target_year', None),
                        interp_month=getattr(req, 'target_month', None),
                        interp_day=getattr(req, 'target_day', None),
                        interp_hour=None,
                        interp_minute=None,
                        location_latitude=getattr(req, 'latitude', None),
                        location_longitude=getattr(req, 'longitude', None),
                    )
                    yield _sse_event("saved", {"interpretation_id": _interp_id})
                except Exception:
                    logger.exception("Failed to save cached interpretation for age-points")
            return

        try:
            async for kind, chunk in iter_with_thinking_status(
                provider,
                provider.stream_completion(
                    summary=summary_prompt,
                    system_prompt=AGE_POINTS_SYSTEM_PROMPT,
                ),
            ):
                if kind == "status":
                    yield _sse_event("status", {"phase": "thinking"})
                    continue
                summary_parts.append(chunk)
                yield _sse_event("summary_delta", {"content": chunk})

            if not summary_parts:
                logger.debug("No streamed chunks received, invoking synchronous fallback for age-points")
                # Fehler des einmaligen Fallbacks laufen in den äußeren `except` und
                # erreichen den Browser als bewusst formulierter Provider-Text bzw.
                # STREAM_ERROR_DETAIL — nicht als stiller leerer Stream.
                text = await asyncio.to_thread(
                    provider.chat_completion,
                    summary_prompt,
                    AGE_POINTS_SYSTEM_PROMPT,
                )
                summary_parts = [text]

            full_summary = "".join(summary_parts)
            if not full_summary.strip():
                yield _sse_event("error", {"detail": STREAM_ERROR_DETAIL})
                return
            try:
                provider.cache_result(summary_prompt, AGE_POINTS_SYSTEM_PROMPT, full_summary)
            except Exception:
                logger.exception("Failed to set cache for age-points")

            yield _sse_event("done", {"summary": full_summary})
            logger.info("AGE-POINTS SAVE CHECK: summary_prompt=%s full_summary_len=%d user=%s",
                        bool(summary_prompt), len(full_summary), user)
            if summary_prompt and full_summary and user:
                try:
                    _interp_id = await asyncio.to_thread(
                        _save_stream_result_sync,
                        _istore,
                        get_session,
                        user_id=user['id'],
                        interpretation_id=getattr(req, 'interpretation_id', None),
                        user_question=getattr(req, 'additional_question', None) or "",
                        query_content=summary_prompt or "",
                        assistant_content=full_summary,
                        user_persons_id=getattr(req, 'person_id', None),
                        context_type="age_points",
                        model=provider.model_name,
                        thinking_blocks=getattr(provider, "collected_thinking_blocks", []),
                        thinking_reasoning_effort=getattr(provider, "reasoning_effort", None),
                        interp_year=getattr(req, 'target_year', None),
                        interp_month=getattr(req, 'target_month', None),
                        interp_day=getattr(req, 'target_day', None),
                        interp_hour=None,
                        interp_minute=None,
                        location_latitude=getattr(req, 'latitude', None),
                        location_longitude=getattr(req, 'longitude', None),
                    )
                    yield _sse_event("saved", {"interpretation_id": _interp_id})
                except Exception:
                    logger.exception("Failed to save interpretation after age-points stream")
        except Exception as exc:
            logger.exception("Error streaming /age-points/stream")
            yield stream_error_event(exc)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/age-points/full", response_model=List[AgePoint])
def get_full_age_points(request: AgePointsRequest):
    """Calculate the full age points chain (approximately 72 years) for the radix.

    Args:
        request: AgePointsRequest with birth date, time, and location.

    Returns:
        List of AgePoint objects with the complete age points timeline.
    """
    return _normalize_age_points(_calculate_age_points_for_request(request))


@public_router.get(
    "/age-points/ap-graphic",
    responses={200: {"content": {"image/png": {}}}},
)
def get_age_point_graphic():
    """Get the age points graphic image (ap.png).

    Returns:
        FileResponse with the age points graphic PNG image.
    """
    resource_path = Path(__file__).resolve().parents[2] / "astronex" / "resources" / "ap.png"
    if not resource_path.exists():
        raise HTTPException(status_code=404, detail="ap.png wurde nicht gefunden")
    return FileResponse(str(resource_path), media_type="image/png")


@router.post("/age-points/ap-marker", response_model=AgePointMarkerResponse)
def get_age_point_marker(request: AgePointMarkerRequest):
    """Calculate the age point marker position for a specific transit date.

    Args:
        request: AgePointMarkerRequest with birth data and transit date/time.

    Returns:
        AgePointMarkerResponse with position data for the chart marker.
    """
    birth_request = AgePointsRequest(
        year=request.year,
        month=request.month,
        day=request.day,
        hour=request.hour,
        minute=request.minute,
        second=request.second,
        latitude=request.latitude,
        longitude=request.longitude,
        timezone=request.timezone,
        kind=request.kind,
    )
    chart = _prepare_age_points_chart(birth_request)
    transit_dt = datetime(
        request.transit_year,
        request.transit_month,
        request.transit_day,
        request.transit_hour,
        request.transit_minute,
        request.transit_second,
    )
    cycles = chart.get_cycles(transit_dt)
    pe = chart.which_degree_today(transit_dt, cycles, request.kind)
    if request.kind == 'nodal':
        pedraw = pe + 180 - chart.planets[10]
    else:
        pedraw = 180 + chart.houses[0] - pe
    pedraw = pedraw % 360.0
    rad = math.radians(pedraw)
    # Align marker radial position with planet ring in transit charts
    planet_ring_percent = 27.0
    x_percent = 50.0 + planet_ring_percent * math.cos(rad)
    y_percent = 50.0 + planet_ring_percent * math.sin(rad)
    return AgePointMarkerResponse(
        pe_degree=round(float(pe), 6),
        draw_degree=round(float(pedraw), 6),
        x_percent=round(float(x_percent), 6),
        y_percent=round(float(y_percent), 6),
    )