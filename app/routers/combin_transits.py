"""Router für die Combin-Transit-Auswertung (COMB-03, COMB-05, COMB-06, COMB-07).

Ein gemeinsamer Lader und ein gemeinsames Bundle tragen alle drei Wege (Stream,
Grafik, Chart-Daten). Der Stream spricht das Paar in der ihr-Form an (D-05),
verbietet Aussagen über das Combin-Datum und feststehende Ereignisse (D-07) und
speichert den Stichtag als UTC in den ``interp_*``-Feldern (D-09).
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Annotated, NamedTuple

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse

from app.db.session import get_session
from app.routers._sse_utils import (
    FOLLOWUP_MEMBERS_ONLY_DETAIL,
    STREAM_ERROR_DETAIL,
    _save_stream_result_sync,
    iter_with_thinking_status,
    sse_event,
    stream_error_event,
)
from app.routers.auth import _get_user_from_request, require_authenticated_user
from app.routers.transits import _planet_entries
from app.schemas.combin_transits import CombinTransitRequest
from app.services import auth as auth_service
from app.services import interpretation_store as _istore
from app.services import prompts
from app.services import transit_aspects
from app.services.astro_env import CONFIG_ORBS, Chart, ensure_astro_env, ensure_orbs
from app.services.auth_security import (
    build_ai_rate_limit_error_detail,
    check_ai_rate_limit,
    get_client_ip,
    log_auth_event,
)
from app.services.birth_data import _julday_from_utc, lookup_required_birth_data
from app.services.combin import CombinResult, combin_moment
from app.services.ephemeris import koch_houses
from app.services.horoscope_graphics import draw_chart_png
from app.services.perplexity import append_additional_question
from app.services.providers import get_chat_provider
from app.services.tz_conversion import UnknownZoneError, local_wall_to_utc
from app.static.german_names import (
    get_aspect_de_by_english,
    get_planet_de_by_english,
    get_zodiac_de,
)

logger = logging.getLogger(__name__)

router = APIRouter(
    tags=["combin-transits"],
    dependencies=[Depends(require_authenticated_user)],
)

COMBIN_TRANSITS_SYSTEM_PROMPT = "combin_transite"

#: Neutrales 30°-Raster ab 0° Widder — nur für den Zeichenweg im Polarfall (D-03).
NEUTRAL_HOUSE_GRID = (
    0.0,
    30.0,
    60.0,
    90.0,
    120.0,
    150.0,
    180.0,
    210.0,
    240.0,
    270.0,
    300.0,
    330.0,
)

SAME_PERSON_DETAIL = "Bitte wählen Sie zwei verschiedene Personen für die Combin-Transite."
TRANSIT_DATE_INVALID_DETAIL = (
    "Der Stichtag ist ungültig. Bitte prüfen Sie Datum, Uhrzeit und Zeitzone."
)
BIRTH_TIMEZONE_INVALID_DETAIL = (
    "Die Zeitzone einer Geburtsangabe ist unbekannt. "
    "Bitte prüfen Sie die Geburtsdaten der gewählten Personen."
)
BIRTH_DATA_INVALID_DETAIL = (
    "Die Geburtsdaten einer gewählten Person sind ungültig. "
    "Bitte prüfen Sie Datum, Uhrzeit und Geburtsort."
)
COMBIN_FAILED_DETAIL = (
    "Die Combin-Transite konnten nicht berechnet werden. "
    "Bitte versuchen Sie es erneut."
)
TRANSIT_EPHEMERIS_DETAIL = (
    "Für diesen Stichtag liegen keine vollständigen Planetenpositionen vor."
)
COMBIN_EPHEMERIS_DETAIL = (
    "Für das Combin dieser Personen liegen keine vollständigen Planetenpositionen vor."
)
SESSION_MISMATCH_DETAIL = (
    "Diese Auswertung gehört zu einem anderen Personenpaar, einem anderen Stichtag "
    "oder einer anderen Auswertungsart. Bitte starten Sie eine neue Deutung."
)


class CombinInputs(NamedTuple):
    """Aufgelöste Eingaben des Combin-Wegs (Personen, Geburts-UTC, Stichtag)."""

    person_a_id: int | None
    person_b_id: int | None
    name_a: str
    name_b: str
    utc_birth_a: datetime
    utc_birth_b: datetime
    latitude_a: float
    longitude_a: float
    latitude_b: float
    longitude_b: float
    birth_time_missing_a: bool
    birth_time_missing_b: bool
    stichtag_utc: datetime
    stichtag_display: str
    stichtag_minute: tuple[int, int, int, int, int]


class CombinTransitBundle(NamedTuple):
    """Einmal gerechnete Combin-Transite für Stream, Grafik und Chart-Daten."""

    combin: CombinResult
    combin_entries: list[dict]
    transit_entries: list[dict]
    aspects: list[dict]
    jd_transit: float
    combin_houses: list | None
    transit_houses: list | None
    polar: bool
    inputs: CombinInputs


def _local_to_utc(naive: datetime, tz_name: str) -> datetime:
    """Ortszeit in UTC umrechnen; Zonen- und Bereichsfehler laufen durch."""
    return local_wall_to_utc(naive, tz_name)


def _display_name(raw_name: str | None, fallback: str) -> str:
    """Anzeigenamen normalisieren; leer oder eigenes Profil ergibt den Rückfall."""
    name = " ".join(str(raw_name or "").split())
    if len(name) > 100:
        name = name[:100]
    return name or fallback


def _naive_birth(row: dict) -> datetime:
    return datetime(
        row['year'],
        row['month'],
        row['day'],
        row['hour'],
        row['minute'],
        row['second'],
    )


def _check_append_target(
    user_id: int,
    interpretation_id: int,
    inputs: CombinInputs,
) -> int | None:
    """Prüft eine bestehende Sitzung vor dem KI-Aufruf (D-11, D-12, D-21).

    Reihenfolge wie im Zusatzfragen-Pfad: 404 für fremde und fehlende Sitzungen
    (ununterscheidbar), dann 403 ohne Spenderstatus, dann 409 bei abweichender
    Auswertungsart, abweichendem Personenpaar oder abweichendem UTC-Stichtag
    (Vergleich auf die Minute, Sekunden zählen nicht). Rückgabe ist die
    Person-A-Referenz der Sitzung für die Stufenauflösung; ``None`` steht für das
    eigene Profil.
    """
    db = get_session()
    try:
        interp = _istore.get_interpretation(db, user_id, interpretation_id)
        if interp is None:
            raise HTTPException(status_code=404, detail="Interpretation not found")
        if not auth_service.is_poweruser(user_id):
            raise HTTPException(status_code=403, detail=FOLLOWUP_MEMBERS_ONLY_DETAIL)
        same_pair = {interp.user_persons_id, interp.user_person_id_2} == {
            inputs.person_a_id,
            inputs.person_b_id,
        }
        stored_minute = (
            interp.interp_year,
            interp.interp_month,
            interp.interp_day,
            interp.interp_hour,
            interp.interp_minute,
        )
        if (
            interp.context_type != "combin_transits"
            or not same_pair
            or stored_minute != inputs.stichtag_minute
        ):
            raise HTTPException(status_code=409, detail=SESSION_MISMATCH_DETAIL)
        return interp.user_persons_id
    finally:
        db.close()


def _load_combin_inputs(payload: CombinTransitRequest, user_id: int) -> CombinInputs:
    """Prüft Personen, Stichtag und Geburtsdaten; öffnet und schließt die Session selbst."""
    if payload.person_a_id == payload.person_b_id:
        raise HTTPException(status_code=400, detail=SAME_PERSON_DETAIL)

    transitdate = payload.transitdate
    try:
        stichtag_local = datetime(
            transitdate.year,
            transitdate.month,
            transitdate.day,
            transitdate.hour,
            transitdate.minute,
            transitdate.second,
        )
        stichtag_utc = _local_to_utc(stichtag_local, transitdate.timezone)
    except (UnknownZoneError, ValueError, OverflowError):
        raise HTTPException(status_code=422, detail=TRANSIT_DATE_INVALID_DETAIL)

    db = get_session()
    try:
        row_a = lookup_required_birth_data(db, payload.person_a_id, user_id)
        row_b = lookup_required_birth_data(db, payload.person_b_id, user_id)
    finally:
        db.close()

    try:
        utc_birth_a = _local_to_utc(_naive_birth(row_a), row_a['timezone'])
    except UnknownZoneError:
        raise HTTPException(status_code=422, detail=BIRTH_TIMEZONE_INVALID_DETAIL)
    except (ValueError, OverflowError):
        raise HTTPException(status_code=400, detail=BIRTH_DATA_INVALID_DETAIL)

    try:
        utc_birth_b = _local_to_utc(_naive_birth(row_b), row_b['timezone'])
    except UnknownZoneError:
        raise HTTPException(status_code=422, detail=BIRTH_TIMEZONE_INVALID_DETAIL)
    except (ValueError, OverflowError):
        raise HTTPException(status_code=400, detail=BIRTH_DATA_INVALID_DETAIL)

    return CombinInputs(
        person_a_id=payload.person_a_id,
        person_b_id=payload.person_b_id,
        name_a=_display_name(row_a.get('name'), 'Person A'),
        name_b=_display_name(row_b.get('name'), 'Person B'),
        utc_birth_a=utc_birth_a,
        utc_birth_b=utc_birth_b,
        latitude_a=row_a['latitude'],
        longitude_a=row_a['longitude'],
        latitude_b=row_b['latitude'],
        longitude_b=row_b['longitude'],
        birth_time_missing_a=row_a['birth_time_missing'],
        birth_time_missing_b=row_b['birth_time_missing'],
        stichtag_utc=stichtag_utc,
        stichtag_display=stichtag_local.strftime('%d.%m.%Y, %H:%M Uhr'),
        stichtag_minute=(
            stichtag_utc.year,
            stichtag_utc.month,
            stichtag_utc.day,
            stichtag_utc.hour,
            stichtag_utc.minute,
        ),
    )


def _complete_planet_entries(
    jd: float,
    latitude: float,
    longitude: float,
    status_code: int,
    detail: str,
) -> list[dict]:
    """Prüft die Planetenliste vor der Aspektrechnung auf Vollständigkeit.

    Die Orben hängen am Listenindex; fehlt ein Körper mit ``planet_id`` 0 bis
    11, verschöben sich alle folgenden. Chiron (12) darf fehlen. Auch die
    ``HTTPException(500)`` von ``_planet_entries`` bei leerer Liste wird zum
    festen Fehlertext des jeweiligen Zeitpunkts.
    """
    try:
        entries = _planet_entries(jd, latitude, longitude)
    except HTTPException:
        raise HTTPException(status_code=status_code, detail=detail)
    present = {entry.get('planet_id') for entry in entries}
    if any(planet_id not in present for planet_id in range(12)):
        raise HTTPException(status_code=status_code, detail=detail)
    return entries


def _build_combin_transit_bundle(inputs: CombinInputs, app) -> CombinTransitBundle:
    """Rechnet das Combin und die Transite genau einmal; Fehler werden fest beantwortet."""
    try:
        env = ensure_astro_env(app)
        try:
            result = combin_moment(
                inputs.utc_birth_a,
                inputs.utc_birth_b,
                inputs.latitude_a,
                inputs.longitude_a,
                inputs.latitude_b,
                inputs.longitude_b,
            )
        except ValueError:
            raise HTTPException(status_code=400, detail=BIRTH_DATA_INVALID_DETAIL)
        except RuntimeError:
            logger.exception("Combin calculation failed for the given birth data")
            raise HTTPException(status_code=400, detail=BIRTH_DATA_INVALID_DETAIL)

        jd_transit = _julday_from_utc(inputs.stichtag_utc)
        combin_entries = _complete_planet_entries(
            result.jd_combin,
            result.latitude,
            result.longitude,
            400,
            COMBIN_EPHEMERIS_DETAIL,
        )
        transit_entries = _complete_planet_entries(
            jd_transit,
            result.latitude,
            result.longitude,
            422,
            TRANSIT_EPHEMERIS_DETAIL,
        )
        combin_houses = koch_houses(result.jd_combin, result.latitude, result.longitude)
        transit_houses = koch_houses(jd_transit, result.latitude, result.longitude)
        polar = combin_houses is None or transit_houses is None
        if polar:
            combin_houses = None
            transit_houses = None
            for entry in combin_entries:
                entry['house_index'] = None
                entry['house'] = None
                entry['house_degree'] = None
            for entry in transit_entries:
                entry['house_index'] = None
                entry['house'] = None
                entry['house_degree'] = None

        transit_aspects.copy_house_slots(combin_entries, transit_entries)
        transit_aspects.annotate_natal_planets_with_transit_houses(
            combin_entries,
            [None] * 12 if transit_houses is None else transit_houses,
        )
        transit_aspects.annotate_transit_planets_with_natal_houses(
            transit_entries,
            [None] * 12 if combin_houses is None else combin_houses,
        )

        ensure_orbs()
        transit_orbs = list(env.state.transits or CONFIG_ORBS['transits'])

        aspects = transit_aspects.compute_transit_aspects(
            transit_entries,
            combin_entries,
            transit_orbs,
            [str(i) for i in range(2, 13)],
        )
    except HTTPException:
        raise
    except Exception:
        logger.exception("Error building combin transit bundle")
        raise HTTPException(status_code=500, detail=COMBIN_FAILED_DETAIL)

    return CombinTransitBundle(
        combin=result,
        combin_entries=combin_entries,
        transit_entries=transit_entries,
        aspects=aspects,
        jd_transit=jd_transit,
        combin_houses=combin_houses,
        transit_houses=transit_houses,
        polar=polar,
        inputs=inputs,
    )


def combin_block(bundle: CombinTransitBundle) -> dict:
    """Combin-Zeit/Ort und Kennzeichen für ``meta.combin`` und Chart-Daten (D-04)."""
    result = bundle.combin
    inputs = bundle.inputs
    return {
        'utc': result.utc_combin.isoformat(),
        'latitude': result.latitude,
        'longitude': result.longitude,
        'shift_minutes': result.shift_minutes,
        'mc_ambiguous': result.mc_midpoint_ambiguous,
        'houses_unavailable': bundle.polar,
        'birth_time_missing': {
            'person_a': inputs.birth_time_missing_a,
            'person_b': inputs.birth_time_missing_b,
        },
    }


def _format_planet_entry(entry: dict, house_key: str) -> str:
    name = get_planet_de_by_english(entry.get('planet_name'))
    sign = get_zodiac_de(entry.get('sign_index'))
    degree = entry.get('sign_degree') or ''
    line = f"{name} in {sign} {degree}".strip()
    house = entry.get(house_key)
    if house is not None:
        line += f" (Haus {house})"
    return line


def _build_data_prompt(bundle: CombinTransitBundle) -> str:
    """Datenprompt nur mit Namen, Stichtag, Positionen und Aspekten (D-08)."""
    inputs = bundle.inputs
    combin_lines = "\n".join(
        f"- {_format_planet_entry(entry, 'house')}"
        for entry in bundle.combin_entries
    )
    transit_lines = "\n".join(
        f"- {_format_planet_entry(entry, 'house_at_natal')}"
        for entry in bundle.transit_entries
    )
    if bundle.aspects:
        aspect_lines = "\n".join(
            "- {p1} {aspect} {p2} (Orbis: {orb:.1f})".format(
                p1=get_planet_de_by_english(asp.get('p1_name')),
                aspect=get_aspect_de_by_english(asp.get('aspect')),
                p2=get_planet_de_by_english(asp.get('p2_name')),
                orb=float(asp.get('orb') or 0.0),
            )
            for asp in bundle.aspects
        )
    else:
        aspect_lines = "- keine"
    if bundle.polar:
        house_note = "Häuser liegen nicht vor; behandle keine Häuser.\n\n"
        transit_heading = "Transit-Planeten:"
    else:
        house_note = ""
        transit_heading = "Transit-Planeten (Haus im Combin):"
    return (
        f"Combin-Transite für {inputs.name_a} und {inputs.name_b}\n"
        f"Stichtag: {inputs.stichtag_display}\n\n"
        f"{house_note}"
        f"Combin-Planeten:\n{combin_lines}\n\n"
        f"{transit_heading}\n{transit_lines}\n\n"
        f"Aspekte Transit → Combin:\n{aspect_lines}\n"
    )


@router.post("/combin-transits/stream")
async def get_combin_transits_stream(payload: CombinTransitRequest, request: Request):
    """Streamt die Combin-Transit-Deutung als SSE mit meta, delta, done und saved."""
    user = _get_user_from_request(request)
    user_id = user['id'] if user else None
    try:
        inputs = await asyncio.to_thread(_load_combin_inputs, payload, user_id)
        append_subject = None
        if payload.interpretation_id is not None:
            append_subject = await asyncio.to_thread(
                _check_append_target, user_id, payload.interpretation_id, inputs
            )
        bundle = await asyncio.to_thread(
            _build_combin_transit_bundle, inputs, request.app
        )
        role_subject = (
            append_subject
            if payload.interpretation_id is not None
            else payload.person_a_id
        )
        role_name = (
            auth_service.get_role_name_for_subject(user_id, role_subject)
            if user_id is not None
            else "Laie"
        )
        if role_name not in prompts.STUFEN:
            role_name = "Laie"
        data_prompt = _build_data_prompt(bundle)
        summary_prompt = prompts.summary_prompt(
            COMBIN_TRANSITS_SYSTEM_PROMPT, data_prompt, role_name
        )
        summary_prompt = append_additional_question(
            summary_prompt, payload.additional_question
        )
        provider = get_chat_provider(role_type=role_name)
        cached_summary = provider.get_cached(
            summary_prompt, COMBIN_TRANSITS_SYSTEM_PROMPT
        )
        if cached_summary is None or not cached_summary.strip():
            rate_limit = await asyncio.to_thread(
                check_ai_rate_limit,
                request,
                user_id=user_id,
                feature='combin_transits',
            )
            if not rate_limit.allowed:
                log_auth_event(
                    event_type='ai_rate_limited',
                    success=False,
                    username=user.get('username') if user else None,
                    user_id=user.get('id') if user else None,
                    ip_address=get_client_ip(request),
                    user_agent=request.headers.get('user-agent'),
                    detail='CombinTransits stream interpretation rate limit exceeded',
                )
                raise HTTPException(
                    status_code=429,
                    detail=build_ai_rate_limit_error_detail(rate_limit),
                    headers={'Retry-After': str(rate_limit.retry_after_seconds)},
                )
    except HTTPException:
        raise
    except Exception:
        logger.exception("Error preparing /combin-transits/stream")
        raise HTTPException(status_code=500, detail=COMBIN_FAILED_DETAIL)

    save_kwargs = {
        'user_id': user_id,
        'interpretation_id': payload.interpretation_id,
        'require_existing': payload.interpretation_id is not None,
        'user_question': payload.additional_question or "",
        'query_content': summary_prompt,
        'user_persons_id': payload.person_a_id,
        'user_person_id_2': payload.person_b_id,
        'context_type': 'combin_transits',
        'model': provider.model_name,
        'interp_year': inputs.stichtag_utc.year,
        'interp_month': inputs.stichtag_utc.month,
        'interp_day': inputs.stichtag_utc.day,
        'interp_hour': inputs.stichtag_utc.hour,
        'interp_minute': inputs.stichtag_utc.minute,
    }

    async def event_stream():
        meta_payload = {
            'combin': combin_block(bundle),
            'combin_entries': bundle.combin_entries,
            'transit_entries': bundle.transit_entries,
            'aspects': bundle.aspects,
        }
        yield sse_event("meta", meta_payload)

        if cached_summary is not None and cached_summary.strip():
            yield sse_event("done", {"summary": cached_summary})
            if user:
                try:
                    _interp_id = await asyncio.to_thread(
                        _save_stream_result_sync,
                        _istore,
                        get_session,
                        assistant_content=cached_summary,
                        **save_kwargs,
                    )
                    yield sse_event("saved", {"interpretation_id": _interp_id})
                except Exception:
                    logger.exception(
                        "Failed to save cached interpretation for combin_transits"
                    )
            return

        summary_parts = []
        try:
            async for kind, chunk in iter_with_thinking_status(
                provider,
                provider.stream_completion(
                    summary=summary_prompt,
                    system_prompt=COMBIN_TRANSITS_SYSTEM_PROMPT,
                ),
            ):
                if kind == "status":
                    yield sse_event("status", {"phase": "thinking"})
                    continue
                summary_parts.append(chunk)
                yield sse_event("summary_delta", {"content": chunk})

            if not summary_parts:
                text = await asyncio.to_thread(
                    provider.chat_completion,
                    summary_prompt,
                    COMBIN_TRANSITS_SYSTEM_PROMPT,
                )
                summary_parts = [text]

            full_summary = "".join(summary_parts)
            if not full_summary.strip():
                yield sse_event("error", {"detail": STREAM_ERROR_DETAIL})
                return
            try:
                provider.cache_result(
                    summary_prompt, COMBIN_TRANSITS_SYSTEM_PROMPT, full_summary
                )
            except Exception:
                logger.exception("Failed to set cache for combin_transits")

            yield sse_event("done", {"summary": full_summary})
            if user:
                try:
                    _interp_id = await asyncio.to_thread(
                        _save_stream_result_sync,
                        _istore,
                        get_session,
                        assistant_content=full_summary,
                        thinking_blocks=getattr(provider, "collected_thinking_blocks", []),
                        thinking_reasoning_effort=getattr(provider, "reasoning_effort", None),
                        **save_kwargs,
                    )
                    yield sse_event("saved", {"interpretation_id": _interp_id})
                except Exception:
                    logger.exception(
                        "Failed to save interpretation after combin_transits stream"
                    )
        except Exception as exc:
            logger.exception("Error streaming /combin-transits/stream")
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


def _chart_from_entries(
    entries: list[dict],
    houses: list | tuple,
    latitude: float,
    longitude: float,
    utc_dt: datetime,
) -> Chart:
    """Baut ein Zeichen-Chart aus Eintragsliste, Häusern und Stichtag (D-20)."""
    chart = Chart()
    chart.first = ''
    chart.last = ''
    chart.city = ''
    chart.country = ''
    chart.region = ''
    chart.latitud = latitude
    chart.longitud = longitude
    chart.zone = 'UTC'
    chart.date = utc_dt.strftime('%Y-%m-%dT%H:%M:%S%zUTC')
    chart.planets = [entry.get('longitude') for entry in entries]
    chart.houses = list(houses)
    return chart


@router.post(
    "/combin-transits/graphic",
    responses={200: {"content": {"image/png": {}}}},
)
def get_combin_transits_graphic(
    payload: CombinTransitRequest,
    request: Request,
    width: Annotated[int, Query(ge=200, le=2048)] = 750,
    height: Annotated[int, Query(ge=200, le=2048)] = 750,
):
    """Zeichnet das Combin innen und die Transite außen als PNG (COMB-05)."""
    user = _get_user_from_request(request)
    user_id = user['id'] if user else None
    try:
        inputs = _load_combin_inputs(payload, user_id)
        bundle = _build_combin_transit_bundle(inputs, request.app)
        if bundle.polar:
            combin_houses = NEUTRAL_HOUSE_GRID
            transit_houses = NEUTRAL_HOUSE_GRID
        else:
            combin_houses = bundle.combin_houses
            transit_houses = bundle.transit_houses
        combin_chart = _chart_from_entries(
            bundle.combin_entries,
            combin_houses,
            bundle.combin.latitude,
            bundle.combin.longitude,
            inputs.stichtag_utc,
        )
        transit_chart = _chart_from_entries(
            bundle.transit_entries,
            transit_houses,
            bundle.combin.latitude,
            bundle.combin.longitude,
            inputs.stichtag_utc,
        )
        png_bytes = draw_chart_png(
            request.app,
            combin_chart,
            width=width,
            height=height,
            operation='draw_transits',
            transit_chart=transit_chart,
        )
        return Response(content=png_bytes, media_type="image/png")
    except HTTPException:
        raise
    except Exception:
        logger.exception("Error rendering combin transit graphic")
        raise HTTPException(status_code=500, detail=COMBIN_FAILED_DETAIL)
