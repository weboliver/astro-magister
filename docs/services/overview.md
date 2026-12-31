<!-- generated-by: gsd-doc-writer -->
# Astronex — Services Overview

## Overview

`app/services/` is the business-logic layer of the Astronex ("Astro-Magister") FastAPI backend. Routers in `app/routers/` stay thin: they validate requests against Pydantic schemas and delegate computation, persistence, security, and AI generation to these service modules.

The layer falls into five functional groups:

- **Ephemeris & astro calculation** — thin Swiss Ephemeris bindings (`ephemeris.py`), planet-name/id mappings (`planet_names.py`), position computation (`planet_positions.py`), the shared Astronex runtime environment (`astro_env.py`), and Cairo chart rendering (`horoscope_graphics.py`).
- **Auth & security** — user/person/profile persistence and JWT handling (`auth.py`), rate limiting, lockout, and Turnstile captcha (`auth_security.py`), token blacklisting (`jwt_blacklist.py`), password hashing (`password_utils.py`).
- **AI providers** — the `ChatProvider` abstraction (`providers/__init__.py`), the Perplexity client (`perplexity.py`), the Mistral client (`providers/mistral_client.py`), and provider-agnostic caching (`providers/_cache.py`).
- **Persistence & content** — schema bootstrap and role seeding (`db_init.py`), interpretation-session storage (`interpretation_store.py`), and wiki CRUD plus AI entry generation (`wiki.py`).
- **Observability** — per-route timing statistics (`performance.py`).

## Service Map

| Service module | Purpose | Consumed by |
| --- | --- | --- |
| `app/services/ephemeris.py` | Re-export of `pysw` Swiss Ephemeris functions with local resource-path setup | `routers/date_time.py`, `routers/positions.py`, `routers/houses.py`, `routers/ascendant.py`, `routers/fixed_stars.py`, `routers/solar.py`, `routers/age_points.py`, `routers/horoscope.py`, `routers/nodes.py`, `routers/synastry.py`, `routers/transits.py`, `services/horoscope_graphics.py`, `app/config.py` |
| `app/services/planet_names.py` | Canonical planet name/id mappings for the API | `routers/positions.py`, `routers/horoscope.py`, `routers/nodes.py`, `routers/synastry.py`, `routers/transits.py`, `routers/solar.py`, `services/planet_positions.py` |
| `app/services/planet_positions.py` | Planet longitude calculation over Swiss Ephemeris | `services/horoscope_graphics.py`, `routers/horoscope.py`, `routers/nodes.py`, `routers/transits.py`, `routers/synastry.py` |
| `app/services/astro_env.py` | Singleton Astronex boss/state environment and DB-adapter patch | `routers/transits.py`, `services/horoscope_graphics.py` |
| `app/services/horoscope_graphics.py` | Build `astronex.chart.Chart` from request; render chart PNGs with Cairo | `routers/houses.py`, `routers/horoscope.py`, `routers/nodes.py`, `routers/synastry.py`, `routers/transits.py`, `routers/solar.py` |
| `app/services/glyph_renderer.py` | Pillow-based zodiac/planet glyph PNG generation (Astro-Nex.ttf) | `routers/glyphs.py`, `routers/theme.py` (`regenerate_all_glyphs`), `app/main.py` (`get_font_path` in `/health`) |
| `app/services/auth.py` | User/person/profile persistence, refresh tokens, JWT issue/verify, admin functions | `routers/auth.py`, `routers/persons.py`, `routers/horoscope.py`, `routers/houses.py`, `routers/transits.py`, `routers/positions.py`, `routers/solar.py`, `routers/age_points.py`, `routers/nodes.py`, `routers/synastry.py`, `routers/interpretations.py`, `services/interpretation_store.py` |
| `app/services/auth_security.py` | Login/register/refresh rate limits, failed-login lockout, AI daily limits, Turnstile verification, auth audit logging | `routers/auth.py`, `routers/horoscope.py`, `routers/houses.py`, `routers/transits.py`, `routers/positions.py`, `routers/solar.py`, `routers/age_points.py`, `routers/nodes.py`, `routers/synastry.py`, `routers/interpretations.py`, `app/main.py` (`_is_placeholder_secret`) |
| `app/services/jwt_blacklist.py` | JWT JTI blacklist (Valkey when `VALKEY_URL` is set, in-memory only when `VALKEY_URL` is empty; a configured but unreachable Valkey fails closed → 503) | `routers/auth.py` |
| `app/services/password_utils.py` | Single `pwdlib` `PasswordHash` instance: Argon2id hashing plus verify-only legacy adapters for bcrypt and PBKDF2 hashes | `services/auth.py` (no direct router import) |
| `app/services/providers/__init__.py` | `ChatProvider` ABC and `get_chat_provider()` factory | `routers/horoscope.py`, `routers/houses.py`, `routers/transits.py`, `routers/positions.py`, `routers/nodes.py`, `routers/synastry.py`, `routers/solar.py`, `routers/age_points.py`, `routers/interpretations.py`, `routers/_sse_utils.py`, `services/perplexity.py`, `services/providers/mistral_client.py` |
| `app/services/perplexity.py` | Perplexity Chat Completions client (sync/stream, cache, prompt-echo guard) | `routers/horoscope.py`, `routers/houses.py`, `routers/transits.py`, `routers/positions.py`, `routers/nodes.py`, `routers/synastry.py`, `routers/solar.py`, `routers/age_points.py` (`append_additional_question`), `routers/cache.py` (`_CACHE`), `services/wiki.py`, `services/providers/__init__.py` |
| `app/services/providers/mistral_client.py` | Mistral AI provider implementing `ChatProvider` | `services/providers/__init__.py` (factory), `routers/cache.py` (`_MISTRAL_CACHE`) |
| `app/services/providers/_cache.py` | Provider-agnostic cache backends (local LRU, Valkey, fallback) and helpers | `services/perplexity.py`, `services/providers/mistral_client.py`, `routers/cache.py` |
| `app/services/interpretation_store.py` | CRUD for interpretation sessions and messages; stream-result persistence | `routers/interpretations.py`, `routers/horoscope.py`, `routers/houses.py`, `routers/transits.py`, `routers/positions.py`, `routers/solar.py`, `routers/age_points.py`, `routers/nodes.py`, `routers/synastry.py` |
| `app/services/wiki.py` | Wiki CRUD (sections, categories, entries, relations, pages, page content) and AI entry generation | `routers/wiki.py` |
| `app/services/db_init.py` | Startup schema bootstrap (Alembic on PostgreSQL, `create_all` on SQLite), role seeding, sequence repair | `app/main.py` (lifespan) |
| `app/services/performance.py` | Thread-safe per-route timing statistics | `app/main.py` (`PerformanceMonitor` on `app.state.performance_monitor`) |

## Ephemeris & Astro Calculation

### `app/services/ephemeris.py`

A thin re-export of the Swiss Ephemeris SWIG binding (`pysw`). It defines `__all__` as `["julday", "revjul", "sidtime", "calc", "calc_ut", "calc_ut_with_speed", "houses", "planets", "delta", "fixstar", "setpath", "clear_calc_cache"]` (12 entries) and, at import time, attempts to point `setpath` at the ephemeris data files in `resources/` or `astronex/resources/`. Routers import `julday`, `houses`, `calc`, `calc_ut`, `calc_ut_with_speed`, `planets`, `fixstar`, `revjul`, `sidtime`, and `setpath` directly from here.

### `app/services/planet_names.py`

Canonical API-side planet identity. Exposes:

- `PLANET_NAMES_LIST` — 13 names for indices 0–12: `Sun, Moon, Mercury, Venus, Mars, Jupiter, Saturn, Uranus, Neptune, Pluto, Node, Lilith, Chiron`.
- `API_PLANET_TO_EPHE_ID` — maps API ids to Swiss Ephemeris body ids (`10 → 10` Node, `11 → 13` Lilith, `12 → 15` Chiron).
- `API_PLANET_IDS` — `tuple(range(13))`.
- `get_planet_name(pid)` — human-readable name or `Obj_<pid>` fallback.

### `app/services/planet_positions.py`

Position computation over Swiss Ephemeris:

- `_run_calc(calc_fn, jd, ephe_id, epheflag)` — wraps a calculation call, returning `(status, longitude, error)`.
- `calculate_api_planet_entries(jd, calc_fn, epheflag=4)` — returns a list of `{"planet_id", "planet_name", "longitude"}` dicts for all API planet ids, retrying once after `app_config.init_swisseph_path()` on failure.
- `calculate_api_planet_longitudes(jd, calc_fn, epheflag=4)` — returns just the longitude list for planets 0–12.

`epheflag=4` corresponds to `SEFLG_SWIEPH`.

### `app/services/astro_env.py`

Initializes the shared legacy Astronex runtime used by the drawing code. Key items:

- `class AstroEnvironment(manager, state, opts)` — holds `manager`, `state`, `opts`, a threading `Lock`, and a lazily-resolved drawer class via `get_drawer()` (imports `astronex.drawing.dispatcher.DrawMixin`).
- `_patch_astronex_database_adapter_for_web()` — replaces the desktop app's file-based database adapter with SQLAlchemy lookups (`fetch_worldcity`, `fetch_usacity`, no-op `connect`, empty `get_favlist`) against the location tables (`Location`, `CountryName`, `WorldAdminRegion`, `UsaState`, `UsaAdminRegion`, `ZoneEntry`), including timezone resolution (`_resolve_world_zone`, `_resolve_usa_zone`) and coordinate conversion (`_to_decimal`).
- `ensure_astro_env(app)` — idempotent, lock-protected singleton factory: reads config (`read_config`), installs language and country translations, patches the DB adapter, builds `Current(app)` state, `init_config`, and a `Manager`, returning the shared `AstroEnvironment`.

### `app/services/horoscope_graphics.py`

Chart construction and PNG rendering:

- `build_chart_from_request(request: DateTimeRequest) -> Chart` — converts the request to a UTC datetime and Julian day, computes planet longitudes via `calculate_api_planet_longitudes(jd, calc, epheflag=4)`, computes houses, and returns a populated `astronex.chart.Chart`.
- `draw_chart_png(app, chart, width=600, height=600, operation="draw_nat", transit_chart=None, second_chart=None) -> bytes` — acquires the shared `AstroEnvironment`, creates a Cairo `ImageSurface`, sets the current/click charts on the shared state (under `env.lock`), dispatches the requested draw operation, and returns PNG bytes. Supports synastry via `second_chart` and transits via `transit_chart` (`state.now` / `state.charts["now"]`).
- `_decimal_hour(request)` — converts a `DateTimeRequest` to `(utc_decimal_hour, utc_datetime)` via `local_wall_to_utc` (`app/services/tz_conversion.py`, `zoneinfo` on packaged `tzdata`).

### `app/services/glyph_renderer.py`

Renders zodiac-sign and planet glyphs as RGBA PNGs using Pillow and the `Astro-Nex.ttf` symbol font:

- `get_font_path()` — resolves `Astro-Nex.ttf` (Docker path `/usr/local/share/fonts/astronex/Astro-Nex.ttf` first, then `astronex/resources/`), raising `FileNotFoundError` otherwise.
- `ZODIAC_CODEPOINTS` / `PLANET_CODEPOINTS` — ASCII-codepoint mappings for the symbol font (Unicode astrological codepoints render as `.notdef`).
- `generate_sign_png(sign_index, accent_hex, size=128, font_size=96, opacity=255, padding=0) -> bytes` — one zodiac glyph.
- `generate_planet_png(planet_name, accent_hex, size=128, font_size=96) -> bytes` — one planet glyph.
- `generate_background_png(accent_colors, width=1920, height=1080, radius=420, font_size=72, opacity=38) -> bytes` — composite zodiac wheel.
- `regenerate_all_glyphs(output_dir, accent_colors, force=False) -> dict` — batch-writes all sign, planet, and background PNGs to disk, returning `{"generated": [...], "skipped": [...], "errors": [...]}`. Its only caller is `app/routers/theme.py` on theme save; the startup glyph cache refresh (`refresh_glyph_cache` invoked from `app/main.py` lifespan) renders glyphs via an inline subprocess and does not call it.

## Auth & Security

### `app/services/auth.py`

The main auth/persistence service (sync functions with per-call `get_session()`):

- **Constants:** `ALGORITHM = "HS256"`, `TOKEN_AUDIENCE = ['astronex:auth']`, `PERSON_FIELDS` (list of birth/residence columns).
- **Tokens:** `create_refresh_token(user_id, days=7)`, `verify_refresh_token(token)`, `revoke_refresh_token(token)`, `revoke_user_refresh_tokens(user_id)`.
- **Auth:** `authenticate_user(username, password)`, `get_password_hash(password)`, `verify_password(plain, hashed)`, `authenticate_by_username(username, password)` (async, verifies through the single `PASSWORD_HASH` instance and replaces legacy bcrypt/PBKDF2 hashes with Argon2id), `create_user_with_username(username, password, is_superuser=False)` (async, raises `fastapi_users.UserAlreadyExists`), `get_user_by_id_async(user_id)`.
- **User/profile:** `get_user_by_id(user_id)`, `list_users(query=None, limit=100, offset=0)` (uses `joinedload`), `admin_get_user`, `admin_update_user`, `admin_delete_user`, `admin_set_password`, `change_password(user_id, old_password, new_password)`, `get_profile(user_id)`, `update_profile(user_id, profile)` (derives timezones via `timezonefinder` when missing), `is_poweruser(user_id)`.
- **Persons:** `list_persons(user_id)`, `get_person(user_id, person_id)`, `create_person(user_id, person)`, `update_person(user_id, person_id, person)`, `delete_person(user_id, person_id)` — role assignment on persons is restricted to profiles that can manage roles.
- **Roles & audit:** `list_roles()`, `get_role_by_id(role_id)`, `get_role_name_for_subject(user_id, person_id=None)`, `list_auth_audit_logs(query, event_type, success, limit=100, offset=0)`, `delete_old_auth_audit_logs(older_than_months=3)`, `delete_old_users_with_empty_profile(older_than_months=1)`.
- **Async JWT:** `issue_access_token(user)` — builds the payload manually with `sub`, `aud`, `iat`, `exp`, and `jti`.

### `app/services/auth_security.py`

Hardening for the auth endpoints:

- **Limits** (module constants read from env with defaults): `LOGIN_RATE_LIMIT_ATTEMPTS` (5), `LOGIN_RATE_LIMIT_WINDOW_SECONDS` (900), `REGISTER_RATE_LIMIT_ATTEMPTS` (5), `REGISTER_RATE_LIMIT_WINDOW_SECONDS` (3600), `REFRESH_RATE_LIMIT_ATTEMPTS` (30), `REFRESH_RATE_LIMIT_WINDOW_SECONDS` (300), `FAILED_LOGIN_LOCKOUT_THRESHOLD` (5), `FAILED_LOGIN_LOCKOUT_SECONDS` (3600), `AI_DAILY_LIMIT_DEFAULT` (5), `AI_DAILY_LIMIT_POWERUSER` (50), `TRUSTED_PROXIES` (default `172.28.0.15`; Docker Compose sets `<NETWORK_IP_PREFIX>.15` from the `.env`), `TURNSTILE_SECRET_KEY`, `TURNSTILE_VERIFY_URL` (default `https://challenges.cloudflare.com/turnstile/v0/siteverify`).
- **Rate limiting:** `check_rate_limit(scope, identifier, limit, window_seconds) -> RateLimitResult`, `check_ai_rate_limit(request, user_id=None, *, feature: str) -> RateLimitResult` (per-feature daily UTC-based budget, no pooled `ai` scope; admins bypassed; powerusers get the higher limit; a store outage degrades to fail-open without counting), `build_ai_rate_limit_error_detail(rate_limit)`, `build_rate_limit_identifier(request, user_id=None)`, `get_client_ip(request)` (X-Real-IP only, and only when the direct peer is in `TRUSTED_PROXIES`; `X-Forwarded-For` is log-only and never read).
- **Lockout:** `get_login_lock(username)`, `record_failed_login(username)`, `clear_failed_logins(username)`.
- **Password policy:** `validate_password_strength(password)` — minimum 8 chars, one uppercase letter, one digit, one special character (German error messages).
- **Captcha:** `verify_turnstile_token(token, remote_ip)` — honours `BYPASS_CAPTCHA`, rejects placeholder secrets, POSTs to `TURNSTILE_VERIFY_URL` via `httpx`.
- **Audit:** `log_auth_event(event_type, success, username=None, user_id=None, ip_address=None, user_agent=None, detail=None)` — writes `AuthAuditLog` rows.
- Backend stores `_LocalStore` / `_RedisStore` are selected by `auth_store.STORE_URL` (resolved from `VALKEY_URL` at import): an empty `VALKEY_URL` is the local mode (`_LocalStore`, no 503), a set `VALKEY_URL` selects `_RedisStore` and any outage raises `AuthStoreUnavailable` (HTTP 503) — fail-closed, with no in-process fallback in the configured mode.

### `app/services/jwt_blacklist.py`

Invalidates JWTs before expiry by JTI:

- `blacklist_token(token_jti, expires_in_seconds=3600)`, `is_token_blacklisted(token_jti)`, `cleanup_blacklist()`.
- Backends: `_LocalBlacklist` (in-memory, single-process) and `_RedisBlacklist` (keys `jwt:blacklist:<jti>` with TTL). The Valkey store is used when `VALKEY_URL` is set; otherwise the in-memory store.

### `app/services/password_utils.py`

Single source of truth for password hashing: one module-level `pwdlib` `PasswordHash` instance, `PASSWORD_HASH = PasswordHash((Argon2Hasher(time_cost=3, memory_cost=65536, parallelism=4), LegacyBcryptHasher(), LegacyPbkdf2Sha256Hasher()))`. Only Argon2id produces new hashes; the legacy adapters are verify-only and always report `check_needs_rehash=True`, so a successful login against a legacy hash writes the returned `$argon2id$` hash back to `users.password_hash`. `LegacyBcryptHasher` verifies `$2a$`/`$2b$`/`$2y$` bcrypt hashes (truncating the UTF-8 password to 72 bytes for the legacy check) and `LegacyPbkdf2Sha256Hasher` verifies `$pbkdf2-sha256$…` hashes; both raise on `hash()`. No `CryptContext` and no separate password helper wrappers remain; `PASSWORD_HASH` in this module plus `get_password_hash`/`verify_password` in `auth.py` are the only entry points. In the api container (measured 2026-12-19, `m=64 MiB, t=3, p=4`) Argon2id hashing takes 67.5–71.6 ms and verification 66.7–68.6 ms per call.

## AI Providers

### `app/services/providers/__init__.py`

Defines the provider contract and factory:

- `class ChatProvider(ABC)` — abstract methods `stream_completion(summary, system_prompt=None) -> AsyncIterator[str]`, `chat_completion(summary, system_prompt=None) -> str`, `get_cached(summary, system_prompt=None) -> Optional[str]`, `cache_result(summary, system_prompt, text)`, `resolve_system_prompt(prompt_key_or_text)`, `stream_messages(messages) -> AsyncIterator[str]`, and the `model_name` property. All implementations must handle `DISABLE_AI` internally.
- `KNOWN_PROVIDERS = ["perplexity", "mistral"]`.
- `get_chat_provider(role_type="Laie") -> ChatProvider` — resolves the provider from the `chat_provider` row in `app_settings` (table `AppSetting`), falling back to the `CHAT_PROVIDER` env var, then `"perplexity"`. Fail-closed (D-19): an unreadable setting, an unknown value or a missing Mistral SDK raises `ProviderUnavailable` and the request answers HTTP `503` instead of switching provider silently. `MistralClient` is only used when its SDK import succeeds.

### `app/services/perplexity.py`

Perplexity Chat Completions client:

- `PERPLEXITY_API_URL = "https://api.perplexity.ai/chat/completions"`; models `DEFAULT_MODEL = "sonar"`, `DEFAULT_MODEL_PRO = "sonar-pro"`, `DEFAULT_MODEL_DEEP_PRO = "sonar-pro"`.
- `class PerplexityClient(ChatProvider)` — `__init__(api_key=None, model=DEFAULT_MODEL, timeout=60, role_type="Laie")` picks model and token budget from role (`Experte` → deep pro/9216, `Fortgeschritten` → pro/8192, else 4096) and builds 10 German system prompts from `prompts.PROMPT_KEYS` (`horoskop`, `houses`, `transits`, `solar_return`, `age_points`, `mondknoten`, `synastrie`, `combin_transite`, `entry`, `planets`).
  - Sync: `send_summary(summary, system_prompt=None)`, `send_summary_text(summary, system_prompt=None, use_cache=True, retry_on_prompt_echo=True)`, `chat_completion(...)`.
  - Streaming: `send_summary_stream(summary, system_prompt=None, stream_mode="full")`, `stream_completion(...)`, `stream_messages(messages)` (for conversation followups).
  - Cache: `get_cached_summary(...)`, `get_cached(...)`, `cache_result(...)` via the module-level `_CACHE`.
  - Prompt-echo guard: `_looks_like_prompt_echo(prompt, response_text)` discards responses that mirror the prompt; `_ThinkStreamFilter` strips `<think>` blocks from the SSE stream.
- Module-level helpers: `append_additional_question(summary, additional_question)`, `get_cache_overview(...)`, `delete_cache_entry(key)`, `clear_cache()`, `send_summary_to_perplexity(summary, system_prompt=None, **client_kwargs)`, plus backward-compatible `_cache_get`, `_cache_set`, `_cache_delete`.
- `_CACHE` is built by `create_provider_cache(prefix="perplexity", max_entries=256, ttl_seconds=7*24*3600, ...)` with env overrides `PERPLEXITY_CACHE_PREFIX`, `PERPLEXITY_CACHE_MAX`, `PERPLEXITY_CACHE_TTL`, `PERPLEXITY_CACHE_BACKEND`, `VALKEY_URL`.

### `app/services/providers/mistral_client.py`

Mistral AI provider implementing `ChatProvider`:

- Models per role (as read from the current code in `providers/mistral_client.py`, `ROLE_MODEL_EFFORT` / `MISTRAL_MODEL_SMALL`): every version is pinned on purpose (no `-latest` alias — those now point to reasoning-capable models). `ROLE_MODEL_EFFORT` is the single mapping: Laie → `MISTRAL_MODEL_SMALL = "mistral-small-2603"` with explicit `reasoning_effort="none"`; Fortgeschritten → `MISTRAL_MODEL_SMALL = "mistral-small-2603"` with explicit `reasoning_effort="none"`; Experte → `MISTRAL_MODEL_SMALL = "mistral-small-2603"` with `reasoning_effort="high"` (the thinking wait line is visible, and the settings show a longer-duration hint when Experte is selected). Medium 2604 is no longer used (deprecated, retirement 2027-04-30).
- `class MistralClient(ChatProvider)` — `__init__(api_key=None, role_type="Laie")`; lazy SDK client via `_get_sdk_client()`; the same 10-prompt structure as Perplexity from `prompts.PROMPT_KEYS` (`_init_system_prompts`, `system_prompt_for_type`). Every SDK call (`chat.complete`, `chat.stream_async` ×2) carries `timeout_ms=300000` (`MISTRAL_TIMEOUT_MS`) and, unless the role omits it, the explicit `reasoning_effort`.
  - Token budgets (max output incl. reasoning tokens): Laie 8192 / Fortgeschritten 12288 / Experte 32768; follow-up questions 9216 / 16384 / 36864 (`FOLLOWUP_OUTPUT_TOKENS` in `app/routers/interpretations.py`, always above both provider defaults). Plan 06 rechecked these with `max(today, ceil(1.5 × measured completion tokens))` — Fortgeschritten `max(12288, ceil(1.5×4129)=6194) = 12288`, Experte `max(32768, ceil(1.5×1443)=2165) = 32768`; both measured variants finished with `stop`, so no budget changed. `timeout_ms=300000` stays: the longest measured total duration was 38.0 s for the chosen variants (96.077 s across all measured variants), well under the 240 s guard and the nginx limit.
  - `chat_completion(...)` → `_complete_with_retry(messages, max_retries=3)` with exponential backoff on 429/rate limits.
  - `stream_completion(...)` / `stream_messages(...)` — `client.chat.stream_async` with retry; errors are classified by SDK `status_code`/exception class into the fixed texts of `PROVIDER_ERROR_DETAILS` (never provider bodies). ThinkChunks are detected before text normalisation (`_split_delta`): visible text is yielded as before, serialised think chunks are merged into `collected_thinking_blocks` and fire `on_thinking_status` once per attempt — never as text, never into cache or logs. Routers surface this via `iter_with_thinking_status` as the SSE event `status` with `{"phase": "thinking"}` (all ten first-answer routers plus the follow-up stream).
  - Caching via the module-level `_MISTRAL_CACHE` (prefix `"mistral"`, `MISTRAL_CACHE_MAXSIZE` / `MISTRAL_CACHE_TTL` env settings); the cache-key basis is `{model}:{reasoning_effort}` (Experte: `mistral-small-2603:high`), so a reasoning-level change never serves stale entries.
  - Requires `mistralai>=2` (`requirements.txt`).

### `app/services/providers/_cache.py`

Provider-agnostic caching shared by all providers:

- Backends: `CacheBackend` (plain base class — no `ABC` inheritance, methods raise `NotImplementedError`), `LocalCacheBackend` (thread-safe OrderedDict LRU with TTL), `RedisCacheBackend` (prefixed keys, `scan_iter` inspection), `FallbackCacheBackend` (primary Valkey → local fallback on failure).
- `make_cache_key(summary, system_prompt, model)` — SHA-256 of the inputs (64-char hex).
- `cache_get(backend, key)`, `cache_set(backend, key, text)`, `cache_delete(backend, key)` — error-tolerant CRUD.
- `create_provider_cache(prefix, max_entries, ttl_seconds, redis_url=None, cache_backend_type="local")` — factory; returns a `FallbackCacheBackend` when Valkey is available and requested, else `LocalCacheBackend`.
- Inspection/admin: `get_cache_overview(backend, limit=100, include_values=True, value_max_length=2000)`, `delete_cache_entry(backend, key)`, `clear_cache(backend)`; `_suffix_prefix_overlap(text, marker)` used by the stream think-filter.

## Persistence & Content

### `app/services/db_init.py`

Startup database bootstrap, called from the `app/main.py` lifespan:

- `init_users_db()` — runs `alembic upgrade head` for PostgreSQL (using the repo-root `alembic.ini`), falls back to `Base.metadata.create_all` for SQLite/tests, then `_seed_roles(engine)` (inserts `Laie`/`Fortgeschritten`/`Experte` when the `roles` table is empty) and `_reset_pg_sequences(engine)` (repairs `users`, `user_persons`, `refresh_tokens`, `roles` sequences after bulk imports).
- `DEFAULT_ROLES = [(1, 'Laie'), (2, 'Fortgeschritten'), (3, 'Experte')]`.

### `app/services/interpretation_store.py`

Persistence for AI interpretation sessions (tables `user_interpretations`, `user_interpretation_messages`, and — Phase 70.1 — `user_interpretation_thinking_blocks`):

- `create_interpretation(db, user_id, payload: InterpretationCreate) -> UserInterpretation` — with duplicate protection on identical context/person/date and first-user-message content.
- `get_interpretation(db, user_id, interpretation_id)`, `list_interpretations(db, user_id, context_type=None, user_persons_id=None, own_profile_only=False, limit=20, offset=0)`, `delete_interpretation(db, user_id, interpretation_id)`.
- `get_next_round_position(db, interpretation_id)`, `append_message(db, interpretation, role, content, position)`, `get_messages_ordered(db, interpretation_id)` (position ASC, then `user → query → assistant`), `build_message_history(messages, *, keep_full_rounds=3, thinking_by_position=None, model=None, reasoning_effort=None)` (converts `query`/`assistant` rows to the provider message format; with `thinking_by_position` it replays serialised think chunks only for fully-sent rounds — first and last `keep_full_rounds` — whose stored model **and** reasoning effort exactly match the upcoming follow-up, otherwise the plain-string content exactly as before), `get_first_user_question(messages)`.
- `save_or_append_stream_result(db, user_id, interpretation_id, user_question, query_content, assistant_content, *, ..., thinking_blocks=None, thinking_reasoning_effort=None) -> int` — appends to an existing session or creates a new one (single session for synastry with both person references); with `thinking_blocks` the serialised blocks are stored under the round position with `model`/`thinking_reasoning_effort` as replay keys, without it the behaviour is unchanged.
- `save_thinking_blocks(db, interpretation_id, position, *, model, reasoning_effort, blocks)` / `load_thinking_blocks(db, interpretation_id)` — persist/load the serialised ThinkChunks of a round in `user_interpretation_thinking_blocks` (no-op for an empty list; contents are never logged or served via the API, and rows are removed only by the `ON DELETE CASCADE` from the interpretation, D-11/D-12/D-15). Thinking blocks are stored for first answers and follow-ups alike, but are only ever **sent** again in follow-up questions under the replay rule above.

### `app/services/wiki.py`

Full CRUD for the Astro wiki content model (`Section`, `Category`, `Entry`, `Relation`, `Page`, `PageContent`), all via `get_session()`:

- Sections/categories/entries: `list_sections`, `get_section`, `create_section`, `update_section`, `delete_section`; `list_categories`, `get_category`, `create_category`, `update_category`, `delete_category`; `list_entries`, `get_entry`, `get_entry_by_slug`, `create_entry`, `update_entry`, `delete_entry`.
- AI content generation: `generate_entry_generate_text(entry_id)` (builds the prompt via `_build_entry_generate_text`) and `generate_entry_content(entry_id)` (async; streams from a `PerplexityClient(role_type="Fortgeschritten")` with `system_prompt='entry'` and stores the result in `entry_content`).
- Relations, pages, page content: `list_relations`, `get_relation`, `create_relation`, `update_relation`, `delete_relation`; `list_pages`, `get_page`, `create_page`, `update_page`, `delete_page`; `list_page_contents`, `get_page_content`, `create_page_content`, `update_page_content`, `delete_page_content`; plus `list_page_entries(page_name, public_only=False)` (use `public_only=True` for the anonymous/public view).
- Field allow-lists: `SECTION_FIELDS`, `CATEGORY_FIELDS`, `ENTRY_FIELDS`, `RELATION_FIELDS`, `PAGE_FIELDS`, `PAGE_CONTENT_FIELDS`; slugs via `_slugify(name, entry_id)`.

## Observability

### `app/services/performance.py`

Thread-safe per-route timing statistics used by the `log_requests` HTTP middleware in `app/main.py`:

- `@dataclass class RouteStats` — `path`, `count`, `total_seconds`, `max_seconds`, `min_seconds` and an `avg_seconds` property.
- `class PerformanceMonitor` — `record(path, duration)` accumulates stats; `snapshot()` returns `{"collected_at": ISO-8601 UTC, "routes": [...]}` sorted by descending total time.

The instance lives on `app.state.performance_monitor`; every request also receives the `X-Astronex-Process-Time` response header.

## Usage Examples

### Resolving the active AI provider (router pattern)

All interpretation endpoints obtain the provider through the factory rather than importing a concrete client:

```python
from app.services.providers import get_chat_provider

provider = get_chat_provider(role_type=user_role)  # "Laie" | "Fortgeschritten" | "Experte"
async for chunk in provider.stream_completion(summary, system_prompt="horoskop"):
    yield chunk
```

### Calculating API planet positions

```python
from app.services.ephemeris import julday, calc
from app.services.planet_positions import calculate_api_planet_entries

jd = julday(1990, 5, 24, 12.5)
entries = calculate_api_planet_entries(jd, calc, epheflag=4)
# [{"planet_id": 0, "planet_name": "Sun", "longitude": ...}, ...]
```

### Persisting a streamed interpretation

```python
from app.services import interpretation_store as _istore
from app.db.session import get_session

db = get_session()
interp_id = _istore.save_or_append_stream_result(
    db,
    user_id=user.id,
    interpretation_id=existing_id,   # None for a new session
    user_question=question,
    query_content=query_text,
    assistant_content=collected_text,
    context_type="horoskop",
    user_persons_id=person_id,
)
```

### Rendering a chart PNG

```python
from app.services.horoscope_graphics import build_chart_from_request, draw_chart_png
from app.schemas.datetime_models import DateTimeRequest

req = DateTimeRequest(year=1990, month=5, day=24, hour=12, minute=30, second=0,
                      latitude=48.1, longitude=11.5, timezone="Europe/Berlin")
chart = build_chart_from_request(req)
png_bytes = draw_chart_png(app, chart, width=600, height=600, operation="draw_nat")
```

### Glyph cache regeneration

```python
from app.services.glyph_renderer import regenerate_all_glyphs

result = regenerate_all_glyphs(
    output_dir="app/static/glyphs",
    accent_colors={0: "#8B1A1A", 1: "#7A5C2C", ...},
    force=True,
)
# {"generated": [...], "skipped": [...], "errors": [...]}
```
