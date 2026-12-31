/**
 * useInterpretationThread.js - Runden-State einer Auswertung (CHAT-02, CHAT-03)
 * @module useInterpretationThread
 * @description Hält die Rundenliste, die Titelquelle der Antwort (`titleSource`, 68.1 D-04) und
 *              bietet genau acht Mutatoren. `cachedSummary`, `followupCount` und
 *              `maxFollowupsReached` sind abgeleitet statt eigener State — eine Wahrheit über
 *              eine Runde, kein zweiter Zähler. `initFromHistory(messages, titleSource)` setzt
 *              Runden und Titelquelle gemeinsam; `reset()` leert beides, `clear()`/`discard()`
 *              und `dropLastRound` leeren nur Runden. Die Mutatoren sind stabile
 *              `useCallback`-Referenzen mit leerem Abhängigkeitsarray, damit Effekte, Memos und
 *              Reset-Blöcke an ihre Identität binden können; das Rückgabeobjekt selbst ist
 *              bewusst nicht memoisiert (House-Style: `useChartData` gibt ebenfalls ein
 *              Objektliteral zurück). In Abhängigkeitsarrays steht deshalb ausschließlich eine
 *              einzelne Mutator-Referenz (`thread.reset`, …), nie `thread` als Ganzes.
 *
 *              Generations-Sperre: `reset()` und `initFromHistory()` beginnen einen neuen
 *              Anzeigekontext (Personenwechsel, Logout, geladene Auswertung, Leeren). Ein Stream
 *              holt sich beim Start mit `bind()` eine an den aktuellen Kontext gebundene Sitzung;
 *              deren Mutatoren sind wirkungslos, sobald der Kontext gewechselt hat. Ein noch
 *              laufender Stream kann so weder eine fremde Antwort anlegen noch die letzte
 *              gespeicherte Runde überschreiben noch den neuen Thread leeren.
 *
 *              Rundenzustand: `streaming` bleibt das Feld des Live-Pfads; `failRound` setzt
 *              zusätzlich `status` (`error`/`aborted`) und `error: { kind, detail, status }`.
 *              Geladene Runden tragen kein `status` — der Renderer leitet `done` ab.
 *
 *              Rundenart (62-WR-01/D-11): `appendQuestion(text, kind)` nimmt die Art vom
 *              Absendeort; der Followup-Pfad übergibt `'followup'`, geladene History kommt aus
 *              `buildRounds`. `followupCount` zählt Runden mit `kind === 'followup'` und ist
 *              damit unabhängig davon, ob eine Erstantwort davor steht.
 */

import { useState, useMemo, useCallback, useRef } from 'react'
import { buildRounds } from '../utils/buildRounds'
import { ERROR_KIND } from '../utils/streamErrors'

/** Obergrenze der Zusatzfragen je Auswertung — die Erstantwort zählt nicht mit. */
const MAX_FOLLOWUPS = 10

/** Legt die erste, noch leere Runde an (Erstantwort-Stream ohne vorherige Frage). */
function createPendingRound() {
  return { n: 1, position: null, kind: 'initial', question: '', answer: '', streaming: true, thinking: false }
}

export function useInterpretationThread() {
  const [rounds, setRounds] = useState([])
  // Antwort-Momentaufnahme des Titels (68.1 D-04): wird beim Absenden bzw. beim Laden aus dem
  // Verlauf gesetzt und bleibt unabhängig vom Formularzustand stehen.
  const [titleSource, setTitleSource] = useState(null)
  // Zählt Kontextwechsel. Ein Ref, kein State: der Wechsel selbst braucht keinen Render.
  const generationRef = useRef(0)

  const initFromHistory = useCallback((messages, initialTitleSource = null) => {
    generationRef.current += 1
    setRounds(buildRounds(messages))
    setTitleSource(initialTitleSource)
  }, [])

  // Leert die Liste, ohne den Kontext zu wechseln — für eine Sitzung, die ihre eigene
  // Live-Runde verwirft (Fehler ohne empfangene Antwort). Verwirft ALLE Runden; für eine
  // einzelne optimistische Zusatzrunde ist `dropLastRound` zuständig.
  const clear = useCallback(() => setRounds((prev) => (prev.length === 0 ? prev : [])), [])

  // Referenziell idempotent: bei leerem Thread kommt dieselbe Array-Referenz zurück, React
  // bricht den Render ab. Ein Effekt, der `reset()` bei jedem Lauf ruft, kann damit keine
  // Render-Schleife auslösen (StrictMode-fest).
  const reset = useCallback(() => {
    generationRef.current += 1
    clear()
    setTitleSource(null)
  }, [clear])

  /**
   * Legt eine neue Runde an. `kind` kommt vom Absendeort: der Followup-Pfad übergibt
   * `'followup'` (62-WR-01/D-11), weil eine Zusatzfrage aus der Composer-only-Karte keine
   * Erstantwort vor sich hat und `prev.length` dort 0 ist. Ohne Angabe bleibt die bisherige
   * Ableitung aus der Länge der Standard (Erst-Stream → `initial`).
   * @param {string} text - Fragetext
   * @param {'initial'|'followup'} [kind] - Rundenart; ohne Wert aus der Listenlänge abgeleitet
   */
  const appendQuestion = useCallback((text, kind) => {
    setRounds((prev) => [
      ...prev,
      {
        n: prev.length + 1,
        position: null,
        kind: kind ?? (prev.length === 0 ? 'initial' : 'followup'),
        question: text ?? '',
        answer: '',
        streaming: true,
      },
    ])
  }, [])

  const beginAnswer = useCallback(() => {
    setRounds((prev) => {
      if (prev.length === 0) return [createPendingRound()]
      const next = [...prev]
      next[next.length - 1] = { ...next[next.length - 1], streaming: true }
      return next
    })
  }, [])

  // Denk-Status (70.1 D-08): markiert die letzte Runde als denkend, solange noch kein
  // Text kam. Bei leerer Liste wirkungslos — der Status darf keine Runde erfinden.
  const markThinking = useCallback(() => {
    setRounds((prev) => {
      if (prev.length === 0) return prev
      const last = prev[prev.length - 1]
      if (last.thinking === true) return prev
      const next = [...prev]
      next[next.length - 1] = { ...last, thinking: true }
      return next
    })
  }, [])

  const appendDelta = useCallback((chunk) => {
    setRounds((prev) => {
      const next = prev.length === 0 ? [createPendingRound()] : [...prev]
      const last = next[next.length - 1]
      next[next.length - 1] = { ...last, answer: last.answer + chunk, thinking: false }
      return next
    })
  }, [])

  // `done` liefert die vollständige Antwort — ERSETZEN, nicht anhängen. Zwei Server-Pfade
  // (Cache-Treffer, synchroner Fallback) liefern nur `done`; ein leeres Argument lässt den
  // vorhandenen Text stehen, damit der reine `done`-Pfad keinen Teiltext löscht.
  const endAnswer = useCallback((fullText) => {
    setRounds((prev) => {
      const next = prev.length === 0 ? [createPendingRound()] : [...prev]
      const last = next[next.length - 1]
      next[next.length - 1] = {
        ...last,
        answer: fullText ? fullText : last.answer,
        streaming: false,
        thinking: false,
      }
      return next
    })
  }, [])

  /**
   * Beendet die letzte Runde als Fehler/Abbruch, ohne den Antworttext zu löschen — der
   * bereits gestreamte Teiltext bleibt stehen (D-10). Markiert die Runde mit `status` und
   * `error: { kind, detail, status }`.
   * @param {string} kind - Einer der `ERROR_KIND`-Werte
   * @param {Error & {status?: number|null}} [err] - Klassifizierter Fehler aus `streamErrors`
   */
  const failRound = useCallback((kind, err) => {
    setRounds((prev) => {
      if (prev.length === 0) return prev
      const next = [...prev]
      const last = next[next.length - 1]
      next[next.length - 1] = {
        ...last,
        streaming: false,
        thinking: false,
        status: kind === ERROR_KIND.ABORTED ? 'aborted' : 'error',
        error: {
          kind,
          detail: err?.message || '',
          status: err?.status ?? null,
        },
      }
      return next
    })
  }, [])

  /**
   * Entfernt genau die letzte, noch nicht gespeicherte Runde — die optimistische
   * Zusatzrunde einer abgelehnten Einsendung (`403`/`429`). Eine geladene Runde
   * (`position !== null`) wird nie entfernt (T-61-04).
   */
  const dropLastRound = useCallback(() => {
    setRounds((prev) => {
      if (prev.length === 0) return prev
      const last = prev[prev.length - 1]
      if (last.position !== null || last.streaming !== true) return prev
      return prev.slice(0, -1)
    })
  }, [])

  /**
   * Bindet einen Stream an den aktuellen Anzeigekontext.
   * @returns {{isLive: () => boolean, appendQuestion: Function, beginAnswer: Function,
   *            appendDelta: Function, markThinking: Function, endAnswer: Function,
   *            failRound: Function, dropLastRound: Function, discard: Function}} Mutatoren, die
   *          nach einem Kontextwechsel (`reset`/`initFromHistory`) nichts mehr tun
   */
  const bind = useCallback(() => {
    const generation = generationRef.current
    const isLive = () => generationRef.current === generation
    const guard = (fn) => (...args) => { if (isLive()) fn(...args) }
    return {
      isLive,
      appendQuestion: guard(appendQuestion),
      beginAnswer: guard(beginAnswer),
      appendDelta: guard(appendDelta),
      markThinking: guard(markThinking),
      endAnswer: guard(endAnswer),
      failRound: guard(failRound),
      dropLastRound: guard(dropLastRound),
      // Verwirft die gesamte Anzeige, ohne die Sitzung zu beenden (nur Erstpfad).
      discard: guard(clear),
    }
  }, [appendQuestion, beginAnswer, appendDelta, markThinking, endAnswer, failRound, dropLastRound, clear])

  const cachedSummary = useMemo(
    () => rounds
      .map((round) => round.answer)
      .filter((answer) => Boolean(answer) && answer.length > 0)
      .join('\n\n---\n\n'),
    [rounds]
  )
  // 62-WR-01/D-11: Zusatzfragen werden über `kind` gezählt, nicht über die Listenlänge. In der
  // Composer-only-Karte fehlt die Erstantwort — `rounds.length - 1` zählte dort jede Zusatzfrage
  // eine zu niedrig (und die 10er-Grenze griffe erst bei der elften).
  const followupCount = useMemo(
    () => rounds.filter((round) => round.kind === 'followup').length,
    [rounds]
  )
  const maxFollowupsReached = useMemo(() => followupCount >= MAX_FOLLOWUPS, [followupCount])

  return {
    rounds,
    titleSource,
    setTitleSource,
    // Kontextwechsel-Signal für die Scrollfläche (D-11): steigt ausschließlich in `reset()`
    // und `initFromHistory()`. Kein State, keine zweite Wahrheit — der Render, den `setRounds`
    // ohnehin auslöst, liest den neuen Wert.
    generation: generationRef.current,
    initFromHistory,
    appendQuestion,
    beginAnswer,
    appendDelta,
    markThinking,
    endAnswer,
    failRound,
    dropLastRound,
    reset,
    bind,
    cachedSummary,
    followupCount,
    maxFollowupsReached,
  }
}
