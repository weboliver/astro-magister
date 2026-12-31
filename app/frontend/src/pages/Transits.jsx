import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import Flatpickr from 'react-flatpickr'
import 'flatpickr/dist/flatpickr.css'
import '../styles/tz.css'
import InterpretationPage from '../components/InterpretationPage'
import { useAuth } from '../contexts/AuthContext'
import { usePersonSelection } from '../contexts/PersonSelectionContext'
import { useLogoutCleanup } from '../utils/logoutCache'
import { postWithSignal } from '../services/api'
import { streamInterpret } from '../hooks/useInterpretationStream'
import { deleteInterpretation } from '../hooks/useInterpretations'
import { useFollowupManager } from '../hooks/useFollowupManager'
import { useInterpretationThread } from '../hooks/useInterpretationThread'
import { formatStreamErrorMessage } from '../utils/streamErrors'
import { normalizeAdditionalQuestion } from '../utils/aiPrompt'
import { titleSourceFromInterpretation } from '../utils/interpretationTitle'
import { formatDateTimeValue } from '../utils/dateTime'
import { createPickerOptions } from '../utils/pickerLocale'

const sharedTransitsCache = new Map()
const STORAGE_KEY = 'astronex_transits_payload'

/**
 * Vergleicht einen gespeicherten Titelteil mit dem aktuellen Formularwert (WR-02). Fehlende
 * oder unlesbare gespeicherte Teile gelten nicht als Abweichung (D-05).
 */
function titlePartMatches(stored, current) {
  if (stored === null || stored === undefined || stored === '') return true
  const expected = Number(stored)
  if (!Number.isFinite(expected)) return true
  return Number(current) === expected
}

export default function Transits() {
  // Sechste Seite am Thread (D-13): derselbe Hook wie die fünf Hook-Seiten, aber in diesem
  // handgebauten `pageState` (D-08) — der volle `useInterpretationPage`-Umzug bleibt benannter
  // Debt und wird hier nicht nachgeholt.
  const thread = useInterpretationThread()
  // Ort 3 von 3 (Ergebnis → Hook → handgebauter `pageState`): der Followup-Zustand kommt aus
  // derselben Instanz wie bei den fünf Hook-Seiten. Der Alias hält die acht Bestandsstellen
  // (`currentFollowup` lesen/setzen, Reset-Pfade, `fetchTransits`) unverändert am Leben.
  const followupHooks = useFollowupManager()
  const { currentFollowup, setCurrentFollowup } = followupHooks
  const [resp, setResp] = useState(null)
  const [loading, setLoading] = useState(false)
  const now = useMemo(() => new Date(), [])
  const [byear, setByear] = useState(1990)
  const [bmonth, setBmonth] = useState(1)
  const [bday, setBday] = useState(1)
  const [bhour, setBhour] = useState(12)
  const [bminute, setBminute] = useState(0)
  const [bsecond, setBsecond] = useState(0)
  const [bdatetimeLocal, setBdatetimeLocal] = useState('')
  const [btimezone, setBtimezone] = useState(typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC')
  const [blat, setBlat] = useState(52.52)
  const [blon, setBlon] = useState(13.4050)
  const [tyear, setTyear] = useState(now.getFullYear())
  const [tmonth, setTmonth] = useState(now.getMonth() + 1)
  const [tday, setTday] = useState(now.getDate())
  const [thour, setThour] = useState(now.getHours())
  const [tminute, setTminute] = useState(now.getMinutes())
  const [tsecond, setTsecond] = useState(now.getSeconds())
  const [tdatetimeLocal, setTdatetimeLocal] = useState(formatDateTimeValue(now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()))
  const [ttimezone, setTtimezone] = useState(typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC')
  const [tlat, setTlat] = useState(52.52)
  const [tlon, setTlon] = useState(13.4050)
  const [filter, setFilter] = useState('pluto,neptune,uranus,jupiter,saturn,mars,venus,merkur,node,lilith,chiron')
  const [chartImage, setChartImage] = useState(null)
  const [imageLoading, setImageLoading] = useState(false)
  const [imageError, setImageError] = useState('')
  const [hydrated, setHydrated] = useState(false)
  const [showSummary, setShowSummary] = useState(false)
  const [additionalQuestion, setAdditionalQuestion] = useState('')
  const [activeInterpretationId, setActiveInterpretationId] = useState(null)
  const [dropdownRefreshToken, setDropdownRefreshToken] = useState(0)
  const imageUrlRef = useRef(null)
  const chartCacheRef = useRef(sharedTransitsCache)
  const revokeTimeoutRef = useRef(null)

  const revokeObjectUrlLater = useCallback((url) => {
    if (!url || typeof window === 'undefined') return
    window.setTimeout(() => {
      try {
        if (imageUrlRef.current === url) return
        URL.revokeObjectURL(url)
      } catch (e) {}
    }, 500)
  }, [])

  const graphicAbortRef = useRef(null)
  const activeChartCacheKeyRef = useRef(null)
  const hasInitializedSelectionResetRef = useRef(false)
  const activeInterpretationIdRef = useRef(null)
  activeInterpretationIdRef.current = activeInterpretationId

  const [isNarrow, setIsNarrow] = useState(typeof window !== 'undefined' ? window.innerWidth < 800 : false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handler = () => setIsNarrow(window.innerWidth < 800)
    handler()
    window.addEventListener('resize', handler)
    return () => window.removeEventListener('resize', handler)
  }, [])

  const { profile, initialized: authInitialized } = useAuth()
  const prevProfileIdRef = useRef(profile?.id)
  const { selectedPerson } = usePersonSelection()
  const pendingAutoFetchRef = useRef(false)

  const displayChartBlob = useCallback((blob) => {
    const previousUrl = imageUrlRef.current
    const url = URL.createObjectURL(blob)
    imageUrlRef.current = url
    setChartImage(url)
    revokeObjectUrlLater(previousUrl)
  }, [revokeObjectUrlLater])

  const normalizedFilter = useMemo(() => {
    if (!filter) return null
    const list = filter.split(',').map(s => s.trim()).filter(Boolean)
    return list.length ? list : null
  }, [filter])

  const transitPayload = useMemo(() => ({
    person_id: selectedPerson?.id ?? null,
    birthday: { year: parseInt(byear, 10), month: parseInt(bmonth, 10), day: parseInt(bday, 10), hour: parseInt(bhour, 10), minute: parseInt(bminute, 10), second: parseInt(bsecond, 10), timezone: btimezone },
    birth_location: { latitude: parseFloat(blat), longitude: parseFloat(blon) },
    transitdate: { year: parseInt(tyear, 10), month: parseInt(tmonth, 10), day: parseInt(tday, 10), hour: parseInt(thour, 10), minute: parseInt(tminute, 10), second: parseInt(tsecond, 10), timezone: ttimezone },
    transit_location: { latitude: parseFloat(tlat), longitude: parseFloat(tlon) },
    filterplanets: normalizedFilter,
  }), [selectedPerson?.id, byear, bmonth, bday, bhour, bminute, bsecond, btimezone, blat, blon, tyear, tmonth, tday, thour, tminute, tsecond, ttimezone, tlat, tlon, normalizedFilter])

  const computeGraphicSize = useCallback(() => {
    const ratio = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1
    return Math.min(1200, Math.round(750 * Math.max(1, ratio)))
  }, [])

  const computeCacheKey = useCallback((payload, size) => {
    const subjectId = selectedPerson?.id || profile?.id || 'manual'
    return JSON.stringify({ type: 'transits', subjectId, ...payload, width: size, height: size })
  }, [profile?.id, selectedPerson?.id])

  const persistPayload = useCallback((payload) => {
    if (typeof window === 'undefined') return
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...payload, bdatetimeLocal, tdatetimeLocal, autoFetchTransits: false }))
  }, [bdatetimeLocal, tdatetimeLocal])

  const fetchTransitGraphic = useCallback(async (options = {}) => {
    const { force = false } = options
    setImageLoading(true)
    setImageError('')
    try {
      try { if (graphicAbortRef.current) graphicAbortRef.current.abort() } catch (e) { }
      const controller = new AbortController()
      graphicAbortRef.current = controller
      const reqSize = computeGraphicSize()
      const cacheKey = computeCacheKey(transitPayload, reqSize)
      const cached = chartCacheRef.current.get(cacheKey)
      if (cached && cached.blob && !force) {
        graphicAbortRef.current = null
        displayChartBlob(cached.blob)
        activeChartCacheKeyRef.current = cacheKey
        persistPayload(transitPayload)
        return
      }
      const graphicResp = await postWithSignal(`/transits/graphic?width=${reqSize}&height=${reqSize}`, transitPayload, controller.signal)
      if (!graphicResp.ok) {
        throw new Error(`Graphic request failed (${graphicResp.status})`)
      }
      const blob = await graphicResp.blob()
      const existing = chartCacheRef.current.get(cacheKey) || {}
      chartCacheRef.current.set(cacheKey, { ...existing, blob })
      const currentKey = computeCacheKey(transitPayload, reqSize)
      if (currentKey === cacheKey) {
        displayChartBlob(blob)
        activeChartCacheKeyRef.current = cacheKey
        persistPayload(transitPayload)
      }
      graphicAbortRef.current = null
    } catch (err) {
      if (err.name === 'AbortError') {
        console.debug('[Transits] graphic fetch aborted')
      } else {
        setImageError(err.message || 'Graphic konnte nicht geladen werden')
      }
    } finally {
      setImageLoading(false)
    }
  }, [computeCacheKey, computeGraphicSize, displayChartBlob, persistPayload, transitPayload])

  useEffect(() => () => {
    if (imageUrlRef.current) {
      URL.revokeObjectURL(imageUrlRef.current)
      imageUrlRef.current = null
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') {
      setHydrated(true)
      return
    }
    const stored = window.sessionStorage.getItem(STORAGE_KEY)
    if (stored) {
      try {
        const parsed = JSON.parse(stored)
        if (parsed.birthday) {
          if (parsed.birthday.year !== undefined) setByear(parsed.birthday.year)
          if (parsed.birthday.month !== undefined) setBmonth(parsed.birthday.month)
          if (parsed.birthday.day !== undefined) setBday(parsed.birthday.day)
          if (parsed.birthday.hour !== undefined) setBhour(parsed.birthday.hour)
          if (parsed.birthday.minute !== undefined) setBminute(parsed.birthday.minute)
          if (parsed.birthday.second !== undefined) setBsecond(parsed.birthday.second)
          if (parsed.birthday.timezone !== undefined) setBtimezone(parsed.birthday.timezone)
        }
        if (parsed.birth_location) {
          if (parsed.birth_location.latitude !== undefined) setBlat(parsed.birth_location.latitude)
          if (parsed.birth_location.longitude !== undefined) setBlon(parsed.birth_location.longitude)
        }
        if (parsed.transitdate) {
          if (parsed.transitdate.year !== undefined) setTyear(parsed.transitdate.year)
          if (parsed.transitdate.month !== undefined) setTmonth(parsed.transitdate.month)
          if (parsed.transitdate.day !== undefined) setTday(parsed.transitdate.day)
          if (parsed.transitdate.hour !== undefined) setThour(parsed.transitdate.hour)
          if (parsed.transitdate.minute !== undefined) setTminute(parsed.transitdate.minute)
          if (parsed.transitdate.second !== undefined) setTsecond(parsed.transitdate.second)
          if (parsed.transitdate.timezone !== undefined) setTtimezone(parsed.transitdate.timezone)
        }
        if (parsed.transit_location) {
          if (parsed.transit_location.latitude !== undefined) setTlat(parsed.transit_location.latitude)
          if (parsed.transit_location.longitude !== undefined) setTlon(parsed.transit_location.longitude)
        }
        if (parsed.autoFetchTransits) {
          pendingAutoFetchRef.current = true
          parsed.autoFetchTransits = false
          if (typeof window !== 'undefined') {
            window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(parsed))
          }
        }
        if (parsed.bdatetimeLocal) setBdatetimeLocal(String(parsed.bdatetimeLocal).replace('T', ' '))
        if (parsed.tdatetimeLocal) setTdatetimeLocal(String(parsed.tdatetimeLocal).replace('T', ' '))
        if (Array.isArray(parsed.filterplanets)) {
          setFilter(parsed.filterplanets.join(','))
        }
      } catch (_) { }
    }
    setHydrated(true)
  }, [])

  useEffect(() => {
    const data = selectedPerson || profile
    if (!data) return
    if (data.birth_latitude !== undefined && data.birth_latitude !== null) setBlat(data.birth_latitude)
    if (data.birth_longitude !== undefined && data.birth_longitude !== null) setBlon(data.birth_longitude)
    if (data.residence_latitude !== undefined && data.residence_latitude !== null) setTlat(data.residence_latitude)
    else if (data.birth_latitude !== undefined && data.birth_latitude !== null) setTlat(data.birth_latitude)
    if (data.residence_longitude !== undefined && data.residence_longitude !== null) setTlon(data.residence_longitude)
    else if (data.birth_longitude !== undefined && data.birth_longitude !== null) setTlon(data.birth_longitude)
    if (data.birth_year) {
      const y = data.birth_year || 0
      const m = data.birth_month || 1
      const d = data.birth_day || 1
      const hh = data.birth_hour || 0
      const mm = data.birth_minute || 0
      const ss = data.birth_second || 0
      setByear(y); setBmonth(m); setBday(d); setBhour(hh); setBminute(mm); setBsecond(ss)
      setBdatetimeLocal(formatDateTimeValue(y, m, d, hh, mm, ss))
    }
    if (data.residence_timezone) {
      setTtimezone(data.residence_timezone)
      setBtimezone(data.birth_timezone || (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC'))
    } else if (data.birth_timezone) {
      setBtimezone(data.birth_timezone)
      setTtimezone(data.birth_timezone)
    }
    setActiveInterpretationId(null)
    thread.reset()
    setShowSummary(false)
    setAdditionalQuestion('')
    setCurrentFollowup('')
  }, [profile, selectedPerson, thread.reset])

  // Auto-fetch chart graphic
  useEffect(() => {
    if (!hydrated) return
    if (!selectedPerson && !authInitialized) return

    const sourcePerson = selectedPerson || profile
    if (sourcePerson) {
      if ((sourcePerson.birth_year && sourcePerson.birth_year !== transitPayload.birthday.year) ||
          (sourcePerson.birth_month && sourcePerson.birth_month !== transitPayload.birthday.month) ||
          (sourcePerson.birth_day && sourcePerson.birth_day !== transitPayload.birthday.day) ||
          (sourcePerson.birth_hour !== undefined && sourcePerson.birth_hour !== null && sourcePerson.birth_hour !== transitPayload.birthday.hour) ||
          (sourcePerson.birth_minute !== undefined && sourcePerson.birth_minute !== null && sourcePerson.birth_minute !== transitPayload.birthday.minute) ||
          (sourcePerson.birth_second !== undefined && sourcePerson.birth_second !== null && sourcePerson.birth_second !== transitPayload.birthday.second) ||
          (sourcePerson.birth_latitude !== undefined && sourcePerson.birth_latitude !== null && parseFloat(sourcePerson.birth_latitude) !== transitPayload.birth_location.latitude) ||
          (sourcePerson.birth_longitude !== undefined && sourcePerson.birth_longitude !== null && parseFloat(sourcePerson.birth_longitude) !== transitPayload.birth_location.longitude) ||
          (sourcePerson.birth_timezone && sourcePerson.birth_timezone !== transitPayload.birthday.timezone)) {
        return
      }
    }

    const size = computeGraphicSize()
    const key = computeCacheKey(transitPayload, size)
    const cached = chartCacheRef.current.get(key)
    if (cached) {
      setImageError('')
      displayChartBlob(cached.blob)
      activeChartCacheKeyRef.current = key
    } else {
      setChartImage(null)
      if (!activeInterpretationIdRef.current) {
        thread.reset()
      }
      fetchTransitGraphic()
    }
  }, [authInitialized, hydrated, transitPayload, computeCacheKey, computeGraphicSize, displayChartBlob, fetchTransitGraphic, profile, selectedPerson, thread.reset])

  // Selection change: clear chart and interpretation state
  useEffect(() => {
    if (!hasInitializedSelectionResetRef.current) {
      hasInitializedSelectionResetRef.current = true
      return
    }
    try { if (graphicAbortRef.current) graphicAbortRef.current.abort() } catch (e) { }
    graphicAbortRef.current = null
    const previousUrl = imageUrlRef.current
    imageUrlRef.current = null
    setChartImage(null)
    activeChartCacheKeyRef.current = null
    setImageError('')
    thread.reset()
    setShowSummary(false)
    setCurrentFollowup('')
    revokeObjectUrlLater(previousUrl)
  }, [selectedPerson?.id, profile?.id, thread.reset])

  // Initial mount clear
  useEffect(() => {
    thread.reset()
    setShowSummary(false)
    setCurrentFollowup('')
  }, [thread.reset])

  const handleLogoutCleanup = useCallback(() => {
    const previousUrl = imageUrlRef.current
    chartCacheRef.current.clear()
    setChartImage(null)
    setResp(null)
    setImageError('')
    setImageLoading(false)
    activeChartCacheKeyRef.current = null
    setFilter('pluto,neptune,uranus,jupiter,saturn,mars,venus,merkur,sun,node,lilith,chiron')
    // T-60-07: ohne diesen Reset stünden nach dem Logout die Runden des vorherigen Nutzers im DOM.
    thread.reset()
    imageUrlRef.current = null
    revokeObjectUrlLater(previousUrl)
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem(STORAGE_KEY)
    }
  }, [thread.reset])
  useLogoutCleanup(handleLogoutCleanup)

  useEffect(() => {
    if (prevProfileIdRef.current && !profile?.id) {
      handleLogoutCleanup()
    }
    prevProfileIdRef.current = profile?.id
  }, [profile?.id, handleLogoutCleanup])

  const fetchTransits = useCallback(async () => {
    const reqSize = computeGraphicSize()
    const cacheKey = computeCacheKey(transitPayload, reqSize)
    const cachedGraphic = chartCacheRef.current.get(cacheKey)
    const hasCurrentGraphic = !!chartImage && activeChartCacheKeyRef.current === cacheKey
    const normalizedAdditionalQuestion = normalizeAdditionalQuestion(additionalQuestion)

    if (activeInterpretationId) {
      const normalizedFollowup = normalizeAdditionalQuestion(currentFollowup)
      if (!normalizedFollowup || thread.maxFollowupsReached) return
      setShowSummary(true)
      // D-01/D-04: `submitFollowup` legt die Runde vor dem POST an, hält den Latch und lässt
      // einen Fehler ausschließlich in der Runde; `403`/`429` stehen am Composer. Deshalb hier
      // kein `setResp` und kein lokales `finally` mehr (der Hook führt `isFollowupLoading`).
      await followupHooks.submitFollowup(activeInterpretationId, normalizedFollowup, { thread })
      return
    }

    const aiPayload = normalizedAdditionalQuestion
      ? { ...transitPayload, additional_question: normalizedAdditionalQuestion }
      : transitPayload

    setLoading(true); setResp(null)
    setImageError('')
    thread.reset()
    // 68.1 D-04/D-06: Titel aus derselben Payload-Momentaufnahme wie der Stream-Request; die
    // gespeicherten Datums-/Uhrzeitkomponenten gelten unverändert (keine Zonenumrechnung).
    const td = transitPayload.transitdate
    thread.setTitleSource({
      contextType: 'transits',
      personAId: transitPayload.person_id,
      year: td.year,
      month: td.month,
      day: td.day,
      hour: td.hour,
      minute: td.minute,
    })
    // Der Stream gehört zum Kontext dieses Klicks: nach einem Personenwechsel, Logout oder
    // dem Laden einer anderen Auswertung sind seine Rückrufe wirkungslos.
    const session = thread.bind()
    setShowSummary(true)
    if (!cachedGraphic && !hasCurrentGraphic) {
      const previousUrl = imageUrlRef.current
      setChartImage(null)
      imageUrlRef.current = null
      activeChartCacheKeyRef.current = null
      setImageLoading(true)
      revokeObjectUrlLater(previousUrl)
    } else {
      setImageLoading(false)
    }
    // T-60-11 wird durch die Fehlerart ersetzt: ein Grafikfehler nach erfolgreichem `done`
    // trägt kein `kind` und lässt die Runde stehen; verworfen wird nur ein klassifizierter
    // Stream-Fehler (D-08/D-10).
    // D-03: die Erstantwort-Runde steht ab dem Absenden — mit Frage, wenn eine optionale
    // Zusatzfrage mitgeschickt wurde, sonst als Pending-Runde.
    if (normalizedAdditionalQuestion) {
      session.appendQuestion(normalizedAdditionalQuestion)
    } else {
      session.beginAnswer()
    }
    try {
      let streamedSummary = ''
      let metaData = null
      await streamInterpret('/transits/stream', aiPayload, {
        onMeta: (data) => {
          metaData = data
          if (session.isLive()) setResp({ ok: true, data: { ...data, summary: streamedSummary } })
        },
        onStatus: () => session.markThinking(),
        onSummaryDelta: (content) => {
          streamedSummary += content
          session.appendDelta(content)
          if (session.isLive()) setResp(prev => {
            const baseData = prev?.data || metaData || {}
            return { ok: true, data: { ...baseData, summary: streamedSummary } }
          })
        },
        onDone: (summary) => {
          streamedSummary = summary || streamedSummary
          session.endAnswer(summary)
          if (session.isLive()) setResp(prev => {
            const baseData = prev?.data || metaData || {}
            return { ok: true, data: { ...baseData, summary: streamedSummary } }
          })
        },
        onSaved: (id) => { if (session.isLive()) setActiveInterpretationId(id) },
      })

      // Kontext gewechselt: keine Grafik des alten Kontexts mehr nachladen oder anzeigen.
      if (!session.isLive()) return

      try {
        if (cachedGraphic) {
          if (!hasCurrentGraphic) displayChartBlob(cachedGraphic.blob)
          activeChartCacheKeyRef.current = cacheKey
          persistPayload(transitPayload)
        } else if (hasCurrentGraphic) {
          activeChartCacheKeyRef.current = cacheKey
          persistPayload(transitPayload)
        } else {
          await fetchTransitGraphic()
        }
      } catch (imgErr) {
        setImageError(imgErr.message || 'Graphic konnte nicht geladen werden')
      }
    } catch (e) {
      if (!session.isLive()) return
      // Nur ein klassifizierter Fehler trägt eine Meldung; ein unklassifizierter Wurf trägt
      // Browser-Rauschen, das nie als Detail erscheint (G1). Verworfen wird nach der Fehlerart,
      // nicht nach einem Boolean — der Grafikzweig hat sein eigenes `catch` (D-08/D-10).
      setResp({
        ok: false,
        status: e?.status ?? null,
        retryAfterSeconds: e?.retryAfterSeconds ?? null,
        error: typeof e?.kind === 'string' ? e.message : '',
      })
      if (e?.kind) session.discard()
    } finally {
      setLoading(false)
      setImageLoading(false)
    }
  }, [
    additionalQuestion, currentFollowup, transitPayload, computeGraphicSize, computeCacheKey,
    displayChartBlob, chartImage, persistPayload, activeInterpretationId, followupHooks.submitFollowup,
    thread.reset, thread.setTitleSource, thread.bind,
  ])

  // Pending auto-fetch from sessionStorage hydration
  useEffect(() => {
    if (!hydrated) return
    if (pendingAutoFetchRef.current) {
      pendingAutoFetchRef.current = false
      fetchTransits()
    }
  }, [hydrated, fetchTransits])

  // Die eine Quelle der Erstfehler-Meldung (D-09): Detail bzw. Standardmeldung der Fehlerart,
  // bei `429` plus Wiederfreigabezeile. `summaryErrorStatus` trägt den HTTP-Status getrennt,
  // damit `InterpretationThread` den einen Upsell-Slot der Erstantwort ableiten kann (D-15).
  const summaryError = formatStreamErrorMessage(resp)
  const summaryErrorStatus = resp && resp.ok === false ? (resp.status ?? null) : null

  const handleHistoryLoad = (interp) => {
    setActiveInterpretationId(interp.id)
    // D-01/D-13: die Runden entstehen direkt aus `role` + `position` — kein String-Aufbau und
    // keine Vorbefüllung des optionalen Feldes. Transits liest damit wie die fünf Hook-Seiten
    // aus derselben einen Anzeigequelle.
    thread.initFromHistory(interp.messages, titleSourceFromInterpretation(interp))
    // Veralteten Erstantwort-Fehler verwerfen (sonst alter Fehlerkasten + zweiter Upsell-Link, D-15).
    setResp((prev) => (prev && prev.ok === false ? null : prev))
    setShowSummary(true)
    if (interp.interp_year && interp.interp_month && interp.interp_day) {
      const y = interp.interp_year, m = interp.interp_month, d = interp.interp_day
      const hh = interp.interp_hour ?? 0, mm = interp.interp_minute ?? 0
      setTyear(y); setTmonth(m); setTday(d); setThour(hh); setTminute(mm); setTsecond(0)
      setTdatetimeLocal(formatDateTimeValue(y, m, d, hh, mm, 0))
    }
    setCurrentFollowup('')
  }

  // WR-02: Grafik und Chart-Daten nur drucken, wenn der aktuelle Stichtag noch zur Antwort
  // passt. Fehlende gespeicherte Teile zählen nicht als Abweichung (D-05).
  const titleSource = thread.titleSource
  const chartMatchesAnswer = !titleSource || (
    titlePartMatches(titleSource.year, tyear)
    && titlePartMatches(titleSource.month, tmonth)
    && titlePartMatches(titleSource.day, tday)
    && titlePartMatches(titleSource.hour, thour)
    && titlePartMatches(titleSource.minute, tminute)
  )

  const pageState = {
    resp, setResp,
    year: byear, setYear: setByear,
    month: bmonth, setMonth: setBmonth,
    day: bday, setDay: setBday,
    hour: bhour, setHour: setBhour,
    minute: bminute, setMinute: setBminute,
    second: bsecond, setSecond: setBsecond,
    timezone: btimezone, setTimezone: setBtimezone,
    latitude: blat, setLatitude: setBlat,
    longitude: blon, setLongitude: setBlon,
    datetimeLocal: bdatetimeLocal, setDatetimeLocal: setBdatetimeLocal,
    showAdvanced: false,
    setShowAdvanced: () => {},
    thread,
    showSummary, setShowSummary,
    additionalQuestion, setAdditionalQuestion,
    activeInterpretationId, setActiveInterpretationId,
    dropdownRefreshToken, setDropdownRefreshToken,
    isNarrow,
    profile,
    selectedPerson,
    startStream: null,
    isStreaming: false,
    loading: loading || imageLoading || followupHooks.isFollowupLoading,
    chartImage, imageLoading, imageError,
    currentFollowup, setCurrentFollowup,
    submitFollowup: followupHooks.submitFollowup,
    composerError: followupHooks.composerError,
    followupCount: thread.followupCount,
    maxFollowupsReached: thread.maxFollowupsReached,
    summaryError,
    summaryErrorStatus,
  }

  return (
    <InterpretationPage
      title="Transite"
      wikiPageName="Transite"
      wikiOriginPage="transits"
      wikiOriginLabel="Transite"
      historyContextType="transits"
      interpretButtonLabel="Transite Interpretieren"
      chartMarginTop={-136}
      chartLoadingMessage="Transit-Chart wird gerendert…"
      chartFallbackMessage="Klicke auf «Transite Interpretieren», um das Chart rechts neben dem Formular anzuzeigen."
      onInterpret={fetchTransits}
      onHistoryLoad={handleHistoryLoad}
      imageObjectFit="cover"
      chartMinHeight={420}
      chartType="transits"
      chartDataPayload={transitPayload}
      chartMatchesAnswer={chartMatchesAnswer}
      questionPlaceholder="Optional: Welche konkrete Transit-Frage soll die KI zusätzlich beantworten?"
      state={pageState}
    >
      <h4 style={{ marginTop: 2, marginBottom: 2 }}>Transit</h4>
      <label style={{ marginBottom: 20, marginRight: 20 }}>Datum &amp; Uhrzeit</label>
      <Flatpickr
        value={tdatetimeLocal}
        options={createPickerOptions()}
        style={{ width: '100%', maxWidth: 395 }}
        onChange={(dates) => {
          const date = dates && dates[0]
          if (!date) return
          const y = date.getFullYear(); const m = date.getMonth() + 1; const d = date.getDate()
          const hh = date.getHours(); const mm = date.getMinutes(); const ss = date.getSeconds()
          if (y !== tyear || m !== tmonth || d !== tday) {
            setActiveInterpretationId(null)
            thread.reset()
            setShowSummary(false)
            setAdditionalQuestion('')
            setCurrentFollowup('')
          }
          setTyear(y); setTmonth(m); setTday(d); setThour(hh); setTminute(mm); setTsecond(ss)
          setTdatetimeLocal(formatDateTimeValue(y, m, d, hh, mm, ss))
        }}
      />
      <div style={{ display: 'none' }}>
        <label>Timezone</label>
        <input style={{ color: 'black' }} value={ttimezone} onChange={e => setTtimezone(e.target.value)} />
        <label>Lat</label>
        <input value={tlat} onChange={e => setTlat(e.target.value)} />
        <label>Lon</label>
        <input value={tlon} onChange={e => setTlon(e.target.value)} />
        <label style={{ marginTop: 12 }}>Filter planets (comma-separated names or ids)</label>
        <input value={filter} onChange={e => setFilter(e.target.value)} />
      </div>
    </InterpretationPage>
  )
}
