/**
 * streamErrors.js - Klassifikation, Wortlaute und Wiederfreigabezeile eines Stream-Fehlers (CHAT-06)
 * @module streamErrors
 * @description Klassifikation und Wortlaute an genau einer Stelle: Status und Ereignis
 *              entscheiden, nie ein Textmuster. Beide SSE-Leser (`streamFollowup`,
 *              `streamInterpret`) und der Composer-Fehler greifen hierher, damit UI und Spec
 *              denselben Wortlaut prüfen. Bewusst ohne jeden Import — damit ist der Helfer
 *              ohne React und ohne Testframework in Node prüfbar.
 */

/** Die vier Fehlerarten. `aborted` ist ein 200er ohne `done` oder ein Abbruch mitten im Stream. */
export const ERROR_KIND = {
  HTTP: 'http',
  NETWORK: 'network',
  STREAM: 'stream',
  ABORTED: 'aborted',
}

/** Alle neuen Wortlaute der Phase — eine Quelle für UI und Spec (UI-SPEC § Copywriting). */
export const STREAM_TEXT = {
  pendingInitial: 'Analyse wird erstellt ...',
  pendingFollowup: 'Antwort wird erstellt ...',
  // Denk-Status (70.1 D-08/D-10): nur angehängt, Basistexte bleiben unverändert. Der
  // Dauer-Satz wurde in Plan 06 aus den gemessenen Dauern der gewählten Varianten
  // abgeleitet (max. 38,0 s gesamt / 30,928 s bis zum ersten Text — unter einer
  // Minute) und deshalb unverändert übernommen (70.1-COMPARE-RESULT.md).
  thinkingSuffix: ' (denkt nach)',
  thinkingLongHint: 'Das kann bis zu einer Minute dauern.',
  titleError: 'Antwort fehlgeschlagen',
  titleAborted: 'Antwort abgebrochen',
  retry: 'Erneut senden',
  noAnswerStored: 'Für diese Frage wurde keine Antwort gespeichert.',
  printIncomplete: 'Antwort unvollständig.',
  standardNetwork: 'Der Server ist nicht erreichbar. Bitte die Internetverbindung prüfen.',
  standardStream: 'Bei der Erstellung der Antwort ist ein Fehler aufgetreten.',
  standardAborted: 'Die Verbindung wurde beendet, bevor die Antwort vollständig war.',
  standard403Followup: 'Zusatzfragen sind nur für zahlende Mitglieder verfügbar.',
  standard403Initial: 'KI-Interpretation ist Mitgliedern mit Spenderstatus vorbehalten.',
  standard429: 'Das Tageskontingent an Abfragen ist verbraucht.',
  // 62.1-IN-04: ein 4xx ohne brauchbares Detail ist kein Serverausfall. Nur die Zahl des
  // HTTP-Status, nie Backend-Text oder Nutzerdaten (T-62.1-35).
  standard4xx: (status) => `Die Anfrage wurde nicht angenommen (Status ${status}).`,
  loadFailed: 'Analyse konnte nicht geladen werden',
}

/** Nach dieser Dauer (ms) Denkens erscheint der Dauer-Satz in der Wartezeile (70.1 D-10). */
export const THINKING_LONG_HINT_MS = 20000

/** Wortlaute des Composer-Fußes (D-01, D-04, D-17): eine Quelle für UI und Spec. */
export const COMPOSER_TEXT = {
  send: 'Auswertung vertiefen',
  sendAria: 'Auswertung vertiefen: Zusatzfrage senden',
  hintStreaming: 'Eine Antwort wird gerade erstellt.',
  hintLimit: 'Maximale Anzahl von 10 Zusatzfragen erreicht.',
  hintUpsell: 'Zusatzfragen sind nur für zahlende Mitglieder verfügbar.',
  // D-18: Grund der History-Sperre, eine Quelle für UI und Spec. Reine Konstante ohne
  // Sitzungs-, Auswertungs- oder Nutzerdaten (T-62-14).
  historyLock: 'Während die Antwort erstellt wird, kann die Auswertung nicht gewechselt werden.',
  scrollRegion: 'Verlauf der Auswertung, scrollbarer Bereich',
  // Zugänglicher Name des Sprung-Knopfs (D-10): der sichtbare Pfeil „↓" ist `aria-hidden`.
  newAnswer: 'Neue Antwort',
  // Ansage der Live-Region (D-12): eine pro abgeschlossener Runde, nie pro Token. Der Text
  // besteht ausschließlich aus Konstante plus der ordinalen Nummer der Runden mit
  // `kind === 'followup'` (Aufrufer `InterpretationThread.jsx`:
  // `followupNumbers.get(latest.n)`) — nie aus Nutzer- oder Backend-Text (T-62-10).
  announceInitial: 'Erstantwort erhalten.',
  announceFollowup: (n) => `Zusatzfrage ${n} beantwortet.`,
}

/** Browser-Ausnahmetexte sind kein Backend-Detail. */
const BROWSER_NOISE = /^(failed to fetch|network ?error|load failed|fetch failed|the network connection was lost)/i

/** Der alte generische Client-Rückfalltext ist kein Backend-Detail (G1). */
const GENERIC_FALLBACK = /^request failed \(\d{3}\)$/i

/**
 * Prüft, ob ein Fehlertext als Backend-Detail taugt.
 * @param {*} detail - Rohwert aus JSON-`detail` oder Fehlermeldung
 * @returns {boolean} true nur für einen nicht-leeren String ohne Browser-Rauschen
 */
export function isUsableDetail(detail) {
  if (typeof detail !== 'string') return false
  const text = detail.trim()
  if (!text) return false
  if (BROWSER_NOISE.test(text)) return false
  if (GENERIC_FALLBACK.test(text)) return false
  return true
}

/**
 * Liest `Retry-After` als positive ganze Sekundenzahl.
 * @param {Headers|undefined|null} headers - Response-Header
 * @returns {number|null} Sekunden oder null (fehlt, kein Integer, HTTP-Datum)
 */
export function readRetryAfterSeconds(headers) {
  const raw = headers?.get?.('Retry-After')
  if (!raw) return null
  const seconds = Number.parseInt(raw, 10)
  return Number.isInteger(seconds) && seconds > 0 ? seconds : null
}

/**
 * Deutsche Standardmeldung je Fehlerart.
 * @param {string} kind - Einer der `ERROR_KIND`-Werte
 * @param {number} [status] - HTTP-Status für die Serverfehler-Form
 * @returns {string} Standardmeldung, nie leer
 */
export function standardDetail(kind, status) {
  if (kind === ERROR_KIND.NETWORK) return STREAM_TEXT.standardNetwork
  if (kind === ERROR_KIND.STREAM) return STREAM_TEXT.standardStream
  if (kind === ERROR_KIND.ABORTED) return STREAM_TEXT.standardAborted
  // 62.1-IN-04: 4xx ist ein Client-Fehler, kein Serverausfall. Der Zweig steht vor dem
  // bisherigen Rückfall, damit der 5xx-Wortlaut unerreicht für 400–499 bleibt.
  if (Number.isInteger(status) && status >= 400 && status < 500) return STREAM_TEXT.standard4xx(status)
  return `Die Antwort konnte nicht erstellt werden (Serverfehler ${status}).`
}

/**
 * Baut die optionale Zeile „Erneut möglich ab …" aus `Retry-After`.
 * @param {number|null} seconds - Sekunden bis zur Wiederfreigabe
 * @param {number} [now] - Bezugszeitpunkt in Millisekunden
 * @returns {string} Zeile oder leerer String
 */
export function retryAfterLine(seconds, now = Date.now()) {
  if (!Number.isInteger(seconds) || seconds <= 0) return ''
  const at = new Date(now + seconds * 1000)
  const time = at.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
  const today = new Date(now).toDateString()
  const tomorrow = new Date(now + 24 * 60 * 60 * 1000).toDateString()
  if (at.toDateString() === today) return `Erneut möglich ab ${time} Uhr`
  if (at.toDateString() === tomorrow) return `Erneut möglich ab morgen, ${time} Uhr`
  const date = at.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' })
  return `Erneut möglich ab ${date}, ${time} Uhr`
}

/**
 * Erzeugt den klassifizierten Fehler, den beide SSE-Leser und der Composer tragen.
 * @param {string} kind - Einer der `ERROR_KIND`-Werte
 * @param {*} detail - Rohwert des Backend-Details (darf fehlen)
 * @param {{status?: number, retryAfterSeconds?: number, fallback?: string}} [options]
 * @returns {Error} `message` ist das brauchbare Detail oder die Standardmeldung der Klasse
 */
export function streamError(kind, detail, options = {}) {
  const usable = isUsableDetail(detail)
  const message = usable ? detail.trim() : (options.fallback || standardDetail(kind, options.status))
  const err = new Error(message)
  err.kind = kind
  err.detail = detail
  err.status = options.status ?? null
  err.retryAfterSeconds = options.retryAfterSeconds ?? null
  return err
}

/**
 * Formt den globalen Fehlerkasten (`resp.ok === false`) in einen anzeigbaren Text.
 * @param {{ok?: boolean, error?: string, status?: number, retryAfterSeconds?: number,
 *          data?: {detail?: string}}|null|undefined} resp - Seiten-Response
 * @returns {string} Leerstring, wenn kein Fehler vorliegt
 */
export function formatStreamErrorMessage(resp) {
  if (!resp || resp.ok !== false) return ''
  const detail = isUsableDetail(resp.error)
    ? resp.error
    : isUsableDetail(resp.data?.detail)
      ? resp.data.detail
      : STREAM_TEXT.loadFailed
  const line = resp.status === 429 ? retryAfterLine(resp.retryAfterSeconds) : ''
  return line ? `${detail}\n${line}` : detail
}
