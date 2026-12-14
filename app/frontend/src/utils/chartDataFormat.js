/**
 * chartDataFormat.js - Gemeinsame Formatierung der Chartdaten (CHART-01, Quick 261205-f08)
 * @module chartDataFormat
 * @description Die einzige Stelle, an der Grad/Minute und Orbis der Chartdaten formatiert und
 *              eine Chartdaten-Gruppe auf Zeilen geprüft wird. Schirm (`ChartDataGroup` in
 *              `InterpretationPage.jsx`) und PDF-Ausdruck (`pdfExport.js`) nutzen dieselben
 *              Funktionen, damit beide Darstellungen nie auseinanderlaufen. Bewusst ohne jeden
 *              Import — damit ist das Modul ohne React und ohne Testframework in Node prüfbar.
 */

/**
 * Grad und Minute als `12°04'` (Minute immer zweistellig).
 * @param {number|string} degree
 * @param {number|string} minute
 * @returns {string}
 */
export function formatDegreeMinute(degree, minute) {
  return `${degree}°${String(minute).padStart(2, '0')}'`
}

/**
 * Orbis mit einer Nachkommastelle, Komma als Dezimaltrenner: `3,2°`.
 * @param {number|string} orb
 * @returns {string}
 */
export function formatOrb(orb) {
  return `${Number(orb).toFixed(1).replace('.', ',')}°`
}

/**
 * Ob eine Chartdaten-Gruppe mindestens eine Zeile (Planet, Aspekt oder Haus) enthält.
 * Null-/undefined-sicher; Nicht-Arrays zählen als leer.
 * @param {object|null|undefined} group
 * @returns {boolean}
 */
export function chartDataGroupHasRows(group) {
  if (!group) return false
  return ['planets', 'aspects', 'houses'].some(
    (field) => Array.isArray(group[field]) && group[field].length > 0
  )
}
