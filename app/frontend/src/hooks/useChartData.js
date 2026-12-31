/**
 * useChartData.js - Datenkästchen zu einem Chart (CHART-01, D-11…D-16)
 * @module useChartData
 * @description Lädt die einem gerenderten Chart zugrundeliegenden Daten erst beim ersten
 *              Öffnen und hält sie in einer modulweiten In-Memory-Map. `open`, `data`,
 *              `error` und `loading` sind aus dem aktuellen `cacheKey` **abgeleitet** (kein
 *              `useState`), damit beim Payload-Wechsel nie — auch nicht für ein gemaltes
 *              Frame — ein offener Kasten mit alten Daten neben einem neuen Chart steht (D-06).
 *              Die Abruf-Wirkung hängt ausschließlich am abgeleiteten `cacheKey`; den Payload
 *              liest sie über `payloadRef`, damit die Objekt-Identität des Aufrufers
 *              (Inline-Objekt statt `useMemo`) keinen Abort-Zyklus auslösen kann (WR-03).
 *              `loadForPrint` ist der zweite Zugriffsweg für den PDF-Ausdruck: er liefert die
 *              Daten auch bei geschlossenem Kasten (Cache-Treffer oder Nachladen), teilt sich
 *              denselben Cache und verändert den Kasten-Zustand nicht.
 *
 *              Phase 68 (alle Optionen sind Opt-in; ohne sie bleibt das Verhalten wie oben):
 *              - `cacheKeyExtra`: Zusatz nur im Cache-Schlüssel (z. B. Geburtsdaten-Signatur);
 *                der Request-Body bleibt der reine `payload` (T-68-06).
 *              - `immediate`: lädt auch bei geschlossenem Kasten (D-09).
 *              - `keepOpenOnChange`: Kasten bleibt beim Stichtagwechsel offen und schließt nur
 *                bei Wechsel von `resetKey`, leerem Schlüssel oder Logout (D-05).
 *              - `keepPreviousData`: alte Daten bleiben während des Nachladens als `data`
 *                verfügbar (`stale`), ein Fehler liefert `data = null` (D-05).
 *              - `structuredErrors`: `errorInfo` liefert `{kind, status, detail}` aus der
 *                API-Antwort statt nur eines Boolean-Fehlers (B-1).
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { postWithSignal } from '../services/api'
import { useLogoutCleanup } from '../utils/logoutCache'

/** Modulweiter Cache: ein Chart-Payload, ein Eintrag. Kein `sessionStorage`, kein `localStorage` (T-43.1-04). */
const _chartDataCache = new Map()

/**
 * Sitzungs-Generation des Caches: der Logout zählt sie hoch. Ein Druck-Abruf, der nach dem
 * Logout eintrifft, darf den geleerten Cache nicht mit Daten der vorigen Sitzung füllen
 * (T-Q261205-05) — der Kasten-Pfad kann das nicht, weil sein Effekt beim Schließen abbricht.
 */
let _chartDataGeneration = 0

/**
 * Zeitlimit des Druck-Abrufs. Das PDF-Popup bleibt leer, bis der Inhalt geschrieben ist; ein
 * hängender Chartdaten-Abruf darf den Druck nicht blockieren — danach wird ohne Tabellen gedruckt.
 */
const CHART_DATA_PRINT_TIMEOUT_MS = 8000

// Modulweit, nicht im Hook: `useLogoutCleanup` lauscht nur, solange eine Auswertungsseite
// gemountet ist, und `AuthContext.handleUnauthenticated` meldet sich ohne Seiten-Reload ab (D-13).
if (typeof window !== 'undefined') {
  window.addEventListener('astronexLogout', () => {
    _chartDataCache.clear()
    _chartDataGeneration += 1
  })
}

/**
 * @param {object} options
 * @param {string} [options.chartType] - Chart-Art für `/chart-data/{chart_type}`
 * @param {object} [options.payload] - Payload des gerenderten Charts
 * @param {string|number|null} [options.cacheKeyExtra] - Nur Schlüsselbestandteil, nie im Request-Body
 * @param {boolean} [options.immediate] - Auch ohne geöffneten Kasten laden
 * @param {boolean} [options.keepOpenOnChange] - Kasten beim Schlüsselwechsel offen halten
 * @param {string|null} [options.resetKey] - Änderung schließt den Kasten und leert Vordaten/Fehler
 * @param {boolean} [options.keepPreviousData] - Alte Daten während des Nachladens bereitstellen
 * @param {boolean} [options.structuredErrors] - `errorInfo` mit Art, Status und Detail liefern
 * @returns {{open: boolean, toggle: Function, close: Function, data: object|null,
 *            loading: boolean, error: boolean, errorInfo: {kind: 'http'|'network', status: number|null,
 *            detail: string|null}|null, stale: boolean, retry: Function,
 *            loadForPrint: () => Promise<object|null>}} `loadForPrint` löst nie ab: Chartdaten
 *            oder `null` (kein Payload, Fehler).
 */
export function useChartData({
  chartType,
  payload,
  cacheKeyExtra = null,
  immediate = false,
  keepOpenOnChange = false,
  resetKey = null,
  keepPreviousData = false,
  structuredErrors = false,
}) {
  const cacheKey = chartType && payload
    ? JSON.stringify(
      cacheKeyExtra != null
        ? { type: chartType, payload, extra: cacheKeyExtra }
        : { type: chartType, payload },
    )
    : null
  const [openKey, setOpenKey] = useState(null)
  const [isOpen, setIsOpen] = useState(false)
  const [failedKey, setFailedKey] = useState(null)
  const [errorInfo, setErrorInfo] = useState(null)
  const [, setLoadedCount] = useState(0)
  // Letzte gültige Daten eines offenen Kastens (D-05): bleiben beim Stichtagwechsel stehen,
  // bis die Antwort zum neuen Schlüssel da ist; Fehler, resetKey und Logout leeren sie.
  const previousDataRef = useRef(null)

  // Der Payload wird über eine Ref gelesen: `cacheKey` serialisiert `{ type, payload }`
  // bereits vollständig, also ist die Objekt-Identität des Payloads für den Abruf irrelevant.
  const payloadRef = useRef(payload)
  payloadRef.current = payload
  const chartTypeRef = useRef(chartType)
  chartTypeRef.current = chartType
  const structuredErrorsRef = useRef(structuredErrors)
  structuredErrorsRef.current = structuredErrors

  const open = cacheKey !== null && (keepOpenOnChange ? isOpen : openKey === cacheKey)
  const active = cacheKey !== null && (open || immediate)
  const current = active && _chartDataCache.has(cacheKey) ? _chartDataCache.get(cacheKey) : null
  const error = active && failedKey === cacheKey
  const loading = active && !current && !error
  const stale = Boolean(loading && !error && keepPreviousData && previousDataRef.current)
  const data = error || !active
    ? null
    : (current ?? (keepPreviousData ? previousDataRef.current : null))

  // D-05: Ein Personenwechsel (resetKey) schließt auch im `keepOpenOnChange`-Modus und leert
  // Vordaten und Fehler. Steht vor dem Effekt, der `previousDataRef` setzt, damit ein im selben
  // Render vorliegendes `current` des neuen Schlüssels Vorrang hat.
  useEffect(() => {
    setIsOpen(false)
    setFailedKey(null)
    setErrorInfo(null)
    previousDataRef.current = null
  }, [resetKey])

  // Ohne dieses Zurücksetzen öffnete die Rückkehr zum vorigen Payload den Kasten wieder.
  // Im `keepOpenOnChange`-Modus bleibt `isOpen` stehen; `failedKey`/`errorInfo` müssen trotzdem
  // fallen, sonst bliebe nach der Rückkehr zu einem zuvor fehlgeschlagenen Stichtag der alte
  // Fehler stehen und es würde nicht neu geladen.
  useEffect(() => {
    setOpenKey(null)
    setFailedKey(null)
    setErrorInfo(null)
  }, [cacheKey])

  // Wird der Schlüssel leer (z. B. kein gültiges Paar), schließt der Kasten auch im
  // `keepOpenOnChange`-Modus.
  useEffect(() => {
    if (keepOpenOnChange && cacheKey === null) setIsOpen(false)
  }, [cacheKey, keepOpenOnChange])

  // Gemerkte Vordaten nur setzen, sobald für den aktuellen Schlüssel Daten vorliegen.
  useEffect(() => {
    if (current) previousDataRef.current = current
  }, [current])

  useEffect(() => {
    if (!loading) return undefined
    const controller = new AbortController()
    const key = cacheKey
    postWithSignal(`/chart-data/${chartTypeRef.current}`, payloadRef.current, controller.signal)
      .then(async (resp) => {
        if (!resp.ok) {
          const err = new Error(`Chart-Daten: ${resp.status}`)
          if (structuredErrorsRef.current) {
            const body = await resp.json().catch(() => null)
            err.errorInfo = {
              kind: 'http',
              status: resp.status,
              detail: typeof body?.detail === 'string' ? body.detail : null,
            }
          }
          throw err
        }
        _chartDataCache.set(key, await resp.json())
        setLoadedCount((count) => count + 1)
      })
      .catch((err) => {
        if (err.name === 'AbortError') return
        setFailedKey(key)
        if (structuredErrorsRef.current) {
          setErrorInfo(err.errorInfo ?? { kind: 'network', status: null, detail: null })
        }
      })
    return () => controller.abort()
    // `chartType`, `payload` und `structuredErrors` stecken bereits im `cacheKey` bzw. werden
    // über Refs gelesen — sie hier erneut zu listen, hinge die Wirkung wieder an der
    // Objekt-Identität des Payloads (WR-03).
  }, [active, loading, cacheKey])

  const close = useCallback(() => {
    setOpenKey(null)
    setIsOpen(false)
  }, [])
  const toggle = useCallback(() => {
    setFailedKey(null)
    setErrorInfo(null)
    if (keepOpenOnChange) {
      if (cacheKey === null) return
      setIsOpen((currentOpen) => !currentOpen)
      return
    }
    setOpenKey((currentKey) => (currentKey === cacheKey ? null : cacheKey))
  }, [cacheKey, keepOpenOnChange])
  const retry = useCallback(() => {
    setFailedKey(null)
    setErrorInfo(null)
  }, [])

  // Druckpfad (Quick 261205-f08): `data` ist nur bei offenem Kasten gesetzt, der Druck braucht
  // die Daten aber auch bei geschlossenem. `openKey`/`failedKey` bleiben unberührt — der Druck
  // verändert den Kasten nicht. Ein Fehler druckt das PDF ohne Tabellen, deshalb nie werfend.
  const loadForPrint = useCallback(async () => {
    if (!cacheKey) return null
    const cached = _chartDataCache.get(cacheKey)
    if (cached) return cached
    const key = cacheKey
    const generation = _chartDataGeneration
    const controller = new AbortController()
    // Ein Abbruch nach dem Zeitlimit landet wie jeder Fehler im `catch` → `null`.
    const timer = setTimeout(() => controller.abort(), CHART_DATA_PRINT_TIMEOUT_MS)
    try {
      const resp = await postWithSignal(`/chart-data/${chartType}`, payloadRef.current, controller.signal)
      if (!resp.ok) return null
      const json = await resp.json()
      // Nach einem Logout nichts mehr in den Cache — der laufende Druck bekommt die Daten trotzdem.
      if (generation === _chartDataGeneration) {
        _chartDataCache.set(key, json)
        // Ein gleichzeitig offener, noch ladender Kasten rendert so sofort aus dem Cache; sein
        // eigener Abruf bricht über den Effekt-Cleanup ab.
        setLoadedCount((count) => count + 1)
      }
      return json
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }, [cacheKey, chartType])

  // Logout leert zusätzlich die sitzungsbezogenen Zwischenstände (D-05, T-68-04); die globale
  // Cache-Leerung im `astronexLogout`-Listener oben bleibt unverändert.
  const handleLogoutCleanup = useCallback(() => {
    setOpenKey(null)
    setIsOpen(false)
    setFailedKey(null)
    setErrorInfo(null)
    previousDataRef.current = null
  }, [])
  useLogoutCleanup(handleLogoutCleanup)

  return {
    open,
    toggle,
    close,
    data,
    loading,
    error,
    errorInfo: error ? errorInfo : null,
    stale,
    retry,
    loadForPrint,
  }
}
