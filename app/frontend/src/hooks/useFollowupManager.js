/**
 * useFollowupManager.js - Followup question state machine with streaming submission
 * @module useFollowupManager
 * @description Encapsulates the followup question state machine shared by all six
 *              interpretation pages. Hält nur noch den Eingabetext, das Ladeflag und die
 *              Submit-Logik mit `streamFollowup`; es gibt keinen Antwort-Array-State und
 *              keine 10er-Prüfung mehr (die Grenze kommt aus `thread.maxFollowupsReached`
 *              an der Aufrufstelle).
 *
 *              `submitFollowup(id, question, { thread })` schreibt über
 *              `streamFollowupIntoThread` ausschließlich in den Thread (CHAT-05/Phase 61).
 *              Kein zusammengeklebter Anzeigetext, kein Trenner zwischen den Runden, kein
 *              zweiter Rückkanal: die Frage steht ab dem Absenden im Thread, ein Fehler
 *              beendet ausschließlich die betroffene Runde.
 *
 *              Abgelehnte Einsendungen (`403`/`429`) sind keine fehlgeschlagenen Antworten
 *              (D-13): die optimistische Runde verschwindet wieder, es entsteht ein
 *              Composer-Fehler (`composerError`) und die Frage steht wieder im Feld, damit
 *              sie wiederholbar bleibt. `429` nennt zusätzlich die Wiederfreigabezeit aus
 *              `Retry-After` (D-14). Der Fehler verschwindet beim nächsten Absenden und bei
 *              jeder Textänderung — deshalb ist `setCurrentFollowup` ein gewrappter Setter,
 *              der zuerst `setComposerError(null)` ruft; die Reset-Pfade (Löschen, `onClear`,
 *              History-Laden, Personenwechsel, Logout) leeren das Feld über denselben Setter
 *              und räumen den Fehler damit mit.
 *
 *              Doppelsendungs-Sperre: `submitFollowup` hält einen In-Flight-Latch als
 *              `useRef`, setzt ihn synchron **vor** dem ersten `await` und gibt ihn in
 *              `finally` wieder frei. Eine Instanz je Seite deckt Composer **und** „Erneut
 *              senden" ab, weil beide dieselbe `submitFollowup`-Referenz rufen (D-03). Ein
 *              State-Flag (`isFollowupLoading`) wirkt erst im nächsten Render und trennt zwei
 *              Trigger im selben Tick deshalb nicht — es bleibt reine Anzeige.
 */

import { useState, useRef, useCallback } from 'react'
import { streamFollowup } from './useInterpretations'
import { ERROR_KIND, retryAfterLine } from '../utils/streamErrors'

/**
 * Streamt eine Zusatzfrage in den Thread — der einzige Followup-Schreibpfad aller sechs Seiten.
 *
 * Die Frage wird **vor** dem POST angelegt (D-01): ab dem Klick steht die Runde mit ihrem
 * Pending-Text im Thread. Der Stream ist per `thread.bind()` an den Anzeigekontext beim
 * Absenden gebunden: wechselt der Kontext (Personenwechsel, Logout, geladene Auswertung),
 * sind alle späteren Rückrufe wirkungslos.
 *
 * `done` ersetzt den Antworttext (`endAnswer`), nie anhängen (D-02). Ein Fehler beendet die
 * Runde über `failRound` mit sichtbarer Markierung und Detail (D-04/D-07); ein 200er ohne
 * `done` oder ein Abbruch mitten im Stream gilt als `aborted` und behält den Teiltext (D-10).
 * Ein `403`/`429` wird dagegen vor dem Persistieren abgelehnt: `dropLastRound` nimmt die
 * optimistische Runde wieder weg und das Ergebnis meldet `status: 'rejected'` samt Fehler,
 * damit der Aufrufer den Composer-Fehler bauen kann (D-13). Es gibt keinen leeren
 * Erfolgsabschluss mehr — der frühere `finally`-Abschluss mit leerem Text entfällt ersatzlos;
 * „Für diese Frage wurde keine Antwort gespeichert." beschreibt ab jetzt nur noch geladene
 * Runden ohne `assistant`.
 *
 * WR-05: Der abgelehnte Zweig meldet zusätzlich `live` — die Lebendigkeitsmarke der beim
 * Absenden gebundenen Sitzung (`isLive()` aus `bind()`), ausgewertet **nach** dem `await`. Die
 * Runde selbst ist über `dropLastRound` schon generationsgeschützt; die Rückschreibung von
 * Frage und Fehlermeldung in den Composer passiert dagegen außerhalb der Sitzung und braucht
 * diese Marke, sonst beschreibt eine verspätete Ablehnung den Composer einer anderen Person.
 *
 * @param {number} interpretationId - Aktive Auswertung
 * @param {string} question - Fragetext (vom Aufrufer normalisiert)
 * @param {object} [options]
 * @param {object} options.thread - Thread-Instanz aus `useInterpretationThread`
 * @returns {Promise<{status: 'done'|'error'|'aborted'|'rejected', error?: Error,
 *          live?: boolean}>} Ergebnis; `live` nur im `rejected`-Zweig
 */
export async function streamFollowupIntoThread(interpretationId, question, { thread } = {}) {
  const session = thread.bind()
  // D-01: die Runde entsteht vor dem POST — der Klick hat sofort eine sichtbare Wirkung.
  // 62-WR-01/D-11: dieser Pfad ist per Definition eine Zusatzfrage; die Art kommt deshalb vom
  // Absendeort und nicht aus der Listenlänge (in der Composer-only-Karte wäre sie `initial`).
  session.appendQuestion(question, 'followup')

  let outcome = { status: 'aborted' }
  try {
    await streamFollowup(interpretationId, question, {
      onStatus: () => session.markThinking(),
      onDelta: (chunk) => session.appendDelta(chunk),
      onDone: (summary) => {
        outcome = { status: 'done' }
        // ERSETZEN, nicht anhängen: `done` liefert die vollständige Antwort (D-02).
        session.endAnswer(summary || '')
      },
      onError: (err) => {
        // D-13: `403`/`429` werden vor dem Persistieren abgelehnt — die Runde war nie
        // gespeichert. `discard` wäre falsch (das leert das ganze Gespräch), `failRound`
        // behauptete eine Antwort, die es nicht gibt.
        if (err.status === 403 || err.status === 429) {
          session.dropLastRound()
          // WR-05: die Marke gehört zum Zeitpunkt der Ablehnung — nach dem `await` und mit der
          // beim Absenden gebundenen Session, nicht mit einer frisch geholten.
          outcome = { status: 'rejected', error: err, live: session.isLive() }
          return
        }
        if (err.kind === ERROR_KIND.ABORTED) {
          session.failRound(ERROR_KIND.ABORTED, err)
          outcome = { status: 'aborted', error: err }
        } else {
          session.failRound(err.kind || ERROR_KIND.STREAM, err)
          outcome = { status: 'error', error: err }
        }
      },
    })
  } catch (err) {
    // Lesefehler mitten im Stream (Netzabbruch) — nie als unbehandelte Ablehnung durchreichen.
    session.failRound(ERROR_KIND.STREAM, err)
    outcome = { status: 'error', error: err }
  }
  return outcome
}

/**
 * React hook managing the followup input text and the streaming submission.
 *
 * @returns {object} Followup manager interface
 */
export function useFollowupManager() {
  const [currentFollowup, setCurrentFollowupState] = useState('')
  const [isFollowupLoading, setIsFollowupLoading] = useState(false)
  // `{ status, message } | null` — der abgelehnte Versand (`403`/`429`) steht am Composer,
  // nicht in einer Runde (D-13). Die Meldung ist das Backend-Detail, bei `429` plus
  // Wiederfreigabezeile (D-14).
  const [composerError, setComposerError] = useState(null)
  // Eine Ref-Instanz je Seite: Composer und „Erneut senden" teilen sie, weil beide dieselbe
  // `submitFollowup`-Referenz rufen (D-03). Synchron gesetzt — nicht der Anzeige-State.
  const inFlightRef = useRef(false)

  /**
   * Gewrappter Feld-Setter: leert immer zuerst den Composer-Fehler und setzt dann den Text.
   *
   * Damit verschwindet der `403`/`429`-Fehler bei jeder Textänderung **und** auf jedem
   * Reset-Pfad, weil Löschen, `onClear`, History-Laden, Personenwechsel und Logout das Feld
   * heute alle über diesen Setter leeren (UI-SPEC § 3). Stabil (`[]`), damit `FollowupTextarea`
   * ihn unverändert in `handleChange`/`handleBlur` halten kann.
   *
   * @param {string | ((prev: string) => string)} value - Neuer Text oder funktionaler Setter
   * @returns {void}
   */
  const setCurrentFollowup = useCallback((value) => {
    setComposerError(null)
    setCurrentFollowupState(value)
  }, [])

  /**
   * Submits a followup question to an existing interpretation session.
   *
   * Das Feld wird geleert, sobald die Runde angelegt ist — aber nur, wenn sein Inhalt die
   * abgeschickte Frage war; ein Retry-Entwurf bleibt unangetastet (UI-SPEC § 6).
   *
   * Der In-Flight-Latch greift **vor** dem ersten `await`: ein zweiter Trigger im selben Tick
   * kehrt mit `null` zurück, statt einen zweiten POST zu senden (Pitfall 3, T-61-05). Er wird
   * in `finally` immer freigegeben, auch wenn `streamFollowupIntoThread` wider Erwarten wirft.
   *
   * Ein `403`/`429` ist ein abgelehnter Versand (D-13): die Runde ist bereits wieder entfernt,
   * die Frage steht wieder im Feld (nur wenn es leer ist — Pitfall 11) und die Meldung steht
   * als `composerError` am Composer. Der rohe Setter schreibt sie, damit der frisch gesetzte
   * Fehler nicht sofort wieder geleert wird. Beides passiert **nur** im selben Anzeigekontext
   * (`outcome.live`, WR-05): nach Personenwechsel oder Logout bleibt der fremde Composer leer.
   *
   * @param {number} interpretationId - Active interpretation ID
   * @param {string} question - The question text (pre-trimmed by caller)
   * @param {object} options
   * @param {object} options.thread - Thread-Instanz aus `useInterpretationThread`
   * @returns {Promise<{status: 'done'|'error'|'aborted'|'rejected', error?: Error}|null>}
   *          Stream-Ergebnis
   */
  const submitFollowup = useCallback(
    async (interpretationId, question, { thread } = {}) => {
      // Der 10er-Guard lebt an der Aufrufstelle (`maxFollowupsReached`), nicht hier.
      if (!question.trim() || !thread) return null
      if (inFlightRef.current) return null
      inFlightRef.current = true

      setIsFollowupLoading(true)
      // UI-SPEC § 3: beim nächsten Absenden verschwindet der alte Fehler — vor dem POST.
      setComposerError(null)
      // Vergleich getrimmt: der Aufrufer übergibt die getrimmte Frage, das Feld kann noch
      // Leerraum/Zeilenumbruch tragen — sonst bliebe der Text stehen und ein zweiter Klick
      // sendete dieselbe Frage erneut (WR-02).
      setCurrentFollowupState((prev) => (prev.trim() === question ? '' : prev))
      try {
        const outcome = await streamFollowupIntoThread(interpretationId, question, { thread })
        if (outcome.status === 'rejected') {
          const err = outcome.error
          const line = err.status === 429 ? retryAfterLine(err.retryAfterSeconds) : ''
          // WR-05: `dropLastRound` ist über die gebundene Session generationsgeschützt, diese
          // beiden Rückschreibungen waren es nicht. Hat der Anzeigekontext während der
          // Ablehnung gewechselt (Personenwechsel, Logout, geladene Auswertung), gehört die
          // Frage samt Kontingent-Meldung zu einem fremden Composer — dann bleibt sie draußen.
          if (outcome.live !== false) {
            // Reihenfolge Feld dann Fehler; der rohe Setter schreibt die Frage zurück, ohne den
            // gerade gesetzten Fehler sofort wieder zu leeren. Ein vorhandener Entwurf bleibt
            // stehen (Pitfall 11).
            setCurrentFollowupState((prev) => (prev.trim() ? prev : question))
            setComposerError({
              status: err.status,
              message: line ? err.message + '\n' + line : err.message,
            })
          }
        }
        return outcome
      } finally {
        inFlightRef.current = false
        setIsFollowupLoading(false)
      }
    },
    [],
  )

  return {
    currentFollowup,
    setCurrentFollowup,
    isFollowupLoading,
    submitFollowup,
    composerError,
  }
}
