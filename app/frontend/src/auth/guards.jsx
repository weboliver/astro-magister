/**
 * guards - Routen-Guards auf Basis der Server-Session
 * @module guards
 * @description `RequireAccess` entscheidet erst, wenn die Server-Session bekannt ist
 *              (`AuthContext.initialized`), und zwar genau einmal: Ladehülle im Inhaltsbereich →
 *              Login-Umleitung mit validiertem Rückweg → Sperre (erzwungener Passwortwechsel) →
 *              Rollen-/Profilprüfung → `<Outlet/>`.
 *
 *              Der Guard liest keinen Browser-Speicher: die einzige Wahrheit ist
 *              `GET /api/auth/profile`. Öffentliche Routen laufen gar nicht durch diesen
 *              Guard — nur der Home-Index ist zusätzlich mit `PasswordLockGate` umhüllt, damit
 *              ein gesperrtes Konto nach dem Login auf der Wechselseite landet.
 */
import React from 'react'
import { Navigate, Outlet, useLocation, useSearchParams } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { safeNext } from '../routing/nextParam'

/**
 * Baut den Rückweg aus der aktuellen Adresse (Pfad + Query + Hash).
 * @param {{pathname: string, search: string, hash: string}} location - Aktuelle Router-Location
 * @returns {string} Vollständiges Ziel für `?next=`
 */
function buildNext(location) {
  return `${location.pathname}${location.search}${location.hash}`
}

/**
 * Sperr-Gate über dem öffentlichen Home-Index.
 *
 * Die Startseite bleibt für anonyme Besucher öffentlich (SEO, `data-session="anonymous"`). Ein
 * Konto mit gesetztem Kennzeichen landet nach dem Login aber hier — nicht auf dem Dashboard — und
 * wird auf die Wechselseite umgeleitet (D-12). Ohne dieses Gate wäre die Umleitung nach dem Login
 * wirkungslos, weil `/` nicht durch `RequireAccess` läuft.
 * @component
 * @returns {JSX.Element} Weiterleitung auf `/passwort-aendern` oder der Inhalt der Kind-Route
 */
export function PasswordLockGate() {
  const { profile } = useAuth()
  const location = useLocation()

  if (profile && profile.must_change_password === true) {
    return <Navigate to={`/passwort-aendern?next=${encodeURIComponent(buildNext(location))}`} replace />
  }

  return <Outlet />
}

/**
 * Vierstufiger Guard für geschützte Routen.
 * @component
 * @param {Object} props
 * @param {'auth'|'profile'|'admin'|'password'} props.level - Benötigte Zugriffsstufe
 * @returns {JSX.Element} Ladehülle, Weiterleitung oder der Inhalt der Kind-Route
 */
export function RequireAccess({ level }) {
  const { profile, initialized } = useAuth()
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const next = buildNext(location)

  // Solange die erste /auth/profile-Antwort aussteht, wird nichts navigiert: keine Flackern,
  // kein doppelter History-Eintrag. Die Ladehülle sitzt nur im Inhaltsbereich.
  if (!initialized) return <div className="app-page-loading">Laden…</div>

  if (!profile) return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />
  // Die Sperre steht vor jeder anderen Stufe — auch vor `admin` und `profile`: ein frischer
  // Admin ohne Geburtsjahr soll zuerst das Initialpasswort ändern (UI-SPEC §2, Regel 3).
  if (level !== 'password' && profile.must_change_password === true) {
    return <Navigate to={`/passwort-aendern?next=${encodeURIComponent(next)}`} replace />
  }
  // Die Wechselseite ist ausschließlich die Sperr-Fläche: ohne Kennzeichen führt sie über den
  // validierten Rückweg zurück (Regel 4). Nie `buildNext` — das wäre die Wechselseite selbst.
  if (level === 'password' && profile.must_change_password !== true) {
    return <Navigate to={safeNext(searchParams.get('next'), '/')} replace />
  }
  if (level === 'admin' && profile.isadmin !== true) return <Navigate to="/" replace />
  if (level === 'profile' && !profile.birth_year) {
    return <Navigate to={`/settings?hinweis=profil&next=${encodeURIComponent(next)}`} replace />
  }

  return <Outlet />
}

export default RequireAccess
