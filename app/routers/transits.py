from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from typing import Dict, List, NamedTuple, Optional
import asyncio
import json
import logging
from app.routers._sse_utils import STREAM_ERROR_DETAIL, _save_stream_result_sync, iter_with_thinking_status, missing_chart_data_event, stream_error_event
logger = logging.getLogger(__name__)
from app.services.ephemeris import julday, planets, houses
from app.services import transit_aspects
from app.services.astro_env import (
    CONFIG_ORBS,
    Chart,
    ensure_orbs,
)
from app.services.planet_names import get_planet_name
from app.static.zodiac_names import get_zodiac_name
from datetime import datetime
from app.services.tz_conversion import local_wall_to_utc
from app.services.horoscope_graphics import build_chart_from_request, draw_chart_png
from app.services.astro_env import ensure_astro_env
from app.schemas.datetime_models import DateTimeRequest
from app.services import prompts
from app.services.providers import get_chat_provider
from app.services.perplexity import append_additional_question
from app.services import auth as auth_service
from app.routers.auth import _get_user_from_request, require_authenticated_user
from app.services.auth_security import build_ai_rate_limit_error_detail, check_ai_rate_limit, get_client_ip, log_auth_event
from app.schemas.transits import *
from app.db.session import get_session
from app.services import interpretation_store as _istore
from app.schemas.interpretations import InterpretationCreate, MessageCreate as InterpMessageCreate


router = APIRouter(tags=["transits"], dependencies=[Depends(require_authenticated_user)])
logger = logging.getLogger(__name__)

TRANSITS_SYSTEM_PROMPT = "transits"


def _resolve_role_name_for_transits(request: Request, payload: TransitRequest) -> str:
    """Resolve role name for transits interpretation.

    Args:
        request: FastAPI request.
        payload: TransitRequest with optional person_id.

    Returns:
        Role name string.
    """
    user = _get_user_from_request(request)
    if not user:
        return "Laie"
    return auth_service.get_role_name_for_subject(user['id'], getattr(payload, 'person_id', None))


def _sse_event(event: str, data: dict) -> str:
    """Format a Server-Sent Events message.

    Args:
        event: Event type string.
        data: Data dictionary to serialize as JSON.

    Returns:
        Formatted SSE string.
    """
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _to_datetime_request(date_obj: DateObject, location: Location) -> DateTimeRequest:
    """Convert transit request pieces into a DateTimeRequest for graphics helper.

    Args:
        date_obj: DateObject with birth/transit date.
        location: Location with latitude and longitude.

    Returns:
        DateTimeRequest for graphics calculation.
    """
    return DateTimeRequest(
        year=date_obj.year,
        month=date_obj.month,
        day=date_obj.day,
        hour=date_obj.hour,
        minute=date_obj.minute,
        second=date_obj.second,
        timezone=date_obj.timezone,
        latitude=location.latitude,
        longitude=location.longitude,
    )


def _decimal_hour(dt: DateObject):
    """Convert DateObject to decimal hour.

    Args:
        dt: DateObject with hour, minute, second.

    Returns:
        Decimal hour as float.
    """
    return dt.hour + dt.minute / 60.0 + dt.second / 3600.0


def _to_utc_components(dt: DateObject):
    try:
        local_dt = datetime(dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second)
        if dt.timezone:
            local_dt = local_wall_to_utc(local_dt, dt.timezone)
        return (
            local_dt.year,
            local_dt.month,
            local_dt.day,
            local_dt.hour + local_dt.minute / 60.0 + local_dt.second / 3600.0,
        )
    except Exception as e:
        logger.warning(f"Failed to parse local datetime, using UTC: {e}")
        return (dt.year, dt.month, dt.day, _decimal_hour(dt))

def _planet_entries(jd, lat, lon):
    from app.services.ephemeris import calc
    from app.services.planet_positions import calculate_api_planet_entries
    planet_entries = calculate_api_planet_entries(jd, calc, epheflag=4)
    if not planet_entries:
        raise HTTPException(status_code=500, detail="Fehler beim Berechnen der Planeten")
    pls = [entry.get('longitude') for entry in planet_entries]

    hs = houses(jd, lat, lon) or [None] * 12
    out = []
    chart = Chart()
    try:
        chart.houses = list(hs) if hs else [None] * 12
    except Exception as e:
        logger.warning(f"Failed to calculate houses, using defaults: {e}")
        chart.houses = [None] * 12
    for ix, entry in enumerate(planet_entries):
        lon_val = entry.get('longitude')
        sign_idx = int(lon_val // 30) % 12
        deg_in_sign = lon_val - sign_idx * 30
        minutes = int((deg_in_sign - int(deg_in_sign)) * 60)
        sign_deg = f"{int(deg_in_sign):02d}\u00b0 {minutes:02d}\u2032"
        hidx = None
        hlabel = None
        house_deg = None
        try:
            hidx = chart.which_house(lon_val)
            hlabel = chart.house_label(hidx)
            cusp = chart.houses[hidx]
            deg_from_cusp = (lon_val - cusp) % 360.0
            if deg_from_cusp < 0:
                deg_from_cusp += 360.0
            deg_int = int(deg_from_cusp)
            minutes_h = int((deg_from_cusp - deg_int) * 60)
            house_deg = f"{deg_int:02d}\u00b0 {minutes_h:02d}\u2032"
        except Exception as e:
            logger.debug(f"Failed to calculate house degree: {e}")
            hidx = None
            hlabel = None
            house_deg = None
        out.append(
            {
                "planet_id": entry.get('planet_id', ix),
                "planet_name": entry.get('planet_name') or get_planet_name(entry.get('planet_id', ix)),
                "longitude": lon_val,
                "sign_index": sign_idx,
                "sign": get_zodiac_name(sign_idx) if sign_idx is not None else None,
                "sign_degree": sign_deg,
                "house_index": hidx,
                "house": hlabel,
                "house_degree": house_deg,
            }
        )
    return out


class TransitBundle(NamedTuple):
    """Ergebnis **einer** Transit-Rechnung (WR-01, D-05).

    Benannte Felder statt eines nackten Tupels: sieben positionsgleiche Werte ließen
    `jd_birth`/`jd_transit` und die beiden Häuserlisten beim Entpacken still vertauschen.
    Kein Pydantic-Modell und kein Feld in `TransitResponse` — der DTO-Vertrag bleibt
    unverändert (D-05); die Adapter in `chart_data.py` konsumieren ausschließlich dieses
    Bundle und rechnen keine Position und keine Häuserspitze ein zweites Mal.
    """

    response: TransitResponse
    radix_entries: List[dict]
    transit_entries: List[dict]
    jd_birth: float
    jd_transit: float
    transit_houses: List
    natal_houses: List


def _build_transits_bundle(req: TransitRequest, request: Request) -> TransitBundle:
    """Rechnet Radix und Transit genau einmal und gibt Antwort plus Zwischenstand zurück.

    Die beiden Häuserlisten entstehen hier (wie bisher) und werden unverändert
    mitgeliefert; `_planet_entries` behält Signatur und Aufrufer und holt `houses` je
    Zeitpunkt einmal für die Häuserfelder der Planeten. Je Zeitpunkt kostet ein Bundle
    damit genau einen `julday`, eine Planetenliste und zwei `houses`-Aufrufe.
    """
    b = req.birthday
    t = req.transitdate
    env = ensure_astro_env(request.app)
    birth_year, birth_month, birth_day, birth_hour = _to_utc_components(b)
    transit_year, transit_month, transit_day, transit_hour = _to_utc_components(t)
    jd_birth = julday(birth_year, birth_month, birth_day, birth_hour)
    jd_transit = julday(transit_year, transit_month, transit_day, transit_hour)

    natal = _planet_entries(jd_birth, req.birth_location.latitude, req.birth_location.longitude)
    transit = _planet_entries(jd_transit, req.transit_location.latitude, req.transit_location.longitude)

    # own house fields for both entry lists (cross-chart slots)
    transit_aspects.copy_house_slots(natal, transit)

    # compute houses lists for cross-checking
    try:
        transit_houses = houses(jd_transit, req.transit_location.latitude, req.transit_location.longitude) or [None] * 12
    except Exception as e:
        logger.warning(f"Failed to calculate transit houses: {e}")
        transit_houses = [None] * 12
    try:
        natal_houses = houses(jd_birth, req.birth_location.latitude, req.birth_location.longitude) or [None] * 12
    except Exception as e:
        logger.warning(f"Failed to calculate natal houses: {e}")
        natal_houses = [None] * 12

    # annotate natal planets with their house in the transit chart
    transit_aspects.annotate_natal_planets_with_transit_houses(natal, transit_houses)

    # ensure natal_houses look valid; if not, try recomputing
    try:
        valid = any(isinstance(x, (int, float)) for x in natal_houses)
    except Exception as e:
        logger.debug(f"Failed to validate natal houses: {e}")
        valid = False
    if not valid:
        try:
            natal_houses = houses(jd_birth, req.birth_location.latitude, req.birth_location.longitude) or [None] * 12
        except Exception as e:
            logger.warning(f"Failed to recompute natal houses: {e}")
            natal_houses = [None] * 12

    # annotate transit planets with their house in the natal chart
    transit_aspects.annotate_transit_planets_with_natal_houses(transit, natal_houses)

    # ensure chart.orbs populated (same as other routers) so orb lookups work
    try:
        ensure_orbs()
    except Exception:
        pass

    transit_orbs = []
    try:
        if env and hasattr(env.state, 'transits') and env.state.transits:
            transit_orbs = list(env.state.transits)
        else:
            transit_orbs = list(CONFIG_ORBS.get('transits', []))
    except Exception:
        transit_orbs = list(CONFIG_ORBS.get('transits', []))

    # compute aspects between each transit planet and each natal planet using configured orbs
    aspects = transit_aspects.compute_transit_aspects(transit, natal, transit_orbs, req.filterplanets)

    # group aspects according to request: by 'aspect' label or by transit planet
    grouped = {}
    mode = getattr(req, 'groupby', None) or 'aspect'
    mode = mode.lower() if isinstance(mode, str) else 'aspect'
    try:
        for a in aspects:
            if mode == 'planet':
                key = None
                if isinstance(a, dict):
                    key = a.get('transit_name') or f"planet_{a.get('transit_index', 'na')}"
                if not key:
                    key = 'unknown_planet'
            else:
                key = None
                if isinstance(a, dict):
                    key = a.get('aspect')
                if not key:
                    key = 'unknown'
            grouped.setdefault(key, []).append(a)
    except Exception:
        grouped = {}

    # build summary string
    summary = None
    try:
        if aspects:
            parts = []
            for a in aspects:
                # print("DEBUG: ", a.get('aspect'), a.get('transit_name'), a.get('transit_sign'), a.get('natal_name'), a.get('natal_house'), a.get('natal_house_degree'))
                asp = a.get('aspect') or ''
                # prefer p1/p2 name fields, fallback to transit/natal_name or numeric indices
                tname = a.get('p1_name') or a.get('transit_name') or (f"planet_{a.get('transit_index')}")
                nname = a.get('p2_name') or a.get('natal_name') or (f"planet_{a.get('natal_index')}")
                tsign = a.get('transit_sign') or ''
                thouse = a.get('natal_house') or ''
                thdeg = a.get('natal_house_degree') or ''
                parts.append(f"{asp}: {tname} in {tsign} zu {nname} in Haus {thouse} ({thdeg})")
            summary = f"Geburtsdatum: {birth_year}-{birth_month}-{birth_day}\n"
            summary += f"Transite am: {t.year}-{t.month}-{t.day}\n\n" + "\n".join(parts)
    except Exception:
        logger.exception("Daten-Prompt für die Transit-Auswertung konnte nicht gebaut werden")
        summary = None

    return TransitBundle(
        response=TransitResponse(
            aspects=aspects,
            grouped_aspects=grouped,
            summary=summary,
        ),
        radix_entries=natal,
        transit_entries=transit,
        jd_birth=jd_birth,
        jd_transit=jd_transit,
        transit_houses=transit_houses,
        natal_houses=natal_houses,
    )


def _build_transits_response(req: TransitRequest, request: Request) -> TransitResponse:
    """Schlanker Wrapper für den öffentlichen Router (D-05: unverändertes DTO).

    Rechnet über `_build_transits_bundle` und gibt nur die Antwort zurück; `/transits` und
    `/transits/stream` sehen unverändert eine `TransitResponse`.
    """
    return _build_transits_bundle(req, request).response


@router.post("/transits", response_model=TransitResponse)
def transits(req: TransitRequest, request: Request):
    """Calculate transit aspects between birth chart and transit date.

    Args:
        req: TransitRequest with birth date/location and transit date/location.
        request: FastAPI Request for auth context.

    Returns:
        TransitResponse with aspects, grouped aspects, and AI summary.
    """
    return _build_transits_response(req, request)


@router.post("/transits/stream")
async def transits_stream(req: TransitRequest, request: Request):
    """Stream transit calculation with real-time AI summary generation.

    Args:
        req: TransitRequest with birth and transit data.
        request: FastAPI Request for auth context.

    Returns:
        StreamingResponse with SSE events for transits and AI summary.
    """
    cached_summary = None
    provider = None
    summary_prompt = ""
    try:
        result = await asyncio.to_thread(_build_transits_response, req, request)
        response_data = result.model_dump()
        summary_data = response_data.pop("summary")
        if summary_data:
            user = _get_user_from_request(request)
            role_name = _resolve_role_name_for_transits(request, req)
            summary_prompt = prompts.summary_prompt("transits", summary_data, role_name)
            summary_prompt = append_additional_question(
                summary_prompt, getattr(req, 'additional_question', None)
            )
            provider = get_chat_provider(role_type=role_name)
            cached_summary = provider.get_cached(summary_prompt, TRANSITS_SYSTEM_PROMPT)
            if cached_summary is None:
                rate_limit = await asyncio.to_thread(check_ai_rate_limit, request, user_id=user['id'] if user else None, feature='transits')
                if not rate_limit.allowed:
                    log_auth_event(
                        event_type='ai_rate_limited',
                        success=False,
                        username=user.get('username') if user else None,
                        user_id=user.get('id') if user else None,
                        ip_address=get_client_ip(request),
                        user_agent=request.headers.get('user-agent'),
                        detail='Transit stream interpretation rate limit exceeded',
                    )
                    raise HTTPException(
                        status_code=429,
                        detail=build_ai_rate_limit_error_detail(rate_limit),
                        headers={'Retry-After': str(rate_limit.retry_after_seconds)},
                    )
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Error preparing /transits/stream")
        raise HTTPException(status_code=400, detail="Die Transite konnten nicht berechnet werden.")

    async def event_stream():
        if not summary_prompt:
            yield _sse_event("meta", response_data)
            yield missing_chart_data_event("transits")
            return

        summary_parts = []

        yield _sse_event("meta", response_data)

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
                        context_type="transits",
                        model=provider.model_name,
                        interp_year=req.transitdate.year,
                        interp_month=req.transitdate.month,
                        interp_day=req.transitdate.day,
                        interp_hour=req.transitdate.hour,
                        interp_minute=req.transitdate.minute,
                        location_latitude=req.birth_location.latitude,
                        location_longitude=req.birth_location.longitude,
                        transit_location_latitude=req.transit_location.latitude,
                        transit_location_longitude=req.transit_location.longitude,
                    )
                    yield _sse_event("saved", {"interpretation_id": _interp_id})
                except Exception:
                    logger.exception("Failed to save cached interpretation for transits")
            return

        try:
            async for kind, chunk in iter_with_thinking_status(
                provider,
                provider.stream_completion(
                    summary=summary_prompt,
                    system_prompt=TRANSITS_SYSTEM_PROMPT,
                ),
            ):
                if kind == "status":
                    yield _sse_event("status", {"phase": "thinking"})
                    continue
                summary_parts.append(chunk)
                yield _sse_event("summary_delta", {"content": chunk})

            # Fehler des einmaligen Fallbacks laufen in den äußeren `except` und
            # erreichen den Browser als bewusst formulierter Provider-Text bzw.
            # STREAM_ERROR_DETAIL.
            if not summary_parts:
                text = await asyncio.to_thread(
                    provider.chat_completion,
                    summary_prompt,
                    TRANSITS_SYSTEM_PROMPT,
                )
                summary_parts = [text]

            full_summary = "".join(summary_parts)
            if not full_summary.strip():
                yield _sse_event("error", {"detail": STREAM_ERROR_DETAIL})
                return
            try:
                provider.cache_result(summary_prompt, TRANSITS_SYSTEM_PROMPT, full_summary)
            except Exception:
                logger.exception("Failed to set cache for transits")

            yield _sse_event("done", {"summary": full_summary})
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
                    context_type="transits",
                    model=provider.model_name,
                    thinking_blocks=getattr(provider, "collected_thinking_blocks", []),
                    thinking_reasoning_effort=getattr(provider, "reasoning_effort", None),
                    interp_year=req.transitdate.year,
                    interp_month=req.transitdate.month,
                    interp_day=req.transitdate.day,
                    interp_hour=req.transitdate.hour,
                    interp_minute=req.transitdate.minute,
                    location_latitude=req.birth_location.latitude,
                    location_longitude=req.birth_location.longitude,
                    transit_location_latitude=req.transit_location.latitude,
                    transit_location_longitude=req.transit_location.longitude,
                )
                yield _sse_event("saved", {"interpretation_id": _interp_id})
            except Exception:
                logger.exception("Failed to save interpretation after transits stream")
        except Exception as exc:
            logger.exception("Error streaming /transits/stream")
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


@router.post(
    "/transits/graphic",
    responses={200: {"content": {"image/png": {}}}},
)
def transits_graphic(
    payload: TransitRequest,
    request: Request,
    width: int = Query(750, ge=200, le=2048, description="Image width in pixels"),
    height: int = Query(750, ge=200, le=2048, description="Image height in pixels"),
):
    """Render a transit chart graphic with natal and transit positions overlaid.

    Args:
        payload: TransitRequest with birth and transit data.
        request: FastAPI Request.
        width: Image width in pixels (200-2048).
        height: Image height in pixels (200-2048).

    Returns:
        PNG image of the transit chart.
    """

    try:
        birth_year, birth_month, birth_day, birth_hour = _to_utc_components(payload.birthday)
        transit_year, transit_month, transit_day, transit_hour = _to_utc_components(payload.transitdate)
        jd_birth = julday(birth_year, birth_month, birth_day, birth_hour)
        jd_transit = julday(transit_year, transit_month, transit_day, transit_hour)

        natal_req = _to_datetime_request(payload.birthday, payload.birth_location)
        transit_req = _to_datetime_request(payload.transitdate, payload.transit_location)
        natal_chart = build_chart_from_request(natal_req)
        transit_chart = build_chart_from_request(transit_req)

        try:
            natal_entries = _planet_entries(jd_birth, payload.birth_location.latitude, payload.birth_location.longitude)
            transit_entries = _planet_entries(jd_transit, payload.transit_location.latitude, payload.transit_location.longitude)
            if natal_entries and len(natal_entries) >= 11:
                natal_chart.planets = [entry.get('longitude') for entry in natal_entries]
            if transit_entries and len(transit_entries) >= 11:
                transit_chart.planets = [entry.get('longitude') for entry in transit_entries]
        except Exception:
            pass

        try:
            natal_houses = houses(jd_birth, payload.birth_location.latitude, payload.birth_location.longitude)
            if natal_houses and len(natal_houses) >= 12:
                natal_chart.houses = list(natal_houses[:12])
        except Exception:
            pass

        try:
            transit_houses = houses(jd_transit, payload.transit_location.latitude, payload.transit_location.longitude)
            if transit_houses and len(transit_houses) >= 12:
                transit_chart.houses = list(transit_houses[:12])
        except Exception:
            pass

        png_bytes = draw_chart_png(
            request.app,
            natal_chart,
            width=width,
            height=height,
            operation='draw_transits',
            transit_chart=transit_chart,
        )
        return Response(content=png_bytes, media_type="image/png")
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Transitgrafik konnte nicht erstellt werden")
        raise HTTPException(status_code=500, detail="Die Transitgrafik konnte nicht erstellt werden.")
