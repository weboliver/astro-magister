"""Shared SSE utilities for AI interpretation streaming endpoints."""
from __future__ import annotations

import asyncio
import json
import logging
from typing import TYPE_CHECKING, AsyncIterator, Callable, Optional

from fastapi import HTTPException

# Einzige Literalquelle im Backend ist app/services/providers/__init__.py (Schichtung:
# Service importiert nicht aus routers). Alle bestehenden Imports aus diesem Modul bleiben
# unverändert gültig, weil der Name hier weitergereicht wird.
from app.services.providers import STREAM_ERROR_DETAIL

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

#: 403-Text der Zusatzfrage für Nicht-Spender (D-21); wortgleich in ``followup_message``
#: und im Combin-Anhängepfad genutzt. Nur in ``HTTPException(detail=...)`` verwenden,
#: nicht in ``{"detail": ...}``-Dicts des SSE-Kanals.
FOLLOWUP_MEMBERS_ONLY_DETAIL = (
    "Zusatzfragen sind nur für zahlende Mitglieder verfügbar. "
    "Bitte unterstützen Sie uns über Buy me a coffee: https://buymeacoffee.com/shinengakic"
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


async def iter_with_thinking_status(provider, agen):
    """Liefert ``("status", None)`` hoechstens einmal, dann ``("text", chunk)`` je Text-Chunk.

    Setzt ``provider.on_thinking_status`` auf eine Queue-Notiz und pumpt ``agen``
    in einer eigenen Task in dieselbe Queue. Eine Ausnahme aus dem Pump wird
    nach den bereits gelieferten Texten erneut geworfen. Provider ohne das
    Attribut (Perplexity, Test-Doubles) laufen unveraendert nur ueber den
    Text-Zweig. Der Status traegt keinen Denk-Inhalt und setzt weder
    ``summary_parts`` noch ein ``yielded_any`` beim Aufrufer.
    """
    if not hasattr(provider, "on_thinking_status"):
        async for chunk in agen:
            yield ("text", chunk)
        return

    queue: asyncio.Queue = asyncio.Queue()

    def _on_thinking_status() -> None:
        queue.put_nowait(("status", None))

    async def _pump() -> None:
        try:
            async for chunk in agen:
                queue.put_nowait(("text", chunk))
        except BaseException as exc:  # noqa: BLE001 — wird dem Konsumenten erneut geworfen
            queue.put_nowait(("error", exc))
        else:
            queue.put_nowait(("done", None))

    previous_callback = provider.on_thinking_status
    provider.on_thinking_status = _on_thinking_status
    pump_task = asyncio.create_task(_pump())
    status_sent = False
    try:
        while True:
            kind, payload = await queue.get()
            if kind == "done":
                break
            if kind == "error":
                raise payload
            if kind == "status":
                if not status_sent:
                    status_sent = True
                    yield ("status", None)
                continue
            yield ("text", payload)
    finally:
        provider.on_thinking_status = previous_callback
        pump_task.cancel()
        try:
            await pump_task
        except BaseException:  # noqa: BLE001 — Abbruch/Fehler des Pumps waeren sonst doppelt
            pass


def _save_stream_result_sync(istore_module, db_session_factory, **kwargs):
    """Persist one stream result; the session lives only in this worker thread."""
    db = db_session_factory()
    try:
        return istore_module.save_or_append_stream_result(db, **kwargs)
    finally:
        db.close()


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
    if not summary_prompt:
        yield sse_event("meta", meta_fields)
        yield missing_chart_data_event(context_type)
        return

    yield sse_event("meta", meta_fields)

    cached = provider.get_cached(summary_prompt, system_prompt)

    if cached is not None and cached.strip():
        yield sse_event("done", {"summary": cached})
        if user and user_id is not None:
            try:
                _interp_id = await asyncio.to_thread(
                    _save_stream_result_sync,
                    istore_module,
                    db_session_factory,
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
            # Fehler des einmaligen Fallbacks laufen in den äußeren `except` und
            # erreichen den Browser als bewusst formulierter Provider-Text bzw.
            # STREAM_ERROR_DETAIL — nicht als stiller leerer Stream.
            text = await asyncio.to_thread(
                provider.chat_completion,
                summary_prompt,
                system_prompt,
            )
            summary_parts = [text]

        full_summary = "".join(summary_parts)
        if not full_summary.strip():
            yield sse_event("error", {"detail": STREAM_ERROR_DETAIL})
            return
        try:
            provider.cache_result(summary_prompt, system_prompt, full_summary)
        except Exception:
            logger.exception("Failed to set cache")

        yield sse_event("done", {"summary": full_summary})

        if user and user_id is not None:
            try:
                _interp_id = await asyncio.to_thread(
                    _save_stream_result_sync,
                    istore_module,
                    db_session_factory,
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
            except Exception:
                logger.exception("Failed to save interpretation after stream")

    except Exception as exc:
        logger.exception("Error in AI stream")
        yield stream_error_event(exc)
