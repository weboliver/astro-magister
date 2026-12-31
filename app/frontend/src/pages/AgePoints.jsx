import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import InterpretationPage from '../components/InterpretationPage'
import { useInterpretationPage } from '../hooks/useInterpretationPage'
import { usePersonSelection } from '../contexts/PersonSelectionContext'
import { apiUrl, post, postWithSignal } from '../services/api'
import { streamInterpret } from '../hooks/useInterpretationStream'
import {
  ERROR_KIND, STREAM_TEXT, formatStreamErrorMessage, isUsableDetail, readRetryAfterSeconds, standardDetail,
} from '../utils/streamErrors'
import { normalizeAdditionalQuestion } from '../utils/aiPrompt'
import { titleSourceFromInterpretation } from '../utils/interpretationTitle'
import { LoadingSpinner } from '../components/LoadingSpinner'
import { ErrorMessage } from '../components/ErrorMessage'

const sharedAgePointsTransitCache = new Map()
const AP_MARKER_ROTATION_OFFSET = -130

export default function AgePoints() {
  // AgePoints ist der dritte lokale Streaming-Pfad — inklusive des einzigen nicht-streamenden
  // Fallbacks im Repo (`POST /age-points`): Umschalter und alle drei Reset-Stellen im selben
  // Schnitt (60-04).
  const hookState = useInterpretationPage({
    graphicEndpoint: '/age-points/graphic',
    cacheKeyPrefix: 'age-points',
  })

  const [localLoading, setLocalLoading] = useState(false)
  const [chartImage, setChartImage] = useState(null)
  const [chartLoading, setChartLoading] = useState(false)
  const [chartError, setChartError] = useState('')
  const [agePointOptions, setAgePointOptions] = useState([])
  const [selectedAgePointIndex, setSelectedAgePointIndex] = useState(0)
  const [agePointsLoading, setAgePointsLoading] = useState(false)
  const [agePointsError, setAgePointsError] = useState('')
  const [userSelectedAgePoint, setUserSelectedAgePoint] = useState(false)
  const [agePointLabel, setAgePointLabel] = useState('')
  const [apMarker, setApMarker] = useState(null)
  const [showComputeSummary, setShowComputeSummary] = useState(false)

  const imageUrlRef = useRef(null)
  const chartCacheRef = useRef(sharedAgePointsTransitCache)
  const graphicAbortRef = useRef(null)

  const { selectedPersonId } = usePersonSelection()

  const {
    profile, selectedPerson,
    year, setYear, month, setMonth, day, setDay,
    hour, setHour, minute, setMinute, second, setSecond,
    timezone, setTimezone, latitude, setLatitude, longitude, setLongitude,
    datetimeLocal, setDatetimeLocal,
    resp, setResp,
    additionalQuestion, setAdditionalQuestion,
    activeInterpretationId, setActiveInterpretationId,
    dropdownRefreshToken, setDropdownRefreshToken,
    isNarrow,
    currentFollowup, setCurrentFollowup,
    maxFollowupsReached,
    submitFollowup,
    thread,
  } = hookState

  const activeSubject = useMemo(() => {
    if (selectedPersonId !== null) return selectedPerson || null
    return profile || null
  }, [selectedPersonId, selectedPerson, profile])

  const formatAgePointLabel = useCallback((point) => {
    if (!point) return ''
    const label = point.lab ? ` – ${point.lab}` : ''
    return `${point.day}.${point.mon}.${point.year}${label}`
  }, [])

  const computeDefaultAgePointIndex = useCallback((options) => {
    if (!Array.isArray(options) || options.length === 0) return 0
    const now = new Date()
    const targetIndex = options.findIndex(point => {
      const pointYear = Number(point.year)
      const pointMonth = Number(point.mon)
      const pointDay = Number(point.day)
      if (!Number.isFinite(pointYear) || !Number.isFinite(pointMonth) || !Number.isFinite(pointDay)) return false
      return new Date(pointYear, pointMonth - 1, pointDay) > now
    })
    return targetIndex !== -1 ? targetIndex : 0
  }, [])

  const displayChartBlob = useCallback((blob) => {
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current)
    const url = URL.createObjectURL(blob)
    imageUrlRef.current = url
    setChartImage(url)
  }, [])

  const computeGraphicSize = useCallback(() => {
    const ratio = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1
    return Math.min(1200, Math.round(750 * Math.max(1, ratio)))
  }, [])

  const agePointsRequestPayload = useMemo(() => ({
    person_id: selectedPerson?.id ?? null,
    year: parseInt(year, 10),
    month: parseInt(month, 10),
    day: parseInt(day, 10),
    hour: parseInt(hour, 10),
    minute: parseInt(minute, 10),
    second: parseInt(second, 10),
    timezone: timezone || null,
    latitude: Number.isFinite(parseFloat(latitude)) ? parseFloat(latitude) : 0,
    longitude: Number.isFinite(parseFloat(longitude)) ? parseFloat(longitude) : 0,
  }), [selectedPerson?.id, year, month, day, hour, minute, second, timezone, latitude, longitude])

  const selectedAgePoint = agePointOptions[selectedAgePointIndex] || null

  // WR-02: Nur drucken, wenn der gewählte Punkt noch dem Datum der Antwort entspricht.
  const titleSource = thread.titleSource
  const chartMatchesAnswer = !titleSource || Boolean(
    selectedAgePoint
    && Number(selectedAgePoint.year) === Number(titleSource.year)
    && Number(selectedAgePoint.mon) === Number(titleSource.month)
    && Number(selectedAgePoint.day) === Number(titleSource.day)
  )

  const buildTransitPayloadForAgePoint = useCallback(() => {
    if (!selectedAgePoint) return null
    const toNumber = (value, fallback = 0) => {
      const parsed = Number(value)
      return Number.isFinite(parsed) ? parsed : fallback
    }
    const transitYear = toNumber(selectedAgePoint.year)
    const transitMonth = toNumber(selectedAgePoint.mon)
    const transitDay = toNumber(selectedAgePoint.day)
    const birthYear = toNumber(year, new Date().getFullYear())
    const birthMonth = toNumber(month, 1)
    const birthDay = toNumber(day, 1)
    const birthHour = toNumber(hour, 12)
    const birthMinute = toNumber(minute, 0)
    const birthSecond = toNumber(second, 0)
    const normalizedLat = parseFloat(latitude)
    const normalizedLon = parseFloat(longitude)
    const location = {
      latitude: Number.isFinite(normalizedLat) ? normalizedLat : 0,
      longitude: Number.isFinite(normalizedLon) ? normalizedLon : 0,
    }
    return {
      person_id: selectedPerson?.id ?? null,
      birthday: { year: birthYear, month: birthMonth, day: birthDay, hour: birthHour, minute: birthMinute, second: birthSecond, timezone: timezone || null },
      birth_location: location,
      transitdate: { year: transitYear, month: transitMonth, day: transitDay, hour: 12, minute: 0, second: 0, timezone: timezone || null },
      transit_location: location,
    }
  }, [selectedPerson?.id, selectedAgePoint, year, month, day, hour, minute, second, latitude, longitude, timezone])

  // Derselbe Payload, den die Seite an `/transits/graphic` schickt (D-17): der Kasten beschreibt
  // damit genau das gezeichnete Chart. Ohne gewählten Alterspunkt ist er `null` — dann rendert
  // `InterpretationPage` keinen Toggle (S11). Memoisiert, weil der Hook den Payload als Cache-Key
  // serialisiert (T-43.1-12).
  const agePointsChartDataPayload = useMemo(
    () => buildTransitPayloadForAgePoint(),
    [buildTransitPayloadForAgePoint]
  )

  const fetchAgePointTransit = useCallback(async () => {
    const payload = buildTransitPayloadForAgePoint()
    if (!payload) return
    setChartLoading(true)
    setChartError('')
    setApMarker(null)
    setAgePointLabel(formatAgePointLabel(selectedAgePoint))
    try {
      const reqSize = computeGraphicSize()
      const markerPayload = {
        ...agePointsRequestPayload,
        transit_year: payload.transitdate.year,
        transit_month: payload.transitdate.month,
        transit_day: payload.transitdate.day,
        transit_hour: payload.transitdate.hour,
        transit_minute: payload.transitdate.minute,
        transit_second: payload.transitdate.second,
      }
      const cacheKey = JSON.stringify({ payload, width: reqSize, height: reqSize, markerPayload })
      const cached = chartCacheRef.current.get(cacheKey)
      if (cached) {
        displayChartBlob(cached.blob)
        setApMarker(cached.marker || null)
        return
      }
      try { if (graphicAbortRef.current) graphicAbortRef.current.abort() } catch (e) { }
      const controller = new AbortController()
      graphicAbortRef.current = controller
      const graphicResp = await postWithSignal(`/transits/graphic?width=${reqSize}&height=${reqSize}`, payload, controller.signal)
      if (!graphicResp.ok) throw new Error(`Graphic request failed (${graphicResp.status})`)
      const markerResp = await post('/age-points/ap-marker', markerPayload)
      const markerData = await markerResp.json()
      if (!markerResp.ok) throw new Error(markerData?.detail || `Marker request failed (${markerResp.status})`)
      const blob = await graphicResp.blob()
      const marker = {
        xPercent: Number(markerData?.x_percent),
        yPercent: Number(markerData?.y_percent),
        drawDegree: Number(markerData?.draw_degree),
      }
      chartCacheRef.current.set(cacheKey, { blob, marker })
      displayChartBlob(blob)
      setApMarker(marker)
    } catch (err) {
      if (err.name === 'AbortError') {
        console.debug('[AgePoints] fetchAgePointTransit aborted')
      } else {
        setChartError(err.message || 'Alterspunkt-Chart konnte nicht geladen werden')
      }
      if (imageUrlRef.current) { URL.revokeObjectURL(imageUrlRef.current); imageUrlRef.current = null }
      setChartImage(null)
      setApMarker(null)
    } finally {
      graphicAbortRef.current = null
      setChartLoading(false)
    }
  }, [buildTransitPayloadForAgePoint, selectedAgePoint, displayChartBlob, formatAgePointLabel, computeGraphicSize, agePointsRequestPayload])

  // Form population
  useEffect(() => {
    const data = activeSubject
    if (!data) return
    if (data?.birth_latitude != null) setLatitude(data.birth_latitude)
    if (data?.birth_longitude != null) setLongitude(data.birth_longitude)
    if (data?.birth_year) {
      const y = data.birth_year || 0
      const m = data.birth_month || 1
      const d = data.birth_day || 1
      const hh = data.birth_hour || 0
      const mm = data.birth_minute || 0
      const ss = data.birth_second || 0
      setYear(y); setMonth(m); setDay(d); setHour(hh); setMinute(mm); setSecond(ss)
      setDatetimeLocal(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`)
    }
    if (data?.birth_timezone) setTimezone(data.birth_timezone)
  }, [activeSubject])

  // Subject change: reset state
  useEffect(() => {
    setSelectedAgePointIndex(0)
    setAgePointOptions([])
    setResp(null)
    setChartImage(null)
    setApMarker(null)
    setShowComputeSummary(false)
    thread.reset()
    setChartError('')
    setChartLoading(false)
    setActiveInterpretationId(null)
    setAdditionalQuestion('')
    setCurrentFollowup('')
  }, [selectedPersonId, selectedPerson, thread.reset])

  // Unmount cleanup
  useEffect(() => () => {
    if (imageUrlRef.current) { URL.revokeObjectURL(imageUrlRef.current); imageUrlRef.current = null }
  }, [])

  // Abort on subject change
  useEffect(() => {
    try { if (graphicAbortRef.current) graphicAbortRef.current.abort() } catch (e) { }
    graphicAbortRef.current = null
  }, [selectedPersonId, selectedPerson])

  // Initial mount clear
  useEffect(() => {
    setShowComputeSummary(false)
    thread.reset()
    setCurrentFollowup('')
  }, [thread.reset])

  // Fetch age point options
  useEffect(() => {
    let active = true
    setAgePointsLoading(true)
    setAgePointsError('')
    const load = async () => {
      try {
        const resp2 = await post('/age-points/full', agePointsRequestPayload)
        if (!resp2.ok) throw new Error(`Status ${resp2.status}`)
        const data = await resp2.json()
        if (!active) return
        if (Array.isArray(data)) {
          setAgePointOptions(data)
          setSelectedAgePointIndex(computeDefaultAgePointIndex(data))
          setUserSelectedAgePoint(false)
        } else {
          setAgePointOptions([])
          setSelectedAgePointIndex(0)
          setUserSelectedAgePoint(false)
        }
      } catch (err) {
        if (!active) return
        setAgePointOptions([])
        setSelectedAgePointIndex(0)
        setAgePointsError(err.message || 'Alterspunkte konnten nicht geladen werden')
      } finally {
        if (active) setAgePointsLoading(false)
      }
    }
    load()
    return () => { active = false }
  }, [agePointsRequestPayload, computeDefaultAgePointIndex])

  // Auto-select default age point
  useEffect(() => {
    if (userSelectedAgePoint) return
    if (!agePointOptions.length) return
    const newIndex = computeDefaultAgePointIndex(agePointOptions)
    if (newIndex !== selectedAgePointIndex) setSelectedAgePointIndex(newIndex)
  }, [agePointOptions, selectedAgePointIndex, userSelectedAgePoint, computeDefaultAgePointIndex])

  // Auto-fetch chart when age point changes
  useEffect(() => {
    if (agePointsLoading) return
    if (!selectedAgePoint) return
    fetchAgePointTransit()
  }, [agePointsLoading, selectedAgePointIndex, selectedAgePoint, fetchAgePointTransit])

  const fetchAgePoints = useCallback(async () => {
    const normalizedAdditionalQuestion = normalizeAdditionalQuestion(additionalQuestion)
    if (activeInterpretationId) {
      const normalizedFollowup = normalizeAdditionalQuestion(currentFollowup)
      if (!normalizedFollowup || maxFollowupsReached) return
      setShowComputeSummary(true)
      // D-01/D-04: `submitFollowup` legt die Runde vor dem POST an, hält den Latch und lässt
      // einen Fehler ausschließlich in der Runde; `403`/`429` stehen am Composer. Deshalb hier
      // kein `setResp` und kein lokales `finally` mehr (der Hook führt `isFollowupLoading`).
      await submitFollowup(activeInterpretationId, normalizedFollowup, { thread })
      return
    }

    setLocalLoading(true)
    setResp(null)
    thread.reset()
    // Der Stream gehört zum Kontext dieses Klicks: nach einem Personenwechsel, Logout oder
    // dem Laden einer anderen Auswertung sind seine Rückrufe wirkungslos.
    const session = thread.bind()
    let streamCompleted = false
    // Vor dem äußeren `try`: nur so kann der äußere `catch` entscheiden, ob die Live-Runde
    // verworfen werden darf — ein `done` ist eine abgeschlossene Antwort und bleibt stehen,
    // auch wenn der Fallback danach wirft (T-61-17).
    setShowComputeSummary(true)
    const sel = agePointOptions[selectedAgePointIndex] || null
    if (!sel) {
      setResp({ ok: false, error: 'Bitte Alterspunkt auswählen' })
      setLocalLoading(false)
      return
    }
    const toNumber = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null }
    const payload = {
      ...agePointsRequestPayload,
      target_year: toNumber(sel.year),
      target_month: toNumber(sel.mon),
      target_day: toNumber(sel.day),
      ...(normalizedAdditionalQuestion ? { additional_question: normalizedAdditionalQuestion } : {}),
    }
    // 68.1 D-04: Titel aus der Payload-Momentaufnahme — nach der sel-Prüfung, vor dem Stream.
    // Ein späterer Wechsel des Alterspunkt-Dropdowns setzt den Thread nicht zurück.
    thread.setTitleSource({
      contextType: 'age_points',
      personAId: agePointsRequestPayload.person_id,
      year: payload.target_year,
      month: payload.target_month,
      day: payload.target_day,
    })

    try {
      try {
        let streamedSummary = ''
        let metaData = null

        // D-03: die Erstantwort-Runde steht ab dem Absenden — mit Frage, wenn eine optionale
        // Zusatzfrage mitgeschickt wurde, sonst als Pending-Runde.
        if (normalizedAdditionalQuestion) {
          session.appendQuestion(normalizedAdditionalQuestion)
        } else {
          session.beginAnswer()
        }

        await streamInterpret('/age-points/stream', payload, {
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
            streamCompleted = true
            if (session.isLive()) setResp(prev => {
              const baseData = prev?.data || metaData || {}
              return { ok: true, data: { ...baseData, summary: streamedSummary } }
            })
          },
          onSaved: (id) => { if (session.isLive()) setActiveInterpretationId(id) },
        })
      } catch (streamErr) {
        // Kontext gewechselt: Fallback und Anzeige gehören zu einem anderen Klick.
        if (!session.isLive()) return
        // D-08/UI-SPEC § 4: der Stream ist ohne `done` gescheitert — erst der nicht-streamende
        // Fallback. Die Live-Runde bleibt so lange sichtbar; verworfen wird sie erst, wenn
        // auch der Fallback scheitert (oder selbst wirft, siehe äußerer `catch`).
        const r = await post('/age-points', payload)
        const data = await r.json()
        if (!session.isLive()) return
        if (!r.ok) {
          // Kein generischer Client-Text als `error`: nur ein brauchbares Detail oder die
          // deutsche Standardmeldung der Fehlerklasse, sonst zeigte der globale Kasten
          // Browser-Rauschen (G1). Der Fallback ist selbst rate-limitiert: `429` trägt wie die
          // Stream-Pfade die Kontingent-Meldung plus Wiederfreigabezeit aus `Retry-After` (D-09/D-14).
          setResp({
            ok: false,
            status: r.status,
            retryAfterSeconds: readRetryAfterSeconds(r.headers),
            data,
            error: isUsableDetail(data?.detail)
              ? data.detail
              : (r.status === 429 ? STREAM_TEXT.standard429 : standardDetail(ERROR_KIND.HTTP, r.status)),
          })
          // Keine leere Runde mit „keine Antwort gespeichert" für eine nie gespeicherte
          // Auswertung — eine bereits mit `done` beendete Antwort bleibt stehen.
          if (!streamCompleted) session.discard()
        } else {
          setResp({ ok: true, status: r.status, data })
          // Pitfall 5: der nicht-streamende Fallback schreibt seine Antwort in den Thread —
          // `endAnswer` legt die Runde bei Bedarf an, sodass genau eine Runde sichtbar wird.
          session.endAnswer(data.summary || data.summary_html || '')
        }
      }
    } catch (e) {
      if (!session.isLive()) return
      // Auch ein Wurf aus dem Fallback (`post` bei Netzabbruch, `r.json()` bei nicht-JSON-Antwort)
      // endet hier: die Live-Runde bleibt nie `pending`/`streaming` (D-08, T-61-17). Nur ein
      // klassifizierter Fehler trägt eine Meldung (G1).
      setResp({
        ok: false,
        status: e?.status ?? null,
        retryAfterSeconds: e?.retryAfterSeconds ?? null,
        error: typeof e?.kind === 'string' ? e.message : '',
      })
      if (!streamCompleted) session.discard()
    } finally {
      setLocalLoading(false)
    }
  }, [
    additionalQuestion, currentFollowup, maxFollowupsReached,
    agePointOptions, selectedAgePointIndex, agePointsRequestPayload, activeInterpretationId, submitFollowup,
    thread.reset, thread.setTitleSource, thread.bind,
  ])

  const handleHistoryLoad = (interp) => {
    setActiveInterpretationId(interp.id)
    // Thread-Pfad: die Runden entstehen aus `role` + `position`; kein String-Aufbau und keine
    // Vorbefüllung des optionalen Feldes (D-01/D-02).
    thread.initFromHistory(interp.messages, titleSourceFromInterpretation(interp))
    // Veralteten Erstantwort-Fehler verwerfen (sonst alter Fehlerkasten + zweiter Upsell-Link, D-15).
    setResp((prev) => (prev && prev.ok === false ? null : prev))
    setShowComputeSummary(true)
    setCurrentFollowup('')
    if (interp.interp_year && interp.interp_month && interp.interp_day) {
      const idx = agePointOptions.findIndex(ap =>
        Number(ap.year) === interp.interp_year &&
        Number(ap.mon) === interp.interp_month &&
        Number(ap.day) === interp.interp_day
      )
      if (idx !== -1) { setSelectedAgePointIndex(idx); setUserSelectedAgePoint(true) }
    }
  }

  const chartChildren = apMarker && Number.isFinite(apMarker.xPercent) && Number.isFinite(apMarker.yPercent) ? (
    <img
      src={apiUrl('/age-points/ap-graphic')}
      alt="Alterspunkt Marker"
      style={{
        position: 'absolute',
        left: `${apMarker.xPercent}%`,
        top: `${apMarker.yPercent}%`,
        width: isNarrow ? 12 : 26,
        height: isNarrow ? 12 : 26,
        transform: `translate(-50%, -50%) rotate(${(Number.isFinite(apMarker.drawDegree) ? apMarker.drawDegree + 180 + AP_MARKER_ROTATION_OFFSET : 0)}deg)`,
        transformOrigin: '50% 50%',
        pointerEvents: 'none',
      }}
    />
  ) : null

  // Die eine Quelle der Erstfehler-Meldung (D-09): Detail bzw. Standardmeldung der Fehlerart,
  // bei `429` plus Wiederfreigabezeile. `summaryErrorStatus` trägt den HTTP-Status getrennt,
  // damit `InterpretationThread` den einen Upsell-Slot der Erstantwort ableiten kann (D-15).
  const summaryError = formatStreamErrorMessage(resp)
  const summaryErrorStatus = resp && resp.ok === false ? (resp.status ?? null) : null

  const pageState = {
    ...hookState,
    loading: localLoading || chartLoading || hookState.loading,
    chartImage,
    imageLoading: chartLoading,
    imageError: chartError,
    showSummary: showComputeSummary,
    setShowSummary: setShowComputeSummary,
    summaryError,
    summaryErrorStatus,
  }

  return (
    <InterpretationPage
      title="Age Points"
      wikiPageName="Alterspunkte"
      wikiOriginPage="agepoints"
      wikiOriginLabel="Alterspunkte"
      historyContextType="age_points"
      interpretButtonLabel="Alterspunkte berechnen"
      chartLoadingMessage="Alterspunkt-Chart wird gerendert…"
      chartFallbackMessage="Wähle links einen Alterspunkt aus, um das Chart rechts anzuzeigen."
      onInterpret={fetchAgePoints}
      onHistoryLoad={handleHistoryLoad}
      chartTitle="Alterspunkt Chart"
      chartMarginTop={-156}
      chartMinHeight={420}
      chartChildren={chartChildren}
      chartType="age_points"
      chartDataPayload={agePointsChartDataPayload}
      chartMatchesAnswer={chartMatchesAnswer}
      questionPlaceholder="Optional: Welche zusätzliche Frage soll die KI zu diesem Alterspunkt beantworten?"
      state={pageState}
    >
      <label><b>Alterspunkte</b></label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 8 }}>
        {agePointOptions.length > 0 ? (
          <select
            value={selectedAgePointIndex}
            onChange={e => { setSelectedAgePointIndex(Number(e.target.value)); setUserSelectedAgePoint(true) }}
            disabled={agePointsLoading}
            style={{ flex: '1 1 220px', minWidth: 220, maxWidth: 400, padding: '4px 8px' }}
          >
            {agePointOptions.map((point, idx) => (
              <option key={`age-point-${idx}`} value={idx}>{formatAgePointLabel(point)}</option>
            ))}
          </select>
        ) : (
          <select disabled style={{ flex: '1 1 220px', minWidth: 220, maxWidth: 400, padding: '4px 8px' }}>
            <option>{agePointsLoading ? 'Lade Alterspunkte…' : 'Keine Alterspunkte verfügbar'}</option>
          </select>
        )}
      </div>
      {agePointsError && <ErrorMessage message={agePointsError} />}
      <p style={{ marginTop: 0, marginBottom: 8, visibility: agePointLabel && chartImage ? 'visible' : 'hidden' }}><strong>Alterspunkt:</strong> {agePointLabel || ' '}</p>
    </InterpretationPage>
  )
}
