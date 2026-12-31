/**
 * Dashboard — die öffentliche Startseite (`/`).
 *
 * Die Seite ist ausschließlich die Ausgabe von `GET /wiki/home-cards`: Titel, Bereich,
 * Kategorie, ungekürzter Kurztext und Cover kommen aus der kuratierten Kartenliste, die
 * Sichtbarkeit entscheidet der Endpunkt — hier wird nichts nachgefiltert. CMS-Freitext geht als
 * React-Textknoten ins DOM, der Artikel-Link ist ein einfaches `<a>` mit abschließendem
 * Schrägstrich (kein Router-`<Link>` für das statische Wiki).
 *
 * @component
 * @returns {JSX.Element} Startseite mit Listenlandmark
 * @hook useState - Karten, Lade- und Fehlerzustand der Liste
 * @hook useEffect - Ruft die Karten ab, sobald die Beiträge sichtbar sind (anonym nach der
 * Sitzungsklärung, eingeloggt beim ersten „Beiträge"-Besuch) — danach einmal pro Mount
 * @hook useAuth - Liefert `profile`/`initialized` für den Sitzungsanker `data-session`
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import PersonSelector from '../components/PersonSelector'
import { pages } from '../routing/pages'
import { CALCULATOR_KEYS, labelOf, targetOf } from '../routing/navigation'
import { get } from '../services/api'
import { DEFAULT_COVER_URL } from '../services/covers'

/** Meldung der Liste im Fehlerfall — ohne Statuscode im Text. */
const LOAD_ERROR_MESSAGE = 'Beiträge konnten nicht geladen werden.'

/** Meldung der Liste, wenn der Endpunkt keine Zeile liefert. */
const EMPTY_MESSAGE = 'Zurzeit sind keine Beiträge ausgewählt.'

/**
 * Profil-Hinweis im Personenbereich.
 *
 * Du-Form, Wortlaut identisch zum Banner in `/settings?hinweis=profil`.
 */
const PROFILE_HINT_MESSAGE = 'Bitte vervollständige dein Profil, um die Rechner zu nutzen.'

/** Label der Personenauswahl auf `/` — Bestand aus `PersonSelector`, hier nur durchgereicht. */
const PERSON_LABEL = 'Person für Berechnungen'

/** Hilfetext der Personenauswahl auf `/` — Bestand aus `PersonSelector`. */
const PERSON_HELPER = 'Wähle eine gespeicherte Person oder nutze dein Profil'

/**
 * Kurze Sätze der sieben Auswertungs-Kacheln (Schlüssel = `CALCULATOR_KEYS`-Elemente).
 * Sechs Sätze stammen vom früheren Dashboard, der Combin-Satz ist neu (Phase 70.2, D-02).
 * Fehlt ein Eintrag, zeigt die Kachel nur ihren Titel.
 */
const CALC_DESCRIPTIONS = {
  horoscope: 'Erkunde dein Geburtshoroskop mit Häusern und Aspekten.',
  mondknoten: 'Mondknoten-Horoskop und ihre Bewegungen.',
  transits: 'Transite zur Deutung aktueller Einflüsse.',
  solar: 'Sonnenrückkehr-Chart für das nächste Lebensjahr.',
  agepoints: 'Zeitliche Punkte und Lebensabschnitte.',
  synastrie: 'Partnervergleich — zwei Horoskope im Vergleich.',
  combinTransite: 'Transite zu eurem gemeinsamen Horoskop — für einen Stichtag deiner Wahl.',
}

/**
 * Fällt beim Bildfehler **einmalig** auf das Standardbild zurück.
 *
 * Der Merker im `dataset` ist nötig, weil der Browser `src` nach dem ersten Fehlschlag bereits
 * absolut aufgelöst hat — ein Vergleich des Attributs gegen die Konstante wäre unzuverlässig.
 * Nach dem zweiten Fehler bleibt die 200 × 105-Fläche in `--admin-panel-strong` stehen: kein
 * Text, kein Layoutsprung, keine Endlosschleife.
 * @param {Event} event - `error`-Ereignis des Zeilenbildes
 * @returns {void}
 */
function handleCoverError(event){
  const image = event.currentTarget
  if (!image || image.dataset.coverFallback === '1') return
  image.dataset.coverFallback = '1'
  image.src = DEFAULT_COVER_URL
}

/**
 * Startseite: kuratierte Liste plus Sitzungsanker.
 * @returns {JSX.Element} Gerendertes Seitenfragment
 */
export default function Dashboard(){
  const { profile, initialized } = useAuth()
  const [searchParams, setSearchParams] = useSearchParams()
  // Der aktive Tab kommt allein aus der URL (D-08): nur der Literals-Wert `beitraege`
  // zeigt die Beiträge — `/` und jeder unbekannte Wert fallen auf „Auswertungen" zurück.
  // Der `tab`-Wert wird nie als Ziel, `href` oder `next` weiterverwendet (T-70.2-01).
  const activeTab = searchParams.get('tab') === 'beitraege' ? 'beitraege' : 'auswertungen'

  /** Setzt die Tab-Adresse — ohne Verlaufseintrag und ohne Scroll-Sprung (Wiki-Muster). */
  function applySearchParams(mutate, options = { replace: true, preventScrollReset: true }){
    const next = new URLSearchParams(searchParams)
    mutate(next)
    setSearchParams(next, options)
  }

  /** „Auswertungen" löscht den Parameter (reines `/`), „Beiträge" setzt ihn (D-08, D-09). */
  function selectTab(tab){
    applySearchParams((next) => {
      if (tab === 'beitraege') next.set('tab', 'beitraege')
      else next.delete('tab')
    })
  }

  // Fokus-Ziele der Tab-Leiste: ein Pfeiltasten-Wechsel setzt den Fokus auf den neu
  // aktiven Tab, damit er auf der Leiste bleibt statt auf `<body>` zu fallen (D-11, SC-4).
  const tabAuswertungenRef = useRef(null)
  const tabBeitraegeRef = useRef(null)

  /**
   * Pfeiltasten wechseln den Tab sofort, ohne zusätzliches Enter (D-11).
   * Bei zwei Tabs ist der jeweils andere das zyklische Ziel in beide Richtungen;
   * gewechselt wird über denselben `selectTab`-Pfad wie per Klick (nur URL — der
   * `tab`-Wert wird nie als Ziel gelesen, T-70.2-03). Enter/Leertaste bleiben
   * natives Button-Verhalten über `onClick`. Zusatztasten (Alt/Cmd/Strg/Shift)
   * durchreichen: Alt+Pfeil ist „Zurück"/„Vor", nur die reine Pfeiltaste wechselt (D-09, WR-01).
   */
  function handleTabKeyDown(event){
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const targetTab = activeTab === 'auswertungen' ? 'beitraege' : 'auswertungen'
    selectTab(targetTab)
    const targetRef = targetTab === 'beitraege' ? tabBeitraegeRef : tabAuswertungenRef
    targetRef.current?.focus()
  }
  const [cards, setCards] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // Fokus-Ziel nach einem Wiederholungs-Abruf: ohne diese Rückgabe fiele
  // der Tastaturfokus beim Verschwinden des Retry-Knopfes auf `<body>`.
  const listRef = useRef(null)
  // Einhänge-Merker für den manuell ausgelösten zweiten Abruf. Der Mount-Abruf nutzt weiterhin eine
  // lokale Closure-Variable; beide lesen dieselbe Abschaltbedingung.
  const activeRef = useRef(true)

  /**
   * Lädt die kuratierten Karten. `isActive()` meldet, ob die Komponente noch eingehängt ist, damit
   * ein später eintreffendes Ergebnis keinen abgeräumten Zustand setzt (Muster aus `Wiki.jsx`).
   * Dieselbe Funktion ist der Wiederholungs-Abruf nach einem Fehler.
   * @param {function(): boolean} isActive - Prüft, ob das Ergebnis noch gesetzt werden darf
   * @returns {Promise<void>} erledigt, sobald Zustand oder Fehler gesetzt ist
   */
  async function load(isActive){
    setLoading(true)
    setError('')
    try{
      const resp = await get('/wiki/home-cards', false)
      if (!resp.ok) throw new Error(LOAD_ERROR_MESSAGE)
      const data = await resp.json()
      if (isActive()) setCards(Array.isArray(data) ? data : [])
    }catch{
      if (isActive()) {
        setCards([])
        setError(LOAD_ERROR_MESSAGE)
      }
    }finally{
      if (isActive()) setLoading(false)
    }
  }

  // Merker gegen Doppelstart: die Karten werden pro Mount höchstens einmal automatisch
  // geladen (der explizite Retry in `handleRetry` umgeht den Merker absichtlich).
  const loadStartedRef = useRef(false)

  // Einhänge-Merker für `load()`/`handleRetry` — nur beim Mount gesetzt und zurückgenommen.
  useEffect(() => {
    activeRef.current = true
    return () => {
      activeRef.current = false
    }
  }, [])



  /**
   * Wiederholungs-Abruf nach einem Fehler.
   *
   * Setzt über `load()` zuerst `loading`, damit der Skeleton erscheint, holt die Karten erneut —
   * `load()` ruft `get('/wiki/home-cards', false)` auf, also **ohne** Auth-Retry — und setzt danach
   * den Fokus auf den Listencontainer. Scheitert der zweite Versuch, steht die Meldung wieder da.
   * @returns {Promise<void>} erledigt, sobald der zweite Abruf abgeschlossen und der Fokus gesetzt ist
   */
  async function handleRetry(){
    await load(() => activeRef.current)
    if (activeRef.current) listRef.current?.focus()
  }

  // Zeilen ohne Slug haben kein Ziel und werden nicht gerendert.
  const rows = useMemo(
    () => cards.filter((card) => Boolean(card && card.slug)),
    [cards],
  )

  /**
   * Die drei jüngsten **datierten** Zeilen der angezeigten Liste tragen „Neu".
   * Undatierte (`entry_published` null/leer) fliegen raus, bei Gleichstand gewinnt der frühere
   * Listenplatz — der Vergleich fällt auf den ursprünglichen Index zurück, damit die Rangfolge
   * stabil bleibt. Kein Vergleich mit „heute", kein Serverfeld, keine neue Abhängigkeit.
   */
  const badgeIndexes = useMemo(() => {
    const dated = rows
      .map((card, index) => ({ index, published: card.entry_published || '' }))
      .filter((row) => Boolean(row.published))
      .sort((a, b) => {
        if (a.published === b.published) return a.index - b.index
        return a.published < b.published ? 1 : -1
      })
    return new Set(dated.slice(0, 3).map((row) => row.index))
  }, [rows])

  const listState = loading ? 'loading' : (error ? 'error' : (rows.length ? 'ready' : 'empty'))

  // Ein Zustand, drei Ableitungen: der Anker `data-session` und der Kopfblock lesen dieselbe Quelle,
  // damit nie CTA und Personenbereich gleichzeitig (oder nach der Klärung keiner) erscheinen.
  const sessionState = profile ? 'authenticated' : (initialized ? 'anonymous' : 'pending')

  // Die kuratierte Liste erscheint anonym wie heute und eingeloggt nur im aktiven
  // Panel „Beiträge" — in `pending` und im Panel „Auswertungen" existiert sie nicht im DOM.
  const showList = sessionState === 'anonymous'
    || (sessionState === 'authenticated' && activeTab === 'beitraege')

  // Sichtbarkeitsgekoppelter Abruf (SC-3): anonym, sobald die Sitzung geklärt ist;
  // eingeloggt erst, wenn „Beiträge" (per Klick oder Deep-Link) sichtbar wird — danach
  // pro Mount nie erneut, auch nicht beim Zurückwechseln. In `pending` kein Abruf.
  useEffect(() => {
    const shouldLoad =
      sessionState === 'anonymous' ||
      (sessionState === 'authenticated' && activeTab === 'beitraege')
    if (shouldLoad && !loadStartedRef.current) {
      loadStartedRef.current = true
      load(() => activeRef.current)
    }
  }, [sessionState, activeTab])

  return (
    <div
      className="home-page"
      data-testid="dashboard"
      data-session={sessionState}
    >
      {/* Die Hülle rendert auf `/` bewusst keinen Titelbereich. Für die Dokumentgliederung
          braucht die Startseite trotzdem eine h1 — sichtbar bleibt sie nicht. */}
      <h1 className="app-visually-hidden">{pages.home.meta.title}</h1>

      {/* Genau ein Kopfblock je Sitzungszustand.
          Anonyme: ruhige CTA-Zeile, kein Fließtext, keine Überschrift — und
          ausdrücklich **keine** gesperrte Personenauswahl. */}
      {sessionState === 'anonymous' ? (
        <div className="home-cta" data-testid="home-cta">
          <Link
            to={pages.register.path}
            className="admin-primary-button"
            data-testid="home-cta-register"
          >Registrieren</Link>
          <Link
            to={pages.login.path}
            className="admin-secondary-button"
            data-testid="home-cta-login"
          >Einloggen</Link>
        </div>
      ) : null}

      {/* Eingeloggte: Tab-Leiste mit dem Standard-Panel „Auswertungen" (D-01…D-05).
          Anonyme und `pending` sehen diese Leiste nie im DOM (D-12, D-15). */}
      {sessionState === 'authenticated' ? (
        <>
          <div
            className="home-tabs"
            role="tablist"
            aria-label="Startseitenbereiche"
            data-testid="home-tabs"
            onKeyDown={handleTabKeyDown}
          >
            <button
              type="button"
              role="tab"
              ref={tabAuswertungenRef}
              id="home-tab-auswertungen"
              className={activeTab === 'auswertungen' ? 'home-tab home-tab-active' : 'home-tab'}
              aria-selected={activeTab === 'auswertungen' ? 'true' : 'false'}
              aria-controls="home-panel-auswertungen"
              tabIndex={activeTab === 'auswertungen' ? 0 : -1}
              onClick={() => selectTab('auswertungen')}
            >Auswertungen</button>
            <button
              type="button"
              role="tab"
              ref={tabBeitraegeRef}
              id="home-tab-beitraege"
              className={activeTab === 'beitraege' ? 'home-tab home-tab-active' : 'home-tab'}
              aria-selected={activeTab === 'beitraege' ? 'true' : 'false'}
              aria-controls="home-panel-beitraege"
              tabIndex={activeTab === 'beitraege' ? 0 : -1}
              onClick={() => selectTab('beitraege')}
            >Beiträge</button>
          </div>

          {/* Nur das aktive Panel wird gerendert. Im Panel „Auswertungen": Profil-Hinweis nur bei
              unvollständigem Profil, die Personenauswahl immer (D-01, D-07), darunter die sieben
              echten Kachel-Links in Menüreihenfolge — ohne sichtbare Überschrift (D-04). */}
          {activeTab === 'auswertungen' ? (
            <section
              role="tabpanel"
              id="home-panel-auswertungen"
              aria-labelledby="home-tab-auswertungen"
              tabIndex={-1}
            >
              <div className="home-personal" data-testid="home-personal">
                {!profile.birth_year ? (
                  <p className="home-profile-hint" data-testid="home-profile-hint">
                    {PROFILE_HINT_MESSAGE}{' '}
                    <Link to="/settings?hinweis=profil">Zum Profil</Link>
                  </p>
                ) : null}
                <PersonSelector label={PERSON_LABEL} helperText={PERSON_HELPER} />
              </div>
              <ul className="home-calc-grid" data-testid="home-calc-grid">
                {CALCULATOR_KEYS.map((key) => {
                  // Gesperrt wie `LockedNavEntry` (App.jsx): Ziel genau einmal kodiert, Hinweis
                  // als Geschwister des Links mit `aria-describedby` — nicht als dessen Kind.
                  const locked = !profile.birth_year
                  const hintId = 'home-calc-hint-' + key
                  return (
                    <li key={key}>
                      <Link
                        className="home-calc-tile"
                        data-testid={'home-calc-' + key}
                        to={locked
                          ? '/settings?hinweis=profil&next=' + encodeURIComponent(targetOf(key))
                          : targetOf(key)}
                        {...(locked ? { 'data-locked': 'profil', 'aria-describedby': hintId } : {})}
                      >
                        <span className="home-calc-tile-title">{labelOf({ key })}</span>
                        {CALC_DESCRIPTIONS[key] ? <p>{CALC_DESCRIPTIONS[key]}</p> : null}
                      </Link>
                      {locked ? (
                        <span className="home-calc-lock-hint" id={hintId}>Profil vervollständigen</span>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}

      {/* Vor der Sitzungsklärung reserviert ein leerer Platzhalter die Höhe der CTA-Zeile, damit
          der Kopfblock ohne Layoutsprung erscheint (44 px Tap-Ziel-Regel). */}
      {sessionState === 'pending' ? <div className="home-head-placeholder" aria-hidden="true" /> : null}

      {/* Anonym: Bestand ohne Panel-Rolle (Markup-Parität). Eingeloggt im Tab „Beiträge":
          dieselbe Section, ergänzt um die drei Panel-Attribute — Inhalt byte-gleich (SC-2). */}
      {showList ? (
      <section
        className="home-list"
        {...(sessionState === 'authenticated'
          ? { role: 'tabpanel', id: 'home-panel-beitraege', 'aria-labelledby': 'home-tab-beitraege' }
          : {})}
        data-testid="home-list"
        data-state={listState}
        aria-label="Ausgewählte Beiträge"
        aria-busy={loading ? 'true' : 'false'}
        tabIndex={-1}
        ref={listRef}
      >
        {/* Laden: drei Skeleton-Zeilen im Raster einer echten Zeile statt eines
            Spinner-Textes. Für Screenreader steht der Zustand in der versteckten Statuszeile. */}
        {listState === 'loading' ? (
          <>
            <ul
              className="home-list-items home-list-skeleton"
              data-testid="home-list-skeleton"
              role="list"
              aria-hidden="true"
            >
              {[0, 1, 2].map((index) => (
                <li key={index} className="home-row home-row-skeleton" aria-hidden="true">
                  <div className="home-row-text">
                    <div className="home-skeleton-bar home-skeleton-title" />
                    <div className="home-skeleton-bar home-skeleton-meta" />
                    <div className="home-skeleton-bar home-skeleton-line" />
                    <div className="home-skeleton-bar home-skeleton-line-short" />
                  </div>
                  <div className="wiki-cover-thumb home-skeleton-cover" aria-hidden="true" />
                </li>
              ))}
            </ul>
            <p className="app-visually-hidden" role="status">Beiträge werden geladen</p>
          </>
        ) : null}
        {listState === 'ready' ? (
          <ul className="home-list-items" role="list">
            {rows.map((card, index) => {
              // Eingeloggte landen im App-Wiki beim selben Eintrag (`?artikel=`, mit beiden
              // Filterparametern wie der Kategorie-Link); Anonyme auf der öffentlichen
              // Astro-Seite, weil `/wiki` sie erst zur Anmeldung schickt.
              const inAppWiki = sessionState === 'authenticated' && Boolean(card.entry_id)
              const articleHref = inAppWiki
                ? '/wiki?' +
                  (card.section_id ? 'bereich=' + card.section_id + '&' : '') +
                  (card.category_id ? 'kategorie=' + card.category_id + '&' : '') +
                  'artikel=' + card.entry_id
                : '/astro-wiki/' + String(card.slug) + '/'
              const sectionName = card.section_name ? String(card.section_name) : ''
              const categoryName = card.category_name ? String(card.category_name) : ''
              // Der Kategorie-Link braucht **beide** Parameter, sonst fällt der Filter still weg.
              const sectionHref = sectionName && card.section_id
                ? '/wiki?bereich=' + card.section_id
                : ''
              const categoryHref = categoryName && card.category_id && card.section_id
                ? '/wiki?bereich=' + card.section_id + '&kategorie=' + card.category_id
                : ''
              return (
                <li
                  key={card.entry_id}
                  className="home-row"
                  data-testid="home-row"
                  data-entry-id={card.entry_id}
                >
                  <div className="home-row-text">
                    <h2 className="home-row-title">
                      {inAppWiki
                        ? <Link to={articleHref} data-testid="home-row-title">{card.entry_name}</Link>
                        : <a href={articleHref} data-testid="home-row-title">{card.entry_name}</a>}
                      {badgeIndexes.has(index) ? (
                        <span className="home-badge-new" data-testid="home-badge-new">Neu</span>
                      ) : null}
                    </h2>
                    {sectionName || categoryName ? (
                      <p className="home-row-meta">
                        {sectionName ? (
                          sectionHref
                            ? <Link to={sectionHref} data-testid="home-row-section">{sectionName}</Link>
                            : sectionName
                        ) : null}
                        {categoryName ? (
                          <>
                            {sectionName ? <span aria-hidden="true">·</span> : null}
                            {categoryHref
                              ? <Link to={categoryHref} data-testid="home-row-category">{categoryName}</Link>
                              : categoryName}
                          </>
                        ) : null}
                      </p>
                    ) : null}
                    {card.entry_short ? <p className="home-row-short">{card.entry_short}</p> : null}
                  </div>
                  {/* Zweiter Weg zum selben Ziel, aus der Tab-Reihenfolge und dem
                      Accessibility-Baum genommen: eine Zeile = ein Tab-Stopp. */}
                  {inAppWiki
                    ? (
                      <Link className="home-row-cover" to={articleHref} tabIndex={-1} aria-hidden="true">
                        <img
                          className="wiki-cover-thumb"
                          src={card.cover_url || DEFAULT_COVER_URL}
                          alt=""
                          width="200"
                          height="105"
                          loading={index < 3 ? 'eager' : 'lazy'}
                          decoding="async"
                          onError={handleCoverError}
                        />
                      </Link>
                    )
                    : (
                      <a className="home-row-cover" href={articleHref} tabIndex={-1} aria-hidden="true">
                        <img
                          className="wiki-cover-thumb"
                          src={card.cover_url || DEFAULT_COVER_URL}
                          alt=""
                          width="200"
                          height="105"
                          loading={index < 3 ? 'eager' : 'lazy'}
                          decoding="async"
                          onError={handleCoverError}
                        />
                      </a>
                    )}
                </li>
              )
            })}
          </ul>
        ) : null}
        {listState === 'error' ? (
          <div className="home-list-message" data-testid="home-list-error" role="status">
            <p>{error || LOAD_ERROR_MESSAGE}</p>
            {/* Neutral: kein Statuscode, kein Stacktrace, keine Warnfarbe im Text. */}
            <button
              type="button"
              className="admin-secondary-button"
              data-testid="home-list-retry"
              onClick={handleRetry}
            >Erneut versuchen</button>
          </div>
        ) : null}
        {listState === 'empty' ? (
          <div className="home-list-message" data-testid="home-list-empty">
            <p>{EMPTY_MESSAGE}</p>
            <Link to="/wiki">Zum Wiki</Link>
          </div>
        ) : null}
      </section>
      ) : null}
    </div>
  )
}
