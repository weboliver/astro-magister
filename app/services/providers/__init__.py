"""Provider abstraction layer for chat completion services.

Defines the ChatProvider ABC that all chat providers (PerplexityClient,
MistralClient) must implement, and a factory function for runtime
provider selection: the ``chat_provider`` row in ``app_settings`` comes
first, and the CHAT_PROVIDER environment variable is only the fallback
for a readable DB without that row (D-19).
"""

from abc import ABC, abstractmethod
from typing import Optional, AsyncIterator

import os
import logging

from fastapi import HTTPException

logger = logging.getLogger(__name__)


class ChatProvider(ABC):
    """Abstract base for chat completion providers.

    Routers interact ONLY with this interface. Each concrete provider
    (PerplexityClient, MistralClient) implements all abstract methods
    and encapsulates its own model selection, stream processing, and
    caching strategy.
    """

    @abstractmethod
    async def stream_completion(
        self, summary: str, system_prompt: Optional[str] = None
    ) -> AsyncIterator[str]:
        """Yield text chunks from an SSE stream.

        Must handle DISABLE_AI internally — yield a placeholder and
        return immediately when AI is disabled.
        """
        ...

    @abstractmethod
    def chat_completion(
        self, summary: str, system_prompt: Optional[str] = None
    ) -> str:
        """Return full completion text synchronously."""
        ...

    @abstractmethod
    def get_cached(
        self, summary: str, system_prompt: Optional[str] = None
    ) -> Optional[str]:
        """Return cached completion or None."""
        ...

    @abstractmethod
    def cache_result(
        self, summary: str, system_prompt: Optional[str], text: str
    ) -> None:
        """Store completion in provider's cache namespace."""
        ...

    @abstractmethod
    def resolve_system_prompt(
        self, prompt_key_or_text: Optional[str]
    ) -> Optional[str]:
        """Resolve a system prompt key (e.g. 'horoskop') to full prompt
        text, or pass through raw text unchanged.
        """
        ...

    @abstractmethod
    async def stream_messages(
        self, messages: list[dict]
    ) -> AsyncIterator[str]:
        """Stream completion from a pre-built message list.

        Used for followup questions where the full conversation
        history must be sent (not just summary + system_prompt).
        Replay-Nachrichten koennen Content-Listen tragen (z. B. ThinkChunks
        ab 70.1) — deshalb ``list[dict]`` statt ``list[dict[str, str]]``.
        Optionale Provider-Attribute fuer Denk-Status/-Bloecke gehoeren
        nicht zum ABC-Vertrag; Perplexity setzt sie nie.
        """
        ...

    @property
    @abstractmethod
    def model_name(self) -> str:
        """Resolved model identifier for metadata storage only.

        Routers MUST NOT use this for display or logic (per D-07).
        """
        ...


KNOWN_PROVIDERS: list[str] = ["perplexity", "mistral"]


# Fester Fehlertext für eine unerwartete Ausnahme im Stream (IN-06, GitHub Code Scanning
# py/stack-trace-exposure, Alerts #3–#10). Der Wortlaut ist absichtlich derselbe wie
# `STREAM_TEXT.standardStream` in `app/frontend/src/utils/streamErrors.js`: Backend und
# Frontend werden getrennt ausgeliefert, deshalb steht die eine Aussage an zwei Stellen —
# wer sie ändert, ändert beide. Diese Definition ist die einzige Literalquelle im Backend;
# `app/routers/_sse_utils.py` importiert sie von hier.
STREAM_ERROR_DETAIL = "Bei der Erstellung der Antwort ist ein Fehler aufgetreten."

# Feste, anbieterneutrale Nutzertexte je Fehlergrund (D-01/D-02). Kein Provider-, SDK-,
# Key- oder `.env`-Name und kein Ausnahmetext; Details bleiben im Server-Log.
PROVIDER_ERROR_DETAILS = {
    "rate_limited": (
        "Der KI-Dienst ist derzeit ausgelastet. "
        "Bitte versuchen Sie es in einem Moment erneut."
    ),
    "timeout": (
        "Die Anfrage an den KI-Dienst hat zu lange gedauert. "
        "Bitte versuchen Sie es erneut."
    ),
    "auth_config": (
        "Die KI-Auswertung ist derzeit nicht verfügbar. "
        "Bitte informieren Sie den Betreiber."
    ),
    "unexpected": STREAM_ERROR_DETAIL,
}


class ProviderUnavailable(HTTPException):
    """Der konfigurierte KI-Anbieter ist nicht verfügbar — fail-closed (D-19).

    Die Klasse ist die einzige 503-Übersetzung der Provider-Factory: Status und deutsche
    Meldung stehen im Konstruktor, damit weder Router noch ``app/main.py`` sie wiederholen.
    Sie erbt bewusst von ``fastapi.HTTPException`` (Hausform aus
    ``app/services/auth_store.py::AuthStoreUnavailable``): die elf Aufrufer in
    ``app/routers/**`` (zehn Dateien, ``age_points`` zweimal) fangen ``HTTPException``
    mit ``raise`` ab und reichen den 503 unverändert durch; eine
    ``RuntimeError``-Unterklasse endete dort als 400 mit Fremdtext.

    Der ``detail``-Text nennt keinen Provider-Wert, keinen Host und keinen SDK-Namen
    (T-62.1-07). ``reason`` ist ein fester Schlüssel nur für das Log (T-62.1-09), nie
    ``str(exc)`` — Details bleiben bei ``logger.exception`` auf dem Server.
    """

    def __init__(self, reason: str = '') -> None:
        super().__init__(
            status_code=503,
            detail=(
                'Der konfigurierte KI-Anbieter ist nicht verfügbar. '
                'Bitte den Betreiber informieren.'
            ),
        )
        self.reason = reason


class ProviderRequestFailed(HTTPException):
    """KI-Anbieter-Anfrage fehlgeschlagen — fester deutscher Text je Grund (D-01/D-02).

    ``reason`` ist nur ein Schlüssel für das Server-Log; ``detail`` stammt ausschließlich
    aus :data:`PROVIDER_ERROR_DETAILS`. Die Klasse erbt bewusst von
    ``fastapi.HTTPException``: ``stream_error_event`` reicht das bewusst formulierte Detail
    unverändert als SSE-``error``-Event durch, und Klartext-Router geben es per
    ``except HTTPException: raise`` weiter. Kein Provider-, SDK-, Key- oder ``.env``-Name
    und kein Ausnahmetext im Nutzertext.
    """

    def __init__(self, reason: str = "unexpected") -> None:
        detail = PROVIDER_ERROR_DETAILS.get(reason, PROVIDER_ERROR_DETAILS["unexpected"])
        super().__init__(status_code=503, detail=detail)
        self.reason = reason


def _resolve_provider_name() -> str:
    """Lies den Provider-Namen — DB zuerst, Env nur als Fallback bei leerer DB.

    Der Env-Fallback gilt nur, wenn die DB lesbar ist und keine Zeile existiert. Ist die
    Einstellung nicht lesbar, wird der Fehler nicht mehr verschluckt: ein stiller Wechsel
    auf Perplexity wäre ein Drittland-Transfer, den die Datenschutzerklärung nicht nennt.

    Raises:
        ProviderUnavailable: ``chat_provider`` ist nicht lesbar (DB-Fehler).
    """
    try:
        from app.db.session import SessionLocal
        from app.db.models.settings import AppSetting
        session = SessionLocal()
        try:
            row = session.query(AppSetting).filter(
                AppSetting.setting_name == "chat_provider"
            ).first()
            if row and row.setting_value:
                return row.setting_value.strip().lower()
        finally:
            session.close()
    except Exception as exc:
        logger.exception('chat_provider_setting_unreadable — fail-closed (D-19)')
        raise ProviderUnavailable('provider_setting_unreadable') from exc
    return os.getenv("CHAT_PROVIDER", "perplexity").strip().lower()


def get_chat_provider(role_type: str = "Laie") -> ChatProvider:
    """Factory: return the active chat provider, resolved from DB or env var.

    Reads the chat_provider setting from the app_settings table first. Falls back to
    the CHAT_PROVIDER environment variable only if the DB is readable and no setting
    row exists. A configured provider that is not available is never silently replaced.

    Args:
        role_type: User role (Laie, Fortgeschritten, Experte) for
                   per-provider model tiering.

    Returns:
        A concrete ChatProvider instance.

    Raises:
        ProviderUnavailable: Der konfigurierte Anbieter ist nicht verfügbar —
            die Einstellung ist nicht lesbar (``provider_setting_unreadable``), das
            Mistral-SDK fehlt (``mistral_sdk_missing``) oder der Wert ist unbekannt
            (``unknown_provider``). Fail-closed statt stillem Wechsel auf Perplexity
            (D-19, T-62.1-07).
    """
    provider = _resolve_provider_name()

    if provider not in KNOWN_PROVIDERS:
        logger.error('chat_provider_unknown — fail-closed (D-19)')
        raise ProviderUnavailable('unknown_provider')

    if provider == "mistral":
        try:
            from app.services.providers.mistral_client import MistralClient
        except ImportError as exc:
            logger.exception(
                'mistral_client_unimportable — fail-closed instead of '
                'falling back to perplexity (D-19)'
            )
            raise ProviderUnavailable('mistral_sdk_missing') from exc
        return MistralClient(role_type=role_type)

    from app.services.perplexity import PerplexityClient
    return PerplexityClient(role_type=role_type)


def apply_output_budget(provider: ChatProvider, tokens: int) -> None:
    """Setzt das Ausgabebudget provider-neutral (Perplexity: tokens, Mistral: _max_tokens).

    Die beiden Provider lesen unterschiedliche Attribute: Perplexity schickt
    ``self.tokens`` als ``max_tokens``, Mistral ``self._max_tokens``. Ein direktes
    ``provider.tokens = …`` erreicht deshalb nur Perplexity. Der ABC-Vertrag
    bleibt unverändert — es kommt kein ``max_tokens``-Keyword an
    :meth:`ChatProvider.stream_messages` dazu.

    Args:
        provider: Konkreter Chat-Provider.
        tokens: Ausgabebudget in Tokens.

    Returns:
        None. Attribute, die der Provider nicht hat, bleiben unberührt.
    """
    if hasattr(provider, "tokens"):
        provider.tokens = tokens
    if hasattr(provider, "_max_tokens"):
        provider._max_tokens = tokens
