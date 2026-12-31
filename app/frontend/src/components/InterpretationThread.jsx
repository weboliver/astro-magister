import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { MarkdownRenderer } from './MarkdownRenderer'
import { ErrorMessage } from './ErrorMessage'
import { PoweruserNoticeLink } from './PoweruserNotice'
import { STREAM_TEXT, COMPOSER_TEXT, THINKING_LONG_HINT_MS } from '../utils/streamErrors'
import { stripLeadingH1 } from '../utils/interpretationTitle'

/** „Unten" heißt ≤ 48 px vom Ende (D-08) — die einzige Definition, im Listener wie im Effekt. */
const AT_BOTTOM_SLACK = 48

/**
 * Prüft, ob die Scrollfläche am Ende steht (D-08).
 * @param {HTMLElement} el - Scrollfläche `.interp-thread-scroll`
 * @returns {boolean} true, wenn der Leser als „unten" gilt
 */
function isAtBottom(el) {
  return el.scrollTop + el.clientHeight >= el.scrollHeight - AT_BOTTOM_SLACK
}

/**
 * Leitet den einen Rundenzustand ab: explizites `status` gewinnt (Live-Fehler/Abbruch),
 * sonst folgt er aus `streaming` und dem vorhandenen Text. Geladene Runden aus `buildRounds`
 * tragen kein `status` und sind damit `done` — auch eine ohne Antwort.
 * @param {object} round - Runde aus `useInterpretationThread` oder `buildRounds`
 * @returns {'pending'|'streaming'|'done'|'error'|'aborted'} Rundenzustand
 */
function statusOf(round) {
  if (round.status) return round.status
  if (round.streaming === true) return round.answer ? 'streaming' : 'pending'
  return 'done'
}

/**
 * InterpretationThread - Geordnete Rundenliste einer Auswertung (CHAT-02, D-04…D-07)
 * @component
 * @description Präsentational: linksbündige Blöcke mit Rundennummer, keine Sprechblasen, keine
 *              Avatare, keine Ausrichtung links/rechts. Die Druckwurzel liegt als Wrapper um den
 *              Scroll-Kasten, weil `pdfExport.js` `innerHTML` der Wurzel klont. Aussehen kommt
 *              ausschließlich aus den `.interp-*`-Klassen — kein Inline-Style, sonst landete er
 *              ungefiltert im Ausdruck (D-05). Das Backend-Detail eines Fehlers steht als
 *              Textknoten im Fehlerblock — nie als Markdown und nie als HTML-String. Der
 *              Fehlerblock trägt `interp-thread-noprint`; im Ausdruck steht an seiner Stelle die
 *              Print-Notiz ohne Detail (D-08/D-10, UI-SPEC § 5).
 * @param {Object} props
 * @param {Array<{n: number, position: number|null, kind: 'initial'|'followup',
 *                question: string, answer: string, streaming: boolean,
 *                status?: 'error'|'aborted',
 *                error?: {kind: string, detail: string, status: number|null}}>} props.rounds
 * @param {Array<{name: string, slug: string}>|null} props.wikiLinks
 * @param {Object} props.wikiLinkComponents - Komponenten-Overrides für `MarkdownRenderer`
 * @param {string} props.summaryError - Fehlertext, oben im Kasten und vom Druck ausgenommen
 * @param {number|null} [props.summaryErrorStatus] - HTTP-Status der Erstantwort; `403` blendet
 *   den einzigen Upsell-Link der Erstantwort ein (D-09/D-15), ebenfalls druckfrei
 * @param {Object} props.printRootRef - Ref auf die Druckwurzel (`printInterpretationAsPdf`)
 * @param {((question: string) => void)|null} [props.onRetry] - Sendet die Frage der Runde als
 *   neuen POST; `null` blendet „Erneut senden" aus (Seiten ohne `submitFollowup`, bis 61-05)
 * @param {boolean} [props.retryDisabled] - Sperrt den Knopf, solange ein Stream der Seite läuft
 * @param {React.ReactNode} [props.composer] - Composer-Fuß der Karte; liegt außerhalb der Druckwurzel
 * @param {boolean} [props.showList] - Rendert die Druckwurzel mit der Scrollfläche; ohne Liste
 *   bleibt nur der Composer in der Karte (`interp-thread-card--composer-only`)
 * @param {string} [props.answerTitle] - Deterministischer Auswertungstitel (68.1 D-07): erscheint
 *   als feste Kopfzeile (`h2.interp-thread-heading`) vor der Druckwurzel, also außerhalb von
 *   Scrollfläche und PDF-Klon; wird von React als Textknoten escaped
 * @param {boolean} [props.limitReached] - 10er-Grenze erreicht; rendert unter der Rundenliste
 *   die terminale, druckfreie Limit-Zeile aus der Composer-Konstante (D-19)
 * @param {number} [props.generation] - Kontextwechsel-Signal aus `useInterpretationThread`
 *   (`reset()`/`initFromHistory()`); bei Änderung startet die Scrollfläche oben (D-11)
 * @param {{current: boolean}|null} [props.focusNewestRef] - Der eine Fokuskanal (D-14/D-22):
 *   Composer und „Erneut senden" setzen ihn, der Wachstums-Zweig des Layout-Effekts löst ihn
 *   auf das neue, neueste `<li>` ein; ein Kontextwechsel verwirft ihn
 * @returns {JSX.Element} Karte mit Druckwurzel, Scroll-Kasten, Rundenliste und Composer-Fuß
 */
export default function InterpretationThread({
  rounds,
  wikiLinks,
  wikiLinkComponents,
  summaryError,
  summaryErrorStatus = null,
  printRootRef,
  onRetry = null,
  retryDisabled = false,
  composer = null,
  showList = true,
  answerTitle = '',
  limitReached = false,
  generation = 0,
  focusNewestRef = null,
}) {
  const list = Array.isArray(rounds) ? rounds : []
  // 62-WR-01/D-11: Die Zusatzfrage-Nummer folgt der Reihenfolge der Runden mit
  // `kind === 'followup'` — nicht der Rundennummer `n`. In der Composer-only-Karte steht die
  // erste Zusatzfrage als Runde 1 ohne Erstantwort davor; eine Zählung über `n` ergäbe dort
  // „Zusatzfrage 0" und, solange die Runde als `initial` galt, sogar „Erstantwort".
  const followupNumbers = new Map()
  let followupsSeen = 0
  for (const round of list) {
    if (round.kind !== 'followup') continue
    followupsSeen += 1
    followupNumbers.set(round.n, followupsSeen)
  }
  // Die Trennlinien-Zusage „Karte ohne Runden: keine Linie" hängt an dieser Kartenmodifier-Klasse
  // (nicht an `:first-child`): die Live-Region rückt später als Kind der Karte vor den Composer.
  const cardClassName = 'interp-thread-card' + (showList ? '' : ' interp-thread-card--composer-only')

  // Genau ein Scroll-Eigentümer (D-09): ein Ref auf die Fläche, einer auf die Rundenliste, ein
  // „Leser ist unten"-Ref (nie State — sonst ein Render pro Scroll-Event), ein rAF-Flag.
  const scrollRef = useRef(null)
  const listRef = useRef(null)
  const followRef = useRef(true)
  // WR-02/D-08/D-09: der `scrollTop`, den die Komponente selbst **mit dem Ziel „ans Ende"**
  // geschrieben hat; `null` heißt „kein gültiger eigener Schreibzugriff". Das Zustellfenster
  // zwischen `scrollTop`-Schreiben und `scroll`-Event darf die „unten"-Entscheidung nicht
  // widerrufen: wächst der Inhalt in genau diesem Fenster um mehr als `AT_BOTTOM_SLACK`, misst
  // der Listener sonst den alten `scrollTop` gegen die bereits größere `scrollHeight` und
  // schaltet das Mitlaufen ohne Nutzergeste ab. Ein eigener Schreibstand gilt nur für das Echo
  // seines eigenen Schreibzugriffs — jedes fremde Scroll-Event setzt ihn auf `null`; danach
  // entscheidet allein die aktuelle Geometrie (`isAtBottom`).
  const lastProgrammaticTopRef = useRef(null)
  const rafRef = useRef(0)
  const scrollCleanupRef = useRef(null)
  const listCleanupRef = useRef(null)
  // Snapshots des Layout-Effekts; immer fortgeschrieben, auch ohne Knoten (siehe unten).
  const prevLenRef = useRef(list.length)
  const prevKeyRef = useRef(generation)
  // Sprung-Hinweis „Neue Antwort" (D-10): eigener State und ein **eigener** Status-Verlauf —
  // bewusst nicht der Announcer-Ref aus 62-05, sonst überschreiben sich zwei Effekte dieselbe
  // Historie. Der Verlauf enthält `n → status` der zuletzt gesehenen Runden.
  const [jump, setJump] = useState(false)
  const jumpStatusRef = useRef(new Map())
  // Live-Region (CHAT-11, D-12): genau eine höfliche Ansage pro abgeschlossener Runde. Der Text
  // ist ein Rendering-Ergebnis, nie ein Spiegel des Deltas; der eigene Status-Verlauf gehört
  // ausschließlich dem Übergangs-Effekt und wird mit dem Sprung-Verlauf nicht geteilt.
  const [announcement, setAnnouncement] = useState('')
  const prevStatusRef = useRef(new Map())
  // Dauer-Satz der Wartezeile (70.1 D-10): einmaliges Timeout auf der neuesten denkenden
  // Pending-Runde — kein Intervall, kein Zähler, keine Ansage in der Live-Region (D-12).
  const [showThinkingLongHint, setShowThinkingLongHint] = useState(false)

  // Callback-Ref statt `[]`-Effekt: die Scrollfläche rendert nur bei `showList`. Im Zustand
  // „aktive Session ohne Runden" ist sie noch nicht im DOM und entsteht erst mit der ersten
  // Zusatzfrage — ein Effekt mit `[]` stiege bei leerem Ref früh aus und liefe danach nie wieder.
  const setScrollNode = useCallback((node) => {
    scrollRef.current = node
    // StrictMode montiert doppelt: erst die alte Registrierung lösen, dann neu aufbauen.
    if (scrollCleanupRef.current) {
      scrollCleanupRef.current()
      scrollCleanupRef.current = null
    }
    if (!node) return
    // Ab dem ersten Moment spiegelt der Ref die echte Position: nach dem Laden steht die Fläche
    // oben (D-11). Ohne diesen Abgleich zöge die Erstmessung des `ResizeObserver` den Leser beim
    // Mount sofort ans Ende. Ein neuer Knoten hat keinen eigenen Schreibzugriff — sonst
    // übertrug sich der Stand der alten Fläche (WR-02).
    lastProgrammaticTopRef.current = null
    followRef.current = isAtBottom(node)
    const onScroll = () => {
      // Passiv und ohne `setState`: nur das „unten"-Ref, kein Render pro Scroll-Event (D-08).
      // WR-02: Ein Event, das nur die eigene Zuweisung `scrollTop = scrollHeight` quittiert, darf
      // „unten" nicht widerrufen — der Browser stellt es erst im nächsten Rendering-Schritt zu,
      // sodass der Inhalt inzwischen über `AT_BOTTOM_SLACK` hinaus gewachsen sein kann. Jedes
      // andere Event verwirft den Anker (D-08: der aktuelle Boden reaktiviert das Mitlaufen
      // erst wieder selbst, nicht ein alter Schreibstand).
      const ownWrite =
        lastProgrammaticTopRef.current !== null &&
        node.scrollTop >= lastProgrammaticTopRef.current - AT_BOTTOM_SLACK
      if (!ownWrite) lastProgrammaticTopRef.current = null
      followRef.current = ownWrite || isAtBottom(node)
      // Wer selbst unten ankommt, braucht den Hinweis nicht mehr (D-10). Der funktionale
      // Setter mit Bail-out rendert nur beim Wechsel von true auf false.
      if (followRef.current) setJump((prev) => (prev ? false : prev))
    }
    node.addEventListener('scroll', onScroll, { passive: true })
    scrollCleanupRef.current = () => node.removeEventListener('scroll', onScroll)
  }, [])

  // Mitlaufen (D-09): `ResizeObserver` auf der Rundenliste, ein rAF-Koaleszer. Auch hier eine
  // Callback-Ref statt `[]`-Effekt — die Liste entsteht erst mit der ersten Runde. Der Callback
  // schreibt ausschließlich `scrollTop`, nie Inhalt oder Attribute (T-62-07).
  const setListNode = useCallback((node) => {
    listRef.current = node
    // StrictMode montiert doppelt: erst den alten Observer lösen, dann neu beobachten.
    if (listCleanupRef.current) {
      listCleanupRef.current()
      listCleanupRef.current = null
    }
    if (!node || typeof ResizeObserver === 'undefined') return
    const schedule = () => {
      // Höchstens ein `scrollTop`-Set pro Frame: mehrere Zustellungen im selben Frame und die
      // doppelte StrictMode-Registrierung enden in genau einer geplanten Zuweisung.
      if (rafRef.current) return
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0
        const el = scrollRef.current
        // Nur solange der Leser unten ist — kein Smooth, kein Intervall, kein Timer (D-08/D-09).
        if (el && followRef.current) {
          el.scrollTop = el.scrollHeight
          // Den tatsächlich geklemmten Stand merken: er ist der einzige Beleg, dass das folgende
          // `scroll`-Event unser eigenes Echo ist (WR-02).
          lastProgrammaticTopRef.current = el.scrollTop
        }
      })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(node)
    listCleanupRef.current = () => {
      observer.disconnect()
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
  }, [])

  // „Oben starten" (D-11) und „eigene Frage immer in Sicht" (D-08) — ohne Text-Delta in den
  // Abhängigkeiten, also höchstens einmal pro Runde, nie pro Token.
  useLayoutEffect(() => {
    const el = scrollRef.current
    const contextChanged = generation !== prevKeyRef.current
    const grew = list.length > prevLenRef.current
    // Snapshots VOR jedem `return` fortschreiben — auch wenn die Fläche (Composer-only-Karte)
    // noch fehlt. Sonst bliebe nach einem History-Laden auf eine leere Auswertung der alte
    // `generation`-Snapshot stehen und die erste Zusatzfrage sähe wie ein Kontextwechsel aus.
    prevKeyRef.current = generation
    prevLenRef.current = list.length
    if (!el) return
    if (contextChanged) {
      // Laden/History/`thread.reset()`: oben starten, kein Sprung, keine Ansage (D-11).
      el.scrollTop = 0
      // `scrollTop = 0` ist kein „ans Ende"-Ziel — der Anker darf hier nicht weiterleben (WR-02).
      lastProgrammaticTopRef.current = null
      followRef.current = el.scrollHeight <= el.clientHeight
      // Der Kontextwechsel ist kein Runden-Übergang: kein Hinweis, keine Historie (D-10).
      setJump(false)
      jumpStatusRef.current = new Map()
      // Live-Region leeren (D-12): erst danach wird eine später gleichlautende Ansage erneut
      // gelesen. Bewusst **hier** statt in einem eigenen passiven Effekt — der Layout-Effekt
      // läuft vor den passiven Übergangs-Effekten desselben Commits; in einem eigenen Effekt
      // hinge die Reihenfolge an der Deklarationsreihenfolge, und bei gleichbleibender
      // `list.length` und gleichem `newestStatus` (Wechsel zwischen zwei gleich langen, fertigen
      // Auswertungen) liefe der Übergangs-Effekt gar nicht.
      setAnnouncement('')
      prevStatusRef.current = new Map()
      // Ein Kontextwechsel verwirft eine offene Fokusanforderung (D-14) — sonst griffe sie
      // beim nächsten, fremden Wachstum.
      if (focusNewestRef) focusNewestRef.current = false
      return
    }
    if (grew) {
      // Eigene Frage (Composer oder „Erneut senden"): immer in Sicht, Leser gilt als unten.
      el.scrollTop = el.scrollHeight
      // Der geklemmte Stand nach der Zuweisung ist der Anker für das folgende eigene Echo (WR-02).
      lastProgrammaticTopRef.current = el.scrollTop
      followRef.current = true
      setJump(false)
      // Fokus nur, wenn sein bisheriges Ziel verschwindet (D-14/D-22): Das Feld wurde durch
      // `loading` gesperrt oder der Retry-Knopf ist mit seiner Runde weg. `preventScroll`
      // überlässt das Scrollen der Zeile darüber.
      if (focusNewestRef?.current) {
        listRef.current?.lastElementChild?.focus({ preventScroll: true })
        focusNewestRef.current = false
      }
    }
  }, [list.length, generation])

  // „Neue Antwort" (D-10): Der Hinweis hängt am **Übergang** der neuesten Runde auf `done`,
  // `error` oder `aborted` — nicht am erreichten Status. Erst-Sehen (`before === undefined`,
  // also Laden/History-Reload) und `pending`/`streaming` setzen nichts; erst ein echter Wechsel
  // bei hochgescrolltem Leser zeigt den Knopf.
  const newest = list.length > 0 ? list[list.length - 1] : null
  const newestStatus = newest ? statusOf(newest) : null
  // D-13: `aria-busy` markiert den Stream an der Liste, solange **irgendeine** Runde läuft.
  // Die Live-Region liegt außerhalb, damit `busy` ihre Abschluss-Ansage nicht verschluckt.
  const listBusy = list.some((round) => {
    const status = statusOf(round)
    return status === 'pending' || status === 'streaming'
  })

  // Dauer-Satz (70.1 D-10): reagiert nur auf die neueste Runde, solange sie `pending`
  // und `thinking` ist. Jede Änderung von Denk-Flag, Antworttext oder Status läuft über
  // diesen Effekt — Cleanup löscht Timer und State, sodass der Satz verschwindet, sobald
  // der erste Text kommt oder die Runde endet.
  const thinkingPendingKey =
    newest && newestStatus === 'pending' && newest.thinking === true ? newest.n : null
  useEffect(() => {
    if (thinkingPendingKey === null) {
      setShowThinkingLongHint(false)
      return undefined
    }
    setShowThinkingLongHint(false)
    const timer = setTimeout(() => setShowThinkingLongHint(true), THINKING_LONG_HINT_MS)
    return () => clearTimeout(timer)
  }, [thinkingPendingKey, newestStatus, newest?.answer, newest?.thinking])

  useEffect(() => {
    const latest = list.length > 0 ? list[list.length - 1] : null
    const next = new Map()
    for (const round of list) next.set(round.n, statusOf(round))
    const before = latest ? jumpStatusRef.current.get(latest.n) : undefined
    const after = latest ? statusOf(latest) : null
    // Historie immer fortschreiben — auch wenn kein Hinweis entsteht (Erst-Sehen).
    jumpStatusRef.current = next
    if (!latest) return
    if (
      before !== undefined &&
      before !== after &&
      (after === 'done' || after === 'error' || after === 'aborted') &&
      !followRef.current
    ) {
      setJump(true)
    }
  }, [list.length, newestStatus])

  // Eine höfliche Ansage pro abgeschlossener Runde (CHAT-11, D-12): Sie hängt am **Übergang**
  // der neuesten Runde nach `done`, nicht am erreichten Status und nie an einem Delta.
  // Erst-Sehen (`before === undefined`, also Laden/History) schweigt, `error`/`aborted` ebenso —
  // dort spricht bereits der `role="alert"`-Block der Runde (keine Doppelansage).
  useEffect(() => {
    const latest = list.length > 0 ? list[list.length - 1] : null
    const next = new Map()
    for (const round of list) next.set(round.n, statusOf(round))
    const before = latest ? prevStatusRef.current.get(latest.n) : undefined
    const after = latest ? statusOf(latest) : null
    // Historie immer fortschreiben — auch wenn keine Ansage entsteht (Erst-Sehen).
    prevStatusRef.current = next
    if (!latest) return
    if (before === undefined) return
    if (before === 'done' || after !== 'done') return
    setAnnouncement(
      latest.kind === 'initial'
        ? COMPOSER_TEXT.announceInitial
        : COMPOSER_TEXT.announceFollowup(followupNumbers.get(latest.n))
    )
  }, [list.length, newestStatus])

  // Sprung (D-14): Ziel über die Rechteck-Differenz plus `scrollTop` — die Offset-Koordinate
  // relativ zum `offsetParent` zeigte ohne positionierten Vorfahren am Ziel vorbei (P-3).
  // Fokus **zuerst**: der Knopf verschwindet im selben Commit und darf den Fokus nicht
  // mitnehmen; `preventScroll` überlässt das Scrollen der Fläche.
  const handleJump = useCallback(() => {
    const el = scrollRef.current
    const last = listRef.current?.lastElementChild
    if (!el || !last) return
    const target =
      last.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 16
    // D-15: unter `prefers-reduced-motion: reduce` springt die Fläche sofort.
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    last.focus({ preventScroll: true })
    el.scrollTo({ top: target, behavior: reduce ? 'auto' : 'smooth' })
    setJump(false)
    // Nach dem Sprung ist „unten" erst wieder nach echtem Scrollen wahr — und der Smooth-Sprung
    // zielt auf den Rundenanfang, nicht ans Ende: kein gültiger eigener „unten"-Anker (WR-02).
    followRef.current = false
    lastProgrammaticTopRef.current = null
  }, [])

  return (
    <div className={cardClassName} data-testid="interp-thread-card">
      {/* Kopfzeile (68.1 D-07): erstes Kind der Karte, vor der Druckwurzel — bleibt beim Scrollen
          sichtbar (liegt außerhalb von `.interp-thread-scroll`) und gelangt nicht in den PDF-Klon
          (liegt außerhalb von `.interp-thread-print-root`). React escaped `{answerTitle}`. */}
      {answerTitle ? (
        <h2 className="interp-thread-heading" data-testid="interp-thread-title">{answerTitle}</h2>
      ) : null}
      {showList ? (
        <div className="interp-thread-print-root" ref={printRootRef} data-testid="interp-thread-print-root">
          <div
            className="interp-thread-scroll"
            data-testid="interp-thread-scroll"
            tabIndex={0}
            role="region"
            aria-label={COMPOSER_TEXT.scrollRegion}
            ref={setScrollNode}
          >
        {summaryError ? (
          <div className="interp-thread-noprint">
            <ErrorMessage message={summaryError} />
            {summaryErrorStatus === 403 ? <PoweruserNoticeLink /> : null}
          </div>
        ) : null}
        <ol
          className="interp-thread"
          aria-label="Verlauf der Auswertung"
          aria-busy={listBusy ? 'true' : 'false'}
          data-testid="interp-thread"
          ref={setListNode}
        >
          {list.map((round, index) => {
            const question = round.question || ''
            const answer = round.answer || ''
            // 68.1 D-09: Alte Erstantworten können mit einer Ebene-1-Überschrift beginnen; nur
            // die lokale Anzeige-Kopie entfernt sie (Bildschirm und PDF-Klon über innerHTML).
            // `round.answer`/`cachedSummary` bleiben unverändert, Zusatzfragen ungestrippt.
            const visibleAnswer = round.kind === 'initial' ? stripLeadingH1(answer) : answer
            const status = statusOf(round)
            return (
              <li
                className="interp-round"
                key={round.n}
                data-testid="interp-round"
                data-round={round.n}
                data-kind={round.kind}
                data-status={status}
                tabIndex={index === list.length - 1 ? -1 : undefined}
              >
                <h3 className="interp-round-title">
                  {round.kind === 'initial' ? 'Erstantwort' : `Zusatzfrage ${followupNumbers.get(round.n)}`}
                </h3>
                {question.length > 0 ? (
                  <div className="interp-round-question" data-testid="interp-round-question">
                    <span className="app-visually-hidden">Frage: </span>
                    {question}
                  </div>
                ) : null}
                <div className="interp-round-answer" data-testid="interp-round-answer">
                  <span className="app-visually-hidden">Antwort: </span>
                  {visibleAnswer.length > 0 ? (
                    <MarkdownRenderer wikiLinks={wikiLinks} components={wikiLinkComponents}>
                      {visibleAnswer}
                    </MarkdownRenderer>
                  ) : null}
                  {answer.length === 0 && status === 'pending' ? (
                    <p className="interp-round-pending" data-testid="interp-round-pending">
                      {round.kind === 'initial' ? STREAM_TEXT.pendingInitial : STREAM_TEXT.pendingFollowup}
                      {round.thinking ? STREAM_TEXT.thinkingSuffix : ''}
                      {round.thinking && showThinkingLongHint && index === list.length - 1
                        ? ` ${STREAM_TEXT.thinkingLongHint}`
                        : ''}
                    </p>
                  ) : null}
                  {answer.length === 0 && status === 'done' ? (
                    <p className="interp-round-missing" data-testid="interp-round-missing">
                      {STREAM_TEXT.noAnswerStored}
                    </p>
                  ) : null}
                  {round.error ? (
                    <div
                      className="interp-round-error interp-thread-noprint"
                      role="alert"
                      data-testid="interp-round-error"
                      data-error-kind={round.error.kind}
                    >
                      <p className="interp-round-error-title" data-testid="interp-round-error-title">
                        {status === 'aborted' ? STREAM_TEXT.titleAborted : STREAM_TEXT.titleError}
                      </p>
                      <p className="interp-round-error-detail" data-testid="interp-round-error-detail">
                        {round.error.detail}
                      </p>
                      {round.kind === 'followup' && onRetry && index === list.length - 1 ? (
                        <button
                          type="button"
                          className="interp-round-retry"
                          data-testid="interp-round-retry"
                          onClick={() => {
                            // D-14: Der Knopf verschwindet im selben Zug mit seiner Runde —
                            // die Fokusanforderung ist der einzige Kanal, der den Fokus auf
                            // das neue, neueste `<li>` bringt.
                            if (focusNewestRef) focusNewestRef.current = true
                            onRetry(round.question)
                          }}
                          disabled={retryDisabled === true}
                        >
                          {STREAM_TEXT.retry}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {round.error ? (
                    <p
                      className="interp-round-print-only interp-round-missing"
                      data-testid="interp-round-print-note"
                    >
                      {answer.length > 0 ? STREAM_TEXT.printIncomplete : STREAM_TEXT.noAnswerStored}
                    </p>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ol>
        {limitReached ? (
          <div className="interp-thread-end">
            <p className="interp-thread-limit interp-thread-noprint" data-testid="interp-thread-limit">
              {COMPOSER_TEXT.hintLimit}
            </p>
          </div>
        ) : null}
        {jump ? (
          <div className="interp-new-answer-dock">
            <button
              type="button"
              className="interp-new-answer interp-thread-noprint"
              data-testid="interp-new-answer"
              onClick={handleJump}
            >
              {COMPOSER_TEXT.newAnswer} <span aria-hidden="true">↓</span>
            </button>
          </div>
        ) : null}
          </div>
        </div>
      ) : null}
      {/* Live-Region (D-12): Geschwister der Druckwurzel, außerhalb der Rundenliste und
          außerhalb von `aria-busy`; steht ab dem Mount der Karte im DOM, damit die erste
          Änderung nicht verschluckt wird. Sie ist das zweite Kind der Karte — die fehlende
          Trennlinie der Composer-only-Karte trägt weiterhin die Kartenmodifier-Klasse
          `interp-thread-card--composer-only`, nicht eine `:first-child`-Bedingung. */}
      <div
        className="app-visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="interp-thread-announcer"
      >{announcement}</div>
      {composer}
    </div>
  )
}
