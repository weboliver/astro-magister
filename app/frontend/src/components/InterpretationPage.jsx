import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import Flatpickr from 'react-flatpickr'
import 'flatpickr/dist/flatpickr.css'
import '../styles/tz.css'
import PersonSelector from './PersonSelector'
import WikiPageShortcut from './WikiPageShortcut'
import { ADDITIONAL_QUESTION_MAX_LENGTH } from '../utils/aiPrompt'
import InterpretationHistoryDropdown from './InterpretationHistoryDropdown'
import { deleteInterpretation } from '../hooks/useInterpretations'
import { printInterpretationAsPdf } from '../utils/pdfExport'
import { formatDateTimeValue } from '../utils/dateTime'
import { createPickerOptions } from '../utils/pickerLocale'
import { LoadingSpinner } from './LoadingSpinner'
import { ErrorMessage } from './ErrorMessage'
import { PoweruserNoticeLink, BMC_LINK } from './PoweruserNotice'
import { COMPOSER_TEXT } from '../utils/streamErrors'
import { usePageFrame } from '../routing/pageFrame'
import { loadWikiLinks } from '../services/wikiLinks'
import { useChartData } from '../hooks/useChartData'
import { formatDegreeMinute, formatOrb, chartDataGroupHasRows } from '../utils/chartDataFormat'
import { usePersonSelection } from '../contexts/PersonSelectionContext'
import { buildInterpretationTitle, titleSourceFromInterpretation } from '../utils/interpretationTitle'
import InterpretationThread from './InterpretationThread'

/**
 * Link-Darstellung der Auswertung. Der Ruhezustand liegt vollständig in der Klasse
 * `.wiki-inline-link` (`styles.css`) — Inline-Styles könnten die `:hover`/`:focus-visible`-Regeln
 * nicht überschreiben. Nur Wiki-Ziele bekommen die Klasse und einen neuen Tab: ein normaler Link
 * wuerde die Seite neu laden und eine laufende Auswertung abbrechen. Quellenlinks aus der Antwort
 * bleiben unveraendert; `target`/`rel` stammen nie aus Daten, `href` wird unveraendert durchgereicht.
 */
const COMBIN_RELOAD_BADGE_DELAY_MS = 150

const wikiLinkComponents = {
  a: ({ node, href = '', ...props }) => {
    const isWiki = href.startsWith('/wiki/')
    return (
      <a
        href={href}
        {...props}
        className={isWiki ? 'wiki-inline-link' : undefined}
        target={isWiki ? '_blank' : undefined}
        rel={isWiki ? 'noopener noreferrer' : undefined}
      />
    )
  },
}

/**
 * Composer-Fuß der Thread-Karte (D-01/D-02/D-06): ein `<form>` mit genau einem Senden-Knopf,
 * der außerhalb des `overflow` der Scrollfläche steht. Der sichtbare Text bleibt „Auswertung
 * vertiefen"; der Zugangsname beginnt mit ihm und ergänzt den D-01-Zusatz. Label, Feld und
 * `for`/`id` sind verbunden; der Hinweis-Slot steht immer im DOM (hier noch leer), damit
 * `aria-describedby` später nie ins Leere zeigt. Draft-Sync, Slice und Blur bleiben wörtlich
 * aus `FollowupTextarea` erhalten. Keine Inline-Styles — Aussehen ausschließlich über
 * `.interp-*` (das PDF klont `innerHTML` der Druckwurzel, D-05/60).
 * @param {Object} props
 * @param {string} props.value - Aktueller Text aus dem Seiten-State
 * @param {(value: string) => void} props.onChange - Setter der Seite
 * @param {boolean} props.isPoweruser - Poweruser-Status des Profils
 * @param {boolean} props.loading - Laufender Stream der Seite
 * @param {boolean} props.limitReached - 10er-Grenze erreicht
 * @param {number} props.maxLength - Zeichenlimit aus `ADDITIONAL_QUESTION_MAX_LENGTH`
 * @param {string} props.placeholder - Platzhaltertext
 * @param {number} props.followupNumber - Label-Nummer (`followupCount + 1`)
 * @param {() => void} props.onInterpret - Bestands-Sendepfad der Seite (ohne Event-Parameter)
 * @param {{status: number, message: string}|null} props.composerError - Abgelehnter Versand (61)
 * @param {boolean} props.showComposerErrorLink - `403`-Upsell-Link am Fehlerblock
 * @param {boolean} props.showUpsellLink - Nur dann trägt der Upsell-Satz seinen BMC-Link
 * @param {{current: boolean}|null} [props.focusNewestRef] - Fokuskanal (D-14/D-22): Der
 *   Submit-Pfad setzt ihn, wenn der Fokus im Formular liegt und gleich verschwindet
 * @returns {JSX.Element} Formular mit Feld, Meta-Zeile, Fehlerblock und Senden
 */
function ComposerForm({
  value,
  onChange,
  isPoweruser,
  loading,
  limitReached,
  maxLength,
  placeholder,
  followupNumber,
  onInterpret,
  composerError,
  showComposerErrorLink,
  showUpsellLink,
  focusNewestRef = null,
}) {
  const [draft, setDraft] = useState(value)
  const ref = useRef(null)
  const formRef = useRef(null)
  // D-11 (Fokusverlust nach `403`/`429`): programmatisches Fokusziel des abgelehnten Versands.
  // Der Block ist `tabIndex={-1}` — kein Tab-Ziel, aber per Skript fokussierbar.
  const errorRef = useRef(null)
  // Merkt, ob beim letzten Render schon ein Fehler stand. Der Effekt hängt am **Übergang**
  // „kein Fehler → Fehler" (UI-SPEC § 2 Regel 2), nicht am Render; der Startwert ist der
  // Mount-Zustand, damit ein bereits stehender Fehler beim (Wieder-)Einhängen keinen Fokus klaut.
  const hadComposerErrorRef = useRef(Boolean(composerError))
  const inputId = 'interp-composer-input'
  // Benannter Sperrgrund (D-04/D-17, UI-SPEC § 3 Z3/Z4/Z5): Feld und Knopf folgen derselben
  // Ableitung. Ein leeres Feld ist kein Grund — dort bleibt das Feld aktiv und nur der
  // Senden-Knopf ist gesperrt (Z1).
  const isDisabled = !isPoweruser || limitReached || loading
  // Genau ein sichtbarer Grund, Priorität Upsell > 10er-Grenze > Streaming (D-17).
  const hint = !isPoweruser
    ? COMPOSER_TEXT.hintUpsell
    : limitReached
      ? COMPOSER_TEXT.hintLimit
      : loading
        ? COMPOSER_TEXT.hintStreaming
        : ''
  // `aria-describedby` nur, solange ein Grund vorliegt — der Slot selbst steht immer im DOM.
  const describedBy = hint ? 'interp-composer-hint' : undefined
  // Dieselbe Bedingung deaktiviert den Knopf und schützt den Submit-Pfad (Klick wie Enter).
  const canSend = !isDisabled && draft.trim() !== ''

  useEffect(() => {
    // Nach einem Enter-Versand liegt der Fokus im Feld, nicht auf dem Knopf: `submitFollowup`
    // leert den Seiten-State synchron, der Effekt überspränge das Leeren sonst und der
    // gesendete Text bliebe stehen (während `onInterpret` bereits `''` liest). Ein gesperrtes
    // Feld kann nicht getippt werden — dort ist Überschreiben gefahrlos.
    if (document.activeElement !== ref.current || isDisabled) {
      setDraft(value)
    }
  }, [value, isDisabled])

  const handleChange = useCallback((e) => {
    const v = e.target.value.slice(0, maxLength)
    setDraft(v)
    onChange(v)
  }, [maxLength, onChange])

  const handleBlur = useCallback(() => {
    // WR-06: Ein reiner Fokuswechsel ist keine Textänderung. `onChange` ist der gewrappte
    // `setCurrentFollowup` aus `useFollowupManager` und leert `composerError`; riefe der Blur ihn
    // unbedingt, verschwände der `403`-Block samt „Buy me a coffee"-Link schon beim `mousedown`
    // des Links (das blurrt das Feld vor dem `mouseup`) und der Klick verpuffte. Der Guard ist
    // ein Vergleich, kein Timer und kein Flag; ein tatsächlich geänderter Entwurf geht weiterhin
    // durch denselben Pfad.
    // Enter-Versand: Der Blur entsteht erst durch das Sperren des Felds beim Absenden —
    // `value` ist dann bereits geleert, der lokale `draft` aber noch der gesendete Text.
    // Der Guard darf ihn nicht als „Änderung“ in den Seiten-State zurückschreiben, sonst
    // steht die Frage nach dem Versand wieder im Feld.
    if (value !== '' && draft.slice(0, maxLength) !== value) onChange(draft.slice(0, maxLength))
  }, [draft, onChange, maxLength, value])

  // D-11: Nach einem `403`/`429` fällt der Fokus auf `body` — die abgelehnte Runde war das
  // Fokusziel und verschwindet mit `dropLastRound`. Der Schutz des Submit-Pfads hängt an
  // `loading` und greift dort nicht, weil die Ablehnung `loading` nie setzt. Nur wenn der Fokus
  // wirklich auf `body` liegt, holt dieser Effekt ihn an die Aktionsstelle; liegt er im Feld
  // (Enter-Versand) oder in einem anderen Steuerelement, bleibt er unangetastet. Kein
  // `role`/`aria-live` am Ziel — die Ansage macht die innere `ErrorMessage`, eine zweite
  // Live-Region wäre eine Doppelansage (UI-SPEC § 2 Regel 3).
  useEffect(() => {
    const hadError = hadComposerErrorRef.current
    hadComposerErrorRef.current = Boolean(composerError)
    if (!composerError || hadError) return
    if (document.activeElement === document.body) errorRef.current?.focus()
  }, [composerError])

  // Genau ein Sendepfad für Klick und Enter: preventDefault zuerst, danach der Bestands-Handler
  // — die Seiten-Handler sind `async () => …` ohne Event-Parameter und rufen kein
  // `preventDefault()`; ein nackter Handler am `<form>` löste den nativen GET-Submit aus.
  const handleSubmit = useCallback((event) => {
    event.preventDefault()
    if (!canSend) return
    // D-14/D-22: Liegt der Fokus im Formular (Feld per Enter, Senden-Knopf per Tab + Leertaste),
    // verschwindet dieses Ziel gleich, weil `loading` Feld und Knopf im selben Render sperrt.
    // Ein deaktiviertes Element ist nicht fokussierbar — der Browser setzt den Fokus auf `body`.
    // Deshalb fragt der Pfad das ganze Formular und nicht nur das Textfeld: sonst verlöre ein
    // Tastaturnutzer, der den Knopf auslöst, genau den Fokus, den D-14 schließen will.
    if (focusNewestRef && formRef.current?.contains(document.activeElement)) {
      focusNewestRef.current = true
    }
    onInterpret()
  }, [canSend, focusNewestRef, onInterpret])

  // Enter sendet nur ohne Modifikator und ohne laufende IME-Komposition; `keyCode 229` ist der
  // Safari-Fallback (P-8). `requestSubmit()` läuft durch dieselbe `onSubmit`-Funktion und den
  // synchronen `useRef`-Latch in `useFollowupManager`.
  const handleKeyDown = useCallback((event) => {
    if (event.key !== 'Enter') return
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (!canSend) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }, [canSend])

  return (
    <form className="interp-composer" data-testid="interp-composer" noValidate ref={formRef} onSubmit={handleSubmit}>
      <label className="interp-composer-label" htmlFor={inputId}>Zusatzfrage {followupNumber}</label>
      <textarea
        ref={ref}
        id={inputId}
        className="interp-composer-input"
        data-testid="interp-composer-input"
        value={draft}
        onChange={handleChange}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        maxLength={maxLength}
        rows={3}
        enterKeyHint="send"
        placeholder={placeholder}
        disabled={isDisabled}
        aria-describedby={describedBy}
      />
      <div className="interp-composer-meta">
        <p className="interp-composer-hint" id="interp-composer-hint" data-testid="interp-composer-hint">
          {hint}
          {!isPoweruser && showUpsellLink === true ? (
            <> <a href={BMC_LINK} target="_blank" rel="noopener noreferrer">Buy me a coffee</a>.</>
          ) : null}
        </p>
        <span className="interp-composer-count" data-testid="interp-composer-count">{draft.length}/{maxLength}</span>
      </div>
      {composerError ? (
        <div
          className="interp-composer-feedback"
          data-testid="interp-composer-error"
          data-error-status={composerError.status}
          ref={errorRef}
          tabIndex={-1}
        >
          <ErrorMessage message={composerError.message} />
          {showComposerErrorLink ? <PoweruserNoticeLink /> : null}
        </div>
      ) : null}
      <div className="interp-composer-actions">
        <button
          type="submit"
          className="interp-composer-send"
          data-testid="interp-composer-send"
          aria-label={COMPOSER_TEXT.sendAria}
          aria-describedby={describedBy}
          disabled={!canSend}
        >
          {COMPOSER_TEXT.send}
        </button>
      </div>
    </form>
  )
}

/**
 * Eine Gruppe des Chart-Daten-DTO als bis zu drei Tabellen (Planeten, Aspekte, Häuser).
 * Rendert ausschließlich das Gelieferte: keine Ableitung, keine Sortierung, keine Filterung
 * (D-08/D-09/D-12). Eine Tabelle erscheint nur, wenn ihr Array Einträge hat; eine Gruppe ohne
 * Einträge entfällt ganz.
 */
function ChartDataGroup({ group, showLabel }) {
  const planets = Array.isArray(group?.planets) ? group.planets : []
  const aspects = Array.isArray(group?.aspects) ? group.aspects : []
  const houses = Array.isArray(group?.houses) ? group.houses : []
  if (!chartDataGroupHasRows(group)) return null

  const suffix = showLabel ? <span className="app-visually-hidden"> — {group.label}</span> : null

  return (
    <div>
      {showLabel && <h5 className="chart-data-group-title">{group.label}</h5>}
      {planets.length > 0 && (
        <table className="chart-data-table">
          <caption className="chart-data-caption">Planeten{suffix}</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Zeichen</th>
              <th scope="col">Grad/Min.</th>
            </tr>
          </thead>
          <tbody>
            {planets.map((planet, index) => (
              <tr key={`planet-${index}`}>
                <th scope="row">
                  {planet.name}
                  {planet.retrograde ? (
                    <>
                      <span aria-hidden="true">℞</span>
                      <span className="app-visually-hidden">rückläufig</span>
                    </>
                  ) : null}
                </th>
                <td>{planet.sign}</td>
                <td className="chart-data-cell-num">{formatDegreeMinute(planet.degree, planet.minute)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {aspects.length > 0 && (
        <table className="chart-data-table">
          <caption className="chart-data-caption">Aspekte{suffix}</caption>
          <thead>
            <tr>
              <th scope="col">Beteiligte</th>
              <th scope="col">Aspekt</th>
              <th scope="col">Orbis</th>
            </tr>
          </thead>
          <tbody>
            {aspects.map((aspect, index) => (
              <tr key={`aspect-${index}`}>
                <th scope="row">{aspect.a} – {aspect.b}</th>
                <td>{aspect.aspect}</td>
                <td className="chart-data-cell-num">{formatOrb(aspect.orb)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {houses.length > 0 && (
        <table className="chart-data-table">
          <caption className="chart-data-caption">Häuser{suffix}</caption>
          <thead>
            <tr>
              <th scope="col">Haus</th>
              <th scope="col">Zeichen</th>
              <th scope="col">Grad/Min.</th>
            </tr>
          </thead>
          <tbody>
            {houses.map((house, index) => (
              <tr key={`house-${index}`}>
                <th scope="row">{house.house}</th>
                <td>{house.sign}</td>
                <td className="chart-data-cell-num">{formatDegreeMinute(house.degree, house.minute)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

export default function InterpretationPage({
  title,
  wikiPageName,
  wikiOriginPage,
  wikiOriginLabel,
  historyContextType,
  interpretButtonLabel,
  interpretButtonLoadingLabel,
  chartLoadingMessage,
  chartFallbackMessage,
  children,
  onInterpret,
  onDelete,
  state,
  hidePersonSelector,
  onHistoryLoad,
  historyUserPersonsId,
  historyTimeZone,
  chartMarginTop,
  chartMinHeight,
  imageObjectFit,
  questionPlaceholder,
  chartChildren,
  chartTitle,
  chartHistoryYearOnly,
  interpretDisabled,
  chartType,
  chartDataPayload,
  layoutVariant = 'default',
  chartBelow = null,
  chartErrorNode = null,
  chartEmptyContent = null,
  chartDataOptions = undefined,
  onChartDataStateChange = null,
  chartHeadingRef = null,
  chartDataRetryToken = 0,
  interpretNotice = null,
  pdfMetaRows = null,
  chartMatchesAnswer = true,
}) {
  // Hooks stehen unbedingt vor dem Guard: der Guard existiert genau deshalb, weil `state` für
  // possible-null gehalten wird. Stünde er davor, wechselte die Hook-Anzahl beim Übergang
  // falsy → truthy („Rendered more hooks than during the previous render").
  const setActions = usePageFrame()?.setActions

  // Begriffsliste fuer die Anzeige-Verlinkung: einmal pro Mount, nie blockierend.
  // Der leere Startwert laesst `MarkdownRenderer` genau wie bisher rendern, bis die Liste da ist.
  const [wikiLinks, setWikiLinks] = useState([])

  useEffect(() => {
    let active = true
    loadWikiLinks().then((links) => { if (active) setWikiLinks(links) })
    return () => { active = false }
  }, [])

  // Der Wiki-Kurzsprung wandert in den Aktions-Slot des Titelbereichs. Die Abhängigkeiten
  // sind ausschließlich die primitiven Prop-Werte plus der Setter — nie das Kontextobjekt, sonst
  // löste jede Provider-Runde einen neuen Effekt aus.
  useEffect(() => {
    if (!setActions) return undefined
    setActions(
      <WikiPageShortcut pageName={wikiPageName} originPage={wikiOriginPage} originLabel={wikiOriginLabel} />
    )
    return () => setActions(null)
  }, [setActions, wikiPageName, wikiOriginPage, wikiOriginLabel])

  // Chart-Daten-Kästchen (CHART-01). Der Hook steht wie alle anderen **vor** dem Guard:
  // `state` ist possible-null, ein Hook nach dem Guard wechselte die Hook-Anzahl.
  const {
    open: chartDataOpen,
    toggle: toggleChartData,
    close: closeChartData,
    data: chartData,
    loading: chartDataLoading,
    error: chartDataError,
    errorInfo: chartDataErrorInfo,
    stale: chartDataStale,
    retry: retryChartData,
    loadForPrint: loadChartDataForPrint,
  } = useChartData({
    chartType,
    payload: chartDataPayload,
    cacheKeyExtra: chartDataOptions?.cacheKeyExtra ?? null,
    immediate: chartDataOptions?.immediate ?? false,
    keepOpenOnChange: chartDataOptions?.keepOpenOnChange ?? false,
    resetKey: chartDataOptions?.resetKey ?? null,
    keepPreviousData: chartDataOptions?.keepPreviousData ?? false,
    structuredErrors: chartDataOptions?.structuredErrors ?? false,
  })

  // Wiederladen von der Seite aus (Token steigt nach einem Fehler): Clearing des Fehlers im
  // Hook startet den Abruf erneut, wenn der Kasten aktiv ist.
  useEffect(() => {
    if (chartDataRetryToken > 0) retryChartData()
  }, [chartDataRetryToken, retryChartData])

  // Status-Callback über eine Ref: die Seite darf ihren State setzen, ohne den Effekt neu
  // auszulösen (keine Render-Schleife).
  const onChartDataStateChangeRef = useRef(onChartDataStateChange)
  onChartDataStateChangeRef.current = onChartDataStateChange
  useEffect(() => {
    const callback = onChartDataStateChangeRef.current
    if (!callback) return
    callback({
      open: chartDataOpen,
      loading: chartDataLoading,
      error: chartDataError,
      errorInfo: chartDataErrorInfo ?? null,
      data: chartData ?? null,
      stale: chartDataStale,
    })
  }, [chartDataOpen, chartDataLoading, chartDataError, chartDataErrorInfo, chartData, chartDataStale])

  // Nachlade-Plakette erst nach 150 ms zeigen (UI-SPEC): schnelle Antworten und Cache-Treffer
  // sollen nicht flackern. `state` ist possible-null, deshalb vor dem Guard gelesen.
  const stateImageLoading = Boolean(state?.imageLoading)
  const stateChartImage = state?.chartImage ?? null
  const [showReloadBadge, setShowReloadBadge] = useState(false)
  useEffect(() => {
    if (!(stateImageLoading && stateChartImage)) {
      setShowReloadBadge(false)
      return undefined
    }
    const timer = setTimeout(() => setShowReloadBadge(true), COMBIN_RELOAD_BADGE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [stateImageLoading, stateChartImage])

  const chartToggleRef = useRef(null)
  const chartPanelRef = useRef(null)
  const chartCloseRef = useRef(null)
  // Druckwurzel für `printInterpretationAsPdf`: sie hält den einen Render-Pfad
  // (`InterpretationThread`). Die Anzeige liest ausschließlich den Thread.
  const printRef = useRef(null)
  // Der eine Fokuskanal für „verschwindendes Fokusziel" (D-14/D-22): Composer und „Erneut
  // senden" setzen ihn, der Thread löst ihn im Wachstums-Zweig auf das neueste `<li>` ein.
  const focusNewestRef = useRef(false)

  // Escape schließt nur bei offenem Kasten. Der Fokus geht nur dann zurück auf den Toggle,
  // wenn er im Kasten war — lag er außerhalb, bleibt er unverändert (UI-SPEC § Zustands- und
  // Tastenverhalten).
  useEffect(() => {
    if (!chartDataOpen) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      const focusWasInPanel = Boolean(chartPanelRef.current?.contains(document.activeElement))
      closeChartData()
      if (focusWasInPanel) chartToggleRef.current?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [chartDataOpen, closeChartData])

  // Titel der Auswertung (68.1 D-04/D-05): Antwort-Momentaufnahme aus dem Thread plus
  // Namensauflösung über Personenliste und eigenes Profil. Bewusst vor dem Guard, weil `state`
  // possible-null ist und die Hook-Reihenfolge konstant bleiben muss.
  const { persons } = usePersonSelection()
  const threadTitleSource = state?.thread?.titleSource ?? null
  const profileForTitle = state?.profile ?? null
  const answerTitle = useMemo(
    () => buildInterpretationTitle(threadTitleSource, { persons, profile: profileForTitle }),
    [threadTitleSource, persons, profileForTitle]
  )

  if (!state) return null

  const {
    resp, setResp,
    year, setYear, month, setMonth, day, setDay,
    hour, setHour, minute, setMinute, second, setSecond,
    latitude, setLatitude, longitude, setLongitude,
    timezone, setTimezone, datetimeLocal, setDatetimeLocal,
    showSummary, setShowSummary,
    additionalQuestion, setAdditionalQuestion,
    activeInterpretationId, setActiveInterpretationId,
    dropdownRefreshToken, setDropdownRefreshToken,
    isNarrow,
    profile,
    selectedPerson,
    startStream, isStreaming,
    loading,
    chartImage, imageLoading, imageError,
    currentFollowup, setCurrentFollowup, submitFollowup,
    followupCount, maxFollowupsReached,
    summaryError, summaryErrorStatus,
    composerError,
  } = state

  const thread = state.thread
  const rounds = Array.isArray(thread?.rounds) ? thread.rounds : []
  // Der PDF-Knopf hängt an „mindestens eine nicht-leere Antwort" — gelesen aus dem abgeleiteten
  // `thread.cachedSummary`, der einzigen Anzeigequelle (UI-SPEC § 3).
  const hasPrintableAnswer = Boolean(thread?.cachedSummary)

  const handleDelete = async () => {
    if (!window.confirm('Auswertung wirklich löschen?')) return
    const ok = await deleteInterpretation(activeInterpretationId)
    if (ok) {
      thread.reset()
      setActiveInterpretationId(null)
      setAdditionalQuestion('')
      setShowSummary(false)
      setCurrentFollowup('')
      setDropdownRefreshToken(t => t + 1)
    }
  }

  const defaultHistoryLoad = (interp) => {
    setActiveInterpretationId(interp.id)
    // Die Runden entstehen direkt aus `role` + `position`; kein String-Aufbau und keine
    // Vorbefüllung des optionalen Feldes (D-01/D-02). Die Titelquelle kommt aus denselben
    // gespeicherten Angaben wie die Runden (68.1 D-05).
    thread.initFromHistory(interp.messages || [], titleSourceFromInterpretation(interp))
    // Ein Fehler der Erstantwort gehört zum vorherigen Kontext: ohne Reset stünde der alte
    // Fehlerkasten (und bei `403` ein zweiter Upsell-Link neben dem Bestandshinweis, D-15)
    // über dem frisch geladenen Thread. Ein erfolgreicher `resp` bleibt unangetastet.
    setResp((prev) => (prev && prev.ok === false ? null : prev))
    setShowSummary(true)
    setCurrentFollowup('')
  }

  // „Erneut senden" (D-05, D-11): die Frage kommt ausschließlich aus der fehlgeschlagenen
  // Runde, nie aus dem Composer-Entwurf — sonst sendete der Klick die zuletzt getippte Frage
  // (Pitfall 11). Der Retry ist bewusst ein einfacher Klick, kein Timer, kein Backoff; die
  // Doppelsendungs-Sperre sitzt als synchroner `useRef`-Latch in `submitFollowup` und deckt
  // Composer und diesen Knopf gemeinsam ab (D-03).
  const handleRetryRound = (question) => {
    if (!activeInterpretationId || !question || loading) return
    submitFollowup(activeInterpretationId, question, { thread })
  }

  // Das Bild ist ein einziges Element: mit `chartType` und Payload sitzt es im Toggle-Button,
  // ohne eines der beiden Props steht es nackt im Block (kein funktionsloser Button, S11).
  const chartDataEnabled = Boolean(chartType && chartDataPayload)
  const chartDataGroups = Array.isArray(chartData?.groups) ? chartData.groups : []
  const chartDataEmpty = Boolean(chartData) && chartDataGroups.every(
    (group) => !chartDataGroupHasRows(group)
  )
  const chartImageNode = (
    <img
      src={chartImage}
      alt={`${title} Diagramm`}
      className="chart-data-image"
      style={{ width: '100%', display: 'block', borderRadius: 8, maxHeight: 750, objectFit: imageObjectFit ?? 'contain' }}
    />
  )

  // Kasten sichtbar, sobald eine Runde da ist oder ein Request läuft (UI-SPEC § 3).
  const showBox = showSummary && (rounds.length > 0 || resp || loading)

  // Genau ein Upsell-Link in `main` (D-15/D-17): der `403`-Link des Composer-Fehlers hat
  // Vorrang vor dem Link im Hinweis-Slot; ein `403` der Erstantwort (`summaryErrorStatus ===
  // 403`) schließt den Slot-Link ebenfalls aus. Alle zeigen dieselbe BMC-URL aus
  // `PoweruserNotice.jsx` (`BMC_LINK`).
  const composerErrorLink = Boolean(
    composerError && composerError.status === 403 && summaryErrorStatus !== 403
  )
  const showUpsellLink =
    summaryErrorStatus !== 403 && !(composerError && composerError.status === 403)

  const keepPreviousChartData = Boolean(chartDataOptions?.keepPreviousData)

  const chartImageNodeChartFirst = (
    <img
      src={chartImage}
      alt={`${title} Diagramm`}
      className={
        showReloadBadge
          ? 'chart-data-image combin-chart-image combin-chart-image--stale'
          : 'chart-data-image combin-chart-image'
      }
    />
  )

  const chartDataPanelChartFirst = (
    <div
      className="chart-data-panel"
      id="chart-data-panel"
      data-testid="chart-data-panel"
      ref={chartPanelRef}
      role="region"
      aria-label="Chart-Daten"
      aria-busy={keepPreviousChartData && (chartDataLoading || chartDataStale) ? 'true' : undefined}
    >
      <div className="chart-data-head">
        <h4 className="chart-data-title">Chart-Daten</h4>
        <button
          type="button"
          className="chart-data-close"
          aria-label="Chart-Daten schließen"
          ref={chartCloseRef}
          onClick={() => {
            closeChartData()
            chartToggleRef.current?.focus()
          }}
        >
          ×
        </button>
      </div>
      {chartDataLoading && !(keepPreviousChartData && chartDataStale) && (
        <LoadingSpinner message="Chart-Daten werden geladen" />
      )}
      {chartDataError && <p className="chart-data-error" role="status">Chart-Daten konnten nicht geladen werden.</p>}
      {chartDataError && (
        <button
          type="button"
          className="chart-data-retry"
          onClick={() => {
            retryChartData()
            // Der Button fällt sofort aus dem DOM; ohne diesen Sprung landete der Fokus auf `body`.
            chartCloseRef.current?.focus()
          }}
        >
          Erneut laden
        </button>
      )}
      {!chartDataError && chartDataEmpty && (
        <>
          <p className="chart-data-empty">Keine Chart-Daten verfügbar.</p>
          <p className="chart-data-empty">Für dieses Chart liegen keine Positionen oder Aspekte vor.</p>
        </>
      )}
      {!chartDataError && (keepPreviousChartData && chartDataStale ? (
        <div className="combin-chart-data-stale">
          {chartDataGroups.map((group, index) => (
            <ChartDataGroup key={`group-${index}`} group={group} showLabel={chartDataGroups.length > 1} />
          ))}
        </div>
      ) : (
        chartDataGroups.map((group, index) => (
          <ChartDataGroup key={`group-${index}`} group={group} showLabel={chartDataGroups.length > 1} />
        ))
      ))}
    </div>
  )

  const formBlock = (
    <div className="container-400pt" style={{ flex: '1 1 360px', minWidth: 240 }}>
      <div style={{ marginTop: 8, marginBottom: 8, display: 'none' }}>
        <label>Datum & Uhrzeit</label>
        <Flatpickr
          value={datetimeLocal}
          options={createPickerOptions()}
          onChange={(dates) => {
            const date = dates && dates[0]
            if (!date) return
            const y = date.getFullYear(); const m = date.getMonth() + 1; const d = date.getDate()
            const hh = date.getHours(); const mm = date.getMinutes(); const ss = date.getSeconds()
            setYear(y); setMonth(m); setDay(d); setHour(hh); setMinute(mm); setSecond(ss)
            setDatetimeLocal(formatDateTimeValue(y, m, d, hh, mm, ss))
          }}
        />
      </div>
      {state.showAdvanced && (
        <>
          <label>Timezone</label>
          <input className="tz-input" value={timezone} onChange={e => setTimezone(e.target.value)} />
          <label>Latitude</label>
          <input value={latitude} onChange={e => setLatitude(e.target.value)} />
          <label>Longitude</label>
          <input value={longitude} onChange={e => setLongitude(e.target.value)} />
        </>
      )}
      {profile?.id && (
        <InterpretationHistoryDropdown
          contextType={historyContextType}
          userPersonsId={historyUserPersonsId ?? selectedPerson?.id ?? null}
          refreshToken={activeInterpretationId || dropdownRefreshToken}
          selectedInterpretationId={activeInterpretationId}
          yearOnly={chartHistoryYearOnly}
          locked={loading}
          timeZone={historyTimeZone}
          onClear={() => {
            thread.reset()
            setActiveInterpretationId(null)
            setShowSummary(false)
            setAdditionalQuestion('')
            setCurrentFollowup('')
          }}
          onLoad={onHistoryLoad || defaultHistoryLoad}
        />
      )}
      {!activeInterpretationId && (
        <>
          <label><b>Optionale Zusatzfrage</b></label>
          <textarea
            value={additionalQuestion}
            onChange={(event) => setAdditionalQuestion(event.target.value.slice(0, ADDITIONAL_QUESTION_MAX_LENGTH))}
            maxLength={ADDITIONAL_QUESTION_MAX_LENGTH}
            rows={3}
            placeholder={questionPlaceholder || "Optional: Worauf soll die KI bei der Auswertung besonders eingehen?"}
            style={{ width: '100%', resize: 'vertical' }}
          />
          <div style={{ marginTop: 4, color: '#577', fontSize: 12, textAlign: 'right' }}>{additionalQuestion.length}/{ADDITIONAL_QUESTION_MAX_LENGTH}</div>
        </>
      )}
      {(showBox || activeInterpretationId) ? (
        <InterpretationThread
          rounds={rounds}
          wikiLinks={wikiLinks}
          wikiLinkComponents={wikiLinkComponents}
          summaryError={summaryError}
          summaryErrorStatus={summaryErrorStatus}
          printRootRef={printRef}
          onRetry={profile?.is_poweruser && !maxFollowupsReached && submitFollowup ? handleRetryRound : null}
          retryDisabled={loading}
          showList={showBox}
          answerTitle={answerTitle}
          limitReached={Boolean(activeInterpretationId) && maxFollowupsReached}
          generation={thread?.generation ?? 0}
          focusNewestRef={focusNewestRef}
          composer={activeInterpretationId ? (
            <ComposerForm
              value={currentFollowup}
              onChange={setCurrentFollowup}
              isPoweruser={profile?.is_poweruser}
              loading={loading}
              limitReached={maxFollowupsReached}
              maxLength={ADDITIONAL_QUESTION_MAX_LENGTH}
              placeholder="Ihre Frage zur Vertiefung der Auswertung"
              followupNumber={followupCount + 1}
              onInterpret={onInterpret}
              composerError={composerError}
              showComposerErrorLink={composerErrorLink}
              showUpsellLink={showUpsellLink}
              focusNewestRef={focusNewestRef}
            />
          ) : null}
        />
      ) : null}
      {(hasPrintableAnswer || activeInterpretationId) ? (
        <div className="interp-thread-actions" data-testid="interp-thread-actions">
          {hasPrintableAnswer && (
            <button
              type="button"
              className="interp-pdf-button"
              title="Druckversion erzeugen"
              onClick={() => {
                const subject = selectedPerson || profile
                const birthDate = subject ? `${subject.birth_day ?? '?'}.${subject.birth_month ?? '?'}.${subject.birth_year ?? '?'}` : ''
                printInterpretationAsPdf(answerTitle || title, printRef.current, {
                  personName: selectedPerson?.name || profile?.username || 'Eigenes Profil',
                  birthDate,
                  birthCity: subject?.birth_city || '',
                  birthRegionCode: subject?.birth_region || '',
                  birthCountryCode: subject?.birth_country || '',
                  // D-10: Die erste Frage kommt aus Runde 1 des Threads — das Feld
                  // `additionalQuestion` ist bei aktiver Auswertung ausgeblendet und leer.
                  additionalQuestion: rounds[0]?.question || '',
                  // WR-02: Grafik und Chart-Daten nur drucken, wenn der aktuelle Formularstand
                  // noch zur Antwort-Momentaufnahme passt (Alterspunkte/Transite).
                  imageUrl: chartMatchesAnswer ? chartImage : null,
                  // Nur die Referenz: `printInterpretationAsPdf` ruft den Loader erst nach
                  // `window.open` auf — ein Aufruf hier liefe vor dem Fenster (IN-08).
                  loadChartData: chartDataEnabled && chartMatchesAnswer ? loadChartDataForPrint : null,
                  metaRows: pdfMetaRows ?? undefined,
                })
              }}
            >
              <img src="/x-pdf-32.png" alt="PDF herunterladen" />
            </button>
          )}
          {activeInterpretationId && (
            <button
              type="button"
              className="interp-delete-button"
              onClick={onDelete || handleDelete}
              disabled={loading}
            >
              Auswertung löschen
            </button>
          )}
        </div>
      ) : null}
      {!activeInterpretationId && interpretNotice ? (
        <p className="combin-interpret-notice" data-testid="combin-interpret-notice">{interpretNotice}</p>
      ) : null}
      {!activeInterpretationId && (
        <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <button
            onClick={onInterpret}
            disabled={loading || interpretDisabled}
          >
            {loading ? <LoadingSpinner /> : interpretButtonLabel}
          </button>
        </div>
      )}
    </div>
  )

  const chartCard = (
    <div style={{ flex: '1 1 360px', minWidth: 240, maxWidth: 750 }}>
      <div style={{ border: '1px solid #dde1e7', marginTop: (isNarrow ? 0 : (chartMarginTop ?? -70)), borderRadius: 12, padding: 12, minHeight: chartMinHeight ?? 320, background: '#fff', boxShadow: '0 2px 12px rgba(15,23,42,0.12)' }}>
        <h3 style={{ marginTop: 0, marginBottom: 12 }}>{chartTitle || `${title} Diagramm`}</h3>
        {imageLoading && <LoadingSpinner message={chartLoadingMessage} />}
        {imageError && <ErrorMessage message={imageError} />}
        {chartImage && !imageLoading && (
          <div style={{ position: 'relative' }}>
            <div className="chart-data-stage">
              {chartDataEnabled ? (
                <button
                  type="button"
                  className="chart-data-toggle"
                  aria-label={chartDataOpen ? 'Chart-Daten ausblenden' : 'Chart-Daten anzeigen'}
                  aria-expanded={chartDataOpen}
                  aria-controls="chart-data-panel"
                  ref={chartToggleRef}
                  onClick={toggleChartData}
                >
                  {chartImageNode}
                  <span className="chart-data-chip">ℹ Chart-Daten</span>
                </button>
              ) : chartImageNode}
              {chartChildren}
            </div>
            {chartDataEnabled && chartDataOpen && (
              <div className="chart-data-panel" id="chart-data-panel" ref={chartPanelRef} role="region" aria-label="Chart-Daten">
                <div className="chart-data-head">
                  <h4 className="chart-data-title">Chart-Daten</h4>
                  <button
                    type="button"
                    className="chart-data-close"
                    aria-label="Chart-Daten schließen"
                    ref={chartCloseRef}
                    onClick={() => {
                      closeChartData()
                      chartToggleRef.current?.focus()
                    }}
                  >
                    ×
                  </button>
                </div>
                {chartDataLoading && <LoadingSpinner message="Chart-Daten werden geladen" />}
                {chartDataError && <p className="chart-data-error" role="status">Chart-Daten konnten nicht geladen werden.</p>}
                {chartDataError && (
                  <button
                    type="button"
                    className="chart-data-retry"
                    onClick={() => {
                      retryChartData()
                      // Der Button fällt sofort aus dem DOM; ohne diesen Sprung landete
                      // der Fokus auf `body`.
                      chartCloseRef.current?.focus()
                    }}
                  >
                    Erneut laden
                  </button>
                )}
                {chartDataEmpty && (
                  <>
                    <p className="chart-data-empty">Keine Chart-Daten verfügbar.</p>
                    <p className="chart-data-empty">Für dieses Chart liegen keine Positionen oder Aspekte vor.</p>
                  </>
                )}
                {chartDataGroups.map((group, index) => (
                  <ChartDataGroup key={`group-${index}`} group={group} showLabel={chartDataGroups.length > 1} />
                ))}
              </div>
            )}
          </div>
        )}
        {!chartImage && !imageLoading && !imageError && (
          <div style={{ color: '#577' }}>{chartFallbackMessage}</div>
        )}
      </div>
    </div>
  )

  const chartCardChartFirst = (
    <div className="combin-chart-card">
      <h3 className="combin-chart-heading" ref={chartHeadingRef ?? undefined} tabIndex={-1}>
        {chartTitle || `${title} Diagramm`}
      </h3>
      {imageLoading && !chartImage && (
        <div className="combin-chart-placeholder">
          <LoadingSpinner message={chartLoadingMessage} />
        </div>
      )}
      {chartImage && !imageError && !chartErrorNode && (
        <div className="combin-chart-stage">
          <div className="chart-data-stage">
            {chartDataEnabled ? (
              <button
                type="button"
                className="chart-data-toggle"
                aria-label={chartDataOpen ? 'Chart-Daten ausblenden' : 'Chart-Daten anzeigen'}
                aria-expanded={chartDataOpen}
                aria-controls="chart-data-panel"
                ref={chartToggleRef}
                onClick={toggleChartData}
              >
                {chartImageNodeChartFirst}
                <span className="chart-data-chip">ℹ Chart-Daten</span>
              </button>
            ) : chartImageNodeChartFirst}
            {chartChildren}
          </div>
          {showReloadBadge && (
            <div className="combin-reload-badge" aria-hidden="true">
              <span className="combin-reload-badge-inner">
                <LoadingSpinner message="Grafik wird aktualisiert" />
              </span>
            </div>
          )}
          {chartDataEnabled && chartDataOpen && chartDataPanelChartFirst}
        </div>
      )}
      {(imageError || chartErrorNode) && (chartErrorNode ?? <ErrorMessage message={imageError} />)}
      {!chartImage && !imageLoading && !imageError && !chartErrorNode && (
        chartEmptyContent ?? <div style={{ color: '#577' }}>{chartFallbackMessage}</div>
      )}
      {chartBelow}
    </div>
  )

  if (layoutVariant === 'chartFirst') {
    return (
      <div>
        {!hidePersonSelector && <PersonSelector helperText="Lade eine gespeicherte Person in das Formular" />}
        <div className="combin-layout">
          <div className="combin-controls">{children}</div>
          <div className="combin-chart">{chartCardChartFirst}</div>
          <div className="combin-form">{formBlock}</div>
        </div>
      </div>
    )
  }

  return (
    <div>
      {!hidePersonSelector && <PersonSelector helperText="Lade eine gespeicherte Person in das Formular" />}
      {children}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 32, alignItems: 'flex-start' }}>
        {formBlock}
        {chartCard}
      </div>
    </div>
  )
}


