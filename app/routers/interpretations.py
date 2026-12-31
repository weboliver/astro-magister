"""CRUD-Router für Interpretations-Sessions und Folgefragen."""
from __future__ import annotations

import asyncio
import json
import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from app import config as app_config
from app.db.models.interpretations import UserInterpretation
from app.db.session import get_session
from app.routers.auth import _get_user_from_request, require_authenticated_user
from app.routers._sse_utils import (
    FOLLOWUP_MEMBERS_ONLY_DETAIL,
    STREAM_ERROR_DETAIL,
    iter_with_thinking_status,
    stream_error_event,
)
from app.schemas.interpretations import (
    FollowupMessageCreate,
    InterpretationCreate,
    InterpretationCreatedOut,
    InterpretationListItem,
    InterpretationOut,
    MessageOut,
)
from app.services.auth import is_poweruser
from app.services import auth as auth_service
from app.services import interpretation_store as store
from app.services.providers import (
    ProviderRequestFailed,
    apply_output_budget,
    get_chat_provider,
)
from app.services import prompts
from app.services.auth_security import (
    build_ai_rate_limit_error_detail,
    check_ai_rate_limit,
    get_client_ip,
    log_auth_event,
)

router = APIRouter(
    prefix="/interpretations",
    tags=["interpretations"],
    dependencies=[Depends(require_authenticated_user)],
)
logger = logging.getLogger(__name__)

#: Ausgabebudget der Folgefrage je Stufe (D-11a, D-24).
#:
#: Jeder Wert liegt **über dem Default beider Provider für dieselbe Stufe**,
#: damit die Folgefrage nicht an einer Grenze endet, die für eine
#: Vollauswertung gedacht war. Es ist jeweils die nächsthöhere Stufe des
#: stärkeren Providers und bleibt unterhalb der Kontextfenster:
#:
#: | Stufe           | Perplexity-Default | Mistral-Default | hier  |
#: |-----------------|--------------------|-----------------|-------|
#: | Laie            | 4096               | 8192            | 9216  |
#: | Fortgeschritten | 8192               | 12288           | 16384 |
#: | Experte         | 9216               | 32768           | 36864 |
#:
#: ``tests/test_followup_roles.py`` hält die Werte gegen die echten
#: Konstruktor-Defaults beider Provider, damit sie nicht still darunter fallen.
#:
#: Plan 06 (70.1): Die Mistral-Defaults wurden mit der Budgetformel gegen die
#: gemessenen Completion-Tokens der gewählten Varianten geprüft
#: (Fortgeschritten 4129 → 6194, Experte 1443 → 2165) und bleiben unverändert
#: (12288 bzw. 32768); daher bleiben auch die Folgefrage-Werte oben unverändert:
#: Fortgeschritten bleibt Mistral-Default + 4096, Experte das Literal 36864.
FOLLOWUP_OUTPUT_TOKENS: dict[str, int] = {
    "Laie": 9216,
    "Fortgeschritten": 16384,
    "Experte": 36864,
}


def _sse_event(event: str, data: dict) -> str:
    """Format a Server-Sent Events message.

    Args:
        event: Event type string.
        data: Data dictionary to serialize as JSON.

    Returns:
        Formatted SSE string.
    """
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _require_user(request: Request) -> dict:
    """Require authenticated user from request.

    Args:
        request: FastAPI Request.

    Returns:
        User dict.

    Raises:
        HTTPException: If not authenticated.
    """
    user = _get_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Unauthorized")
    return user


def _to_list_item(interp: UserInterpretation) -> InterpretationListItem:
    """Convert UserInterpretation to list item for API response.

    Args:
        interp: UserInterpretation database model.

    Returns:
        InterpretationListItem for list display.
    """
    first_question: Optional[str] = None
    if interp.messages:
        first_question = store.get_first_user_question(interp.messages)

    item = InterpretationListItem(
        id=interp.id,
        context_type=interp.context_type,
        created=interp.created,
        interp_year=interp.interp_year,
        interp_month=interp.interp_month,
        interp_day=interp.interp_day,
        interp_hour=interp.interp_hour,
        interp_minute=interp.interp_minute,
        location_city=interp.location_city,
        user_persons_id=interp.user_persons_id,
        user_person_id_2=interp.user_person_id_2,
        comparison_mode=interp.comparison_mode,
        first_question=first_question,
    )

    if interp.context_type in ("synastry", "combin_transits"):
        if interp.user_person and interp.user_person.name:
            item.user_person_name = interp.user_person.name
        elif interp.user_persons_id is None:
            item.user_person_name = "Eigenes Profil"
        if (
            interp.user_person_2
            and interp.user_person_2.user_id == interp.user_id
            and interp.user_person_2.name
        ):
            item.user_person_2_name = interp.user_person_2.name
        elif interp.user_person_id_2 is None:
            item.user_person_2_name = "Eigenes Profil"

    return item


# ---------------------------------------------------------------------------
# POST /interpretations  – neue Session anlegen
# ---------------------------------------------------------------------------

@router.post("", response_model=InterpretationCreatedOut, status_code=201)
def create_interpretation(payload: InterpretationCreate, request: Request):
    """Create a new interpretation session.

    Args:
        payload: InterpretationCreate with context type and birth data.
        request: FastAPI Request.

    Returns:
        InterpretationCreatedOut with new interpretation ID.

    Raises:
        HTTPException: If unauthorized or person not found.
    """
    user = _require_user(request)
    for person_id in (payload.user_persons_id, payload.user_person_id_2):
        if person_id is None:
            continue
        person = auth_service.get_person(user["id"], person_id)
        if not person:
            raise HTTPException(status_code=403, detail="Person not found or access denied")
    db = get_session()
    try:
        interp = store.create_interpretation(db, user_id=user["id"], payload=payload)
        return InterpretationCreatedOut(id=interp.id)
    finally:
        db.close()


@router.get("", response_model=List[InterpretationListItem])
def list_interpretations(
    request: Request,
    context_type: Optional[str] = Query(None),
    user_persons_id: Optional[int] = Query(None),
    own_profile_only: bool = Query(False),
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
):
    """List user's interpretation sessions with optional filters.

    Args:
        request: FastAPI Request.
        context_type: Optional filter by context type.
        user_persons_id: Optional filter by person ID.
        own_profile_only: Only show own profile interpretations.
        limit: Max results to return.
        offset: Pagination offset.

    Returns:
        List of InterpretationListItem objects.
    """
    user = _require_user(request)
    db = get_session()
    try:
        items = store.list_interpretations(
            db,
            user_id=user["id"],
            context_type=context_type,
            user_persons_id=user_persons_id,
            own_profile_only=own_profile_only,
            limit=limit,
            offset=offset,
        )
        return [_to_list_item(i) for i in items]
    finally:
        db.close()


# ---------------------------------------------------------------------------
# GET /interpretations/{id}  – Session + Kette laden
# ---------------------------------------------------------------------------

@router.get("/{interpretation_id}", response_model=InterpretationOut)
def get_interpretation(interpretation_id: int, request: Request):
    """Get interpretation session with all messages.

    Args:
        interpretation_id: ID of interpretation to retrieve.
        request: FastAPI Request.

    Returns:
        InterpretationOut with full session and message history.

    Raises:
        HTTPException: If not found or unauthorized.
    """
    user = _require_user(request)
    db = get_session()
    try:
        interp = store.get_interpretation(db, user_id=user["id"], interpretation_id=interpretation_id)
        if interp is None:
            raise HTTPException(status_code=404, detail="Interpretation not found")
        messages = store.get_messages_ordered(db, interp.id)
        return InterpretationOut(
            id=interp.id,
            user_persons_id=interp.user_persons_id,
            user_person_id_2=interp.user_person_id_2,
            context_type=interp.context_type,
            comparison_mode=interp.comparison_mode,
            model=interp.model,
            interp_year=interp.interp_year,
            interp_month=interp.interp_month,
            interp_day=interp.interp_day,
            interp_hour=interp.interp_hour,
            interp_minute=interp.interp_minute,
            location_country=interp.location_country,
            location_region=interp.location_region,
            location_city=interp.location_city,
            location_longitude=interp.location_longitude,
            location_latitude=interp.location_latitude,
            transit_location_latitude=interp.transit_location_latitude,
            transit_location_longitude=interp.transit_location_longitude,
            created=interp.created,
            messages=[MessageOut.model_validate(m) for m in messages],
        )
    finally:
        db.close()


@router.delete("/{interpretation_id}", status_code=204)
def delete_interpretation(interpretation_id: int, request: Request):
    """Delete an interpretation session.

    Args:
        interpretation_id: ID of interpretation to delete.
        request: FastAPI Request.

    Raises:
        HTTPException: If not found or unauthorized.
    """
    user = _require_user(request)
    db = get_session()
    try:
        deleted = store.delete_interpretation(db, user_id=user["id"], interpretation_id=interpretation_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="Interpretation not found")
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Threadgebundene Session-Helfer für die Zusatzfrage (D-03)
# ---------------------------------------------------------------------------


def _load_interpretation_snapshot(user_id, interpretation_id):
    """Load the plain interpretation snapshot; the session lives in this thread."""
    db = get_session()
    try:
        interp = store.get_interpretation(db, user_id=user_id, interpretation_id=interpretation_id)
        if interp is None:
            return None
        return {
            "context_type": interp.context_type,
            "user_persons_id": interp.user_persons_id,
            "model": interp.model,
        }
    finally:
        db.close()


def _load_history_and_append_followup(user_id, interpretation_id, content, model=None, reasoning_effort=None):
    """Load the history and persist user/query for a follow-up in one thread-bound session.

    Mit ``model``/``reasoning_effort`` (Plan 70.1-05, D-13/D-14) werden die
    gespeicherten Denk-Blöcke als ``thinking_by_position`` an
    ``build_message_history`` gegeben; das Replay entscheidet dort selbst über
    Modell-/Effort-Gleichheit je Runde, sonst bleibt der String-Pfad bestehen.
    """
    db = get_session()
    try:
        interp = store.get_interpretation(db, user_id=user_id, interpretation_id=interpretation_id)
        if interp is None:
            raise HTTPException(status_code=404, detail="Interpretation not found")
        existing_messages = store.get_messages_ordered(db, interpretation_id)
        thinking_by_position = {}
        try:
            for row in store.load_thinking_blocks(db, interpretation_id):
                try:
                    blocks = json.loads(row.blocks) if row.blocks else []
                except (json.JSONDecodeError, ValueError, TypeError):
                    continue
                thinking_by_position[row.position] = {
                    "model": row.model,
                    "reasoning_effort": row.reasoning_effort,
                    "blocks": blocks,
                }
        except Exception:
            # WR-08/D-14: Fehlende Blöcke (z. B. Migration noch nicht
            # angewendet) dürfen die Folgefrage nicht scheitern lassen —
            # Rollback und weiter ohne Replay.
            db.rollback()
            logger.exception(
                "Denk-Blöcke konnten nicht geladen werden (interpretation=%d); Folgefrage ohne Replay",
                interpretation_id,
            )
            thinking_by_position = {}
        history = store.build_message_history(
            existing_messages,
            keep_full_rounds=3,
            thinking_by_position=thinking_by_position,
            model=model,
            reasoning_effort=reasoning_effort,
        )
        history.append({"role": "user", "content": content})
        next_pos = store.get_next_round_position(db, interpretation_id)
        store.append_message(db, interp, role="user", content=content, position=next_pos)
        store.append_message(db, interp, role="query", content=content, position=next_pos)
        return history, next_pos
    finally:
        db.close()


def _append_followup_assistant(
    user_id, interpretation_id, content, position,
    thinking_blocks=None, thinking_model=None, thinking_reasoning_effort=None,
):
    """Persist the assistant answer in its own thread-bound session.

    Mit ``thinking_blocks`` (Plan 70.1-05, D-11) werden die Blöcke dieser
    Runde unter derselben ``position`` gespeichert — nur bei nichtleerer
    Liste; ohne Blöcke bleibt der Bestandspfad unverändert (D-14).
    """
    db = get_session()
    try:
        interp = store.get_interpretation(db, user_id=user_id, interpretation_id=interpretation_id)
        if interp is None:
            logger.warning(
                "Interpretation %d was deleted while streaming; skipping assistant message",
                interpretation_id,
            )
            return
        store.append_message(db, interp, role="assistant", content=content, position=position)
        if thinking_blocks:
            # WR-01/D-14: Die Antwort ist bereits gespeichert; ein Fehler beim
            # optionalen Block-Speichern darf sie nicht als verloren melden.
            try:
                store.save_thinking_blocks(
                    db,
                    interpretation_id,
                    position,
                    model=thinking_model,
                    reasoning_effort=thinking_reasoning_effort,
                    blocks=thinking_blocks,
                )
            except Exception:
                db.rollback()
                logger.exception(
                    "Denk-Blöcke konnten nicht gespeichert werden (interpretation=%d, position=%d)",
                    interpretation_id,
                    position,
                )
    finally:
        db.close()


# ---------------------------------------------------------------------------
# POST /interpretations/{id}/messages  – Folgefrage stellen (SSE-Stream)
# ---------------------------------------------------------------------------

@router.post("/{interpretation_id}/messages")
async def followup_message(
    interpretation_id: int,
    payload: FollowupMessageCreate,
    request: Request,
):
    """Stream a follow-up question to an existing interpretation session.

    Args:
        interpretation_id: ID of the interpretation session.
        payload: FollowupMessageCreate with the follow-up question content.
        request: FastAPI Request.

    Returns:
        StreamingResponse with SSE events containing the AI response.

    Raises:
        HTTPException: If interpretation not found, unauthorized, not a power user,
            or rate limited.
    """
    user = _require_user(request)

    try:
        snapshot = await asyncio.to_thread(_load_interpretation_snapshot, user["id"], interpretation_id)
        if snapshot is None:
            raise HTTPException(status_code=404, detail="Interpretation not found")

        if not is_poweruser(user["id"]):
            raise HTTPException(
                status_code=403,
                detail=FOLLOWUP_MEMBERS_ONLY_DETAIL,
            )

        # Rate-Limit vor dem Streamen prüfen — der Feature-Name ist der persistierte
        # context_type, damit Zusatzfrage und Erstauswertung denselben Zähler treffen (D-12).
        rate_limit = await asyncio.to_thread(check_ai_rate_limit, request, user_id=user["id"], feature=snapshot["context_type"] or 'interp')
        if not rate_limit.allowed:
            log_auth_event(
                event_type="ai_rate_limited",
                success=False,
                username=user.get("username"),
                user_id=user.get("id"),
                ip_address=get_client_ip(request),
                user_agent=request.headers.get("user-agent"),
                detail="Interpretation followup rate limit exceeded",
            )
            raise HTTPException(
                status_code=429,
                detail=build_ai_rate_limit_error_detail(rate_limit),
                headers={"Retry-After": str(rate_limit.retry_after_seconds)},
            )

        # Stufe je Folgefrage neu auflösen (D-10): Subjekt ist bei Synastrie
        # user_persons_id, konsistent zur Hauptauswertung. Stufe und Modell hängen
        # zusammen — vorher ging hier gar keine Stufe an den Provider.
        # Plan 70.1-05 (D-16): Provider **vor** dem Historienbau erzeugen, damit
        # sein Modell/Effort die Soll-Werte für den Denk-Block-Abgleich liefern
        # und die Folgefrage dasselbe Modell/dieselbe Denkstufe wie die
        # Erstantwort derselben Stufe nutzt. Die Schutzschritte oben
        # (Eigentümer-Snapshot, is_poweruser, Rate-Limit) bleiben davor bestehen.
        role_name = auth_service.get_role_name_for_subject(user["id"], snapshot["user_persons_id"])
        if role_name not in prompts.STUFEN:
            role_name = "Laie"

        provider = get_chat_provider(role_type=role_name)
        apply_output_budget(provider, FOLLOWUP_OUTPUT_TOKENS[role_name])

        # Bisherige Kette laden und neue Frage anhängen (nur query + assistant als
        # Kontext; ältere Runden werden beim Lesen mechanisch verdichtet — D-11/D-23).
        # Nutzerfrage und Query sofort persistieren (beide mit identischer Position).
        history, next_pos = await asyncio.to_thread(
            _load_history_and_append_followup,
            user["id"],
            interpretation_id,
            payload.content,
            model=provider.model_name,
            reasoning_effort=getattr(provider, "reasoning_effort", None),
        )

        # Der gemeinsame Regelblock fährt als führende System-Nachricht mit (TEXT-05):
        # derselbe Text, den system_prompt() komponiert, aber ohne Art-Struktur — die
        # Folgefrage wird damit keine zweite Vollauswertung. Die Liste ist neu und wird
        # nie persistiert, `history` bleibt unverändert (D-24, kein ABC-Keyword).
        messages_for_provider = [
            {
                "role": "system",
                "content": prompts.followup_rules_block(
                    snapshot["context_type"], role_name
                ),
            },
            *history,
        ]

    except HTTPException:
        raise
    except Exception:
        logger.exception("Error preparing followup for interpretation %d", interpretation_id)
        # WR-08: Kein Ausnahmetext an den Browser (SQL, Tabellennamen, Hosts).
        raise HTTPException(status_code=500, detail=STREAM_ERROR_DETAIL)

    async def event_stream():
        if app_config.DISABLE_AI:
            placeholder = "\n\n---\n\n**KI-Interpretation ist derzeit deaktiviert.**\n*(DISABLE_AI ist gesetzt — keine Perplexity-Anfragen werden gesendet.)*\n\n---\n\n"
            yield _sse_event("summary_delta", {"content": placeholder})
            yield _sse_event("done", {"summary": placeholder})
            return
        summary_parts: list[str] = []
        try:
            async for kind, chunk in iter_with_thinking_status(
                provider,
                provider.stream_messages(messages_for_provider),
            ):
                if kind == "status":
                    yield _sse_event("status", {"phase": "thinking"})
                    continue
                summary_parts.append(chunk)
                yield _sse_event("summary_delta", {"content": chunk})

            full_answer = "".join(summary_parts)
            if not full_answer.strip():
                yield _sse_event("error", {"detail": STREAM_ERROR_DETAIL})
                return

            # KI-Antwort persistieren (Denk-Blöcke dieser Runde mitführen, D-11)
            try:
                await asyncio.to_thread(
                    _append_followup_assistant,
                    user["id"],
                    interpretation_id,
                    full_answer,
                    next_pos,
                    thinking_blocks=getattr(provider, "collected_thinking_blocks", []),
                    thinking_model=provider.model_name,
                    thinking_reasoning_effort=getattr(provider, "reasoning_effort", None),
                )
            except Exception as e:
                logger.exception(f"Failed to persist assistant message for interpretation {interpretation_id}: {e}")

            yield _sse_event("done", {"summary": full_answer})

        except Exception as exc:
            if isinstance(exc, ProviderRequestFailed):
                # WR-03: Der Anbieter meldet nur Typ/Grund; ein Traceback
                # würde den (bereinigten) Fehlertext erneut ins Log bringen.
                logger.error(
                    "Error streaming followup for interpretation %d: type=%s reason=%s",
                    interpretation_id,
                    type(exc).__name__,
                    exc.reason,
                )
            else:
                logger.exception("Error streaming followup for interpretation %d", interpretation_id)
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
