import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import Flatpickr from 'react-flatpickr'
import 'flatpickr/dist/flatpickr.css'
import InterpretationPage from '../components/InterpretationPage'
import PersonSelector from '../components/PersonSelector'
import { ErrorMessage } from '../components/ErrorMessage'
import { LoadingSpinner } from '../components/LoadingSpinner'
import { PoweruserNoticeLink } from '../components/PoweruserNotice'
import { useAuth } from '../contexts/AuthContext'
import { useSynastrySelection } from '../contexts/SynastrySelectionContext'
import { useChartCache } from '../hooks/useChartCache'
import { useInterpretationThread } from '../hooks/useInterpretationThread'
import { useFollowupManager } from '../hooks/useFollowupManager'
import { useInterpretationStream } from '../hooks/useInterpretationStream'
import { createPickerOptions } from '../utils/pickerLocale'
import { useLogoutCleanup } from '../utils/logoutCache'
import { normalizeAdditionalQuestion } from '../utils/aiPrompt'
import { titleSourceFromInterpretation } from '../utils/interpretationTitle'
import { formatStreamErrorMessage } from '../utils/streamErrors'
import {
  birthSignature,
  buildCombinRequestPayload,
  convertZonedParts,
  formatCombinLineParts,
  formatPickerDateStr,
  formatStichtagAnnouncement,
  formatStichtagForPdf,
  getBrowserTimeZone,
  nowInTimeZone,
  parsePickerDateStr,
  resolvePersonTimeZone,
  stepStichtagDay,
  stepStichtagMonth,
  utcComponentsToZoned,
} from '../utils/combinDateTime'

/** Entprellung der Grafik- und Chart-Daten-Abrufe (D-06). */
const COMBIN_FETCH_DEBOUNCE_MS = 200

/** Wörtliche Texte der Seite (UI-SPEC Copywriting). */
const COMBIN_TEXT = {
  chartLoading: 'Combin-Transite werden berechnet…',
  chartFallback: 'Wähle zwei verschiedene Personen aus, um die Grafik zu sehen.',
  personsLoadError: 'Deine Personen konnten nicht geladen werden.',
  personsReload: 'Personen neu laden',
  missingSecondPerson: 'Dir fehlt noch eine zweite Person.',
  poweruserBody: 'Speichere eine Person, dann kannst du sie hier mit deinem Profil verbinden.',
  poweruserLink: 'Person anlegen',
  poweruserHint: 'Öffne dort „Neue Person“.',
  nonPoweruserBody: 'Für die Combin-Transite brauchst du eine gespeicherte zweite Person.',
  samePersonTitle: 'Zweimal dieselbe Person',
  samePersonText:
    'Bitte wähle zwei verschiedene Personen aus. Bei Person A kannst du auch dein eigenes Profil nehmen.',
  samePersonCard: 'Wähle zwei verschiedene Personen aus, um die Grafik zu sehen.',
  housesTitle: 'Häuser nicht berechenbar',
  housesText:
    'Der Combin-Ort liegt zu weit im Norden oder Süden. Die Häuserlinien und Achsen im Bild haben deshalb keine Bedeutung. Planeten und Aspekte stimmen.',
  birthTimeTitle: 'Geburtszeit fehlt',
  birthTimeLink: 'Geburtszeit ergänzen',
  birthTimeOwn: 'In deinem Profil fehlt die Geburtszeit, gerechnet wurde mit 12:00 Uhr.',
  birthTimeOne: 'Für {name} fehlt die Geburtszeit, gerechnet wurde mit 12:00 Uhr.',
  birthTimeBoth: 'Für {a} und {b} fehlt die Geburtszeit, gerechnet wurde jeweils mit 12:00 Uhr.',
  birthTimeOwnAndB:
    'In deinem Profil und für {name} fehlt die Geburtszeit, gerechnet wurde jeweils mit 12:00 Uhr.',
  editInstructionPrefix: 'Öffne dort „Person suchen“ und wähle bei ',
  editInstructionSuffix: ' „Bearbeiten“.',
  mcTitle: 'Zwei Ergebnisse möglich',
  mcText:
    'Für dieses Paar gibt es zwei gleichwertige Combin-Zeitpunkte. Du siehst einen davon. Beim anderen lägen vor allem Aszendent und Häuser anders.',
  combinUnavailable: 'Die Combin-Angaben konnten nicht geladen werden.',
  combinReload: 'Combin-Angaben neu laden',
  notFound: 'Diese Person wurde nicht gefunden. Bitte wähle eine andere Person aus.',
  invalidStichtagFallback: 'Der Stichtag ist ungültig. Bitte prüfe Datum und Uhrzeit.',
  setNow: 'Stichtag auf jetzt setzen',
  checkBirthData: 'Geburtsdaten prüfen',
  birthDataProfileLink: 'Geburtsdaten im Profil ergänzen',
  birthDataOf: 'Geburtsdaten von {name} ergänzen',
  graphicFailed: 'Die Grafik konnte nicht berechnet werden. Bitte versuche es noch einmal.',
  retryGraphic: 'Grafik neu laden',
  networkFailed: 'Der Server ist nicht erreichbar. Bitte prüfe deine Internetverbindung.',
  warningsAnnouncement: 'Unter der Grafik stehen Warnungen.',
  lockReason: 'Während die Antwort erstellt wird, kannst du Personen und Stichtag nicht ändern.',
  prevNotice: 'Die vorige Deutung findest du unter „Historie“.',
}

/** Geburtsdatum für die PDF-Metazeilen: `TT.MM.JJJJ`, fehlende Teile `?`. */
function formatPdfBirthDate(person) {
  const day = person?.birth_day != null ? String(person.birth_day).padStart(2, '0') : '?'
  const month = person?.birth_month != null ? String(person.birth_month).padStart(2, '0') : '?'
  const year = person?.birth_year != null ? String(person.birth_year).padStart(4, '0') : '?'
  return `${day}.${month}.${year}`
}

/** Leere Setter für die versteckten Geburtsfelder in `InterpretationPage`. */
const noop = () => {}

/** Warnbox mit Titel in Textform; nie ausblendbar, keine eigene Live-Region. */
function CombinWarning({ title, children }) {
  return (
    <div className="combin-warning">
      <p className="combin-warning-title">{title}</p>
      {children}
    </div>
  )
}

/**
 * Bereich unter der Grafik: Warnungen (Polar → Geburtszeit → MC), Combin-Zeile bzw.
 * Platzhalter/Fehler und der dauerhafte Geburtszeiten-Hinweis (D-10).
 */
function CombinBelow({
  combin,
  combinParts,
  birthTimeWarning,
  chartDataErrorInfo,
  chartDataErrorNode,
  chartDataOpen,
  graphicError,
}) {
  const showChartDataError = Boolean(chartDataErrorInfo)
    && !combinParts
    && !chartDataOpen
    && !graphicError
  const showPlaceholder = !combinParts && !chartDataErrorInfo && !graphicError

  return (
    <div className="combin-below">
      {combin?.houses_unavailable ? (
        <CombinWarning title={COMBIN_TEXT.housesTitle}>
          <p className="combin-warning-text">{COMBIN_TEXT.housesText}</p>
        </CombinWarning>
      ) : null}
      {birthTimeWarning ? (
        <CombinWarning title={COMBIN_TEXT.birthTimeTitle}>
          <p className="combin-warning-text">
            {birthTimeWarning.text}{' '}
            <Link className="combin-link" to={birthTimeWarning.to}>
              {COMBIN_TEXT.birthTimeLink}
            </Link>
            {birthTimeWarning.instruction ? ` ${birthTimeWarning.instruction}` : ''}
          </p>
        </CombinWarning>
      ) : null}
      {combin?.mc_ambiguous ? (
        <CombinWarning title={COMBIN_TEXT.mcTitle}>
          <p className="combin-warning-text">{COMBIN_TEXT.mcText}</p>
        </CombinWarning>
      ) : null}
      {combinParts ? (
        <p className="combin-line" data-testid="combin-line">
          <span className="combin-line-part">{combinParts[0]}</span>
          <span className="combin-line-sep"> · </span>
          <span className="combin-line-part">{combinParts[1]}</span>
          <span className="combin-line-sep"> · </span>
          <span className="combin-line-part">{combinParts[2]}</span>
        </p>
      ) : showChartDataError ? (
        chartDataErrorNode
      ) : showPlaceholder ? (
        <p className="combin-line combin-line--reserved" aria-hidden="true" />
      ) : null}
    </div>
  )
}

/** Leerzustände der Grafikkarte bei fehlendem gültigem Paar. */
function CombinEmptyState({ personsLoading, loadError, persons, isPoweruser, onReload }) {
  if (personsLoading) {
    return (
      <div className="combin-chart-empty">
        <LoadingSpinner />
      </div>
    )
  }
  if (loadError) {
    return (
      <div className="combin-chart-empty">
        <ErrorMessage message={COMBIN_TEXT.personsLoadError} />
        <div className="combin-error-actions">
          <button type="button" className="combin-action" onClick={onReload}>
            {COMBIN_TEXT.personsReload}
          </button>
        </div>
      </div>
    )
  }
  if (persons.length === 0) {
    return (
      <div className="combin-chart-empty">
        <p className="combin-empty-title">{COMBIN_TEXT.missingSecondPerson}</p>
        {isPoweruser ? (
          <>
            <p className="combin-empty-text">{COMBIN_TEXT.poweruserBody}</p>
            <p className="combin-empty-text">
              <Link className="combin-link" to="/settings">{COMBIN_TEXT.poweruserLink}</Link>
            </p>
            <p className="combin-empty-text">{COMBIN_TEXT.poweruserHint}</p>
          </>
        ) : (
          <>
            <p className="combin-empty-text">{COMBIN_TEXT.nonPoweruserBody}</p>
            <PoweruserNoticeLink />
          </>
        )}
      </div>
    )
  }
  return (
    <div className="combin-chart-empty">
      <p className="combin-empty-text">{COMBIN_TEXT.samePersonCard}</p>
    </div>
  )
}

/** Die eine versteckte Statusregion der Seite (Barrierefreiheit). */
function CombinLiveRegion({ text }) {
  return (
    <p className="app-visually-hidden" role="status" aria-atomic="true" data-testid="combin-announce">
      {text}
    </p>
  )
}

/**
 * Bildet Grafik- und Chart-Daten-Fehler auf die UI-SPEC-Texte und Aktionen ab (D-13/B-1).
 * Technische Fehlermeldungen und interne Personen-IDs erreichen den Nutzer nie; `detail` ist
 * ungeprüfte API-Ausgabe und wird nur als Text gerendert.
 */
function describeCombinError({
  imageErrorInfo,
  imageError,
  personA,
  personB,
  retryGraphic,
  retryChartData,
  setNow,
}) {
  const chartDataErrorNode = (
    <div>
      <ErrorMessage message={COMBIN_TEXT.combinUnavailable} />
      <div className="combin-error-actions">
        <button type="button" className="combin-action" onClick={retryChartData}>
          {COMBIN_TEXT.combinReload}
        </button>
      </div>
    </div>
  )

  if (!imageErrorInfo && !imageError) {
    return { chartErrorNode: null, chartDataErrorNode }
  }

  const info = imageErrorInfo || { kind: 'http', status: null, detail: null }

  if (info.kind === 'network') {
    return {
      chartErrorNode: (
        <div>
          <ErrorMessage message={COMBIN_TEXT.networkFailed} />
          <div className="combin-error-actions">
            <button type="button" className="combin-action" onClick={retryGraphic}>
              {COMBIN_TEXT.retryGraphic}
            </button>
          </div>
        </div>
      ),
      chartDataErrorNode,
    }
  }

  if (info.status === 400) {
    const detail = typeof info.detail === 'string' ? info.detail : ''
    if (/^Person \d+ not found$/.test(detail)) {
      return {
        chartErrorNode: <ErrorMessage message={COMBIN_TEXT.notFound} />,
        chartDataErrorNode,
      }
    }
    if (detail.startsWith('Unvollständige Geburtsdaten für')) {
      const personsById = new Map()
      if (personA?.id != null) personsById.set(personA.id, personA.name || 'Person A')
      if (personB?.id != null) personsById.set(personB.id, personB.name || 'Person B')
      let matchedName = null
      const replaced = detail.replace(/Person (\d+)/g, (match, rawId) => {
        const id = Number(rawId)
        if (personsById.has(id)) {
          matchedName = personsById.get(id)
          return matchedName
        }
        return match
      })
      const isOwnProfile = detail.includes('das eigene Profil')
      let action
      if (isOwnProfile) {
        action = (
          <Link className="combin-link" to="/settings?next=%2Fcombin-transite">
            {COMBIN_TEXT.birthDataProfileLink}
          </Link>
        )
      } else if (matchedName) {
        action = (
          <>
            <Link className="combin-link" to="/settings">
              {COMBIN_TEXT.birthDataOf.replace('{name}', matchedName)}
            </Link>
            <span className="combin-error-hint">
              {COMBIN_TEXT.editInstructionPrefix}{matchedName}{COMBIN_TEXT.editInstructionSuffix}
            </span>
          </>
        )
      } else {
        action = (
          <Link className="combin-link" to="/settings">{COMBIN_TEXT.checkBirthData}</Link>
        )
      }
      return {
        chartErrorNode: (
          <div>
            <ErrorMessage message={replaced} />
            <div className="combin-error-actions">{action}</div>
          </div>
        ),
        chartDataErrorNode,
      }
    }
    if (detail) {
      return {
        chartErrorNode: (
          <div>
            <ErrorMessage message={detail} />
            <div className="combin-error-actions">
              <Link className="combin-link" to="/settings">{COMBIN_TEXT.checkBirthData}</Link>
            </div>
          </div>
        ),
        chartDataErrorNode,
      }
    }
    return {
      chartErrorNode: (
        <div>
          <ErrorMessage message={COMBIN_TEXT.graphicFailed} />
          <div className="combin-error-actions">
            <button type="button" className="combin-action" onClick={retryGraphic}>
              {COMBIN_TEXT.retryGraphic}
            </button>
          </div>
        </div>
      ),
      chartDataErrorNode,
    }
  }

  if (info.status === 422) {
    const detail = typeof info.detail === 'string' && info.detail.trim()
      ? info.detail
      : COMBIN_TEXT.invalidStichtagFallback
    return {
      chartErrorNode: (
        <div>
          <ErrorMessage message={detail} />
          <div className="combin-error-actions">
            <button type="button" className="combin-action" onClick={setNow}>
              {COMBIN_TEXT.setNow}
            </button>
            <Link className="combin-link" to="/settings">{COMBIN_TEXT.checkBirthData}</Link>
          </div>
        </div>
      ),
      chartDataErrorNode,
    }
  }

  return {
    chartErrorNode: (
      <div>
        <ErrorMessage message={COMBIN_TEXT.graphicFailed} />
        <div className="combin-error-actions">
          <button type="button" className="combin-action" onClick={retryGraphic}>
            {COMBIN_TEXT.retryGraphic}
          </button>
        </div>
      </div>
    ),
    chartDataErrorNode,
  }
}

export default function CombinTransite() {
  const { profile } = useAuth()
  const selectionA = useSynastrySelection('A')
  const selectionB = useSynastrySelection('B')
  const selectedPersonA = selectionA.selectedPerson
  const selectedPersonB = selectionB.selectedPerson

  // Der Stichtag liegt als Wandzeit-Komponenten plus Zonenname vor, nie als Browser-`Date`.
  // Die Zone ist der Wohnort von Person A (Wohnort-Zeitzone, sonst Geburts-Zeitzone, sonst
  // Browser-Zone; Muster Transits.jsx:258-264). Vorgabe: aktueller Moment, auf die Minute.
  const [browserZone] = useState(() => getBrowserTimeZone())
  const effectivePersonA = selectedPersonA || profile
  const personAZone = resolvePersonTimeZone(effectivePersonA, browserZone)
  const [timezone, setTimezone] = useState(personAZone)
  const [stichtag, setStichtag] = useState(() => nowInTimeZone(personAZone))
  const previousZoneRef = useRef(personAZone)
  const [pickerText, setPickerText] = useState(() => formatPickerDateStr(stichtag))
  const [pickerKey, setPickerKey] = useState(0)
  // Ein Abruf-Paket trägt Payload und Geburtsdaten-Signatur gemeinsam (Cache-Schlüssel).
  const [request, setRequest] = useState(null)
  // Hält den Ladezustand nur, wenn ein laufender Abruf unterbrochen wurde (D-06).
  const [reloadHeld, setReloadHeld] = useState(false)
  const [combinState, setCombinState] = useState(null)
  const [chartDataState, setChartDataState] = useState(null)
  const [chartDataRetryToken, setChartDataRetryToken] = useState(0)
  const [announceText, setAnnounceText] = useState('')

  const signature = useMemo(
    () => birthSignature({ profile, personA: selectedPersonA, personB: selectedPersonB }),
    [profile, selectedPersonA, selectedPersonB],
  )
  const personPairKey = `${selectedPersonA?.id ?? 'profile'}:${selectedPersonB?.id ?? ''}`

  const {
    chartImage, setChartImage, imageLoading, imageError, setImageError, imageErrorInfo,
    graphicAbortRef, fetchGraphic, handleLogoutCleanup,
  } = useChartCache({
    graphicEndpointPath: '/combin-transits/graphic',
    cacheKeyPrefix: 'combin_transits',
    cacheKeyExtra: request?.signature ?? null,
    detailedErrors: true,
  })
  const thread = useInterpretationThread()
  const followupHooks = useFollowupManager()
  const { currentFollowup, setCurrentFollowup } = followupHooks
  const { startStream, isStreaming } = useInterpretationStream()

  const [resp, setResp] = useState(null)
  const [showSummary, setShowSummary] = useState(false)
  const [additionalQuestion, setAdditionalQuestion] = useState('')
  const [activeInterpretationId, setActiveInterpretationId] = useState(null)
  const [dropdownRefreshToken, setDropdownRefreshToken] = useState(0)
  // D-07: Hinweis auf die vorige Deutung nach einem Stichtagwechsel; D-16: Schutz des aus
  // dem Verlauf geladenen Threads vor den Reset-Effekten (Muster Synastrie.jsx:23, 185-189).
  const [showPrevNotice, setShowPrevNotice] = useState(false)
  const [historyLoadingClearToken, setHistoryLoadingClearToken] = useState(0)
  const isLoadingHistoryRef = useRef(false)

  const [isNarrow, setIsNarrow] = useState(typeof window !== 'undefined' ? window.innerWidth < 800 : false)
  const chartHeadingRef = useRef(null)

  // Logout (T-68-04): laufenden Grafikabruf zuerst abbrechen — `fetchGraphic` schreibt seine
  // Antwort vor der Stale-Pruefung in `_chartCache` (useChartCache.js:180-185) und koennte den
  // gerade geleerten Cache sonst wieder fuellen. Danach Cache, Bild, Antwort und Thread leeren.
  const combinedLogoutCleanup = useCallback(() => {
    try { graphicAbortRef.current?.abort() } catch (_) { /* ignore */ }
    handleLogoutCleanup()
    setResp(null)
    thread.reset()
  }, [graphicAbortRef, handleLogoutCleanup, thread.reset])

  useLogoutCleanup(combinedLogoutCleanup)

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const handler = () => setIsNarrow(window.innerWidth < 800)
    handler()
    window.addEventListener('resize', handler)
    return () => window.removeEventListener('resize', handler)
  }, [])

  // Wechselt Person A (oder trifft das Profil nach), bleibt der Zeitpunkt erhalten und der
  // Stichtag erscheint in der Wandzeit der neuen Zone. Beim Laden aus dem Verlauf setzt
  // `handleHistoryLoad` Stichtag und Zone direkt.
  useEffect(() => {
    if (personAZone === previousZoneRef.current) return
    const fromZone = previousZoneRef.current
    previousZoneRef.current = personAZone
    if (isLoadingHistoryRef.current) {
      setTimezone(personAZone)
      return
    }
    const converted = convertZonedParts(stichtag, fromZone, personAZone)
    setStichtag(converted)
    setPickerText(formatPickerDateStr(converted))
    setTimezone(personAZone)
  }, [personAZone, stichtag])

  const samePerson = Boolean(
    selectedPersonA && selectedPersonB && selectedPersonA.id === selectedPersonB.id
  ) || Boolean(
    selectedPersonA
      && !selectedPersonB
      && selectionA.persons.length > 0
      && selectionA.persons.every((person) => person.id === selectedPersonA.id)
      && !selectionA.loading
      && !selectionA.loadError
  )
  const pairValid = Boolean(selectedPersonB) && !samePerson && (Boolean(selectedPersonA) || Boolean(profile?.birth_year))

  const payload = useMemo(() => buildCombinRequestPayload({
    personAId: selectedPersonA?.id ?? null,
    personBId: selectedPersonB?.id ?? null,
    stichtag: { ...stichtag, timezone },
  }), [selectedPersonA?.id, selectedPersonB?.id, stichtag, timezone])

  // 200 ms nach der letzten Änderung; ein alter Stand wird sofort abgebrochen und darf nicht
  // mehr landen. Payload und Signatur wechseln gemeinsam im selben `request` (D-06).
  const inputKey = JSON.stringify({ payload, signature })
  // useLayoutEffect: `setReloadHeld(true)` wird synchron vor dem Abbruch des laufenden
  // Abrufs committet, sonst koennte dessen `finally` (`imageLoading` -> false) einen Render
  // frueher landen und die Abdunklung kurz aussetzen (D-06, MutationObserver-Test).
  useLayoutEffect(() => {
    if (imageLoading) setReloadHeld(true)
    try { graphicAbortRef.current?.abort() } catch (_) { /* ignore */ }
    const timer = window.setTimeout(() => {
      setRequest({ payload, signature, pairKey: personPairKey })
    }, COMBIN_FETCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
    // `payload` und `signature` stecken vollständig in `inputKey`; `personPairKey` ist aus den
    // IDs im Payload abgeleitet. `imageLoading` darf nicht als Abhängigkeit stehen, sonst löst
    // jeder Ladezustandswechsel die Entprellung neu aus; `setReloadHeld` ist ein stabiler Setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputKey, graphicAbortRef])

  // Ein Abruf gehört nur zu dem Paar und der Geburtsdaten-Signatur, die er tatsächlich trägt.
  const requestCurrent = Boolean(
    pairValid
      && request
      && request.pairKey === personPairKey
      && request.signature === signature
  )

  // Nur ein unterbrochener Abruf hält den Ladezustand über die Entprellung; ohne laufenden
  // Abruf bleibt die alte Grafik un-abgedunkelt (D-06: abgedunkelt, ohne Flackern).
  const effectiveImageLoading = imageLoading || (pairValid && reloadHeld)

  // Der eigentliche Abruf startet erst nach der Entprellung und nur mit passendem Paket.
  // `fetchGraphic` setzt `imageLoading` synchron vor dem ersten `await` auf `true`; deshalb
  // löst `setReloadHeld(false)` den Ladezustand im selben Batch wie der Start des neuen
  // Abrufs, ohne Render-Lücke.
  useEffect(() => {
    if (!requestCurrent) return
    fetchGraphic(request.payload)
    setReloadHeld(false)
  }, [request, requestCurrent, fetchGraphic])

  const chartDataPayload = requestCurrent ? request.payload : null
  const chartDataOptions = {
    cacheKeyExtra: request?.signature ?? null,
    immediate: true,
    keepOpenOnChange: true,
    resetKey: personPairKey,
    keepPreviousData: true,
    structuredErrors: true,
  }

  // Die Signatur des laufenden Abrufs wird über eine Ref gelesen, damit der stabile
  // Status-Callback keine Render-Schleife über seine Abhängigkeiten auslöst.
  const requestRef = useRef(request)
  requestRef.current = request

  const handleChartDataState = useCallback((snapshot) => {
    const requestSignature = requestRef.current?.signature ?? null
    const requestPairKey = requestRef.current?.pairKey ?? null
    setChartDataState({
      signature: requestSignature,
      pairKey: requestPairKey,
      open: Boolean(snapshot.open),
      errorInfo: snapshot.errorInfo ?? null,
    })
    if (!snapshot.stale && snapshot.data && snapshot.data.combin) {
      setCombinState({
        signature: requestSignature,
        pairKey: requestPairKey,
        combin: snapshot.data.combin,
      })
    }
  }, [])

  // Zustand gehört nur zum aktuellen Paar und zur aktuellen Geburtsdaten-Signatur. So kann
  // ein verspäteter Callback oder ein schneller Rückwechsel nichts Altes anzeigen, und ein
  // gleicher Cache-Schlüssel nach dem Rückwechsel verliert die Angaben nicht dauerhaft.
  const chartDataCurrent = Boolean(
    pairValid
      && chartDataState
      && chartDataState.signature === signature
      && chartDataState.pairKey === personPairKey
  )
  const chartDataOpen = chartDataCurrent ? chartDataState.open : false
  const chartDataErrorInfo = chartDataCurrent ? chartDataState.errorInfo : null
  const activeCombin = pairValid
    && combinState?.signature === signature
    && combinState?.pairKey === personPairKey
    ? combinState.combin
    : null

  // Personenwechsel (auch aus dem Verlauf): Angaben des alten Paars verschwinden sofort,
  // weil `activeCombin`, `chartDataOpen` und `chartDataErrorInfo` an Paar und Signatur
  // gebunden sind. Ein gültiges Paar behält das alte Bild, nur ein ungültiges räumt es weg.
  const previousPairKeyRef = useRef(personPairKey)
  // Merker außerhalb des Render-Zustands: Die Ansage konsumiert ihn erst, wenn Grafik und
  // Combin-Angaben des neuen Paars da sind, statt ihn in einer Zustandsänderung zu verbrauchen.
  const personChangeAnnounceRef = useRef(false)
  useEffect(() => {
    if (previousPairKeyRef.current !== personPairKey) {
      previousPairKeyRef.current = personPairKey
      personChangeAnnounceRef.current = true
    }
    if (!pairValid) {
      setChartImage(null)
      setImageError('')
    }
  }, [personPairKey, profile?.id, pairValid, setChartImage, setImageError])

  // Personenwechsel (nicht beim Laden aus dem Verlauf): Thread, aktive Deutung, Zusatzfrage,
  // Followup und Hinweis der vorigen Deutung zurücksetzen. Der Personenwechsel-Effekt steht
  // vor dem Clear-Effekt unten, damit er `isLoadingHistoryRef` noch gesetzt sieht.
  const personResetKey = `${personPairKey}|${profile?.id ?? ''}`
  const previousPersonResetKeyRef = useRef(personResetKey)
  useEffect(() => {
    if (previousPersonResetKeyRef.current === personResetKey) return
    previousPersonResetKeyRef.current = personResetKey
    if (isLoadingHistoryRef.current) return
    setShowSummary(false)
    setCurrentFollowup('')
    setActiveInterpretationId(null)
    setAdditionalQuestion('')
    setShowPrevNotice(false)
    thread.reset()
  }, [personResetKey, thread.reset, setCurrentFollowup])

  // Muss im Quelltext nach allen Reset-Effekten stehen: Effekte eines Renders laufen in
  // dieser Reihenfolge (Muster Synastrie.jsx:185-189).
  useEffect(() => {
    if (historyLoadingClearToken > 0) {
      isLoadingHistoryRef.current = false
    }
  }, [historyLoadingClearToken])

  // Ein Fehler entfernt das alte Bild, weil es nicht mehr zum Stand passt.
  useEffect(() => {
    if (imageErrorInfo) setChartImage(null)
  }, [imageErrorInfo, setChartImage])

  // Zentrale Stichtag-Änderung: nur bei wirklich geänderter Komponente setzen und den Text
  // nachziehen; sonst keine Zustandsänderung und kein Abruf („Jetzt“ ohne Änderung).
  const applyStichtag = useCallback((nextParts) => {
    if (!nextParts) return
    const unchanged = nextParts.year === stichtag.year
      && nextParts.month === stichtag.month
      && nextParts.day === stichtag.day
      && nextParts.hour === stichtag.hour
      && nextParts.minute === stichtag.minute
    if (unchanged) return
    // D-07: Die sichtbare Deutung verschwindet; zusätzlich bleibt `additionalQuestion`
    // erhalten. Beim Laden aus dem Verlauf läuft dieser Pfad nicht (Setzen direkt).
    if (!isLoadingHistoryRef.current) {
      if (activeInterpretationId) setShowPrevNotice(true)
      thread.reset()
      setActiveInterpretationId(null)
      setShowSummary(false)
      setCurrentFollowup('')
    }
    setStichtag(nextParts)
    setPickerText(formatPickerDateStr(nextParts))
  }, [stichtag, activeInterpretationId, thread.reset, setCurrentFollowup])

  // Flatpickr-Komponente und -Handler werden getrennt gehalten: `react-flatpickr` zerstört
  // seine Instanz und baut sie neu, sobald sein Element neu entsteht. Das Element wird deshalb
  // nur beim Fallback-Remount (`pickerKey`) neu gebaut und der Wert über die Instanz
  // nachgezogen — ein neues Element würde den offenen Kalender nach jeder Auswahl schließen.
  const handlePickerChange = useCallback((dates, dateStr, instance) => {
    let parsed = parsePickerDateStr(dateStr)
    if (parsed) {
      // Sommerzeitlücke des Browsers: Flatpickr wandelt die Wandzeit in ein lokales Date um
      // und verschiebt dabei eine dort nicht existierende Uhrzeit. War die Uhrzeit nur so
      // verschoben, gilt die Uhrzeit aus `stichtag` (etwa nach einer Tagesauswahl im Kalender).
      const local = new Date(0)
      local.setFullYear(stichtag.year, stichtag.month - 1, stichtag.day)
      local.setHours(stichtag.hour, stichtag.minute, 0, 0)
      const gapShifted = local.getFullYear() !== stichtag.year
        || local.getMonth() + 1 !== stichtag.month
        || local.getDate() !== stichtag.day
        || local.getHours() !== stichtag.hour
        || local.getMinutes() !== stichtag.minute
      if (
        gapShifted
        && parsed.hour === local.getHours()
        && parsed.minute === local.getMinutes()
      ) {
        parsed = { ...parsed, hour: stichtag.hour, minute: stichtag.minute }
        // Reine Normalisierung (z. B. Öffnen und Schließen des Kalenders): Anzeige zurückholen.
        if (instance) {
          const expected = formatPickerDateStr(parsed)
          if (instance.input.value !== expected) {
            instance.setDate(expected, false)
            if (instance.input.value !== expected) instance.input.value = expected
          }
        }
      }
    }
    if (!parsed) {
      // Geleertes oder ungültiges Feld: letzten gültigen Stichtag zurückschreiben, kein Abruf.
      if (instance && typeof instance.setDate === 'function') {
        try {
          instance.setDate(formatPickerDateStr(stichtag), false)
          return
        } catch (_) { /* Fallback: neu montieren */ }
      }
      setPickerKey((key) => key + 1)
      return
    }
    applyStichtag(parsed)
  }, [stichtag, applyStichtag])

  const handlePickerChangeRef = useRef(null)
  handlePickerChangeRef.current = handlePickerChange

  const pickerInstanceRef = useRef(null)
  const initialPickerTextRef = useRef(pickerText)

  const pickerElement = useMemo(() => (
    <Flatpickr
      key={pickerKey}
      id="combin-stichtag-input"
      defaultValue={initialPickerTextRef.current}
      options={createPickerOptions({ enableSeconds: false, dateFormat: 'd.m.Y H:i' })}
      onCreate={(instance) => { pickerInstanceRef.current = instance }}
      onChange={(dates, dateStr, instance) => handlePickerChangeRef.current?.(dates, dateStr, instance)}
    />
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [pickerKey])

  useEffect(() => {
    const instance = pickerInstanceRef.current
    if (!instance) return
    if (instance.input.value === pickerText) return
    instance.setDate(pickerText, false)
    // Kann Flatpickr die Wandzeit nicht als lokales Date darstellen (Sommerzeitlücke des
    // Browsers), weicht der formatierte Text ab. Sichtbar bleibt der Zustand maßgeblich.
    if (instance.input.value !== pickerText) instance.input.value = pickerText
  }, [pickerText, pickerKey])

  const loading = isStreaming || followupHooks.isFollowupLoading
  const summaryError = formatStreamErrorMessage(resp)
  const summaryErrorStatus = resp && resp.ok === false ? (resp.status ?? null) : null

  const isBlockingError = (info) => Boolean(
    info && info.kind === 'http' && (info.status === 400 || info.status === 422)
  )
  const interpretBlocked = isBlockingError(imageErrorInfo) || isBlockingError(chartDataErrorInfo)

  // Deutung als Thread (M19-Muster): Erstpfad POST /combin-transits/stream mit demselben
  // Payload wie Grafik/Chart-Daten plus optionaler Frage; Zusatzfrage über submitFollowup.
  const handleInterpret = useCallback(async () => {
    setShowPrevNotice(false)

    if (activeInterpretationId) {
      const normalizedFollowup = normalizeAdditionalQuestion(currentFollowup)
      if (!normalizedFollowup || thread.maxFollowupsReached) return

      setShowSummary(true)
      await followupHooks.submitFollowup(activeInterpretationId, normalizedFollowup, { thread })
      return
    }

    if (!pairValid || samePerson || interpretBlocked) return

    const normalizedQuestion = normalizeAdditionalQuestion(additionalQuestion)

    setResp(null)
    // Anders als in der Synastrie wird `imageError` nicht geleert: Nach einem Grafikfehler
    // (500/Netzwerk) bleibt der Knopf bedienbar und die Meldung samt „Grafik neu laden“ stehen.
    thread.reset()
    // 68.1 D-04/D-06: Titel aus derselben Payload-Momentaufnahme wie der Stream-Request; der
    // Stichtag ist die Wandzeit in der Zone von Person A (kein utc-Flag — umgerechnet wird nur
    // der gespeicherte UTC-Stichtag aus dem Verlauf).
    const td = payload.transitdate
    thread.setTitleSource({
      contextType: 'combin_transits',
      personAId: payload.person_a_id,
      personBId: payload.person_b_id,
      year: td.year,
      month: td.month,
      day: td.day,
      hour: td.hour,
      minute: td.minute,
    })
    const session = thread.bind()
    setShowSummary(true)

    const streamPayload = normalizedQuestion
      ? { ...payload, additional_question: normalizedQuestion }
      : payload

    if (normalizedQuestion) {
      session.appendQuestion(normalizedQuestion)
    } else {
      session.beginAnswer()
    }

    await startStream('/combin-transits/stream', streamPayload, {
      onMeta: (meta) => {
        if (session.isLive()) setResp({ ok: true, status: 200, data: meta })
      },
      onStatus: () => session.markThinking(),
      onSummaryDelta: (chunk) => {
        session.appendDelta(chunk)
      },
      onDone: (summary) => {
        session.endAnswer(summary)
      },
      onSaved: (interpretationId) => {
        if (session.isLive()) setActiveInterpretationId(interpretationId)
      },
      onError: (err) => {
        if (!session.isLive()) return
        setResp({
          ok: false,
          status: err.status ?? null,
          retryAfterSeconds: err.retryAfterSeconds ?? null,
          error: err.message,
        })
        session.discard()
      },
    })
  }, [
    activeInterpretationId, currentFollowup, additionalQuestion,
    pairValid, samePerson, interpretBlocked, payload,
    followupHooks.submitFollowup, startStream,
    thread.reset, thread.setTitleSource, thread.bind, thread.maxFollowupsReached,
  ])

  // D-16: Laden aus dem Verlauf stellt beide Personen, den UTC-Stichtag in der Zone von
  // Person A und den Thread wieder her; der Schutz-Ref verhindert, dass die Reset-Effekte den
  // gerade geladenen Zustand leeren (Muster Synastrie.jsx:298-327).
  const handleHistoryLoad = (interp) => {
    isLoadingHistoryRef.current = true
    setActiveInterpretationId(interp.id)
    selectionA.selectPersonId(interp.user_persons_id ?? null)
    selectionB.selectPersonId(interp.user_person_id_2 ?? null)
    if (interp.interp_year && interp.interp_month && interp.interp_day) {
      const utc = {
        year: interp.interp_year,
        month: interp.interp_month,
        day: interp.interp_day,
        hour: interp.interp_hour ?? 0,
        minute: interp.interp_minute ?? 0,
      }
      const loadedPersonA = interp.user_persons_id == null
        ? profile
        : (selectionA.persons.find((person) => person.id === interp.user_persons_id) || profile)
      const loadedZone = resolvePersonTimeZone(loadedPersonA, browserZone)
      const zoned = utcComponentsToZoned(utc, loadedZone)
      previousZoneRef.current = loadedZone
      setStichtag(zoned)
      setTimezone(loadedZone)
      setPickerText(formatPickerDateStr(zoned))
    }
    thread.initFromHistory(interp.messages || [], titleSourceFromInterpretation(interp))
    setResp((prev) => (prev && prev.ok === false ? null : prev))
    setShowSummary(true)
    setCurrentFollowup('')
    setShowPrevNotice(false)
    setHistoryLoadingClearToken((token) => token + 1)
  }

  const retryGraphic = useCallback(() => {
    if (requestCurrent && request?.payload) fetchGraphic(request.payload)
    setChartDataRetryToken((token) => token + 1)
    chartHeadingRef.current?.focus()
  }, [requestCurrent, request, fetchGraphic])

  const retryChartData = useCallback(() => {
    setChartDataRetryToken((token) => token + 1)
    chartHeadingRef.current?.focus()
  }, [])

  const setStichtagNow = useCallback(() => {
    applyStichtag(nowInTimeZone(timezone))
    chartHeadingRef.current?.focus()
  }, [applyStichtag, timezone])

  const combinParts = activeCombin ? formatCombinLineParts(activeCombin) : null
  const missingTimeA = Boolean(activeCombin?.birth_time_missing?.person_a)
  const missingTimeB = Boolean(activeCombin?.birth_time_missing?.person_b)
  const hasVisibleWarnings = Boolean(
    activeCombin
      && (activeCombin.houses_unavailable || activeCombin.mc_ambiguous || missingTimeA || missingTimeB)
  )

  const nameA = selectedPersonA?.name || 'Person A'
  const nameB = selectedPersonB?.name || 'Person B'
  let birthTimeWarning = null
  if (missingTimeA || missingTimeB) {
    const ownProfileA = !selectedPersonA
    const ownMissing = missingTimeA && ownProfileA
    const savedMissingA = missingTimeA && !ownProfileA
    let text
    if (ownMissing && missingTimeB) {
      text = COMBIN_TEXT.birthTimeOwnAndB.replace('{name}', nameB)
    } else if (ownMissing) {
      text = COMBIN_TEXT.birthTimeOwn
    } else if (savedMissingA && missingTimeB) {
      text = COMBIN_TEXT.birthTimeBoth.replace('{a}', nameA).replace('{b}', nameB)
    } else if (savedMissingA) {
      text = COMBIN_TEXT.birthTimeOne.replace('{name}', nameA)
    } else {
      text = COMBIN_TEXT.birthTimeOne.replace('{name}', nameB)
    }
    let to = '/settings'
    let instruction = ''
    if (ownMissing && !missingTimeB) {
      to = '/settings?next=%2Fcombin-transite'
    } else if (savedMissingA && !missingTimeB) {
      instruction = `${COMBIN_TEXT.editInstructionPrefix}${nameA}${COMBIN_TEXT.editInstructionSuffix}`
    } else if (missingTimeB && !savedMissingA && !ownMissing) {
      instruction = `${COMBIN_TEXT.editInstructionPrefix}${nameB}${COMBIN_TEXT.editInstructionSuffix}`
    }
    birthTimeWarning = { text, to, instruction }
  }

  // Ansage 1 s nach geladener Grafik, Combin-Angaben und Ruhe; Fehler leeren die Statusregion,
  // weil `ErrorMessage` (role=alert) ansagt. Nach Personenwechsel mit Warnungen ein Zusatzsatz,
  // genau einmal: Der Merker ist eine Ref und löst keinen zweiten Lauf der Ansage aus.
  useEffect(() => {
    const hasError = Boolean(imageError || imageErrorInfo || chartDataErrorInfo)
    if (hasError || !chartImage || effectiveImageLoading || !activeCombin) {
      setAnnounceText('')
      return undefined
    }
    const timer = window.setTimeout(() => {
      const base = formatStichtagAnnouncement(stichtag, timezone)
      const suffix = personChangeAnnounceRef.current && hasVisibleWarnings
        ? ` ${COMBIN_TEXT.warningsAnnouncement}`
        : ''
      setAnnounceText(`${base}${suffix}`)
      personChangeAnnounceRef.current = false
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [
    chartImage, effectiveImageLoading, imageError, imageErrorInfo, chartDataErrorInfo,
    stichtag, timezone, hasVisibleWarnings, activeCombin,
  ])

  const { chartErrorNode, chartDataErrorNode } = describeCombinError({
    imageErrorInfo,
    imageError,
    personA: selectedPersonA,
    personB: selectedPersonB,
    retryGraphic,
    retryChartData,
    setNow: setStichtagNow,
  })

  const pageState = {
    resp, setResp,
    year: stichtag.year, setYear: noop,
    month: stichtag.month, setMonth: noop,
    day: stichtag.day, setDay: noop,
    hour: stichtag.hour, setHour: noop,
    minute: stichtag.minute, setMinute: noop,
    second: 0, setSecond: noop,
    timezone, setTimezone: noop,
    latitude: 0, setLatitude: noop,
    longitude: 0, setLongitude: noop,
    datetimeLocal: '', setDatetimeLocal: noop,
    showAdvanced: false,
    setShowAdvanced: noop,
    thread,
    showSummary, setShowSummary,
    additionalQuestion, setAdditionalQuestion,
    activeInterpretationId, setActiveInterpretationId,
    dropdownRefreshToken, setDropdownRefreshToken,
    isNarrow,
    profile,
    selectedPerson: selectedPersonA,
    startStream,
    isStreaming,
    loading,
    chartImage, imageLoading: effectiveImageLoading, imageError,
    currentFollowup, setCurrentFollowup,
    submitFollowup: followupHooks.submitFollowup,
    composerError: followupHooks.composerError,
    followupCount: thread.followupCount,
    maxFollowupsReached: thread.maxFollowupsReached,
    summaryError,
    summaryErrorStatus,
  }

  const chartPlaceholder = (
    <div className="combin-chart-placeholder">
      <LoadingSpinner message={COMBIN_TEXT.chartLoading} />
    </div>
  )

  const chartEmptyContent = pairValid ? chartPlaceholder : (
    <CombinEmptyState
      personsLoading={selectionA.loading}
      loadError={selectionA.loadError}
      persons={selectionA.persons}
      isPoweruser={Boolean(profile?.is_poweruser)}
      onReload={selectionA.refreshPersons}
    />
  )

  const chartBelow = (
    <CombinBelow
      combin={activeCombin}
      combinParts={combinParts}
      birthTimeWarning={birthTimeWarning}
      chartDataErrorInfo={chartDataErrorInfo}
      chartDataErrorNode={chartDataErrorNode}
      chartDataOpen={chartDataOpen}
      graphicError={Boolean(imageError || imageErrorInfo)}
    />
  )

  // B-3: PDF-Metazeilen mit beiden Personen und dem Stichtag (Name A auch für das eigene Profil).
  const pdfMetaRows = useMemo(() => {
    const nameA = selectedPersonA?.name || profile?.username || 'Eigenes Profil'
    const personA = selectedPersonA || profile || null
    const nameB = selectedPersonB?.name || 'Person B'
    return [
      { label: 'Person A', value: `${nameA} (${formatPdfBirthDate(personA)})` },
      { label: 'Person B', value: `${nameB} (${formatPdfBirthDate(selectedPersonB)})` },
      { label: 'Stichtag', value: formatStichtagForPdf(stichtag, timezone) },
    ]
  }, [selectedPersonA, selectedPersonB, profile, stichtag, timezone])

  return (
    <InterpretationPage
      title="Combin-Transite"
      wikiPageName="Combin-Transite"
      wikiOriginPage="combin-transite"
      wikiOriginLabel="Combin-Transite"
      historyContextType="combin_transits"
      interpretButtonLabel="Combin-Transite interpretieren"
      questionPlaceholder="Optional: Was möchtet ihr über diese Zeit besonders wissen?"
      chartLoadingMessage={COMBIN_TEXT.chartLoading}
      chartFallbackMessage={COMBIN_TEXT.chartFallback}
      onInterpret={handleInterpret}
      onHistoryLoad={handleHistoryLoad}
      historyUserPersonsId={selectedPersonA?.id ?? null}
      historyTimeZone={personAZone}
      interpretNotice={showPrevNotice ? COMBIN_TEXT.prevNotice : null}
      pdfMetaRows={pdfMetaRows}
      hidePersonSelector
      interpretDisabled={!pairValid || loading || interpretBlocked}
      chartMarginTop={0}
      layoutVariant="chartFirst"
      chartType="combin_transits"
      chartDataPayload={chartDataPayload}
      chartDataOptions={chartDataOptions}
      onChartDataStateChange={handleChartDataState}
      chartEmptyContent={chartEmptyContent}
      chartBelow={chartBelow}
      chartErrorNode={chartErrorNode}
      chartHeadingRef={chartHeadingRef}
      chartDataRetryToken={chartDataRetryToken}
      state={pageState}
    >
      <div className="combin-person-fields" data-disabled={loading ? 'true' : 'false'}>
        <PersonSelector
          label="Person A"
          helperText="Erste Person für den Vergleich wählen"
          index="A"
          labelColor="#1a56db"
          loadError={selectionA.loadError}
          disabled={loading}
          describedBy={loading ? 'combin-lock-reason' : undefined}
        />
        <PersonSelector
          label="Person B"
          helperText="Zweite Person für den Vergleich wählen"
          index="B"
          labelColor="#9b1b30"
          hideOwnProfile
          loadError={selectionA.loadError}
          disabled={loading}
          describedBy={loading ? 'combin-lock-reason' : undefined}
        />
      </div>
      {samePerson ? (
        <div className="combin-warning combin-warning--control" data-testid="combin-same-person">
          <p className="combin-warning-title">{COMBIN_TEXT.samePersonTitle}</p>
          <p className="combin-warning-text">{COMBIN_TEXT.samePersonText}</p>
        </div>
      ) : null}
      <fieldset
        className="combin-stichtag"
        disabled={loading}
        aria-describedby={loading ? 'combin-lock-reason' : undefined}
      >
        <legend>Stichtag</legend>
        <label htmlFor="combin-stichtag-input">Datum &amp; Uhrzeit</label>
        {pickerElement}
        {timezone !== browserZone ? (
          <p className="combin-hint" data-testid="combin-zone-hint">
            {`Ortszeit ${timezone.replaceAll('_', ' ')} (Person A)`}
          </p>
        ) : null}
        <div className="combin-steps" role="group" aria-label="Stichtag verschieben">
          <button
            type="button"
            className="combin-step"
            aria-label="−1 Monat: Stichtag einen Monat zurück"
            onClick={() => applyStichtag(stepStichtagMonth(stichtag, -1))}
          >
            <span className="combin-step-number">−1</span>{' '}
            <span className="combin-step-unit">Monat</span>
          </button>
          <button
            type="button"
            className="combin-step"
            aria-label="−1 Tag: Stichtag einen Tag zurück"
            onClick={() => applyStichtag(stepStichtagDay(stichtag, -1))}
          >
            <span className="combin-step-number">−1</span>{' '}
            <span className="combin-step-unit">Tag</span>
          </button>
          <button
            type="button"
            className="combin-step combin-step--now"
            aria-label="Jetzt: Stichtag auf den aktuellen Moment setzen"
            onClick={() => applyStichtag(nowInTimeZone(timezone))}
          >
            Jetzt
          </button>
          <button
            type="button"
            className="combin-step"
            aria-label="+1 Tag: Stichtag einen Tag vor"
            onClick={() => applyStichtag(stepStichtagDay(stichtag, 1))}
          >
            <span className="combin-step-number">+1</span>{' '}
            <span className="combin-step-unit">Tag</span>
          </button>
          <button
            type="button"
            className="combin-step"
            aria-label="+1 Monat: Stichtag einen Monat vor"
            onClick={() => applyStichtag(stepStichtagMonth(stichtag, 1))}
          >
            <span className="combin-step-number">+1</span>{' '}
            <span className="combin-step-unit">Monat</span>
          </button>
        </div>
        <p
          id="combin-lock-reason"
          className="combin-lock-reason"
          data-testid="combin-lock-reason"
          data-visible={loading ? 'true' : 'false'}
          aria-hidden={loading ? undefined : 'true'}
        >
          {COMBIN_TEXT.lockReason}
        </p>
      </fieldset>
      <CombinLiveRegion text={announceText} />
    </InterpretationPage>
  )
}
