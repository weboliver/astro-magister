/**
 * markdown — die eine Render-Naht der statischen Wiki-Seiten (D-02, D-26).
 *
 * `marked` 18.0.3 saniert nichts: rohes HTML aus einem Admin-Eintrag geht unverändert durch und
 * `[klick](javascript:alert(1))` wird zu einem ausführbaren Link (gemessen,
 * `evidence/cr-01-sanitizer.txt`). Die vier öffentlichen Seitenfamilien geben das Ergebnis als
 * `set:html` aus — der Allowlist-Pass liegt deshalb **im Renderer** und nicht als Nachfilter
 * (D-02): alles, was `marked` selbst erzeugt, bleibt erlaubt; rohes HTML und fremde Schemata
 * fallen weg.
 *
 * `marked.use()` mutiert ein Prozess-Singleton (Pitfall 4). Dieses Modul führt es **genau
 * einmal** aus, und alle vier Seiten importieren nur `renderMarkdown()`. Ein direkter
 * `import { marked }` in einer Seite würde je nach Import-Reihenfolge ungefiltert rendern.
 *
 * Kein `fetch`, keine Konsole: die Funktionen sind reine ESM-Funktionen und ohne Astro-Build
 * prüfbar (`app/wiki/scripts/check-markdown-sanitizer.mjs`).
 *
 * @module markdown
 */
import { marked } from 'marked'

/** Erlaubte Schemata für `href`/`src` — alles andere wird verworfen. */
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:'])

/**
 * Textkontext: nur die drei Zeichen, die HTML-Struktur bedeuten.
 * `&` zuerst, sonst würden die eigenen Ersetzungen doppelt kodiert.
 * @param {unknown} value - Rohwert aus dem Markdown
 * @returns {string} escaped Text
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Attributkontext: zusätzlich das Anführungszeichen — sonst verlässt ein Ziel das Attribut.
 * @param {unknown} value - Rohwert aus dem Markdown
 * @returns {string} escaped Attributwert (ohne umschließende Anführungszeichen)
 */
export function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, '&quot;')
}

/**
 * Ein `href`/`src`-Ziel auf die Schema-Allowlist reduzieren.
 *
 * Zuerst wird normalisiert **wie der WHATWG-URL-Parser** (K-04/K-18): führende und
 * abschließende C0-Steuerzeichen und Leerzeichen fallen weg, danach jedes Tab/LF/CR im String.
 * Innere Leerzeichen bleiben stehen, weil WHATWG sie nicht entfernt — `[a](<my page.html>)`
 * behält damit sein Ziel (K-18). Ohne diesen Schritt bliebe `java\tscript:` ein „relatives"
 * Ziel; der Browser entfernt den Tab selbst und führt `javascript:` aus.
 *
 * Danach gilt: kein Schema → relatives/Anker-Ziel, bleibt erlaubt. Schema in der Allowlist →
 * Ziel bleibt (bereinigt) stehen. Schema außerhalb der Allowlist oder nicht parsebar → leerer
 * String (der Aufrufer lässt das Ziel dann weg).
 *
 * Zeichenreferenzen (`&#106;`, `&colon;`) bleiben Text: `escapeAttr` macht aus `&` ein `&amp;`,
 * der Browser dekodiert sie im Attribut also nicht zu `javascript:`.
 *
 * @param {unknown} value - Rohziel aus dem Markdown-Token
 * @returns {string} bereinigtes Ziel oder `''`, wenn es verworfen wird
 */
export function safeHref(value) {
  const target = String(value ?? '')
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
    .replace(/[\t\n\r]/g, '')
  if (!target) return ''
  // Ohne Schema ist das Ziel relativ (`/x`, `./x`, `#x`) und bleibt erlaubt.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) return target
  try {
    const scheme = new URL(target).protocol.toLowerCase()
    return SAFE_SCHEMES.has(scheme) ? target : ''
  } catch {
    // Nicht parsebar (z. B. `http:` ohne Rest): lieber kein Ziel als ein unklares.
    return ''
  }
}

/**
 * Der Allowlist-Renderer. `marked` ruft die Methoden mit dem Renderer als `this` auf, deshalb
 * steht in `link()` der Inline-Inhalt des Linktextes über `this.parser.parseInline(tokens)` zur
 * Verfügung.
 */
const renderer = {
  // Rohes HTML wird **sichtbar als Text** ausgegeben statt still verschluckt: ein leeres
  // Ergebnis würde vorhandene Admin-Inhalte mit eingebettetem HTML (z. B. `<br>` im Impressum)
  // unbemerkt verlieren (K-04). Escapen ist ebenso sicher und macht den Fall sichtbar.
  html({ text }) {
    return escapeHtml(text)
  },

  link({ href, title, tokens }) {
    const label = this.parser.parseInline(tokens)
    const target = safeHref(href)
    // Unzulässiges Ziel: der Linktext bleibt stehen, das Ziel fällt weg.
    if (!target) return label
    const titleAttr = title ? ` title="${escapeAttr(title)}"` : ''
    return `<a href="${escapeAttr(target)}"${titleAttr}>${label}</a>`
  },

  image({ href, title, text }) {
    const target = safeHref(href)
    // Unzulässiges Ziel: der Alternativtext bleibt als Text stehen, kein `<img>`.
    if (!target) return escapeAttr(text)
    const titleAttr = title ? ` title="${escapeAttr(title)}"` : ''
    return `<img src="${escapeAttr(target)}" alt="${escapeAttr(text)}"${titleAttr}>`
  },
}

// Genau einmal auf Modulebene: `marked.use` ist ein Prozess-Singleton, alle vier Seiten teilen
// diesen Renderer (Pitfall 4).
marked.use({ renderer })

/**
 * Markdown zu HTML, gefiltert über den Allowlist-Renderer.
 * @param {unknown} text - Markdown aus einem Wiki-Eintrag (`null`/`undefined` ergeben `''`)
 * @returns {string} HTML ohne rohes Markup und ohne fremde Schemata
 */
export function renderMarkdown(text) {
  return marked.parse(String(text ?? ''))
}
