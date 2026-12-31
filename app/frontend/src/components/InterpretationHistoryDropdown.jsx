import React, { useState, useEffect, useCallback } from 'react'
import { useInterpretations } from '../hooks/useInterpretations'
import { COMPOSER_TEXT } from '../utils/streamErrors'

/**
 * InterpretationHistoryDropdown - Dropdown for selecting a past interpretation session above the optional question textarea
 * @component
 * @param {Object} props - Component props
 * @param {string} props.contextType - Context type for filtering interpretations (e.g. "planets" | "houses")
 * @param {number|null} props.userPersonsId - Person filter (null = own profile)
 * @param {Function} props.onLoad - Callback called with the full interpretation object when "Auswertung anzeigen" is clicked
 * @param {Function} [props.onClear] - Optional callback when selection is cleared
 * @param {number} [props.refreshToken] - Increment to trigger a list refresh (e.g. after a new session was saved)
 * @param {boolean} [props.yearOnly=false] - If true, only display year in date format
 * @param {number} [props.selectedInterpretationId] - Pre-selected interpretation ID
 * @param {boolean} [props.locked=false] - Sperrt Select und „Auswertung anzeigen“ und zeigt den Grund (D-18)
 * @param {string} [props.timeZone] - Zone für gespeicherte UTC-Stichtage (Combin-Transite); ohne Angabe Browser-Zone
 * @returns {JSX.Element|null} Rendered dropdown, or null if no interpretations exist
 */
export default function InterpretationHistoryDropdown({
  contextType,
  userPersonsId,
  onLoad,
  onClear,
  refreshToken,
  yearOnly = false,
  selectedInterpretationId,
  locked = false,
  timeZone,
}) {
  const { interpretations, loadingList, listInterpretations, loadInterpretation } = useInterpretations()
  const [selectedId, setSelectedId] = useState('')
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(() => {
    listInterpretations(contextType, userPersonsId)
  }, [contextType, userPersonsId, listInterpretations])

  useEffect(() => {
    refresh()
  }, [refresh])

  // Refresh when a new session was saved or deleted (refreshToken changes)
  useEffect(() => {
    if (refreshToken !== undefined) refresh()
  }, [refreshToken]) // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-select when selectedInterpretationId is set and the item is in the list; reset when null
  useEffect(() => {
    if (!selectedInterpretationId) {
      setSelectedId('')
      return
    }
    const exists = interpretations.some((item) => item.id === selectedInterpretationId)
    if (exists) setSelectedId(String(selectedInterpretationId))
  }, [selectedInterpretationId, interpretations])

  const formatDate = (item) => {
    // D-16: Combin-Stichtage sind in UTC gespeichert und werden für die Anzeige in die
    // Zone von Person A umgerechnet (Datum **und** Uhrzeit, Ausgabe nur als Datum).
    if (item.context_type === 'combin_transits' && item.interp_year && item.interp_month && item.interp_day) {
      const d = new Date(Date.UTC(
        item.interp_year,
        item.interp_month - 1,
        item.interp_day,
        item.interp_hour ?? 0,
        item.interp_minute ?? 0
      ))
      return d.toLocaleDateString('de-DE', { timeZone })
    }
    if (yearOnly) {
      return item.interp_year ? String(item.interp_year) : ''
    }
    if (item.interp_year && item.interp_month && item.interp_day) {
      const d = new Date(item.interp_year, item.interp_month - 1, item.interp_day)
      return d.toLocaleDateString('de-DE')
    }
    try { return new Date(item.created).toLocaleDateString('de-DE') } catch (_) { return '' }
  }

  const formatLabel = (item) => {
    const date = formatDate(item)
    if (item.context_type === 'synastry') {
      const person1 = item.user_person_name || item.user_person?.name || 'Unbekannte Person'
      const person2 = item.user_person_2_name || item.user_person_2?.name || 'Unbekannte Person'
      const mode = item.comparison_mode === 'hh' ? 'Häuser' : 'Radix'
      return `${date} · ${person1} + ${person2} (${mode})`
    }
    if (item.context_type === 'combin_transits') {
      const person1 = item.user_person_name || item.user_person?.name || 'Unbekannte Person'
      const person2 = item.user_person_2_name || item.user_person_2?.name || 'Unbekannte Person'
      return `Combin-Transite ${person1} & ${person2}, ${date}`
    }
    let question = 'keine optionale Zusatzfrage'
    if (item.first_question && item.first_question.trim()) {
      const q = item.first_question.trim()
      question = q.length > 40 ? q.slice(0, 40) + '…' : q
    }
    return `${date} · ${question}`
  }

  const handleLoad = async () => {
    if (!selectedId) return
    setLoading(true)
    try {
      const interp = await loadInterpretation(Number(selectedId))
      if (interp && onLoad) onLoad(interp)
    } finally {
      setLoading(false)
    }
  }

  if (!loadingList && interpretations.length === 0) {
    return (
      <div style={{ marginBottom: 10 }}>
        <label style={{ display: 'block', marginBottom: 4 }}><b>Historie:</b></label>
        <div style={{ fontSize: 12, color: '#888' }}>Noch keine Auswertungen vorhanden.</div>
      </div>
    )
  }

  return (
    <div style={{ marginBottom: 10 }}>
      <label style={{ display: 'block', marginBottom: 4 }}><b>Historie:</b></label>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <select
        value={selectedId}
        onChange={(e) => {
          const val = e.target.value
          setSelectedId(val)
          if (!val && onClear) onClear()
        }}
        style={{
          flex: 1,
          fontSize: 12,
          padding: '4px 6px',
          borderRadius: 4,
          border: '1px solid #ccc',
          color: selectedId ? '#1a2a3a' : '#888',
          minWidth: 0,
          maxWidth: '100%',
        }}
        disabled={loadingList || locked}
        aria-describedby={locked ? 'interp-history-lock' : undefined}
      >
        <option value="">
          {loadingList ? 'Lade…' : '— Frühere Auswertung wählen —'}
        </option>
        {interpretations.map((item) => (
          <option key={item.id} value={item.id}>
            {formatLabel(item)}
          </option>
        ))}
      </select>
      <button
        onClick={handleLoad}
        disabled={!selectedId || loading || locked}
        style={{
          fontSize: 12,
          padding: '4px 10px',
          cursor: selectedId && !loading && !locked ? 'pointer' : 'default',
          borderRadius: 4,
          border: '1px solid #b0c4de',
          background: selectedId ? '#e8f0fe' : '#f0f0f0',
          color: selectedId ? '#1a2a3a' : '#999',
          whiteSpace: 'nowrap',
          flexShrink: 0,
        }}
      >
        {loading ? 'Lade…' : 'Auswertung anzeigen'}
      </button>
      </div>
      {/* D-18/62.1-D-11: Grund der Sperre, direkt unter der Select-Zeile. Die Zeile steht ab hier
          **immer** im DOM (der Leerzustand-`return` oben bleibt die einzige Ausnahme: ohne
          Einträge gibt es nichts zu sperren). Sie behält ihre Höhe — nur die Sichtbarkeit wechselt
          über `data-visible`; ein ein-/ausgehängtes Element verschob das Dokument bei jedem Senden
          um die Umbruchhöhe des Satzes (46 px bei Desktop-Spaltenbreite). `aria-hidden` im freien
          Zustand, weil der Text die Sperre erklärt und nicht als stehender Inhalt vorgelesen
          werden soll; `aria-describedby` am `<select>` bleibt an `locked` gebunden. Keine zweite
          Live-Region. */}
      <p
        className="interp-history-lock"
        id="interp-history-lock"
        data-testid="interp-history-lock"
        data-visible={locked ? 'true' : 'false'}
        aria-hidden={locked ? undefined : 'true'}
      >
        {COMPOSER_TEXT.historyLock}
      </p>
    </div>
  )
}
