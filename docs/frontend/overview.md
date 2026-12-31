<!-- generated-by: gsd-doc-writer -->
# Astronex Frontend — Overview

This document describes the React/Vite single-page application in `app/frontend/`, the web
frontend of Astronex (product name "Astro-Magister"). It covers the entry points, the
`react-router` 7 route table, the page components, the API client, contexts and hooks, the
dynamic zodiac theme system, and how the app talks to the FastAPI backend in development and
production.

## Overview

The frontend is a **React 18 single-page application built with Vite 7**. It is a German-language
astrology portal (Huber astrology) that lets users compute and interpret their natal chart
(Horoskop), moon nodes (Mondknoten), transits (Transite), solar return (Solar Jahr), age points
(Alterspunkte), and synastry comparisons (Synastrie), and browse an astrological wiki. Chart
images are rendered by the backend and streamed interpretation text is delivered via Server-Sent
Events (SSE). The start page `/` is public and renders the curated wiki cards returned by
`GET /api/wiki/home-cards`.

The app is fully client-side routed with **`react-router` 7** as a data router:
`createBrowserRouter` is created once in `src/main.jsx`, the route table lives in
`src/routing/pages.js`, and `src/routes.jsx` derives the route objects from it. Pages are
code-split through the route `lazy` function (Vite chunks), not through `React.lazy`.

## Tech Stack and Tooling

| Concern | Choice |
|---|---|
| UI framework | React 18 (`react`, `react-dom`) |
| Routing | `react-router` 7 (data router, `createBrowserRouter` + `RouterProvider`) |
| Build tool | Vite 7 (`vite`, `@vitejs/plugin-react`) |
| Markdown rendering | `react-markdown` + `remark-gfm` |
| Date/time picker | `flatpickr` + `react-flatpickr` |
| CAPTCHA | Cloudflare Turnstile (dynamic script load) |
| E2E testing | Playwright (`@playwright/test`) |

Scripts (`app/frontend/package.json`):

| Command | Description |
|---|---|
| `npm run dev` | Start the Vite dev server (port 5173) |
| `npm run build` | Production build into `dist/` |
| `npm run preview` | Preview the production build |
| `npm run test:e2e` | Run the Playwright E2E suite |
| `npm run test:e2e:ui` | Run Playwright with the interactive UI |
| `npm run test:e2e:headed` | Run Playwright in headed mode |

### Build / dev configuration (`vite.config.js`)

- `envDir: '../..'` — environment variables are read from the repository root `.env`
  (not from `app/frontend/`).
- Dev/preview server runs on **port 5173** with `allowedHosts` configurable via
  `VITE_ALLOWED_HOSTS` (default `localhost,127.0.0.1`).
- The backend target is configurable via `VITE_PROXY_TARGET` (default `http://localhost:8000`).
- The dev server proxies **one** prefix: everything under `/api/` goes to the backend, the rest
  belongs to the SPA. The key is `^/api/` (a RegExp, so `/apiary` is not swallowed), the
  `rewrite` strips the prefix like nginx `^/api/(.*)$ /$1`, and the same proxy object serves
  `server` and `preview`. There are no per-feature proxy prefixes.
- In the Docker deployment, the container runs `npm run build && npm run preview` and sets
  `VITE_PROXY_TARGET: http://api:8000` (see `docker/docker-compose.yml`).
- Frontend build env vars: `VITE_TURNSTILE_SITE_KEY` (used by `InvisibleTurnstile.jsx`).
  Other supported env vars are `VITE_PROXY_TARGET` and `VITE_ALLOWED_HOSTS`.

## Entry Points

```
index.html  →  src/main.jsx  →  src/routes.jsx  →  src/App.jsx (AppShell)  →  src/pages/*
```

1. `index.html` — Static shell with SEO meta tags, Open Graph/Twitter metadata, JSON-LD
   structured data, and an inline "anti-flash" script that computes the current zodiac sign
   and applies theme colors before React mounts (prevents wrong-color flash on first paint).
   The React tree mounts into `<div id="root">`.
2. `src/main.jsx` — Creates the router once at module level (`createBrowserRouter(routes)` —
   two instances would mean two history listeners) and composes the providers above it:
   `AuthProvider` → `PersonSelectionProvider` → `<RouterProvider router={router} />`. Both
   providers sit above the router so every route and guard can call `useAuth()`. It also
   imports `styles.css` and `shell.css`, and registers the `vite:preloadError` listener before
   the first render (chunk-recovery prod path).
3. `src/routes.jsx` — Derives the route array from `src/routing/pages.js` (see
   [Routing](#routing-react-router-7)).
4. `src/App.jsx` — `AppShell`, the layout route: skip link, header, title area, `<main>`,
   footer, theme effects and logout. Pages render as its `<Outlet/>`.

## Routing (react-router 7)

The router is a `react-router` 7 data router. `src/routing/pages.js` is the **single source**
for every page — `path` (the published contract), `load()` (a stable module function so the
menu prefetch reaches it), `meta` (title/description for SEO), `access`
(`public` | `auth` | `profile` | `admin`) and `shell` (`panel` | `wide`):

- **Route derivation** — `src/routes.jsx` turns a table entry into a route object (`toRoute()`).
  A public page is mounted directly; a protected page is a layout route whose element is
  `RequireAccess` with the level taken from `page.access`. Mounting a non-public page without a
  guard throws at module import, so a page with `access: 'admin'` cannot become silently public.
- **Lazy pages** — the route's `lazy` awaits `page.load()`, checks that the module has a default
  export and maps a failed chunk to a `ChunkLoadError` keyed by the route path. The single reload
  is owned by `ChunkErrorBoundary`; a syntax or render error is not treated as a chunk error.
- **Layout and shell** — `App.jsx` (`AppShell`) is the layout route above all pages, including
  the 404 route, so menu and footer survive an unknown address. Title, description, shell width
  and the legal-page name come from the route `handle`. `src/routing/pageFrame.jsx` provides
  `PageFrameProvider`/`usePageFrame()` for a page's own title, subtitle and actions — scoped to
  its address, so an article title cannot leak into the next page.
- **Navigation** — `src/routing/navigation.js` is the one menu list (desktop bar and mobile panel
  render the same markup, CSS decides), built from `pages` keys; test ids are produced in the
  renderer as `nav-<key>`.
- **Footer** — legal links (Impressum, Datenschutz, Kontakt) come from the route table, plus an
  external "Buy me a coffee" link. <!-- VERIFY: the "Buy me a coffee" URL (https://buymeacoffee.com/shinengakic) is defined in App.jsx and PoweruserNotice.jsx; it is the operator's support page. -->
- **URL is the state** — `/wiki/:slug` and `/admin/:tab?` are real addresses: a reload loads the
  same article or the same admin tab. Legacy paths (`dashboard`, `houses`) redirect to `/` with
  `<Navigate replace>`, so no history entry is created.
- **Browser history** — `ScrollRestoration` and the router's own history handle back/forward;
  there is no separate `popstate` listener and no `astronexNavigate` window event any more.

## Pages

All page components live in `src/pages/`; every path, access level and shell width is declared
once in `src/routing/pages.js`. Access levels are enforced by `RequireAccess`
(`src/auth/guards.jsx`).

| Path | Component | Access | Description |
|---|---|---|---|
| `/` | `Dashboard.jsx` | public | Public start page. Renders exactly the curated card list from `GET /api/wiki/home-cards` (cover, section, category, full teaser, "Neu" badge), a register/login call to action for anonymous visitors, and the person selector plus profile hint for logged-in users. For logged-in users the page is split into tabs — evaluations and contributions are reachable separately (`?tab=beitraege` for contributions). |
| `/combin-transite` | `CombinTransite.jsx` | profile | Combin transits for two persons. The Combin moment/place are computed from both birth data (missing birth time = 12:00, shown on the page); the transit date (Stichtag) can be shifted in time. Uses `/api/combin-transits/stream` and `/api/chart-data/combin_transits`. |
| `/horoscope` | `Horoscope.jsx` | profile | Natal chart. Builds a birth-data payload, auto-fetches the chart image from `/api/horoscope/graphic`, streams the interpretation from `/api/horoscope/stream`. |
| `/mondknoten` | `Mondknoten.jsx` | profile | Moon-node chart (Huber method). Uses `/api/nodes/graphic` and `/api/nodes/stream`. |
| `/synastrie` | `Synastrie.jsx` | profile | Partner comparison between two persons. Wrapped in `SynastrySelectionProvider`; comparison modes `hh` (house) and `rr` (radix). Uses `/api/synastry/graphic` and `/api/synastry/stream`. |
| `/transits` | `Transits.jsx` | profile | Transit chart with a filterable planet list. Uses `/api/transits/graphic` and `/api/transits/stream`; transit date defaults to "now"; persists state in `sessionStorage`. |
| `/solar` | `SolarReturn.jsx` | profile | Solar return chart with a target-year selector. Uses `/api/solar-return/graphic` and `/api/solar-return/stream`. |
| `/agepoints` | `AgePoints.jsx` | profile | Age-point method (Huber) with selectable age points. Uses `/api/age-points/full`, `/api/age-points/ap-marker`, `/api/age-points/ap-graphic`, `/api/transits/graphic` (transit chart behind the marker) and `/api/age-points/stream`. |
| `/wiki` | `Wiki.jsx` | public | Wiki browser with sections, categories, entries and related entries. Reads the `/api/wiki/*` endpoints. |
| `/wiki/:slug` | `Wiki.jsx` | public | The same component for a single article. The article title comes from the loaded entry (`dynamicTitle` in the route meta), and a reload loads the same article. |
| `/impressum`, `/datenschutz`, `/kontakt` | `LegalPage.jsx` | public | Legal pages as their own addresses. The content still comes from the `page-entries` mechanism; the page-name literal sits in `pages.js` and travels through the route `handle`. |
| `/settings` | `Settings.jsx` | auth | Profile and person management (tabs: User, Neue Person, Person suchen, Passwort) with location pickers backed by `/api/locations/*`. |
| `/admin/:tab?` | `Admin.jsx` | admin | Multi-tab admin dashboard (users, sections, categories, entries, relations, pages, home curation, audit log, Redis overview/cache, settings). The tab is URL state and survives a reload. |
| `/login` | `Login.jsx` | public | Username/password login with password visibility toggle and an invisible Cloudflare Turnstile CAPTCHA (`action="login"`). Posts to `/api/auth/login`; stores the username in `localStorage`. Honours `?next=` for the way back. |
| `/register` | `Register.jsx` | public | Registration form with password confirmation and Turnstile (`action="register"`). Posts to `/api/auth/register`, then auto-logs-in via `/api/auth/login`. |
| `*` | `NotFound.jsx` | public | Catch-all inside the layout route, so menu and footer stay. The route `handle` sets the tab title "Seite nicht gefunden". |
| `dashboard`, `houses` | — | — | Legacy addresses without a page of their own: `<Navigate to="/" replace>`, so no history entry is created. |

### Guards (`src/auth/guards.jsx`)

`RequireAccess` is a layout route above every protected page and decides exactly once, after the
first `GET /api/auth/profile` answer is known (`initialized`):

1. While the session answer is pending it renders the loading frame inside the content area —
   nothing navigates, so there is no flash and no duplicate history entry.
2. No profile → `<Navigate to="/login?next=<encoded current path+query+hash>" replace>`.
3. `level === 'admin'` and `profile.isadmin !== true` → `/`.
4. `level === 'profile'` and no `profile.birth_year` →
   `/settings?hinweis=profil&next=<encoded current path+query+hash>`.

The guard reads no browser storage: the server session is the only truth. Public routes never
pass through it, and `routes.jsx` refuses at module import to mount a non-public page without a
guard.

### Shared interpretation-page pattern

The chart/interpretation pages (`Horoscope`, `Mondknoten`, `Transits`, `SolarReturn`,
`AgePoints`, `Synastrie`) share a common layout rendered by
`src/components/InterpretationPage.jsx`:

- A birth-data form (year/month/day/hour/minute/second, timezone, latitude, longitude) with
  an optional "additional question" textarea (`ADDITIONAL_QUESTION_MAX_LENGTH = 255`).
- An `InterpretationHistoryDropdown` for loading past interpretation sessions per context
  type (`horoscope`, `nodes`, `transits`, `solar`, `age_points`, `synastry`).
- A chart panel showing the backend-rendered PNG as a blob URL.
- Follow-up questions ("Zusatzfragen", max 10, power-user feature) streamed via SSE.
- PDF export via `printInterpretationAsPdf` (opens a print dialog).

## API Client (`src/services/api.js`)

A thin fetch wrapper for the FastAPI backend:

- **Auth transport**: all requests use `credentials: 'include'`; authentication is handled by
  **HttpOnly cookies** set by the backend. Only the username is mirrored to `localStorage`
  (`username`) for UI display; `storeAuthTokens`/`clearStoredSession` manage token-related
  local storage.
- **Exported request helpers**: `get`, `post`, `put`, `del`, `postStream` (SSE:
  `Accept: text/event-stream`), `postWithSignal` (AbortController support).
- **401 handling**: when a request returns 401, the client calls `refreshAccessToken()`
  (`POST /api/auth/refresh`) once (deduplicated via a shared `refreshPromise`) and retries the
  request.
- **Session activity refresh**: `refreshSessionForActivity()` refreshes the session after
  15 minutes of inactivity (`SESSION_ACTIVITY_REFRESH_INTERVAL_MS`), debounced to 30s, and
  is triggered by `AuthContext` on `pointerdown`, `keydown`, `focus`, and
  `visibilitychange` events.
- **Domain helpers**: `streamSynastry` (POST `/api/synastry/stream`),
  `fetchSynastryGraphic` (POST `/api/synastry/graphic` → blob),
  `listInterpretations` (GET `/api/interpretations`).
- **One prefix**: `apiUrl(path)` prepends `/api/`; every caller passes a bare backend path
  (`apiUrl('/auth/login')` → `/api/auth/login`). `npm run check:api-urls` fails the build gate
  on a hand-written raw path.

## Contexts (`src/contexts/`)

| Context | Provider | Purpose |
|---|---|---|
| `AuthContext.jsx` | `AuthProvider` (in `main.jsx`) | Loads the profile once via `GET /api/auth/profile`, exposes `{ profile, setProfile, loading, initialized, refreshProfile }`. Dispatches `astronexLogout` on 401 and registers the session-activity refresh listeners. `profile.isadmin` gates the Admin page; `profile.is_poweruser` gates follow-up questions. |
| `PersonSelectionContext.jsx` | `PersonSelectionProvider` (in `main.jsx`) | Loads the saved persons list via `GET /api/auth/persons` once authenticated; holds `selectedPersonId` persisted to `localStorage` (`astronex_selected_person_id`); exposes `persons`, `selectedPerson`, `selectPersonId`, `loading`, `refreshPersons`. |
| `SynastrySelectionContext.jsx` | `SynastrySelectionProvider` (route wrapper around `/synastrie` in `routes.jsx`) | Dual person selection for the Synastry page. **Person A mirrors the global `PersonSelectionContext` selection**; **Person B is isolated** with its own localStorage key (`astronex_synastry_person_b_id`). `useSynastrySelection('A'|'B')` returns a `PersonSelector`-compatible interface per slot. |

## Hooks (`src/hooks/`)

| Hook | Purpose |
|---|---|
| `useInterpretationPage.js` | Combines the shared state machine for the interpretation pages: birth-data form state, profile/person form hydration, chart hooks, follow-up manager, SSE streaming, summary state, logout cleanup. Returns one big `state` object consumed by `InterpretationPage`. |
| `useChartCache.js` | Chart image cache and blob-URL lifecycle. Module-level `Map` cache keyed by payload + render size (capped at 1200px, scaled by `devicePixelRatio`), AbortController handling, stale-response guard, delayed URL revocation, and logout cleanup. Used by Horoscope/Mondknoten (and internally by `useInterpretationPage`). |
| `useInterpretationStream.js` | SSE reading/parsing. Exports `streamInterpret(path, payload, callbacks)` (standalone, rejects on error) and the `useInterpretationStream()` hook exposing `{ startStream, isStreaming }` with error dispatch via `onError`. Handles `meta`, `summary_delta`, `done`, `saved`, `error` SSE events. |
| `useInterpretations.js` | Interpretation history CRUD: `listInterpretations` (GET `/api/interpretations`, limit 20), `loadInterpretation` (GET `/api/interpretations/{id}`), `deleteInterpretation` (DELETE), plus the `streamFollowup` async helper (POST `/api/interpretations/{id}/messages`, SSE). |
| `useFollowupManager.js` | Follow-up question state machine with streaming and a max-10 guard. |
| `useSeoMeta.js` | Updates `document.title`, meta description, Open Graph and Twitter tags per page (site name "Astro-Magister"). |

## Shared Components (`src/components/`)

| Component | Purpose |
|---|---|
| `InterpretationPage.jsx` | Shared layout for all chart/interpretation pages (form, history dropdown, chart panel, follow-ups, PDF export). |
| `PersonSelector.jsx` | Person dropdown. Dual-mode: without `index` uses the global `PersonSelectionContext`; with `index="A"|"B"` uses `SynastrySelectionContext`. Renders a zodiac-sign glyph plus ascendant lookup (GET `/api/ascendant`). |
| `MarkdownRenderer.jsx` | GFM markdown rendering with custom styling. Deliberately does **not** use `rehype-raw` — HTML is escaped to prevent XSS from user/AI content. |
| `InterpretationHistoryDropdown.jsx` | Dropdown to load a past interpretation session above the optional-question textarea. |
| `InterpretationHistory.jsx` | Collapsible history list with "Fortsetzen"/delete actions (used as an alternative history UI). |
| `InvisibleTurnstile.jsx` | Cloudflare Turnstile wrapper: invisible security check plus a visible fallback challenge. Loads the Turnstile script dynamically in a single flight (`TURNSTILE_SCRIPT_TIMEOUT_MS` = 10000 ms per request; every retry after the first gets an `&attempt=<n>` suffix) and adopts a late `api.js` that lands within `TURNSTILE_ADOPT_GRACE_MS` (1000 ms) instead of starting a second download. `execute()` runs the invisible challenge under `TURNSTILE_EXECUTE_TIMEOUT_MS` (10000 ms) and rejects with a `TurnstileFallbackError` whose message is the user-facing German hint. The ref also exposes `reset()`, `isEnabled()`, `isFallbackActive()`, `takeFallbackToken()` (single use — the next caller gets `''`, never a stale token), `refreshFallback({ autoContinue })` (returns a boolean and never throws) and `switchFallbackMode(mode)` with `auto`/`manual` (switches the mode without a `reset()`, so a half-solved challenge survives a keystroke). The fallback area (`data-testid="turnstile-fallback"`) carries the state `loading`/`ready`/`unavailable`/`expired` in `data-state` and the mode `auto`/`manual` in `data-mode`; a retry works without a page reload. Disabled when `VITE_TURNSTILE_SITE_KEY` is empty/placeholder. |
| `LoadingSpinner.jsx` / `ErrorMessage.jsx` | Loading (`LoadingSpinner`, `LoadingText`) and error (`ErrorMessage`, `InlineError`) UI primitives. |
| `PoweruserNotice.jsx` | Paywall notices for power-user features linking to "Buy me a coffee". |
| `SynastrieControls.jsx` | Synastry comparison-mode selector (`hh`/`rr`) with same-person warning. |
| `WikiPageShortcut.jsx` | "Erläuterung →" button shown when a wiki page with the given name exists (GET `/api/wiki/page-entries`); navigates with `useNavigate` to `/wiki/<slug>` (or `/wiki?artikel=<id>`). |

### Admin components (`src/components/admin/`)

Used by the `Admin` page (tab → component):

- `AdminUsersTab.jsx` — user management (Benutzer)
- `AdminSectionsTab.jsx` — wiki sections (Bereiche)
- `AdminCategoriesTab.jsx` — wiki categories (Kategorien)
- `AdminEntriesTab.jsx` — wiki entries editor (Beiträge); accepts an `entryEditRequest`
- `AdminRelationsTab.jsx` — entry relations (Relationen)
- `AdminPagesTab.jsx` — public wiki pages (Seiten)
- `AdminAuditLogTab.jsx` — audit log (Audit Log)
- `AdminOverviewTab.jsx` — system overview / Redis status (Redis Übersicht)
- `AdminCacheTab.jsx` — Redis cache browsing/deletion (Redis Cache)
- `AdminEinstellungenTab.jsx` — settings subtabs (Einstellungen), containing:
  - `AdminProviderConfigTab.jsx` — AI chat-provider configuration
  - `AdminBuildWikiTab.jsx` — wiki build control
  - `AdminThemeTab.jsx` — per-sign zodiac theme editor (writes `zodiacTheme` /
    `zodiacThemeEnabled` to localStorage and persists via the theme settings endpoint)

## Theme System (`src/theme/`)

- `zodiacColors.js` — fixed date boundaries (`SIGN_DATE_BOUNDARIES`, sign index 0=Aries …
  11=Pisces), default per-sign palettes (`ZODIAC_DEFAULTS`) grouped by element, and German
  sign names (`zodiacNames`).
- `ThemeApplier.js` — `getSignIndex(date)` sign lookup, `applyTheme(signIndex, palette)`
  which sets CSS custom properties on the document root (`--admin-accent`,
  `--admin-panel`, `--admin-accent-soft`, `--admin-shadow`, RGB channel vars), body
  background gradient, and `loadSavedTheme()` which fetches `/api/theme/settings` once and
  caches the theme in localStorage. Theme enabled/disabled is read from
  `zodiacThemeEnabled` (default on). `App.jsx` applies the theme on mount; the inline
  `index.html` script applies it before first paint.

## Utils (`src/utils/`)

| Utility | Purpose |
|---|---|
| `aiPrompt.js` | `ADDITIONAL_QUESTION_MAX_LENGTH` (255) and `normalizeAdditionalQuestion`. |
| `dateTime.js` | `pad2` and `formatDateTimeValue` (`YYYY-MM-DD HH:mm:ss`). |
| `logoutCache.js` | `useLogoutCleanup(handler)` — runs a cleanup on the `astronexLogout` window event (chart caches, session storage). |
| `pdfExport.js` | `printInterpretationAsPdf` — opens a print window with the rendered markdown, person metadata (resolved via `/locations/countries` + `/locations/regions`) and the chart image as a data URL. |
| `sseParser.js` | `parseSseBlock` (SSE block → `{event, data}`) and `createSSEStreamHandler` (full stream reader with `meta`/`summary_delta`/`done`/`saved`/`error` handling). |

## How the Frontend Talks to the Backend

- **Development**: the Vite dev server (port 5173) proxies the single API prefix `/api/`
  (see `vite.config.js`) to `VITE_PROXY_TARGET` (default `http://localhost:8000`) and strips
  the prefix, so every call is a same-origin path built by `apiUrl()` in
  `src/services/api.js` (e.g. `/api/horoscope/stream`). `npm run check:api-urls` fails on any
  hand-written raw path.
- **Production**: nginx terminates TLS and proxies `/` to the frontend preview server
  (`proxy_pass http://frontend:5173`) and API traffic to the FastAPI container
  (see `docker/nginx.https.conf.template`). <!-- VERIFY: exactly one API entrance `/api/` (nginx `location ^~ /api/` → `api:8000`, prefix stripped); page URLs outside `/api/` fall through to the SPA. -->
- **Auth**: session is carried by HttpOnly cookies (`credentials: 'include'`); the client
  refreshes it via `POST /api/auth/refresh` on 401. The frontend stores only the username.
- **Charts**: backend renders chart images (PNG) returned as blobs and displayed via
  object URLs, cached per payload.
- **Interpretations**: AI interpretation text streams over SSE (`text/event-stream`) from
  the `/…/stream` endpoints; follow-up messages stream from
  `/api/interpretations/{id}/messages`.
- **Static assets**: zodiac glyphs are served from `/api/theme/glyph/sign/{signIndex}`; the
  PDF export icon from `public/x-pdf-32.png`. `/theme/` is no longer its own nginx location:
  there is exactly one API entrance (`/api/`), and the prefix is stripped at the edge.

## Styling

- `src/styles/shell.css` — the whole shell since phase 40, and the single source for those
  rules: navigation bar (`.app-nav`, `.app-nav-wrap`, `.app-nav-link`, `.app-nav-panel`,
  `.app-nav-menu-button`, groups and disclosure), page shell (`.app-page-shell`,
  `.app-page-shell-wide`), content panel (`.app-page-panel`), title area, skip link and footer
  (`.app-footer`, `.app-footer-group`, `.app-footer-link`). Desktop bar and mobile panel share
  one markup; `data-open` on the panel is the only state variable. Breakpoints 960px and 640px.
- `src/styles/styles.css` — everything outside the shell: dashboard grid (`.home-*`), wiki
  article/cover styles, admin tabs, theme CSS variables in `:root`, body background gradient,
  and its own 960px/640px breakpoints.
- `src/styles/tz.css` — small helper styles for the timezone input on interpretation pages.
- Inline component styles via `style={{…}}` are used heavily across pages and components.
- `admin` and `settings` use the wide shell (`shell: 'wide'` in `pages.js`); every other page
  renders inside `.app-page-panel`.

