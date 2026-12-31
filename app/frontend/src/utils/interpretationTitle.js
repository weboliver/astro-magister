/**
 * interpretationTitle.js — reine Titel- und Anzeige-Hilfen je Auswertungsart (68.1 D-01..D-06, D-09).
 * @module interpretationTitle
 * @description Ohne React und ohne Vite-Globals, damit der Node-Teil des E2E-Specs die
 *              Funktionen direkt importieren kann (Muster `combinDateTime.js`). Der Titel
 *              entsteht ausschließlich aus einer Antwort-Momentaufnahme bzw. der gespeicherten
 *              Auswertung (D-04/D-05), nie aus dem aktuellen Formularzustand.
 */

import { getBrowserTimeZone, resolvePersonTimeZone, utcComponentsToZoned } from './combinDateTime.js'

/**
 * Führende ATX-Überschrift der Ebene 1 (D-09): optional BOM, beliebig viele führende
 * Leerzeilen, 0–3 Leerzeichen/Tabs, genau ein `#`, mindestens ein Leerzeichen/Tab, Rest der
 * Zeile samt einem Zeilenumbruch. `##`, `#ohneLeerzeichen` und Überschriften mitten im Text
 * matchen nicht.
 */
const LEADING_H1 = /^\uFEFF?(?:[ \t]*\r?\n)*[ \t]{0,3}#[ \t]+[^\r\n]*(?:\r?\n|$)/

/** Zweistellige Auffüllung. */
const pad2 = (value) => String(value).padStart(2, '0')

/** Vierstellige Jahresauffüllung. */
const pad4 = (value) => String(value).padStart(4, '0')

/** Erster Buchstabe groß, Rest unverändert (D-03). */
function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/** Endliche Zahl oder numerischer String; `null`/`undefined`/`''` gelten als fehlend. */
function isFinitePart(value) {
  if (value === null || value === undefined || value === '') return false
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return value.trim() !== '' && Number.isFinite(Number(value))
  return false
}

/** Datum als `TT.MM.JJJJ`, oder `''`, wenn eine Komponente fehlt (D-01/D-05). */
function formatDate(year, month, day) {
  if (!isFinitePart(year) || !isFinitePart(month) || !isFinitePart(day)) return ''
  return `${pad2(Number(day))}.${pad2(Number(month))}.${pad4(Number(year))}`
}

/** Uhrzeit als `HH:MM`, oder `''`, wenn eine Komponente fehlt (Stunde 0 ist gültig). */
function formatTime(hour, minute) {
  if (!isFinitePart(hour) || !isFinitePart(minute)) return ''
  return `${pad2(Number(hour))}:${pad2(Number(minute))}`
}

/**
 * Löst einen Personen-Slot auf (D-02/D-03/D-05):
 * `undefined` → Namensteil entfällt; `null` → eigenes Profil (Benutzername, sonst
 * „Eigenes Profil“); Zahl → Eintrag aus `persons`, fehlende Person oder leerer Name → `null`.
 */
function nameOf(id, persons, profile) {
  if (id === undefined) return null
  if (id === null) {
    const own = capitalize(typeof profile?.username === 'string' ? profile.username : '')
    return own || 'Eigenes Profil'
  }
  const list = Array.isArray(persons) ? persons : []
  const person = list.find((entry) => entry && entry.id === id)
  const name = typeof person?.name === 'string' ? capitalize(person.name) : ''
  return name || null
}

/**
 * Gewähltes Solarjahr (WR-01): Einträge bis 1.3 speichern den UTC-Zeitpunkt der Wiederkehr, der
 * bei Geburtstagen um Neujahr im Nachbarjahr liegen kann. Der gespeicherte Monat und der
 * Geburtsmonat der Person ergeben das gewählte Jahr; ohne Monat (Absendepfad) gilt `year`.
 * Ab 1.4 steht der Geburtstag im gewählten Jahr im Eintrag, dann bleibt `year` unverändert.
 */
function solarYear(source, persons, profile) {
  if (!isFinitePart(source.year)) return null
  const year = Number(source.year)
  if (!isFinitePart(source.month)) return year
  const person = source.personAId === null
    ? profile
    : (Array.isArray(persons) ? persons : []).find((entry) => entry && entry.id === source.personAId)
  const birthMonth = Number(person?.birth_month)
  const returnMonth = Number(source.month)
  if (birthMonth === 1 && returnMonth === 12) return year + 1
  if (birthMonth === 12 && returnMonth === 1) return year - 1
  return year
}

/**
 * Zone von Person A für den gespeicherten UTC-Stichtag (D-06). Unbekannte Person A liefert
 * `null` — dann entfällt der Datumsteil, statt still die Browser- oder Profil-Zone zu nehmen.
 */
function resolveCombinZone(source, persons, profile) {
  if (source.personAId === undefined) return null
  if (source.personAId === null) {
    return resolvePersonTimeZone(profile || null, getBrowserTimeZone())
  }
  const list = Array.isArray(persons) ? persons : []
  const person = list.find((entry) => entry && entry.id === source.personAId)
  if (!person) return null
  return resolvePersonTimeZone(person, getBrowserTimeZone())
}

/**
 * Datums- und Uhrzeitteile aus der Quelle. Ohne `utc: true` (Absendepfad, Transits) gelten die
 * Komponenten unverändert. Bei `utc: true` (Combin-Verlauf) wird nur mit vollständigen Datums-
 * und Uhrzeitkomponenten umgerechnet; fehlen Datumsteile, entfällt alles, fehlt nur die
 * Uhrzeit, bleibt das gespeicherte Datum ohne Umrechnung stehen (keine 0 als Ersatzuhrzeit).
 */
function dateTimeParts(source, persons, profile) {
  if (source.utc !== true) {
    return {
      date: formatDate(source.year, source.month, source.day),
      time: formatTime(source.hour, source.minute),
    }
  }
  const hasDate = isFinitePart(source.year) && isFinitePart(source.month) && isFinitePart(source.day)
  if (!hasDate) return { date: '', time: '' }
  const zone = resolveCombinZone(source, persons, profile)
  if (!zone) return { date: '', time: '' }
  const hasTime = isFinitePart(source.hour) && isFinitePart(source.minute)
  if (!hasTime) {
    return { date: formatDate(source.year, source.month, source.day), time: '' }
  }
  const zoned = utcComponentsToZoned({
    year: Number(source.year),
    month: Number(source.month),
    day: Number(source.day),
    hour: Number(source.hour),
    minute: Number(source.minute),
  }, zone)
  return {
    date: formatDate(zoned.year, zoned.month, zoned.day),
    time: formatTime(zoned.hour, zoned.minute),
  }
}

/**
 * Baut den deterministischen Auswertungstitel (D-01). Fehlende Teile entfallen (D-05); es wird
 * nie etwas aus dem Formular ergänzt.
 * @param {object|null|undefined} source - Antwort-Momentaufnahme oder `titleSourceFromInterpretation`
 * @param {{persons?: Array<{id: number, name: string}>, profile?: object}} [options]
 * @returns {string} Titel oder `''` bei unbekannter/fehlender Art
 */
export function buildInterpretationTitle(source, { persons = [], profile } = {}) {
  if (!source || typeof source !== 'object') return ''
  const a = nameOf(source.personAId, persons, profile)
  const b = nameOf(source.personBId, persons, profile)
  const names = [a, b].filter(Boolean).join(' & ')
  const { date, time } = dateTimeParts(source, persons, profile)
  const on = date ? ` am ${date}${time ? `, ${time} Uhr` : ''}` : ''
  switch (source.contextType) {
    case 'horoscope':
      return `Horoskop-Auswertung${a ? ` für ${a}` : ''}`
    case 'nodes':
      return `Mondknoten-Auswertung${a ? ` für ${a}` : ''}`
    case 'transits':
      return `Transite${a ? ` für ${a}` : ''}${on}`
    case 'synastry': {
      const mode = source.comparisonMode === 'hh'
        ? 'Häuservergleich'
        : source.comparisonMode === 'rr'
          ? 'Radixvergleich'
          : ''
      return `Synastrie${names ? ` ${names}` : ''}${mode ? ` (${mode})` : ''}`
    }
    case 'solar': {
      const year = solarYear(source, persons, profile)
      return `Solar Jahr${year !== null ? ` ${year}` : ''}${a ? ` für ${a}` : ''}`
    }
    case 'age_points':
      return `Alterspunkt${a ? ` für ${a}` : ''}${date ? ` am ${date}` : ''}`
    case 'combin_transits':
      return `Combin-Transite${names ? ` ${names}` : ''}${on}`
    default:
      return ''
  }
}

/**
 * Entfernt eine führende Ebene-1-Überschrift nur aus der Anzeige-Kopie (D-09). Der gespeicherte
 * Text (`round.answer`, `cachedSummary`) wird nie verändert, Zusatzfragen nicht gestrippt.
 * @param {string} text - Anzeigetext
 * @returns {string} Text ohne führende H1; Nicht-Strings bleiben unverändert
 */
export function stripLeadingH1(text) {
  return typeof text === 'string' ? text.replace(LEADING_H1, '') : text
}

/**
 * Übersetzt die gespeicherte Auswertung (`GET /interpretations/{id}`) in eine Titelquelle (D-05).
 * Fehlende Felder bleiben `undefined`, `null` bleibt `null` (eigenes Profil); `utc` gilt nur
 * für Combin-Transite, deren gespeicherter Stichtag UTC ist (D-06).
 * @param {object|null|undefined} interp - `InterpretationOut`
 * @returns {object|null} Titelquelle oder `null` bei nicht-Objekt
 */
export function titleSourceFromInterpretation(interp) {
  if (!interp || typeof interp !== 'object') return null
  return {
    contextType: interp.context_type,
    personAId: interp.user_persons_id,
    personBId: interp.user_person_id_2,
    comparisonMode: interp.comparison_mode,
    year: interp.interp_year,
    month: interp.interp_month,
    day: interp.interp_day,
    hour: interp.interp_hour,
    minute: interp.interp_minute,
    utc: interp.context_type === 'combin_transits',
  }
}
