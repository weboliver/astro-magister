import React, { useEffect, useRef, useCallback, useMemo } from 'react'
import { useInterpretationPage } from '../hooks/useInterpretationPage'
import { usePersonSelection } from '../contexts/PersonSelectionContext'
import { normalizeAdditionalQuestion } from '../utils/aiPrompt'
import InterpretationPage from '../components/InterpretationPage'

export default function Horoscope() {
  // Horoskop ist die erste Seite, die den Thread scharf schaltet — im selben Schnitt, in dem
  // Schreibpfad und alle vier Reset-Stellen migriert sind (60-02 Aufgabe 1).
  const state = useInterpretationPage({
    graphicEndpoint: '/horoscope/graphic',
    cacheKeyPrefix: 'horoscope',
  })

  const { selectedPerson } = usePersonSelection()

  const {
    year, month, day, hour, minute, second,
    timezone, latitude, longitude,
    profile, authInitialized,
    startStream, loading,
    resp, setResp,
    showSummary, setShowSummary, additionalQuestion, setAdditionalQuestion,
    activeInterpretationId, setActiveInterpretationId,
    chartImage, imageError, setImageError, setChartImage,
    displayChartBlob, computeGraphicSize, computeCacheKey,
    chartCacheRef, graphicAbortRef, activeChartCacheKeyRef, imageUrlRef,
    fetchGraphic,
    currentFollowup, setCurrentFollowup,
    submitFollowup, maxFollowupsReached,
    thread,
    hasInitializedSelectionResetRef,
  } = state

  const currentPayload = useMemo(() => ({
    person_id: selectedPerson?.id ?? null,
    year: parseInt(year, 10),
    month: parseInt(month, 10),
    day: parseInt(day, 10),
    hour: parseInt(hour, 10),
    minute: parseInt(minute, 10),
    second: parseInt(second, 10),
    timezone: timezone || null,
    latitude: parseFloat(latitude),
    longitude: parseFloat(longitude),
  }), [selectedPerson?.id, year, month, day, hour, minute, second, timezone, latitude, longitude])

  // Form population from selected person or profile
  useEffect(() => {
    const data = selectedPerson || profile
    if (!data) return
    if (data && data.birth_latitude !== undefined && data.birth_latitude !== null) state.setLatitude(data.birth_latitude)
    if (data && data.birth_longitude !== undefined && data.birth_longitude !== null) state.setLongitude(data.birth_longitude)
    if (data && data.birth_year) {
      const y = data.birth_year || 0
      const m = data.birth_month || 1
      const d = data.birth_day || 1
      const hh = data.birth_hour || 0
      const mm = data.birth_minute || 0
      const ss = data.birth_second || 0
      state.setYear(y); state.setMonth(m); state.setDay(d); state.setHour(hh); state.setMinute(mm); state.setSecond(ss)
      state.setDatetimeLocal(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`)
    }
    if (data && data.birth_timezone) {
      state.setTimezone(data.birth_timezone)
    }
    setActiveInterpretationId(null)
    thread.reset()
    setShowSummary(false)
    setAdditionalQuestion('')
    setCurrentFollowup('')
  }, [profile, selectedPerson, thread.reset])

  // Auto-fetch chart graphic when payload changes
  useEffect(() => {
    if (!selectedPerson && !authInitialized) return

    const size = computeGraphicSize()
    const sourcePerson = selectedPerson || profile
    if (sourcePerson) {
      if ((sourcePerson.birth_year && sourcePerson.birth_year !== currentPayload.year) ||
          (sourcePerson.birth_month && sourcePerson.birth_month !== currentPayload.month) ||
          (sourcePerson.birth_day && sourcePerson.birth_day !== currentPayload.day) ||
          (sourcePerson.birth_hour !== undefined && sourcePerson.birth_hour !== null && sourcePerson.birth_hour !== currentPayload.hour) ||
          (sourcePerson.birth_minute !== undefined && sourcePerson.birth_minute !== null && sourcePerson.birth_minute !== currentPayload.minute) ||
          (sourcePerson.birth_second !== undefined && sourcePerson.birth_second !== null && sourcePerson.birth_second !== currentPayload.second) ||
          (sourcePerson.birth_latitude !== undefined && sourcePerson.birth_latitude !== null && parseFloat(sourcePerson.birth_latitude) !== currentPayload.latitude) ||
          (sourcePerson.birth_longitude !== undefined && sourcePerson.birth_longitude !== null && parseFloat(sourcePerson.birth_longitude) !== currentPayload.longitude) ||
          (sourcePerson.birth_timezone && sourcePerson.birth_timezone !== currentPayload.timezone)) {
        return
      }
    }

    const key = computeCacheKey(currentPayload, size)
    const cached = chartCacheRef.current.get(key)
    if (cached) {
      state.setImageError('')
      displayChartBlob(cached.blob)
      activeChartCacheKeyRef.current = key
    } else {
      setChartImage(null)
      thread.reset()
      fetchGraphic(currentPayload)
    }
  }, [authInitialized, currentPayload, computeCacheKey, computeGraphicSize, displayChartBlob, profile, selectedPerson, fetchGraphic, chartCacheRef, activeChartCacheKeyRef, thread.reset])

  // Selection change: clear previous chart and interpretation state
  useEffect(() => {
    if (!hasInitializedSelectionResetRef.current) {
      hasInitializedSelectionResetRef.current = true
      return
    }
    const previousUrl = imageUrlRef.current
    imageUrlRef.current = null
    try { if (graphicAbortRef.current) graphicAbortRef.current.abort() } catch (e) { }
    graphicAbortRef.current = null
    setChartImage(null)
    activeChartCacheKeyRef.current = null
    setImageError('')
    thread.reset()
    setShowSummary(false)
    setCurrentFollowup('')
    try { if (previousUrl) URL.revokeObjectURL(previousUrl) } catch (_) { }
  }, [selectedPerson?.id, profile?.id, thread.reset])

  const handleInterpret = useCallback(async () => {
    const reqSize = computeGraphicSize()
    const cacheKey = computeCacheKey(currentPayload, reqSize)
    const cachedGraphic = chartCacheRef.current.get(cacheKey)
    const hasCurrentGraphic = !!chartImage && activeChartCacheKeyRef.current === cacheKey
    const normalizedAdditionalQuestion = normalizeAdditionalQuestion(additionalQuestion)

    if (activeInterpretationId) {
      const normalizedFollowup = normalizeAdditionalQuestion(currentFollowup)
      if (!normalizedFollowup || maxFollowupsReached) return

      setShowSummary(true)

      // D-01/D-04: die Runde entsteht vor dem POST und ein Fehler erscheint ausschließlich
      // in dieser Runde — der globale Kasten bleibt der Erstantwort vorbehalten.
      await submitFollowup(activeInterpretationId, normalizedFollowup, { thread })
      return
    }

    setResp(null)
    setImageError('')
    thread.reset()
    // 68.1 D-04: Titel aus derselben Payload-Momentaufnahme wie der Stream-Request; `null` ist
    // das eigene Profil (D-02).
    thread.setTitleSource({ contextType: 'horoscope', personAId: currentPayload.person_id })
    // Der Stream gehört zum Kontext dieses Klicks: nach einem Personenwechsel, Logout oder
    // dem Laden einer anderen Auswertung sind seine Rückrufe wirkungslos.
    const session = thread.bind()
    setShowSummary(true)

    const payload = normalizedAdditionalQuestion
      ? { ...currentPayload, additional_question: normalizedAdditionalQuestion }
      : currentPayload

    if (!cachedGraphic && !hasCurrentGraphic) {
      const previousUrl = imageUrlRef.current
      setChartImage(null)
      imageUrlRef.current = null
      activeChartCacheKeyRef.current = null
      try { if (previousUrl) URL.revokeObjectURL(previousUrl) } catch (_) {}
    }

    // D-03: die Erstantwort-Runde ist ab dem Absenden sichtbar — mit Frage, wenn eine optionale
    // Zusatzfrage mitgeschickt wurde, sonst als Pending-Runde.
    if (normalizedAdditionalQuestion) {
      session.appendQuestion(normalizedAdditionalQuestion)
    } else {
      session.beginAnswer()
    }

    await startStream('/horoscope/stream', payload, {
      onMeta: (metaData) => {
        if (session.isLive()) setResp({ ok: true, status: 200, data: metaData })
      },
      onStatus: () => session.markThinking(),
      onSummaryDelta: (content) => {
        session.appendDelta(content)
      },
      onDone: (fullSummary) => {
        session.endAnswer(fullSummary)
      },
      onSaved: (interpretationId) => {
        if (session.isLive()) setActiveInterpretationId(interpretationId)
      },
      onError: (err) => {
        if (!session.isLive()) return
        // Status mitgeben, damit `formatStreamErrorMessage` die `429`-Zeile bilden kann.
        setResp({
          ok: false,
          status: err.status ?? null,
          retryAfterSeconds: err.retryAfterSeconds ?? null,
          error: err.message,
        })
        // D-08: jeder Erstfehler verwirft die Live-Runde — auch mit Teiltext. Ohne `done` kommt
        // kein `saved`, also gibt es keine Session-ID, an der Teiltext oder „Erneut senden“
        // hängen könnte. Der globale Kasten und der Interpretieren-Knopf sind der Retry; die
        // optionale Frage bleibt im Feld, Chart und Formular bleiben stehen.
        session.discard()
      },
    })

    // Kontext gewechselt: keine Grafik des alten Kontexts mehr nachladen oder anzeigen.
    if (!session.isLive()) return

    const postCached = chartCacheRef.current.get(cacheKey)
    if (postCached) {
      if (!hasCurrentGraphic) {
        displayChartBlob(postCached.blob)
      }
      activeChartCacheKeyRef.current = cacheKey
    } else if (hasCurrentGraphic) {
      activeChartCacheKeyRef.current = cacheKey
    } else {
      await fetchGraphic(payload)
    }
  }, [
    currentPayload, computeGraphicSize, computeCacheKey, chartImage,
    activeChartCacheKeyRef, additionalQuestion, activeInterpretationId,
    currentFollowup, maxFollowupsReached,
    submitFollowup, startStream, chartCacheRef, imageUrlRef,
    displayChartBlob, fetchGraphic, setChartImage, setImageError,
    thread.reset, thread.setTitleSource, thread.bind,
  ])

  return (
    <InterpretationPage
      title="Horoskop"
      wikiPageName="Horoskop"
      wikiOriginPage="horoscope"
      wikiOriginLabel="Horoskop"
      historyContextType="horoscope"
      interpretButtonLabel="Horoskop interpretieren"
      interpretButtonLoadingLabel=""
      chartLoadingMessage="Horoskop wird gerendert…"
      chartFallbackMessage="Klicke auf «Horoskop interpretieren», um das Chart rechts neben dem Formular anzuzeigen und eine Auswertung zu erhalten."
      onInterpret={handleInterpret}
      state={state}
      chartType="horoscope"
      chartDataPayload={currentPayload}
    />
  )
}
