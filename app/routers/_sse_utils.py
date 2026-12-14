"""Shared SSE utilities for AI interpretation streaming endpoints."""
from __future__ import annotations

import json
import logging
from typing import TYPE_CHECKING, AsyncIterator, Callable, Optional

from fastapi import HTTPException

if TYPE_CHECKING:
    from app.services.providers import ChatProvider

logger = logging.getLogger(__name__)


def sse_event(event: str, data: dict) -> str:
    """Format a Server-Sent Events message.

    Args:
        event: Event type string (e.g. "meta", "done", "summary_delta").
        data: Data dictionary to serialize as JSON.

    Returns:
        Formatted SSE string with event name and JSON data.
    """
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


# Text für den Fall, dass die Chartdaten für die KI nicht aufbereitet werden konnten.
# Vorher endete der Stream dann mit `done` und leerer summary: der Nutzer sah die
# Grafik, aber keine Interpretation und keinen Hinweis. Es wird in diesem Fall auch
# keine Session gespeichert — Zusatzfragen ohne Chartdaten entstehen also nicht.
MISSING_CHART_DATA_DETAIL = (
    "Die Horoskopdaten für die KI-Auswertung konnten nicht aufbereitet werden. "
    "Es wurde keine Interpretation erstellt und nichts gespeichert. "
    "Bitte versuchen Sie es erneut; bleibt der Fehler bestehen, wenden Sie sich an den Support."
)


def missing_chart_data_event(context_type: str) -> str:
    """SSE-`error`-Event für einen leeren Daten-Prompt — statt eines stillen `done` mit leerer summary.

    Das Frontend (`streamInterpret`) wirft bei `error` und zeigt den Text über `onError` an;
    das vorher gesendete `meta`-Event (Chart/Grafik) bleibt davon unberührt.

    Args:
        context_type: Auswertungsart für das Log (z. B. "horoscope").

    Returns:
        Formatiertes SSE-`error`-Event mit :data:`MISSING_CHART_DATA_DETAIL`.
    """
    logger.warning("Kein Daten-Prompt für die KI-Auswertung (context=%s) — error-Event statt leerer summary", context_type)
    return sse_event("error", {"detail": MISSING_CHART_DATA_DETAIL})


# Fester Fehlertext für eine unerwartete Ausnahme im Stream (IN-06, GitHub Code Scanning
# py/stack-trace-exposure, Alerts #3–#10). Der Wortlaut ist absichtlich derselbe wie
# `STREAM_TEXT.standardStream` in `app/frontend/src/utils/streamErrors.js`: Backend und
# Frontend werden getrennt ausgeliefert, deshalb steht die eine Aussage an zwei Stellen —
# wer sie ändert, ändert beide.
STREAM_ERROR_DETAIL = "Bei der Erstellung der Antwort ist ein Fehler aufgetreten."


def stream_error_event(exc: BaseException) -> str:
    """Übersetzt eine Ausnahme in das SSE-`error`-Event — der einzige Übersetzungspunkt.

    Eine unerwartete Ausnahme (DB-Treiber, HTTP-Client, Anbieter-Antwort) trägt interne
    Hosts, SQL-Fragmente oder Anbietertexte. Diese Diagnose gehört ausschließlich ins Log,
    wo `logger.exception` sie an jeder Aufrufstelle schon festhält — in den Browser geht
    sie nicht (GitHub Code Scanning `py/stack-trace-exposure`, IN-06). Dort steht
    :data:`STREAM_ERROR_DETAIL`.

    Bewusst für den Nutzer formulierte Fehler bleiben erhalten: eine
    :class:`fastapi.HTTPException` mit nicht-leerem `str`-`detail` (z. B. der 429-Pfad des
    Rate-Limits) reicht ihren Text unverändert durch. Ein `detail`, das kein String ist
    (etwa eine Validierungsliste), wird nicht an den Client serialisiert, sondern durch
    :data:`STREAM_ERROR_DETAIL` ersetzt.

    Args:
        exc: Die im äußeren `except` des SSE-Generators gefangene Ausnahme.

    Returns:
        Formatiertes SSE-`error`-Event mit dem Text für den Nutzer.
    """
    detail = getattr(exc, "detail", None)
    if isinstance(exc, HTTPException) and isinstance(detail, str) and detail.strip():
        return sse_event("error", {"detail": detail})
    return sse_event("error", {"detail": STREAM_ERROR_DETAIL})


async def sse_stream_ai_interpretation(
    provider: "ChatProvider",
    summary_prompt: str,
    system_prompt: str,
    response_data: dict,
    meta_fields: dict,
    user: Optional[dict],
    user_id: Optional[int],
    user_persons_id: Optional[int],
    user_person_id_2: Optional[int],
    context_type: str,
    comparison_mode: Optional[str],
    model: Optional[str],
    interp_year: Optional[int],
    interp_month: Optional[int],
    interp_day: Optional[int],
    interp_hour: Optional[int],
    interp_minute: Optional[int],
    location_latitude: Optional[float],
    location_longitude: Optional[float],
    db_session_factory,
    istore_module,
) -> AsyncIterator[str]:
    """Standard SSE streaming generator for AI interpretations.

    Handles: meta event → cache check → provider stream → done event → save → error handling.
    Eliminates the copy-paste pattern across horoscope/nodes/synastry routers.

    Yields:
        SSE event strings: meta, summary_delta, done, saved, error
    """
    import asyncio

    if not summary_prompt:
        yield sse_event("meta", meta_fields)
        yield missing_chart_data_event(context_type)
        return

    yield sse_event("meta", meta_fields)

    cached = provider.get_cached(summary_prompt, system_prompt)

    if cached is not None:
        yield sse_event("done", {"summary": cached})
        if user and user_id is not None:
            try:
                db = db_session_factory()
                try:
                    _interp_id = istore_module.save_or_append_stream_result(
                        db,
                        user_id=user_id,
                        interpretation_id=None,
                        user_question="",
                        query_content=summary_prompt,
                        assistant_content=cached,
                        user_persons_id=user_persons_id,
                        user_person_id_2=user_person_id_2,
                        context_type=context_type,
                        comparison_mode=comparison_mode,
                        model=model or provider.model_name,
                        interp_year=interp_year,
                        interp_month=interp_month,
                        interp_day=interp_day,
                        interp_hour=interp_hour,
                        interp_minute=interp_minute,
                        location_latitude=location_latitude,
                        location_longitude=location_longitude,
                    )
                    yield sse_event("saved", {"interpretation_id": _interp_id})
                finally:
                    db.close()
            except Exception:
                logger.exception("Failed to save cached interpretation")
        return

    summary_parts = []
    try:
        async for chunk in provider.stream_completion(
            summary=summary_prompt,
            system_prompt=system_prompt,
        ):
            summary_parts.append(chunk)
            yield sse_event("summary_delta", {"content": chunk})

        if not summary_parts:
            try:
                text = await asyncio.to_thread(
                    provider.chat_completion,
                    summary_prompt,
                    system_prompt,
                )
                summary_parts = [text]
            except Exception:
                logger.exception("Synchronous fallback failed")

        full_summary = "".join(summary_parts)
        try:
            provider.cache_result(summary_prompt, system_prompt, full_summary)
        except Exception:
            logger.exception("Failed to set cache")

        yield sse_event("done", {"summary": full_summary})

        if user and user_id is not None:
            try:
                db = db_session_factory()
                try:
                    _interp_id = istore_module.save_or_append_stream_result(
                        db,
                        user_id=user_id,
                        interpretation_id=None,
                        user_question="",
                        query_content=summary_prompt,
                        assistant_content=full_summary,
                        user_persons_id=user_persons_id,
                        user_person_id_2=user_person_id_2,
                        context_type=context_type,
                        comparison_mode=comparison_mode,
                        model=model or provider.model_name,
                        interp_year=interp_year,
                        interp_month=interp_month,
                        interp_day=interp_day,
                        interp_hour=interp_hour,
                        interp_minute=interp_minute,
                        location_latitude=location_latitude,
                        location_longitude=location_longitude,
                    )
                    yield sse_event("saved", {"interpretation_id": _interp_id})
                finally:
                    db.close()
            except Exception:
                logger.exception("Failed to save interpretation after stream")

    except Exception as exc:
        logger.exception("Error in AI stream")
        yield stream_error_event(exc)
