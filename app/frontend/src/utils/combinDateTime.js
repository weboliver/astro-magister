/**
 * combinDateTime.js — reine Stichtag-, Zonen-, Combin-Zeilen- und Signaturfunktionen.
 * @module combinDateTime
 * @description Ohne React und ohne Vite-Globals, damit der Node-Teil des E2E-Specs die
 *              Funktionen direkt importieren kann (Muster `pickerLocale.js`). Der Stichtag
 *              liegt als Wandzeit-Komponenten plus IANA-Zonenname vor, nie als Browser-`Date`.
 */

/** Zweistellige Auffüllung. */
function pad2(value) {
  return String(value).padStart(2, '0')
}

/** Vierstellige Jahresauffüllung. */
function pad4(value) {
  return String(value).padStart(4, '0')
}

/**
 * Tageszahl eines Monats (Monat 1..12).
 * @param {number} year - Jahr
 * @param {number} month - Monat 1..12
 * @returns {number} Tageszahl
 */
export function daysInMonth(year, month) {
  const date = new Date(0)
  // `month` ist 1-basiert; als 0-basierter Folgemonat mit Tag 0 ergibt sich der letzte Tag
  // des gewünschten Monats. `setUTCFullYear` umgeht die 1900er-Abbildung von `Date.UTC` bei
  // Jahren unter 100.
  date.setUTCFullYear(year, month, 0)
  return date.getUTCDate()
}

/**
 * Verschiebt den Stichtag um ganze Tage; die Wandzeit bleibt stehen.
 * @param {{year:number, month:number, day:number, hour:number, minute:number}} parts - Stichtag
 * @param {number} delta - Tage (positiv oder negativ)
 * @returns {{year:number, month:number, day:number, hour:number, minute:number}} Neuer Stichtag
 */
export function stepStichtagDay(parts, delta) {
  const date = new Date(0)
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day)
  date.setUTCDate(date.getUTCDate() + delta)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: parts.hour,
    minute: parts.minute,
  }
}

/**
 * Verschiebt den Stichtag um ganze Monate und klemmt den Tag auf den letzten Tag des
 * Zielmonats (D-04: kein gemerkter Tag, kein übersprungener Monat).
 * @param {{year:number, month:number, day:number, hour:number, minute:number}} parts - Stichtag
 * @param {number} delta - Monate (positiv oder negativ)
 * @returns {{year:number, month:number, day:number, hour:number, minute:number}} Neuer Stichtag
 */
export function stepStichtagMonth(parts, delta) {
  const total = parts.year * 12 + (parts.month - 1) + delta
  const year = Math.floor(total / 12)
  const month = ((total % 12) + 12) % 12 + 1
  const day = Math.min(parts.day, daysInMonth(year, month))
  return { year, month, day, hour: parts.hour, minute: parts.minute }
}

/**
 * Liest einen Flatpickr-Text `TT.MM.JJJJ HH:MM` (einstellige Tag-/Monatszahlen erlaubt).
 * @param {string} dateStr - Formatierter Text aus Flatpickr
 * @returns {{year:number, month:number, day:number, hour:number, minute:number}|null} Teile oder null
 */
export function parsePickerDateStr(dateStr) {
  if (typeof dateStr !== 'string') return null
  const match = dateStr.trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{1,4})\s+(\d{1,2}):(\d{1,2})$/)
  if (!match) return null
  const day = Number(match[1])
  const month = Number(match[2])
  const year = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  if (year < 1 || year > 9999) return null
  if (month < 1 || month > 12) return null
  if (day < 1 || day > daysInMonth(year, month)) return null
  if (hour > 23 || minute > 59) return null
  return { year, month, day, hour, minute }
}

/**
 * Formatiert den Stichtag als `TT.MM.JJJJ HH:MM`.
 * @param {{year:number, month:number, day:number, hour:number, minute:number}|null} parts - Stichtag
 * @returns {string} Formatierter Text
 */
export function formatPickerDateStr(parts) {
  if (!parts) return ''
  return `${pad2(parts.day)}.${pad2(parts.month)}.${pad4(parts.year)} ${pad2(parts.hour)}:${pad2(parts.minute)}`
}

/**
 * Zeitzone des Browsers, sonst `UTC`.
 * @returns {string} IANA-Zonenname
 */
export function getBrowserTimeZone() {
  try {
    if (typeof Intl !== 'undefined') {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
      if (zone) return zone
    }
  } catch (_) { /* Fallback unten */ }
  return 'UTC'
}

/**
 * Prüft, ob die Laufzeit die IANA-Zone kennt.
 * @param {string} zone - Zonenname
 * @returns {boolean} true bei gültigem Namen
 */
export function isValidTimeZone(zone) {
  if (typeof zone !== 'string' || !zone) return false
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone })
    return true
  } catch (_) {
    return false
  }
}

/**
 * Zone des Stichtags aus Person A (D-01): gültige Wohnort-Zeitzone, sonst gültige
 * Geburts-Zeitzone, sonst die Fallback-Zone (Browser-Zone). Ungültige Namen werden
 * übergangen, damit sie weder die Verlaufsliste abstürzen lassen noch an die API gehen.
 * @param {object|null|undefined} person - Person A
 * @param {string} fallbackZone - Browser-Zone
 * @returns {string} Gültiger IANA-Zonenname
 */
export function resolvePersonTimeZone(person, fallbackZone) {
  return [person?.residence_timezone, person?.birth_timezone].find(isValidTimeZone) || fallbackZone
}

/** Formatiert einen Zeitpunkt in einer Zone als Wandzeit-Komponenten. */
function formatZonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const values = {}
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = part.value
  }
  const hour = Number(values.hour)
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    // Manche ICU-Versionen liefern trotz h23 die Stunde 24 für Mitternacht.
    hour: hour === 24 ? 0 : hour,
    minute: Number(values.minute),
  }
}

/**
 * Aktueller Moment in einer Zone, auf die Minute; Sekunden werden abgeschnitten.
 * @param {string} timeZone - IANA-Zonenname
 * @param {Date} [now] - Bezugszeitpunkt
 * @returns {{year:number, month:number, day:number, hour:number, minute:number}} Wandzeit-Teile
 */
export function nowInTimeZone(timeZone, now = new Date()) {
  try {
    return formatZonedParts(now, timeZone)
  } catch (_) {
    return formatZonedParts(now, 'UTC')
  }
}

/**
 * Rechnet gespeicherte UTC-Komponenten in die Wandzeit einer Zone um (D-16).
 * @param {{year:number, month:number, day:number, hour:number, minute:number, second?:number}} parts - UTC-Teile
 * @param {string} timeZone - IANA-Zonenname
 * @returns {{year:number, month:number, day:number, hour:number, minute:number}} Wandzeit-Teile
 */
export function utcComponentsToZoned(parts, timeZone) {
  const utc = new Date(0)
  utc.setUTCFullYear(parts.year, parts.month - 1, parts.day)
  utc.setUTCHours(parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0, 0)
  return nowInTimeZone(timeZone, utc)
}

/** Wandzeit-Komponenten als Millisekunden seit 1970 (ohne Zonenbezug). */
function partsToWallMs(parts) {
  const date = new Date(0)
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day)
  date.setUTCHours(parts.hour, parts.minute, 0, 0)
  return date.getTime()
}

/**
 * Wandzeit-Komponenten einer Zone als `Date`. Folgt der API (`localize(..., is_dst=True)`):
 * Bei fehlender oder doppelter Uhrzeit gilt der Sommerzeit-Versatz, also der größere der
 * beiden Nachbar-Versätze.
 */
function zonedPartsToDate(parts, timeZone) {
  const DAY_MS = 86_400_000
  const wall = partsToWallMs(parts)
  const offsetAt = (ms) => partsToWallMs(formatZonedParts(new Date(ms), timeZone)) - ms
  // Absteigend sortiert: der Sommerzeit-Versatz ist der algebraisch größere.
  const offsets = [offsetAt(wall - DAY_MS), offsetAt(wall + DAY_MS)].sort((a, b) => b - a)
  const match = offsets.find((offset) => offsetAt(wall - offset) === offset)
  return new Date(wall - (match ?? offsets[0]))
}

/**
 * Rechnet Wandzeit-Komponenten von einer Zone in die Wandzeit einer anderen Zone um
 * (gleicher Zeitpunkt). Unbekannte Zonen fallen auf UTC zurück.
 * @param {{year:number, month:number, day:number, hour:number, minute:number}} parts - Wandzeit
 * @param {string} fromZone - Ausgangs-IANA-Zone
 * @param {string} toZone - Ziel-IANA-Zone
 * @returns {{year:number, month:number, day:number, hour:number, minute:number}} Wandzeit-Teile
 */
export function convertZonedParts(parts, fromZone, toZone) {
  let instant
  try {
    instant = zonedPartsToDate(parts, fromZone || 'UTC')
  } catch (_) {
    instant = zonedPartsToDate(parts, 'UTC')
  }
  const utc = {
    year: instant.getUTCFullYear(),
    month: instant.getUTCMonth() + 1,
    day: instant.getUTCDate(),
    hour: instant.getUTCHours(),
    minute: instant.getUTCMinutes(),
  }
  return utcComponentsToZoned(utc, toZone)
}

/** Koordinate mit einer Nachkommastelle, Komma und Himmelsrichtung. */
function formatCoordinate(value, positive, negative) {
  const rounded = Math.round(Math.abs(value) * 10) / 10
  const text = rounded.toFixed(1).replace('.', ',')
  const direction = rounded === 0 ? positive : (value < 0 ? negative : positive)
  return `${text}° ${direction}`
}

/** Verschiebung in Minuten: erst auf ganze Minuten runden (halbe vom Nullpunkt weg). */
function formatShift(shiftMinutes) {
  const total = Math.round(Math.abs(shiftMinutes))
  if (total === 0) return '0 min'
  const sign = shiftMinutes < 0 ? '\u2212' : '+'
  if (total < 60) return `${sign}${total} min`
  const hours = Math.floor(total / 60)
  const minutes = total % 60
  return minutes === 0 ? `${sign}${hours} Std.` : `${sign}${hours} Std. ${minutes} min`
}

/**
 * Zerlegt den `combin`-Block in die drei Teile der Combin-Zeile (D-09).
 * @param {{utc:string, latitude:number, longitude:number, shift_minutes:number}|null|undefined} combin
 * @returns {string[]|null} Drei Teile oder null bei fehlenden Werten
 */
export function formatCombinLineParts(combin) {
  if (!combin || typeof combin !== 'object') return null
  const utcMatch = typeof combin.utc === 'string'
    ? combin.utc.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/)
    : null
  if (!utcMatch) return null
  if (typeof combin.latitude !== 'number' || !Number.isFinite(combin.latitude)) return null
  if (typeof combin.longitude !== 'number' || !Number.isFinite(combin.longitude)) return null
  if (typeof combin.shift_minutes !== 'number' || !Number.isFinite(combin.shift_minutes)) return null

  const timePart = `Combin: ${utcMatch[3]}.${utcMatch[2]}.${utcMatch[1]}, ${utcMatch[4]}:${utcMatch[5]} UT`
  const placePart = `${formatCoordinate(combin.latitude, 'N', 'S')}, ${formatCoordinate(combin.longitude, 'O', 'W')}`
  const shiftPart = `Verschiebung ${formatShift(combin.shift_minutes)}`
  return [timePart, placePart, shiftPart]
}

/**
 * Die drei Teile der Combin-Zeile mit ` · ` verbunden.
 * @param {object|null|undefined} combin - `combin`-Block der API
 * @returns {string|null} Zeile oder null
 */
export function formatCombinLine(combin) {
  const parts = formatCombinLineParts(combin)
  return parts ? parts.join(' · ') : null
}

/**
 * Ansage der Live-Region (UI-SPEC Copywriting „Ansage").
 * @param {{year:number, month:number, day:number, hour:number, minute:number}} parts - Stichtag
 * @param {string} timezone - IANA-Zonenname
 * @returns {string} Ansagetext
 */
export function formatStichtagAnnouncement(parts, timezone) {
  const date = `${pad2(parts.day)}.${pad2(parts.month)}.${pad4(parts.year)}`
  return `Grafik zeigt den ${date}, ${pad2(parts.hour)}:${pad2(parts.minute)} Uhr, ${timezone}.`
}

/**
 * Stichtag für den PDF-Kopf (68-06).
 * @param {{year:number, month:number, day:number, hour:number, minute:number}} parts - Stichtag
 * @param {string} timezone - IANA-Zonenname
 * @returns {string} `TT.MM.JJJJ, HH:MM <timezone>`
 */
export function formatStichtagForPdf(parts, timezone) {
  const date = `${pad2(parts.day)}.${pad2(parts.month)}.${pad4(parts.year)}`
  return `${date}, ${pad2(parts.hour)}:${pad2(parts.minute)} ${timezone}`
}

/** Determinante Signatur einer Person für die Cache-Schlüssel (ID zählt mit). */
function personSignature(person) {
  if (!person) return ''
  const fields = [
    person.id,
    person.name ?? person.username,
    person.birth_year,
    person.birth_month,
    person.birth_day,
    person.birth_hour,
    person.birth_minute,
    person.birth_second,
    person.birth_timezone,
    person.birth_latitude,
    person.birth_longitude,
  ]
  return fields.map((value) => (value == null ? '' : String(value))).join('\u001f')
}

/**
 * Deterministischer String über die wirksamen Personen (Person A = personA oder profile,
 * Person B = personB). Gleiche Werte ergeben denselben String; geänderte Geburtsdaten,
 * Namen oder IDs einen anderen.
 * @param {{profile?: object|null, personA?: object|null, personB?: object|null}} [persons]
 * @returns {string} Signatur
 */
export function birthSignature({ profile, personA, personB } = {}) {
  const effectiveA = personA || profile || null
  return `${personSignature(effectiveA)}\u001e${personSignature(personB || null)}`
}

/**
 * Request-Body für Grafik und Chart-Daten (Vertrag aus Phase 67): nur IDs, Stichtag mit
 * `second: 0`, Zeitzone im `transitdate`; keine Modus- oder Namensfelder.
 * @param {{personAId?: number|null, personBId?: number|null,
 *          stichtag: {year:number, month:number, day:number, hour:number, minute:number, timezone:string}}} input
 * @returns {{person_a_id:number|null, person_b_id:number|null, transitdate:object}} Payload
 */
export function buildCombinRequestPayload({ personAId, personBId, stichtag } = {}) {
  const date = stichtag || {}
  return {
    person_a_id: personAId ?? null,
    person_b_id: personBId ?? null,
    transitdate: {
      year: date.year,
      month: date.month,
      day: date.day,
      hour: date.hour,
      minute: date.minute,
      second: 0,
      timezone: date.timezone,
    },
  }
}
