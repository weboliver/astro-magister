"""Mistral AI chat provider — implements ChatProvider ABC.

Uses the mistralai SDK for chat completions and SSE streaming.
Activated when CHAT_PROVIDER=mistral.
"""
import asyncio
import logging
import time
from typing import Optional, Dict, Any, AsyncIterator, List

import httpx
import httpx2
from mistralai.client import Mistral
from mistralai.client.errors import MistralError

from app import config as app_config
from app.services import prompts
from app.services.providers import (
    ChatProvider,
    PROVIDER_ERROR_DETAILS,
    ProviderRequestFailed,
)
from app.services.providers._cache import (
    CacheBackend,
    create_provider_cache,
    make_cache_key,
    cache_get,
    cache_set,
)

logger = logging.getLogger(__name__)

# Retry-Wartezeiten laufen ausschließlich über diese Aliase, damit Tests nur den Provider
# patchen und nicht prozessweit asyncio.sleep/time.sleep (anyio/Starlette im TestClient).
_async_sleep = asyncio.sleep
_sync_sleep = time.sleep

# Modellwahl je Stufe (70.1, User-Entscheidungen 2026-12-28): fest gepinnt
# und ohne "-latest"-Alias. Alle Stufen Small 4: Laie und Fortgeschritten
# mit ausdruecklichem "none" (Denken aus; Fortgeschritten gemessen erster
# Text nach 0,487 s), Experte mit "high" (Denken an, gemessen erster Text
# nach 25,3 s - dafuer ist die Wartezeile "denkt nach" sichtbar; in den
# Einstellungen steht bei Auswahl Experte ein Laenger-Hinweis). Die
# zwischenzeitliche Medium-2604-Abbildung ist damit ersetzt; Medium 2604
# (deprecated, Retirement 2027-04-30) wird nicht mehr verwendet. Die
# Stufen unterscheiden sich nur noch in Denkstufe und Token-Budget.
MISTRAL_MODEL_SMALL = "mistral-small-2603"
MISTRAL_TIMEOUT_MS = 300000
DEFAULT_MISTRAL_MODEL = MISTRAL_MODEL_SMALL

ROLE_MODEL_EFFORT = {
    "Laie": (MISTRAL_MODEL_SMALL, "none"),
    "Fortgeschritten": (MISTRAL_MODEL_SMALL, "none"),
    "Experte": (MISTRAL_MODEL_SMALL, "high"),
}

_MISTRAL_CACHE = create_provider_cache(
    prefix="mistral",
    max_entries=int(app_config.MISTRAL_CACHE_MAXSIZE),
    ttl_seconds=int(app_config.MISTRAL_CACHE_TTL),
    redis_url=app_config.get_store_url() or None,
    cache_backend_type=(app_config.get_env_setting("PERPLEXITY_CACHE_BACKEND") or "local").strip().lower(),
)


def _is_unset_or_none(value: Any) -> bool:
    """True fuer nicht gesetzte SDK-Felder (``UNSET``-Sentinel der Klasse ``Unset`` oder ``None``)."""
    if value is None:
        return True
    return type(value).__name__ == "Unset"


def _to_plain(value: Any) -> Any:
    """Wandelt Dict-/Objektform eines Chunks rekursiv in plaines JSON-Daten um.

    Nicht gesetzte Felder (UNSET/None) werden weggelassen, damit der Block mit
    ``json.dumps`` speicherbar und unveraendert als ein ThinkChunk ruecksendbar ist.
    """
    if _is_unset_or_none(value):
        return None
    if isinstance(value, dict):
        return {
            key: _to_plain(item)
            for key, item in value.items()
            if not _is_unset_or_none(item)
        }
    if isinstance(value, (list, tuple)):
        return [_to_plain(item) for item in value]
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        try:
            return _to_plain(model_dump())
        except Exception:
            pass
    if hasattr(value, "__dict__"):
        return {
            key: _to_plain(item)
            for key, item in vars(value).items()
            if not key.startswith("_") and not _is_unset_or_none(item)
        }
    return value


def _chunk_type(chunk: Any) -> Optional[str]:
    if isinstance(chunk, dict):
        value = chunk.get("type")
    else:
        value = getattr(chunk, "type", None)
    return value if isinstance(value, str) else None


def _serialize_think_chunk(chunk: Any) -> Dict[str, Any]:
    """Serialisiert einen ThinkChunk (Dict- oder Objektform) vollstaendig.

    Felder: ``type``, ``thinking`` (rekursiv), ``signature``, ``closed``;
    nicht gesetzte Felder werden weggelassen.
    """
    plain = _to_plain(chunk)
    if not isinstance(plain, dict):
        return {"type": "thinking", "thinking": []}
    result: Dict[str, Any] = {"type": plain.get("type", "thinking")}
    thinking = plain.get("thinking")
    result["thinking"] = thinking if isinstance(thinking, list) else []
    for field in ("signature", "closed"):
        if field in plain and not _is_unset_or_none(plain[field]):
            result[field] = plain[field]
    for key, value in plain.items():
        if key not in result:
            result[key] = value
    return result


def _split_delta(content: Any) -> tuple:
    """Wertet den Rohtyp von ``delta.content`` direkt aus (Text vs. Denken).

    Returns:
        ``(text, thinking_blocks)`` — sichtbarer Text und serialisierte
        Think-Bloecke. Denk-Chunks werden nie als Text geliefert.
    """
    if content is None:
        return "", []
    if isinstance(content, str):
        return content, []
    items = list(content) if isinstance(content, (list, tuple)) else [content]
    parts: List[str] = []
    blocks: List[Dict[str, Any]] = []
    for chunk in items:
        if isinstance(chunk, str):
            parts.append(chunk)
            continue
        if _chunk_type(chunk) == "thinking":
            blocks.append(_serialize_think_chunk(chunk))
            continue
        text = chunk.get("text") if isinstance(chunk, dict) else getattr(chunk, "text", None)
        if isinstance(text, str):
            parts.append(text)
    return "".join(parts), blocks


def _merge_thinking_block(existing: Dict[str, Any], new_block: Dict[str, Any]) -> Dict[str, Any]:
    """Fuehrt zwei aufeinanderfolgende ThinkChunk-Teilstuecke zu einem Block zusammen.

    Benachbarte Text-Eintraege in ``thinking`` werden aneinandergehaengt, andere
    Eintragsarten bleiben in Reihenfolge erhalten; ``signature``/``closed``
    stammen aus dem letzten Delta, das den Wert traegt.
    """
    merged_thinking: List[Dict[str, Any]] = []
    for entry in list(existing.get("thinking") or []) + list(new_block.get("thinking") or []):
        plain_entry = _to_plain(entry)
        if not isinstance(plain_entry, dict):
            plain_entry = {"type": "text", "text": str(plain_entry)}
        is_text = plain_entry.get("type") == "text" or (
            "type" not in plain_entry and isinstance(plain_entry.get("text"), str)
        )
        if (
            is_text
            and merged_thinking
            and merged_thinking[-1].get("type") == "text"
            and isinstance(merged_thinking[-1].get("text"), str)
            and isinstance(plain_entry.get("text"), str)
        ):
            merged_thinking[-1] = {
                **merged_thinking[-1],
                "text": merged_thinking[-1]["text"] + plain_entry["text"],
            }
        else:
            merged_thinking.append(dict(plain_entry))
    result: Dict[str, Any] = {"type": "thinking", "thinking": merged_thinking}
    for field in ("signature", "closed"):
        if field in new_block and not _is_unset_or_none(new_block[field]):
            result[field] = new_block[field]
        elif field in existing and not _is_unset_or_none(existing[field]):
            result[field] = existing[field]
    for source in (existing, new_block):
        for key, value in source.items():
            if key not in result:
                result[key] = value
    return result


def _classify_provider_exception(exc: BaseException) -> str:
    """Ordnet eine Anbieter-Ausnahme typisiert einem festen Fehlergrund zu (D-01).

    Klassifikation ausschließlich über ``MistralError.status_code`` und die
    ``httpx``-/``httpx2``-Exceptionklassen (das SDK 3.7.0 nutzt intern ``httpx2``) —
    keine Substring-Suche in ``str(exc)``, damit weder Provider-Body noch
    Ausnahmetext in den Nutzertext gelangen.
    """
    if isinstance(exc, ProviderRequestFailed):
        return exc.reason if exc.reason in PROVIDER_ERROR_DETAILS else "unexpected"
    if isinstance(exc, MistralError):
        status = getattr(exc, "status_code", None)
        if status == 429:
            return "rate_limited"
        if status in (401, 403):
            return "auth_config"
        if status in (408, 504):
            return "timeout"
        return "unexpected"
    if isinstance(exc, (httpx.TimeoutException, httpx2.TimeoutException)):
        return "timeout"
    if isinstance(exc, (httpx.TransportError, httpx2.TransportError)):
        return "unexpected"
    return "unexpected"


def _choice_finish_reason(choices: Any) -> Optional[str]:
    """``finish_reason`` des ersten Choices — SDK-Objekt oder Fake, sonst None."""
    if not choices:
        return None
    try:
        value = getattr(choices[0], "finish_reason", None)
    except Exception:
        return None
    return value if isinstance(value, str) else None


def _provider_status_code(exc: BaseException) -> Optional[int]:
    """Numerischer HTTP-Status einer SDK-Ausnahme — ohne jeden Ausnahmetext.

    Nur ``MistralError`` trägt ``status_code`` verlässlich; andere Typen
    (auch ``ProviderRequestFailed`` mit eigenem ``status_code`` 503) liefern
    bewusst ``None``, damit der Replay-Rückfall unten nur auf echte
    Anbieter-Antworten reagiert.
    """
    if not isinstance(exc, MistralError):
        return None
    status = getattr(exc, "status_code", None)
    return status if isinstance(status, int) else None


def _log_provider_error(context: str, exc: BaseException, reason: str) -> None:
    """Loggt einen Anbieterfehler ohne Ausnahmetext und ohne Traceback (WR-03).

    Der SDK-Fehlertext enthält den Antwort-Body des Anbieters; eine
    Validierungsantwort könnte darin die gesendeten Eingaben — inklusive
    replayter Denk-Blöcke und Chat-Verlauf — zurückspiegeln. Ins Log dürfen
    deshalb nur Ausnahmetyp, numerischer Status und der klassifizierte
    Grund. Zusammen mit ``raise ... from None`` erreicht der Body auch über
    einen ``logger.exception``-Aufruf im Router nicht mehr das Log.
    """
    logger.error(
        "%s: type=%s status=%s reason=%s",
        context,
        type(exc).__name__,
        _provider_status_code(exc),
        reason,
    )


def _strip_thinking_entries(messages: Any) -> tuple:
    """Entfernt Thinking-Einträge aus Listen-Contents — Kopie, kein Mutieren.

    Returns:
        ``(bereinigte_nachrichten, entfernt)`` — ``entfernt`` ist True, wenn
        mindestens ein ``thinking``-Eintrag gestrichen wurde. Übrige Einträge
        (v. a. der sichtbare Text) bleiben unverändert erhalten.
    """
    stripped: List[Any] = []
    removed = False
    for message in messages or []:
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, list):
            stripped.append(message)
            continue
        kept = [chunk for chunk in content if _chunk_type(chunk) != "thinking"]
        if len(kept) == len(content):
            stripped.append(message)
            continue
        removed = True
        stripped.append({**message, "content": kept if kept else ""})
    return stripped, removed


class MistralClient(ChatProvider):
    """Mistral AI chat completion provider.

    Activated when CHAT_PROVIDER=mistral env var is set.
    Implements the ChatProvider ABC — routers never import this class directly.
    """

    def __init__(self, api_key: Optional[str] = None, role_type: str = "Laie"):
        self.role_type = role_type or "Laie"
        self.api_key = api_key or app_config.MISTRAL_API_KEY

        # Modell und Denkstufe je Stufe aus der einen Abbildung (D-01 bis D-04).
        self._model, self._reasoning_effort = ROLE_MODEL_EFFORT.get(
            self.role_type, ROLE_MODEL_EFFORT["Laie"]
        )

        # Optionaler Denk-Status-Kanal (kein ABC-Vertrag): Callback ohne
        # Argumente, genau einmal je Versuch beim ersten ThinkChunk; die
        # serialisierten Bloecke desselben Versuchs stehen danach in
        # ``collected_thinking_blocks`` (nie als Text, nie im Cache/Log).
        self.on_thinking_status = None
        self.collected_thinking_blocks: List[Dict[str, Any]] = []
        self._thinking_block_open = False
        # WR-04: ``finish_reason`` des letzten Versuchs ("stop"/"length"/…).
        # Bei "length" ist der Text abgeschnitten und darf nicht in den
        # Cache; ganz ohne Text ersetzt ein Fehler den identischen
        # (kostenpflichtigen) Fallback-Aufruf der Router.
        self.last_finish_reason: Optional[str] = None

        # Token budget — Mistral tends to produce shorter output than Perplexity
        # Plan 06 nach der Formel max(heute, ceil(1.5 * gemessene Completion-Tokens
        # der gewaehlten Variante)) geprueft, beide mit finish_reason "stop" (kein
        # 65536-Untergrenzenfall): Fortgeschritten Small/none (gemessen 1430):
        # max(12288, ceil(1.5*1430)=2145) = 12288; Experte Small/high (gemessen
        # 3899): max(32768, ceil(1.5*3899)=5849) = 32768. Budgets unveraendert.
        # Laie wurde nicht gemessen und bleibt unveraendert.
        if self.role_type == "Fortgeschritten":
            self._max_tokens = 12288
        elif self.role_type == "Experte":
            self._max_tokens = 32768
        else:
            self._max_tokens = 8192

        # Initialize system prompts (reuse PerplexityClient's prompt structure)
        self.system_prompt = {}
        self._init_system_prompts()

        # Public tokens attr — PerplexityClient compat (used in interpretations.py)
        self.tokens = self._max_tokens

        # Share module-level cache across all instances (like PerplexityClient)
        self._cache = _MISTRAL_CACHE

        # Lazy SDK client — created on first request
        self._sdk_client = None

        if not self.api_key:
            logger.warning("MISTRAL_API_KEY not set. Mistral requests will fail.")

    def _get_sdk_client(self) -> Mistral:
        """Lazily create the Mistral SDK client."""
        if self._sdk_client is None:
            if not self.api_key:
                raise ProviderRequestFailed("auth_config")
            self._sdk_client = Mistral(api_key=self.api_key)
        return self._sdk_client

    # ---------------------------------------------------------------------------
    # System prompts — einzige Quelle ist app.services.prompts (D-01)
    # ---------------------------------------------------------------------------
    def _init_system_prompts(self) -> None:
        """Baut das ``system_prompt``-Dict aus dem gemeinsamen Prompt-Modul (D-01).

        Die parameterlose Signatur bleibt, weil der Paritätstest beide Clients
        für dieselbe Stufe konstruiert.
        """
        stufe = self.role_type or "Laie"
        self.system_prompt = {
            key: prompts.system_prompt(key, stufe) for key in prompts.PROMPT_KEYS
        }

    def system_prompt_for_type(self, type_of_prompt: str) -> str:
        """Return the full system prompt text for a given prompt type key."""
        if type_of_prompt not in self.system_prompt:
            raise ValueError(f"Unknown prompt type: {type_of_prompt}")
        return self.system_prompt[type_of_prompt]

    # ---------------------------------------------------------------------------
    # ChatProvider ABC method implementations
    # ---------------------------------------------------------------------------
    @property
    def model_name(self) -> str:
        return self._model

    @property
    def reasoning_effort(self) -> Optional[str]:
        return self._reasoning_effort

    @reasoning_effort.setter
    def reasoning_effort(self, value: Optional[str]) -> None:
        self._reasoning_effort = value

    def _effort_kwargs(self) -> Dict[str, str]:
        """SDK-Kwargs fuer die Denkstufe; leer, wenn sie ausgelassen wird.

        Experte/Medium (Plan 06, gemessene Variante exp-medium): ``None``
        bedeutet, den Parameter gar nicht zu senden (SDK-Default UNSET),
        statt einen Wert zu raten, den das Modell ablehnen koennte.
        """
        if self._reasoning_effort is None:
            return {}
        return {"reasoning_effort": self._reasoning_effort}

    def _reset_thinking_blocks(self) -> None:
        self.collected_thinking_blocks = []
        self._thinking_block_open = False
        self.last_finish_reason = None

    def _fire_thinking_status(self) -> None:
        callback = self.on_thinking_status
        if callback is None:
            return
        try:
            callback()
        except Exception:
            # Der Status-Kanal darf den sichtbaren Text nie kippen; der
            # Denk-Inhalt selbst wird nirgends geloggt.
            logger.debug("thinking status callback failed")

    def _collect_thinking_blocks(self, blocks: List[Dict[str, Any]]) -> bool:
        """Sammelt serialisierte Bloecke eines Deltas; Teilstuecke werden gemerged."""
        if not blocks:
            self._thinking_block_open = False
            return False
        for block in blocks:
            if self._thinking_block_open and self.collected_thinking_blocks:
                self.collected_thinking_blocks[-1] = _merge_thinking_block(
                    self.collected_thinking_blocks[-1], block
                )
            else:
                self.collected_thinking_blocks.append(_to_plain(block))
            self._thinking_block_open = True
        return True

    def resolve_system_prompt(self, prompt_key_or_text: Optional[str]) -> Optional[str]:
        """Resolve a system prompt key (e.g. 'horoskop') to full prompt
        text, or pass through raw text unchanged.
        """
        if prompt_key_or_text is None:
            return None
        if prompt_key_or_text in self.system_prompt:
            return self.system_prompt[prompt_key_or_text]
        return prompt_key_or_text

    def get_cached(self, summary: str, system_prompt: Optional[str] = None) -> Optional[str]:
        if app_config.DISABLE_AI:
            return None
        resolved = self.resolve_system_prompt(system_prompt)
        key = make_cache_key(summary, resolved, f"{self._model}:{self._reasoning_effort}")
        return cache_get(self._cache, key)

    def cache_result(self, summary: str, system_prompt: Optional[str], text: str) -> None:
        if self.last_finish_reason == "length":
            # WR-04: Abgeschnittener Text nie für sieben Tage als vollständig
            # cachen — die Router rufen ``cache_result`` zentral nach jedem
            # frischen Stream/Fallback auf.
            logger.debug("Mistral cache skipped: truncated output (finish_reason=length)")
            return
        resolved = self.resolve_system_prompt(system_prompt)
        key = make_cache_key(summary, resolved, f"{self._model}:{self._reasoning_effort}")
        cache_set(self._cache, key, text)

    def chat_completion(self, summary: str, system_prompt: Optional[str] = None) -> str:
        self._reset_thinking_blocks()
        if app_config.DISABLE_AI:
            return (
                "\n\n---\n\n**KI-Interpretation ist derzeit deaktiviert.**\n"
                "*(DISABLE_AI ist gesetzt — keine Mistral-Anfragen werden gesendet.)*\n\n---\n\n"
            )
        resolved = self.resolve_system_prompt(system_prompt)
        if resolved is None:
            resolved = self.system_prompt_for_type("horoskop")
        messages = self._build_messages(summary=summary, system_prompt=resolved)
        return self._complete_with_retry(messages)

    def _complete_with_retry(self, messages: List[Dict[str, str]], max_retries: int = 3) -> str:
        client = self._get_sdk_client()
        for attempt in range(max_retries):
            self._reset_thinking_blocks()
            try:
                res = client.chat.complete(
                    model=self._model,
                    messages=messages,
                    max_tokens=self._max_tokens,
                    **self._effort_kwargs(),
                    timeout_ms=MISTRAL_TIMEOUT_MS,
                )
                text, blocks = _split_delta(res.choices[0].message.content)
                self.last_finish_reason = _choice_finish_reason(res.choices)
                if self._collect_thinking_blocks(blocks):
                    self._fire_thinking_status()
                return text
            except Exception as e:
                reason = _classify_provider_exception(e)
                if reason == "rate_limited" and attempt < max_retries - 1:
                    logger.warning("Mistral rate limited, retrying in %ds (attempt %d/%d)", 2 ** attempt, attempt + 2, max_retries)
                    _sync_sleep(2 ** attempt)
                    continue
                _log_provider_error("Mistral completion error", e, reason)
                raise ProviderRequestFailed(reason) from None
        raise ProviderRequestFailed("unexpected")

    async def stream_completion(self, summary: str, system_prompt: Optional[str] = None) -> AsyncIterator[str]:
        self._reset_thinking_blocks()
        if app_config.DISABLE_AI:
            yield (
                "\n\n---\n\n**KI-Interpretation ist derzeit deaktiviert.**\n"
                "*(DISABLE_AI ist gesetzt — keine Mistral-Anfragen werden gesendet.)*\n\n---\n\n"
            )
            return
        resolved = self.resolve_system_prompt(system_prompt)
        if resolved is None:
            resolved = self.system_prompt_for_type("horoskop")

        # Check cache first
        try:
            cached = self.get_cached(summary, resolved)
            if cached is not None and cached.strip():
                yield cached
                return
        except Exception as e:
            logger.debug("Mistral cache miss: %s", e)

        yielded_any = False
        for attempt in range(3):
            self._reset_thinking_blocks()
            thinking_notified = False
            length_without_text = False
            try:
                messages = self._build_messages(summary=summary, system_prompt=resolved)
                client = self._get_sdk_client()
                stream = await client.chat.stream_async(
                    model=self._model,
                    messages=messages,
                    max_tokens=self._max_tokens,
                    **self._effort_kwargs(),
                    timeout_ms=MISTRAL_TIMEOUT_MS,
                )
                async for chunk in stream:
                    finish_reason = _choice_finish_reason(chunk.data.choices)
                    if finish_reason is not None:
                        self.last_finish_reason = finish_reason
                    delta, blocks = _split_delta(chunk.data.choices[0].delta.content)
                    if self._collect_thinking_blocks(blocks) and not thinking_notified:
                        thinking_notified = True
                        self._fire_thinking_status()
                    if delta:
                        yielded_any = True
                        yield delta
                if not yielded_any and self.last_finish_reason == "length":
                    length_without_text = True
                else:
                    return
            except Exception as e:
                reason = _classify_provider_exception(e)
                if reason == "rate_limited" and not yielded_any and attempt < 2:
                    delay = 2 ** attempt
                    logger.warning("Mistral rate limited, retrying in %ds (attempt %d/3)", delay, attempt + 2)
                    await _async_sleep(delay)
                    continue
                _log_provider_error("Mistral stream error", e, reason)
                raise ProviderRequestFailed(reason) from None
            if length_without_text:
                # WR-04: Nur Denken, kein Text, Budget erschöpft — der
                # synchrone Fallback der Router wäre ein zweiter bezahlter
                # Aufruf mit demselben Budget und Risiko. Stattdessen Fehler.
                logger.warning("Mistral stream exhausted output budget without text (finish_reason=length); skipping identical fallback")
                raise ProviderRequestFailed("unexpected") from None

    async def stream_messages(self, messages: List[Dict[str, str]]) -> AsyncIterator[str]:
        """ABC-compliant: stream completion from a pre-built message list.

        Used by interpretations.py followup endpoint for conversation history.
        """
        self._reset_thinking_blocks()
        if app_config.DISABLE_AI:
            yield (
                "\n\n---\n\n**KI-Interpretation ist derzeit deaktiviert.**\n"
                "*(DISABLE_AI ist gesetzt — keine Mistral-Anfragen werden gesendet.)*\n\n---\n\n"
            )
            return

        # WR-02: Lehnt der Anbieter eine Anfrage mit replayten Denk-Blöcken
        # vor dem ersten Text mit 400/422 ab (z. B. ungültige Signatur),
        # folgt genau ein Rückfallversuch ohne die Thinking-Einträge —
        # begrenzt auf einen Versuch, ohne Wartezeit und nur über den
        # numerischen Status, nie über den Antwort-Body. Der 429-Vertrag
        # (höchstens drei Versuche, 1-s/2-s-Wartezeiten) bleibt unverändert
        # und zählt den Rückfall nicht mit.
        yielded_any = False
        rate_limit_attempt = 0
        replay_fallback_used = False
        effective_messages = messages
        while True:
            self._reset_thinking_blocks()
            thinking_notified = False
            length_without_text = False
            try:
                client = self._get_sdk_client()
                stream = await client.chat.stream_async(
                    model=self._model,
                    messages=effective_messages,
                    max_tokens=self._max_tokens,
                    **self._effort_kwargs(),
                    timeout_ms=MISTRAL_TIMEOUT_MS,
                )
                async for chunk in stream:
                    finish_reason = _choice_finish_reason(chunk.data.choices)
                    if finish_reason is not None:
                        self.last_finish_reason = finish_reason
                    delta, blocks = _split_delta(chunk.data.choices[0].delta.content)
                    if self._collect_thinking_blocks(blocks) and not thinking_notified:
                        thinking_notified = True
                        self._fire_thinking_status()
                    if delta:
                        yielded_any = True
                        yield delta
                if not yielded_any and self.last_finish_reason == "length":
                    length_without_text = True
                else:
                    return
            except Exception as e:
                reason = _classify_provider_exception(e)
                if reason == "rate_limited" and not yielded_any and rate_limit_attempt < 2:
                    delay = 2 ** rate_limit_attempt
                    rate_limit_attempt += 1
                    logger.warning("Mistral rate limited, retrying in %ds (attempt %d/3)", delay, rate_limit_attempt + 1)
                    await _async_sleep(delay)
                    continue
                status = _provider_status_code(e)
                if (
                    not yielded_any
                    and not replay_fallback_used
                    and status in (400, 422)
                ):
                    stripped, removed = _strip_thinking_entries(effective_messages)
                    if removed:
                        replay_fallback_used = True
                        effective_messages = stripped
                        logger.warning(
                            "Mistral rejected replayed thinking content (status=%s); retrying once without thinking entries",
                            status,
                        )
                        continue
                _log_provider_error("Mistral stream_messages error", e, reason)
                raise ProviderRequestFailed(reason) from None
            if length_without_text:
                # WR-04: Wie in ``stream_completion`` — kein Text trotz
                # erschöpften Budgets statt eines identischen zweiten Aufrufs.
                logger.warning("Mistral stream_messages exhausted output budget without text (finish_reason=length); skipping identical fallback")
                raise ProviderRequestFailed("unexpected") from None

    def _build_messages(self, summary: str, system_prompt: Optional[str] = None) -> List[Dict[str, str]]:
        if not summary:
            raise ValueError("summary must not be empty")
        messages = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})
        messages.append({"role": "user", "content": summary})
        return messages
