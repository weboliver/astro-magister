/**
 * pickerLocale.js - Flatpickr calendar locale and the single options factory
 * @module pickerLocale
 */
import { German } from 'flatpickr/dist/l10n/de.js'
import { english } from 'flatpickr/dist/l10n/default.js'

/**
 * Erlaubte Sprachcodes. `en-gb` ist komponiert: flatpickr 4.6.13 bringt kein `en.js` und kein
 * `en-gb.js` (gemessen: `ls node_modules/flatpickr/dist/l10n | grep -i '^en'` ist leer), nur
 * `default.js` mit Sonntag als Wochenbeginn.
 * @type {Object<string, object>}
 */
const LOCALES = {
  de: German,
  en: english,
  'en-gb': { ...english, firstDayOfWeek: 1 },
}

/**
 * Loest einen Sprachcode auf das l10n-Bundle auf. Vergleich getrimmt und case-insensitiv;
 * fehlend, leer, unbekannt und Prototyp-Schluessel fallen still auf `de` zurueck (ohne Fehler).
 * @param {unknown} raw - Rohwert aus der Build-Umgebung oder ein Testwert
 * @returns {object} Flatpickr-Locale-Objekt, nie ein String und nie ein Prototyp-Mitglied
 */
export function resolveLocale(raw){
  const key = String(raw ?? '').trim().toLowerCase()
  // Own-Property-Test statt `LOCALES[key] ?? LOCALES.de`: die Prototyp-Kette liefert fuer
  // `constructor`, `__proto__`, `toString` und `hasOwnProperty` geerbte Mitglieder statt `de`,
  // und der Wert flösse in Flatpickrs `locale`-Option.
  const known = Object.prototype.hasOwnProperty.call(LOCALES, key)
  if (!known && key && import.meta.env?.DEV) {
    console.warn(`[pickerLocale] unknown VITE_LOCALE "${key}" - falling back to "de"`)
  }
  return known ? LOCALES[key] : LOCALES.de
}

/**
 * Aufgeloeste Locale dieses Builds. Das optionale Verketten ist Pflicht: unter Nodes
 * ESM-Loader (Playwright, `node -e`) ist `import.meta.env` `undefined`, ein ungeschuetzter
 * Zugriff wuerfe schon beim Import und der statische Pin waere unmoeglich.
 * @type {object}
 */
export const pickerLocale = resolveLocale(import.meta.env?.VITE_LOCALE)

/**
 * Die eine Options-Quelle fuer alle vier Flatpickr-Instanzen (D-11).
 *
 * Bewusst eine Fabrik und keine exportierte Konstante (D-19): `react-flatpickr` mutiert das
 * uebergebene Objekt - es haengt bei jedem Render das `onChange` der Komponente an
 * `options.onChange` an und schreibt `options.onClose`. Ein geteiltes Objekt sammelte die
 * Handler aller Instanzen; auf `/transits` liegen zwei (sichtbarer Transit-Picker, verstecktes
 * Geburtsfeld), und eine Datumsaenderung ueberschriebe die andere.
 *
 * Die Basis ist wertgleich zu den bisherigen Literalen (`Transits.jsx`,
 * `InterpretationPage.jsx`); hinzu kommt ausschliesslich `locale`. Die mobile Abschaltung gehoert
 * nicht hierher - sie ist Settings-spezifisch und schaltet nur dort den nativen Dialog ab.
 * @param {object} [overrides] - zusaetzliche oder ueberschreibende Optionen
 * @returns {object} frisches Options-Objekt fuer genau eine Instanz
 */
export function createPickerOptions(overrides = {}){
  return {
    enableTime: true,
    enableSeconds: true,
    time_24hr: true,
    dateFormat: 'Y-m-d H:i:S',
    locale: pickerLocale,
    ...overrides,
  }
}
