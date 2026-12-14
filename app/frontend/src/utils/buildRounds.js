/**
 * buildRounds.js - Reines Lesemodell einer gespeicherten Auswertung (CHAT-02, D-01)
 * @module buildRounds
 * @description Bildet die sichtbaren Runden ausschließlich aus `role` und `position`. Die
 *              Rohform (gespeicherter String, `role="query"` auf Position 1) wird nie zerlegt:
 *              `role="query"` trägt dort den vollständigen Chart-Prompt und wird deshalb
 *              vollständig verworfen — er ist weder Frage noch Antwort und beeinflusst die
 *              Rundenzahl nicht. Die Rundennummer `n` ist ein laufender Index über die
 *              verbleibenden Gruppen, nie die `position` (Legacy-Sessions haben Lücken wie
 *              1, 3, 4, 5). Bewusst ohne jeden Import — damit ist der Mapper ohne React und
 *              ohne Testframework in Node prüfbar.
 */

/** Reihenfolge innerhalb einer Position — dieselbe Ordnung wie `_ROLE_ORDER` des Backends. */
const ROLE_RANK = { user: 0, query: 1, assistant: 2 }

/**
 * Leitet die sichtbaren Runden aus den gespeicherten Nachrichten ab.
 * @param {Array<{id?: number, position: number, role: string, content: string}>} messages
 * @returns {Array<{n: number, position: number, kind: 'initial'|'followup',
 *                  question: string, answer: string, streaming: boolean}>}
 */
export function buildRounds(messages) {
  const ordered = (Array.isArray(messages) ? [...messages] : []).sort(
    (a, b) => (a.position ?? 0) - (b.position ?? 0) ||
      (ROLE_RANK[a.role] ?? 99) - (ROLE_RANK[b.role] ?? 99)
  )

  // position -> { q, a }: genau eine Frage und eine (ggf. zusammengeführte) Antwort je Runde.
  const groups = new Map()
  for (const msg of ordered) {
    if (msg.role === 'query') continue
    if (msg.role !== 'user' && msg.role !== 'assistant') continue
    const group = groups.get(msg.position) || { q: '', a: '' }
    if (msg.role === 'user') {
      // Die erste nicht-leere `user`-Zeile einer Position gewinnt: eine leere Zeile auf
      // Position 1 bedeutet „keine Erstantwort-Frage" und erzeugt keinen Frageblock. Der
      // gespeicherte Text bleibt ungetrimmt — nur die Leerheitsprüfung trimmt.
      if (!group.q.trim()) group.q = msg.content || ''
    } else {
      const content = msg.content || ''
      group.a = group.a ? `${group.a}\n\n${content}` : content
    }
    groups.set(msg.position, group)
  }

  // Eine Gruppe ohne `assistant` und ohne nicht-leere Frage fällt weg (abgebrochener Request).
  return [...groups.entries()]
    .sort((x, y) => Number(x[0]) - Number(y[0]))
    .filter(([, group]) => group.a.length > 0 || group.q.trim().length > 0)
    .map(([position, group], index) => ({
      n: index + 1,
      position,
      kind: index === 0 ? 'initial' : 'followup',
      question: group.q,
      answer: group.a,
      streaming: false,
    }))
}
