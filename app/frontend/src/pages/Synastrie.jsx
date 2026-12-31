import React, { useEffect, useRef, useCallback, useState, useMemo } from 'react'
import { useInterpretationPage } from '../hooks/useInterpretationPage'
import { useSynastrySelection } from '../contexts/SynastrySelectionContext'
import { normalizeAdditionalQuestion } from '../utils/aiPrompt'
import { titleSourceFromInterpretation } from '../utils/interpretationTitle'
import InterpretationPage from '../components/InterpretationPage'
import PersonSelector from '../components/PersonSelector'
import SynastrieControls from '../components/SynastrieControls'

export default function Synastrie() {
  // Wie Horoskop und Mondknoten: Umschalter und alle fünf Reset-Stellen in einem Schnitt.
  const state = useInterpretationPage({
    graphicEndpoint: '/synastry/graphic',
    cacheKeyPrefix: 'synastry',
  })

  const selectionA = useSynastrySelection('A')
  const selectionB = useSynastrySelection('B')
  const selectedPersonA = selectionA.selectedPerson
  const selectedPersonB = selectionB.selectedPerson

  const [comparisonMode, setComparisonMode] = useState('hh')
  const [samePersonWarning, setSamePersonWarning] = useState(false)
  const isLoadingHistoryRef = useRef(false)
  const [historyLoadingClearToken, setHistoryLoadingClearToken] = useState(0)

  const {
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

  const currentPayload = useMemo(() => {
    const a = selectedPersonA || profile || {}
    const b = selectedPersonB || profile || {}
    return {
      person_a_id: selectedPersonA?.id ?? null,
      person_a_name: selectedPersonA?.name || profile?.name || localStorage.getItem('username') || 'Person A',
      person_a_year: a.birth_year ?? 0,
      person_a_month: a.birth_month ?? 1,
      person_a_day: a.birth_day ?? 1,
      person_a_hour: a.birth_hour ?? 12,
      person_a_minute: a.birth_minute ?? 0,
      person_a_second: a.birth_second ?? 0,
      person_a_timezone: a.birth_timezone ?? null,
      person_a_latitude: a.birth_latitude ?? 0,
      person_a_longitude: a.birth_longitude ?? 0,
      person_b_id: selectedPersonB?.id ?? null,
      person_b_name: selectedPersonB?.name || 'Person B',
      person_b_year: b.birth_year ?? 0,
      person_b_month: b.birth_month ?? 1,
      person_b_day: b.birth_day ?? 1,
      person_b_hour: b.birth_hour ?? 12,
      person_b_minute: b.birth_minute ?? 0,
      person_b_second: b.birth_second ?? 0,
      person_b_timezone: b.birth_timezone ?? null,
      person_b_latitude: b.birth_latitude ?? 0,
      person_b_longitude: b.birth_longitude ?? 0,
      comparison_mode: comparisonMode,
    }
  }, [selectedPersonA, selectedPersonB, comparisonMode, profile])

  // Eigener, schlanker Payload für das Chart-Daten-Kästchen (CHART-01): der Endpunkt liest die
  // Geburtsdaten selbst aus `user_persons`. Der Modus gehört dazu, damit ein Wechsel zwischen
  // Häuser- und Radixvergleich den Kasten schließt (D-06).
  const synastryChartDataPayload = useMemo(() => ({
    person_a_id: selectedPersonA?.id ?? null,
    person_b_id: selectedPersonB?.id ?? null,
    comparison_mode: comparisonMode,
    person_a_name: currentPayload.person_a_name,
    person_b_name: currentPayload.person_b_name,
  }), [
    selectedPersonA?.id,
    selectedPersonB?.id,
    comparisonMode,
    currentPayload.person_a_name,
    currentPayload.person_b_name,
  ])

  useEffect(() => {
    if (selectedPersonA?.id && selectedPersonB?.id && selectedPersonA.id === selectedPersonB.id) {
      setSamePersonWarning(true)
    } else {
      setSamePersonWarning(false)
    }
  }, [selectedPersonA?.id, selectedPersonB?.id])

  useEffect(() => {
    const data = selectedPersonA || profile
    if (!data) return
    if (data?.birth_latitude != null) state.setLatitude(data.birth_latitude)
    if (data?.birth_longitude != null) state.setLongitude(data.birth_longitude)
    if (data?.birth_year) {
      const y = data.birth_year || 0
      const m = data.birth_month || 1
      const d = data.birth_day || 1
      const hh = data.birth_hour || 0
      const mm = data.birth_minute || 0
      const ss = data.birth_second || 0
      state.setYear(y); state.setMonth(m); state.setDay(d)
      state.setHour(hh); state.setMinute(mm); state.setSecond(ss)
      state.setDatetimeLocal(
        `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
      )
    }
    if (data?.birth_timezone) state.setTimezone(data.birth_timezone)
    if (!isLoadingHistoryRef.current) {
      setActiveInterpretationId(null)
      thread.reset()
      setShowSummary(false)
      setAdditionalQuestion('')
      setCurrentFollowup('')
    }
  }, [profile, selectedPersonA, thread.reset])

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
    if (!isLoadingHistoryRef.current) {
      setShowSummary(false)
      setCurrentFollowup('')
      // Ein Wechsel von Person oder Vergleichsmodus beginnt eine neue Auswertung. Ohne diesen
      // Reset blieb activeInterpretationId gesetzt und der nächste Klick lief als Folgefrage
      // (ohne Frage: Abbruch) — sichtbar blieb die alte Antwort.
      setActiveInterpretationId(null)
      thread.reset()
    }
    try { if (previousUrl) URL.revokeObjectURL(previousUrl) } catch (_) { }
  }, [selectedPersonA?.id, selectedPersonB?.id, comparisonMode, profile?.id, thread.reset])

  useEffect(() => {
    if (!selectedPersonA && !authInitialized) return
    if (!selectedPersonA && !profile?.birth_year) return

    const idsPayload = {
      person_a_id: selectedPersonA?.id ?? null,
      person_a_name: selectedPersonA?.name || profile?.name || localStorage.getItem('username') || 'Person A',
      person_b_id: selectedPersonB?.id ?? null,
      person_b_name: selectedPersonB?.name || 'Person B',
      comparison_mode: comparisonMode,
    }

    const size = computeGraphicSize()
    const key = computeCacheKey(idsPayload, size)
    const cached = chartCacheRef.current.get(key)
    if (cached) {
      state.setImageError('')
      displayChartBlob(cached.blob)
      activeChartCacheKeyRef.current = key
    } else {
      if (!isLoadingHistoryRef.current) {
        thread.reset()
      }
      setChartImage(null)
      fetchGraphic(idsPayload)
    }
  }, [authInitialized, selectedPersonA, selectedPersonB, comparisonMode, computeCacheKey, computeGraphicSize, displayChartBlob, fetchGraphic, chartCacheRef, activeChartCacheKeyRef, isLoadingHistoryRef, thread.reset])

  useEffect(() => {
    if (!isLoadingHistoryRef.current) {
      setShowSummary(false)
      setCurrentFollowup('')
      thread.reset()
    }
  }, [comparisonMode, thread.reset])

  useEffect(() => {
    if (historyLoadingClearToken > 0) {
      isLoadingHistoryRef.current = false
    }
  }, [historyLoadingClearToken])

  // Ohne geladene Auswertung (Personen- oder Moduswechsel, Leeren, Löschen) gilt für Person B
  // wieder die normale Vorauswahl.
  const setOwnProfileAsB = selectionB.setOwnProfileAsB
  useEffect(() => {
    if (activeInterpretationId === null) setOwnProfileAsB(false)
  }, [activeInterpretationId, setOwnProfileAsB])

  const handleInterpret = useCallback(async () => {
    const idsPayload = {
      person_a_id: selectedPersonA?.id ?? null,
      person_a_name: selectedPersonA?.name || profile?.name || localStorage.getItem('username') || 'Person A',
      person_b_id: selectedPersonB?.id ?? null,
      person_b_name: selectedPersonB?.name || 'Person B',
      comparison_mode: comparisonMode,
    }

    const reqSize = computeGraphicSize()
    const cacheKey = computeCacheKey(idsPayload, reqSize)
    const cachedGraphic = chartCacheRef.current.get(cacheKey)
    const hasCurrentGraphic = !!chartImage && activeChartCacheKeyRef.current === cacheKey
    const normalizedAdditionalQuestion = normalizeAdditionalQuestion(additionalQuestion)

    if (activeInterpretationId) {
      const normalizedFollowup = normalizeAdditionalQuestion(currentFollowup)
      if (!normalizedFollowup || maxFollowupsReached) return

      setShowSummary(true)

      // Kein Pending-Block für Zusatzfragen (UI-SPEC § 2). D-04: die Runde entsteht vor dem
      // POST, ein Followup-Fehler erscheint ausschließlich in dieser Runde (seit 61-01) — der
      // globale Kasten bleibt der Erstantwort vorbehalten.
      await submitFollowup(activeInterpretationId, normalizedFollowup, { thread })
      return
    }

    if (samePersonWarning) return

    setResp(null)
    setImageError('')
    thread.reset()
    // 68.1 D-04: Titel aus derselben Payload-Momentaufnahme wie der Stream-Request.
    thread.setTitleSource({
      contextType: 'synastry',
      personAId: idsPayload.person_a_id,
      personBId: idsPayload.person_b_id,
      comparisonMode: idsPayload.comparison_mode,
    })
    // Der Stream gehört zum Kontext dieses Klicks: nach einem Personenwechsel, Logout oder
    // dem Laden einer anderen Auswertung sind seine Rückrufe wirkungslos.
    const session = thread.bind()
    setShowSummary(true)

    const payload = normalizedAdditionalQuestion
      ? { ...idsPayload, additional_question: normalizedAdditionalQuestion }
      : idsPayload

    if (!cachedGraphic && !hasCurrentGraphic) {
      const previousUrl = imageUrlRef.current
      setChartImage(null)
      imageUrlRef.current = null
      activeChartCacheKeyRef.current = null
      try { if (previousUrl) URL.revokeObjectURL(previousUrl) } catch (_) {}
    }

    // D-03: Erstantwort-Runde ab dem Absenden sichtbar.
    if (normalizedAdditionalQuestion) {
      session.appendQuestion(normalizedAdditionalQuestion)
    } else {
      session.beginAnswer()
    }

    await startStream('/synastry/stream', payload, {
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
      onSaved: (interpretationId) => { if (session.isLive()) setActiveInterpretationId(interpretationId) },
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
      if (!hasCurrentGraphic) displayChartBlob(postCached.blob)
      activeChartCacheKeyRef.current = cacheKey
    } else if (hasCurrentGraphic) {
      activeChartCacheKeyRef.current = cacheKey
    } else {
      await fetchGraphic(idsPayload)
    }
  }, [
    selectedPersonA, selectedPersonB, comparisonMode,
    computeGraphicSize, computeCacheKey, chartImage,
    activeChartCacheKeyRef, additionalQuestion, activeInterpretationId,
    currentFollowup, maxFollowupsReached, samePersonWarning,
    submitFollowup, startStream, chartCacheRef, imageUrlRef,
    displayChartBlob, fetchGraphic, setChartImage, setImageError,
    thread.reset, thread.setTitleSource, thread.bind,
  ])

  const handleHistoryLoad = async (interp) => {
    isLoadingHistoryRef.current = true
    setActiveInterpretationId(interp.id)
    if (interp.user_persons_id) {
      selectionA.selectPersonId(interp.user_persons_id)
    } else {
      selectionA.selectPersonId(null)
    }
    if (interp.interp_year) state.setYear(interp.interp_year)
    if (interp.interp_month) state.setMonth(interp.interp_month)
    if (interp.interp_day) state.setDay(interp.interp_day)
    if (interp.interp_hour != null) state.setHour(interp.interp_hour)
    if (interp.interp_minute != null) state.setMinute(interp.interp_minute)
    if (interp.location_latitude != null) state.setLatitude(interp.location_latitude)
    if (interp.location_longitude != null) state.setLongitude(interp.location_longitude)
    setComparisonMode(interp.comparison_mode || 'hh')
    // Ohne zweite Person wurde gegen das eigene Profil gerechnet: Die leere Wahl bleibt stehen,
    // sonst leert die Vorauswahl einer Person die gerade geladenen Runden wieder.
    selectionB.setOwnProfileAsB(!interp.user_person_id_2)
    if (interp.user_person_id_2) {
      selectionB.selectPersonId(interp.user_person_id_2)
    } else {
      selectionB.selectPersonId(null)
    }
    // Thread-Pfad: die Runden entstehen direkt aus `role` + `position`; kein String-Aufbau,
    // keine 100-ms-Verzögerung und keine Vorbefüllung des optionalen Feldes (D-01/D-02).
    thread.initFromHistory(interp.messages, titleSourceFromInterpretation(interp))
    // Veralteten Erstantwort-Fehler verwerfen (sonst alter Fehlerkasten + zweiter Upsell-Link, D-15).
    setResp((prev) => (prev && prev.ok === false ? null : prev))
    setShowSummary(true)
    setHistoryLoadingClearToken(t => t + 1)
    setCurrentFollowup('')
  }

  return (
    <InterpretationPage
      title="Synastrie"
      wikiPageName="Synastrie"
      wikiOriginPage="synastrie"
      wikiOriginLabel="Synastrie"
      historyContextType="synastry"
      interpretButtonLabel="Synastrie interpretieren"
      chartLoadingMessage="Synastrie wird gerendert…"
      chartFallbackMessage="Wähle zwei Personen aus, um das Vergleichs-Diagramm anzuzeigen und eine Partneranalyse zu erhalten."
      onInterpret={handleInterpret}
      onHistoryLoad={handleHistoryLoad}
      historyUserPersonsId={selectedPersonA?.id ?? null}
      hidePersonSelector
      interpretDisabled={(!selectedPersonA && !profile?.birth_year) || (!selectedPersonB && !profile?.birth_year) || samePersonWarning}
      chartMarginTop={-285}
      chartType="synastry"
      chartDataPayload={synastryChartDataPayload}
      state={state}
    >
      <PersonSelector label="Person A" helperText="Erste Person für den Vergleich wählen" index="A" labelColor="#1a56db" />
      <PersonSelector label="Person B" helperText="Zweite Person für den Vergleich wählen" index="B" labelColor="#9b1b30" hideOwnProfile showOwnProfileWhenNoFallback />
      <SynastrieControls
        comparisonMode={comparisonMode}
        onComparisonModeChange={setComparisonMode}
        isStreaming={state.isStreaming}
        personASelected={!!selectedPersonA}
        personBSelected={!!selectedPersonB}
        samePerson={samePersonWarning}
      />
    </InterpretationPage>
  )
}
