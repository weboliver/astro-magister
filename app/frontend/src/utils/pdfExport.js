import { apiUrl } from '../services/api.js'
import { formatDegreeMinute, formatOrb, chartDataGroupHasRows } from './chartDataFormat.js'

/**
 * Öffnet ein neues Browserfenster mit der gerenderten Auswertung und
 * löst den Druckdialog aus (→ "Als PDF speichern").
 *
 * @param {string}      title                   Titel der Auswertung
 * @param {HTMLElement} element                 Das gerenderte Markdown-Element
 * @param {object}      [opts]
 * @param {string}      [opts.personName]        Name der Person
 * @param {string}      [opts.birthDate]         Geburtsdatum (formatiert, z.B. "15.3.1990")
 * @param {string}      [opts.birthCity]         Geburtsstadt
 * @param {string}      [opts.birthRegionCode]   Bundesland-Code (z.B. "06")
 * @param {string}      [opts.birthCountryCode]  Länder-Code (z.B. "GM" oder "DE")
 * @param {string}      [opts.additionalQuestion] Erste Frage (Frage der Runde 1)
 * @param {string}      [opts.imageUrl]          Blob-URL oder reguläre URL der Chart-Grafik
 * @param {Function}    [opts.loadChartData]     Liefert die Chartdaten (`{ groups: [...] }`) oder
 *                                               `null`; wird erst nach dem Öffnen des Fensters
 *                                               aufgerufen. Ohne Daten druckt das PDF ohne Tabellen.
 * @param {Array<{label: string, value: string}>} [opts.metaRows] Optionale Meta-Zeilen (z. B.
 *                                               für zwei Personen und Stichtag). Sind sie nicht leer,
 *                                               ersetzen sie die Personen-Zeilen; ohne sie bleibt
 *                                               der Kopf unverändert.
 */
export async function printInterpretationAsPdf(title, element, { personName, birthDate, birthCity, birthRegionCode, birthCountryCode, additionalQuestion, imageUrl, loadChartData, metaRows } = {}) {
  if (!element) return

  // Das Fenster wird ZUERST geöffnet, noch im Gesten-Kontext des Klicks (IN-08). Vorher stand
  // `window.open` hinter zwei Netzwerk-Requests und einem FileReader: bei langsamem
  // `/locations/countries` oder großem Chart-Blob fiel der Aufruf aus der transienten
  // Nutzeraktivierung und der Popup-Blocker schlug zu — der Nutzer sah nur den `alert` unten.
  // Der Inhalt wird in dasselbe Fenster geschrieben, sobald die Daten da sind.
  const win = window.open('', '_blank')
  if (!win) {
    alert('Popup wurde blockiert. Bitte Popup-Blocker für diese Seite deaktivieren.')
    return
  }

  // Chartdaten-Tabellen (Quick 261205-f08): der Abruf startet erst HIER, nach `window.open` und
  // dem Blocker-Check — vorher fiele das Fenster aus der Nutzeraktivierung (IN-08). Er läuft
  // parallel zu Ortsauflösung und Bildkonvertierung und wirft nie: Fehler, Zeitlimit oder
  // fehlende Daten drucken das PDF einfach ohne Tabellen.
  const chartDataPromise = typeof loadChartData === 'function'
    ? Promise.resolve().then(() => loadChartData()).catch(() => null)
    : Promise.resolve(null)

  // Der gerenderte Markdown-Baum wird ROH übernommen (IN-10): diese Zeile ist nur deshalb sicher,
  // weil der Inhalt aus zwei Zusagen stammt, die hier nicht lokal prüfbar sind —
  //   1. `MarkdownRenderer` rendert ohne `rehype-raw`, d. h. Quell-HTML im Markdown wird escaped
  //      (kein `innerHTML` aus Fremdquellen in diesem Baum), und
  //   2. das Popup erbt die strenge CSP des Openers (Begründung unten am `write`), sodass ein
  //      eingeschmuggeltes `<script>`/`on…`-Attribut nicht ausgeführt würde.
  // Wer eine dieser beiden Zusagen ändert, muss diese Zeile entschärfen (sanitizen) — nicht
  // umgekehrt. Der Wert landet unten in `${htmlContent}` im Popup-Body.
  const htmlContent = element.innerHTML

  // Länder- und Bundesland-Codes in Namen auflösen
  let birthPlace = ''
  try {
    const [countriesRes, regionsRes] = await Promise.all([
      birthCountryCode ? fetch(apiUrl('/locations/countries'), { credentials: 'include' }) : Promise.resolve(null),
      birthCountryCode && birthRegionCode ? fetch(apiUrl(`/locations/regions?country=${encodeURIComponent(birthCountryCode)}`), { credentials: 'include' }) : Promise.resolve(null),
    ])
    let countryName = birthCountryCode || ''
    let regionName = birthRegionCode || ''
    if (countriesRes?.ok) {
      const countries = await countriesRes.json()
      const found = countries.find(c => c.code?.toUpperCase() === birthCountryCode?.toUpperCase())
      if (found) countryName = found.name
    }
    if (regionsRes?.ok) {
      const regions = await regionsRes.json()
      const found = regions.find(r => r.code === birthRegionCode)
      if (found) regionName = found.name
    }
    birthPlace = [birthCity, regionName, countryName].filter(Boolean).join(', ')
  } catch {
    birthPlace = [birthCity, birthRegionCode, birthCountryCode].filter(Boolean).join(', ')
  }

  // Blob-URL → base64 Data-URL konvertieren, damit das Popup die Grafik unabhängig von der
  // Lebensdauer der Blob-URL einbettet (useChartCache widerruft alte URLs).
  //
  // Bewusst KEIN fetch(): seit Phase 47 gilt `connect-src 'self'`, und `blob:` fällt nicht unter
  // 'self' — fetch(blobUrl) wurde blockiert, der catch verschluckte den Fehler und das PDF kam
  // ohne Grafik. Ein <img> lädt über `img-src 'self' data: blob:` und ist damit erlaubt; das
  // Canvas einer same-origin Blob-Grafik ist nicht "tainted", toDataURL funktioniert.
  let imageDataUrl = null
  if (imageUrl) {
    try {
      imageDataUrl = await imageUrlToDataUrl(imageUrl)
    } catch {
      // Grafik konnte nicht geladen werden – trotzdem weitermachen
    }
  }

  const displayName = personName ? personName.charAt(0).toUpperCase() + personName.slice(1) : ''
  const hasMetaRows = Array.isArray(metaRows) && metaRows.length > 0
  const metaHasContent = hasMetaRows || personName || birthDate || birthPlace || additionalQuestion
  let metaBlock = ''
  if (hasMetaRows) {
    const metaRowHtml = (label, value) => `<div class="pdf-meta-row"><span class="pdf-meta-label">${escapeHtml(label)}:</span> <span>${escapeHtml(value)}</span></div>`
    const rowsHtml = metaRows
      .filter((row) => row && row.value !== null && row.value !== undefined && String(row.value) !== '')
      .map((row) => metaRowHtml(row.label ?? '', row.value))
      .join('\n      ')
    const questionHtml = additionalQuestion ? metaRowHtml('Erste Frage', additionalQuestion) : ''
    metaBlock = `
    <div class="pdf-meta-block">
      ${rowsHtml}
      ${questionHtml}
    </div>
    <hr>`
  } else if (metaHasContent) {
    metaBlock = `
    <div class="pdf-meta-block">
      ${displayName  ? `<div class="pdf-meta-row"><span class="pdf-meta-label">Person:</span> <span>${escapeHtml(displayName)}</span></div>` : ''}
      ${birthDate    ? `<div class="pdf-meta-row"><span class="pdf-meta-label">Geburtsdatum:</span> <span>${escapeHtml(birthDate)}</span></div>` : ''}
      ${birthPlace   ? `<div class="pdf-meta-row"><span class="pdf-meta-label">Geburtsort:</span> <span>${escapeHtml(birthPlace)}</span></div>` : ''}
      ${additionalQuestion ? `<div class="pdf-meta-row"><span class="pdf-meta-label">Erste Frage:</span> <span>${escapeHtml(additionalQuestion)}</span></div>` : ''}
    </div>
    <hr>`
  }

  const chartData = await chartDataPromise
  const imageHtml = imageDataUrl
    ? `<div class="pdf-chart"><img src="${escapeHtml(imageDataUrl)}" alt="Chart" /></div>`
    : ''
  // Fehlt die Grafik, stehen die Tabellen trotzdem an derselben Stelle; fehlt beides, entfällt
  // der Abschnitt samt Trennlinie.
  const chartDataHtml = buildChartDataBlock(chartData)
  const chartBlock = imageHtml || chartDataHtml ? `${imageHtml}${chartDataHtml}<hr>` : ''

  win.document.write(`<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(title)}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      font-family: Georgia, 'Times New Roman', serif;
      max-width: 720px;
      margin: 48px auto;
      padding: 0 24px;
      color: #1a1a2e;
      line-height: 1.7;
      font-size: 15px;
    }
    h1.pdf-title {
      font-size: 1.5em;
      color: #0f766e;
      border-bottom: 2px solid #0f766e;
      padding-bottom: 8px;
      margin-bottom: 16px;
    }
    .pdf-meta-block { margin-bottom: 4px; font-family: Inter, Arial, sans-serif; font-size: 0.95em; }
    .pdf-meta-row { margin: 3px 0; }
    .pdf-meta-label { font-weight: 700; min-width: 130px; display: inline-block; }
    .pdf-chart { text-align: center; margin: 20px 0; }
    .pdf-chart img { max-width: 100%; max-height: 480px; object-fit: contain; border-radius: 8px; }
    h1, h2, h3 { color: #11243d; margin-top: 1.4em; }
    h1 { font-size: 1.3em; }
    h2 { font-size: 1.15em; }
    h3 { font-size: 1.05em; }
    p { margin: 0.5em 0 0.8em; }
    ul, ol { padding-left: 1.5em; margin: 0.4em 0 0.8em; }
    li { margin-bottom: 0.25em; }
    strong { font-weight: 700; }
    em { font-style: italic; }
    code { font-family: 'Courier New', monospace; background: #f0f0f0; padding: 1px 4px; border-radius: 3px; font-size: 0.9em; }
    pre { background: #f5f5f5; padding: 12px; border-radius: 6px; overflow-x: auto; }
    hr { border: none; border-top: 1px solid #c8c0b0; margin: 1.6em 0; }
    table { border-collapse: collapse; width: 100%; margin: 0.8em 0; }
    th, td { border: 1px solid #ccc; padding: 6px 10px; text-align: left; }
    th { background: #f0ece4; }
    /* Phase 60 (D-09): der Ausdruck ist ein durchlaufendes Dokument, kein Screenshot der
       Oberfläche. Das Popup lädt App-Stylesheets nicht — diese Regeln sind die zweite Pflege
       derselben Druckregeln (die erste steht in styles.css unter @media print). Keine dieser
       Regeln darf als Inline-Style ins Markup wandern. */
    .interp-thread{list-style:none;margin:0;padding:0}
    .interp-round{margin:0;padding:0;border:none;background:none}
    .interp-round + .interp-round{border-top:2px solid #c8c0b0;margin-top:1.6em;padding-top:1.2em}
    .interp-round-title{font-family:Inter,Arial,sans-serif;font-size:0.95em;font-weight:600;letter-spacing:.02em;color:#0f766e;margin:0 0 0.6em;break-after:avoid;page-break-after:avoid}
    .interp-round-question{font-style:italic;white-space:pre-wrap;margin:0 0 0.8em;padding:0;border:none;background:none}
    .interp-round-missing{font-style:italic;color:#555}
    .interp-round-pending,.interp-thread-noprint,.app-visually-hidden{display:none}
    /* Chartdaten-Tabellen (Quick 261205-f08): streng auf die eigenen Klassen begrenzt, damit
       Markdown-Tabellen in den Antworten unverändert bleiben. */
    .pdf-chart-data{font-family:Inter,Arial,sans-serif;font-size:0.85em;font-variant-numeric:tabular-nums;margin:0 0 0.4em}
    .pdf-chart-data-group-title{font-size:1em;color:#11243d;margin:1em 0 0.4em;break-after:avoid;page-break-after:avoid}
    .pdf-chart-data-table{margin:0.4em 0 1em}
    .pdf-chart-data-table caption{text-align:left;font-weight:700;margin-bottom:0.3em}
    .pdf-chart-data-table th,.pdf-chart-data-table td{padding:3px 8px}
    .pdf-chart-data-table thead{display:table-header-group}
    .pdf-chart-data-table tbody th{background:none;font-weight:normal}
    .pdf-chart-data-table tr{break-inside:avoid;page-break-inside:avoid}
    .pdf-chart-data-num{text-align:right;white-space:nowrap}
    @media print{
      body { margin: 20px; max-width: 100%; }
      h1.pdf-title { color: #000; border-color: #000; }
      h1, h2, h3 { color: #000; }
      .interp-round-title{color:#000}
      .pdf-chart-data-group-title{color:#000}
    }
  </style>
</head>
<body>
  <h1 class="pdf-title">${escapeHtml(title)}</h1>
  ${metaBlock}
  ${chartBlock}
  ${htmlContent}
</body>
</html>`)

  // Phase 47 (R-02): the popup document must not carry an inline script block. An about:blank
  // window inherits the opener's CSP (CSP3 / HTML policy container), and the enforced policy in
  // the nginx templates only allows scripts carrying the per-request nonce — which this
  // browser-written document never gets, so an inline script here would simply be blocked.
  // The print dialog is therefore triggered from the OPENER (ordinary code, not subject to the
  // popup document's CSP). The listener is registered AFTER document.write because
  // document.open() discards the window's listeners, and close() is needed for load to fire.
  win.addEventListener('load', () => { win.focus(); win.print(); }, { once: true })
  win.document.close()
}

/** Lädt eine Bild-URL über ein <img> (CSP img-src) und liefert sie als PNG-Data-URL. */
function imageUrlToDataUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        canvas.getContext('2d').drawImage(img, 0, 0)
        resolve(canvas.toDataURL('image/png'))
      } catch (err) {
        reject(err)
      }
    }
    img.onerror = reject
    img.src = url
  })
}

/** Escaped wie `escapeHtml`, aber null/undefined als Leerstring (wie JSX am Schirm). */
function cell(value) {
  return value === null || value === undefined ? '' : escapeHtml(value)
}

/** Eine Chartdaten-Tabelle: Caption, Kopf mit `th scope="col"` (Spalten wie am Schirm), Zeilen. */
function chartDataTable(caption, columns, rowsHtml) {
  const head = columns.map((col) => `<th scope="col">${escapeHtml(col)}</th>`).join('')
  return `<table class="pdf-chart-data-table"><caption>${escapeHtml(caption)}</caption>`
    + `<thead><tr>${head}</tr></thead><tbody>${rowsHtml}</tbody></table>`
}

/**
 * Chartdaten als HTML-String — derselbe Vertrag wie `ChartDataGroup` am Schirm: Gruppen in
 * gelieferter Reihenfolge, ohne Sortieren/Filtern/Ableiten; Beschriftung nur bei mehr als einer
 * Gruppe; Gruppen ohne Zeilen entfallen; eine Tabelle nur bei nicht-leerem Array. Jeder Wert
 * läuft durch `escapeHtml` (Gruppenlabels sind nutzergesteuert, z. B. Personennamen), kein
 * Inline-Style. Liefert `''`, wenn nichts zu drucken ist.
 * @param {object|null} data - `{ groups: [{ label, planets, aspects, houses }] }`
 * @returns {string}
 */
function buildChartDataBlock(data) {
  const groups = Array.isArray(data?.groups) ? data.groups : []
  const showLabel = groups.length > 1
  const groupsHtml = groups.filter(chartDataGroupHasRows).map((group) => {
    const planets = Array.isArray(group.planets) ? group.planets : []
    const aspects = Array.isArray(group.aspects) ? group.aspects : []
    const houses = Array.isArray(group.houses) ? group.houses : []
    const parts = []
    if (showLabel) parts.push(`<h3 class="pdf-chart-data-group-title">${cell(group.label)}</h3>`)
    if (planets.length) {
      const rows = planets.map((planet) => {
        const retro = planet?.retrograde
          ? '<span aria-hidden="true">℞</span><span class="app-visually-hidden">rückläufig</span>'
          : ''
        return `<tr><th scope="row">${cell(planet?.name)}${retro}</th><td>${cell(planet?.sign)}</td>`
          + `<td class="pdf-chart-data-num">${cell(formatDegreeMinute(planet?.degree, planet?.minute))}</td></tr>`
      }).join('')
      parts.push(chartDataTable('Planeten', ['Name', 'Zeichen', 'Grad/Min.'], rows))
    }
    if (aspects.length) {
      const rows = aspects.map((aspect) => (
        `<tr><th scope="row">${cell(aspect?.a)} – ${cell(aspect?.b)}</th><td>${cell(aspect?.aspect)}</td>`
          + `<td class="pdf-chart-data-num">${cell(formatOrb(aspect?.orb))}</td></tr>`
      )).join('')
      parts.push(chartDataTable('Aspekte', ['Beteiligte', 'Aspekt', 'Orbis'], rows))
    }
    if (houses.length) {
      const rows = houses.map((house) => (
        `<tr><th scope="row">${cell(house?.house)}</th><td>${cell(house?.sign)}</td>`
          + `<td class="pdf-chart-data-num">${cell(formatDegreeMinute(house?.degree, house?.minute))}</td></tr>`
      )).join('')
      parts.push(chartDataTable('Häuser', ['Haus', 'Zeichen', 'Grad/Min.'], rows))
    }
    return `<div class="pdf-chart-data-group">${parts.join('')}</div>`
  }).join('')
  return groupsHtml ? `<section class="pdf-chart-data">${groupsHtml}</section>` : ''
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

