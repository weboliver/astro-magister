/**
 * PasswordChange - erzwungene Passwortänderung außerhalb der AppShell (D-12, P-12).
 *
 * Die Seite ist die **einzige** Fläche, die ein gesperrtes Konto (`must_change_password`) in der
 * Anwendung erreicht: kein Menü, kein Footer, kein Skip-Link, kein Profil-Datenabruf, kein Theme.
 * Zwei Passwortfelder (alt/neu, kein Bestätigungsfeld), je eine Sichtbarkeits-Taste, ein
 * Logout-Knopf und der Rückweg über `?next=` (`safeNext`).
 *
 * Die Stärke-Regel entscheidet ausschließlich der Server (`validate_password_strength`); der
 * Hinweistext zeigt sie nur an. Es gibt keine zweite Prüfung, keinen eigenen `fetch` und keinen
 * Retry — der Absende-Vertrag ist `post('/auth/change-password', { old_password, new_password })`.
 *
 * @component
 * @returns {JSX.Element} Passwortwechsel-Formular mit Logout
 * @hook useSearchParams - liest den validierten Rückweg `?next=`
 * @hook useNavigate - Rückweg nach Erfolg, `/login` nach Logout
 * @hook useAuth - `refreshProfile()` vor der Navigation (sonst greift die Sperre erneut)
 */
import React, { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { ErrorMessage } from '../components/ErrorMessage'
import { useAuth } from '../contexts/AuthContext'
import { useSeoMeta } from '../hooks/useSeoMeta'
import { safeNext } from '../routing/nextParam'
import { clearStoredSession, post } from '../services/api'

/** Fester deutscher Satz für den einzigen fachlichen Fehlerfall (UI-SPEC §4). */
const WRONG_CURRENT_PASSWORD = 'Das aktuelle Passwort ist nicht korrekt.'
/** Fester Satz für 5xx und Netzwerkfehler. */
const GENERIC_ERROR = 'Das Passwort konnte nicht geändert werden. Bitte erneut versuchen.'

export default function PasswordChange() {
  const { refreshProfile } = useAuth()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const [currentPwd, setCurrentPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [showCurrent, setShowCurrent] = useState(false)
  const [showNew, setShowNew] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')

  useSeoMeta('Passwort ändern', 'Ändere das Initialpasswort deines Admin-Kontos, bevor du Astro-Magister weiter benutzt.')

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setStatus('Passwort wird geändert…')
    try {
      const resp = await post('/auth/change-password', {
        old_password: currentPwd,
        new_password: newPwd,
      })
      if (resp.status === 401) {
        // Nach dem eingebauten Refresh-Versuch bleibt es bei 401: keine Meldung. Der
        // AuthContext macht die Sitzung anonym, der Guard leitet auf `/login` um.
        setStatus('')
        await refreshProfile()
        return
      }
      if (!resp.ok) {
        if (resp.status === 400) {
          const payload = await resp.json().catch(() => null)
          const detail = typeof payload?.detail === 'string' ? payload.detail : ''
          if (detail === 'Old password incorrect or error') {
            setError(WRONG_CURRENT_PASSWORD)
          } else {
            // Jeder andere nicht-leere Server-`detail` wird wörtlich angezeigt (die vier
            // deutschen Stärke-Meldungen aus `validate_password_strength`).
            setError(detail || GENERIC_ERROR)
          }
        } else {
          setError(GENERIC_ERROR)
        }
        setStatus('')
        return
      }
      setStatus('Passwort geändert.')
      // Erst die Server-Session abwarten, dann navigieren: sonst sieht der Guard noch das alte
      // Kennzeichen und schickt sofort wieder auf diese Seite (Muster aus `Login.jsx`).
      await refreshProfile()
      navigate(safeNext(searchParams.get('next'), '/'), { replace: true })
    } catch (_) {
      setStatus('')
      setError(GENERIC_ERROR)
    } finally {
      setBusy(false)
    }
  }

  async function logout() {
    if (busy) return
    try {
      await post('/auth/logout', {})
    } catch (_) {
      // Ein Netzwerkfehler beim Logout darf die lokale Bereinigung nicht verhindern.
    }
    clearStoredSession()
    localStorage.removeItem('username')
    window.dispatchEvent(new Event('astronexLogout'))
    navigate('/login', { replace: true })
  }

  const toggleCurrent = (visible) => () => setShowCurrent(visible)
  const toggleNew = (visible) => () => setShowNew(visible)
  // A5-02: Tastatur und Voice-Control lösen nur `click` aus (`detail === 0`) und schalten
  // dauerhaft um; ein Zeiger-Klick hat `detail >= 1` und gehört zum Halten (mousedown/mouseup).
  // Die früheren onKeyDown/onKeyUp-Handler hoben die Anzeige im selben Moment wieder auf.
  const toggleCurrentOnClick = (e) => {
    if (e.detail !== 0) return
    setShowCurrent((visible) => !visible)
  }
  const toggleNewOnClick = (e) => {
    if (e.detail !== 0) return
    setShowNew((visible) => !visible)
  }

  return (
    <main className="password-main">
      <section className="app-page-panel password-card" aria-labelledby="password-heading">
        <h1 id="password-heading" className="password-heading">Passwort ändern</h1>
        <p className="password-intro">
          Aus Sicherheitsgründen muss das Initialpasswort geändert werden, bevor du Astro-Magister
          weiter benutzt. Bis dahin sind alle geschützten Bereiche gesperrt.
        </p>

        <form className="password-form" aria-busy={busy ? 'true' : 'false'} onSubmit={submit}>
          <div className="password-field">
            <label className="password-label" htmlFor="password-current">Aktuelles Passwort</label>
            <div className="password-input-row">
              <input
                className="password-input"
                id="password-current"
                name="current-password"
                type={showCurrent ? 'text' : 'password'}
                autoComplete="current-password"
                required
                disabled={busy}
                value={currentPwd}
                onChange={(e) => setCurrentPwd(e.target.value)}
                data-testid="password-current"
              />
              <button
                type="button"
                className="password-reveal"
                disabled={busy}
                aria-label={showCurrent ? 'Aktuelles Passwort verbergen' : 'Aktuelles Passwort anzeigen'}
                aria-pressed={showCurrent}
                onClick={toggleCurrentOnClick}
                onMouseDown={toggleCurrent(true)}
                onMouseUp={toggleCurrent(false)}
                onMouseLeave={toggleCurrent(false)}
                onTouchStart={(e) => { e.preventDefault(); toggleCurrent(true)() }}
                onTouchEnd={toggleCurrent(false)}
              >
                {showCurrent ? '🙈' : '👁️'}
              </button>
            </div>
          </div>

          <div className="password-field">
            <label className="password-label" htmlFor="password-new">Neues Passwort</label>
            <div className="password-input-row">
              <input
                className="password-input"
                id="password-new"
                name="new-password"
                type={showNew ? 'text' : 'password'}
                autoComplete="new-password"
                required
                aria-describedby="password-rules"
                disabled={busy}
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                data-testid="password-new"
              />
              <button
                type="button"
                className="password-reveal"
                disabled={busy}
                aria-label={showNew ? 'Neues Passwort verbergen' : 'Neues Passwort anzeigen'}
                aria-pressed={showNew}
                onClick={toggleNewOnClick}
                onMouseDown={toggleNew(true)}
                onMouseUp={toggleNew(false)}
                onMouseLeave={toggleNew(false)}
                onTouchStart={(e) => { e.preventDefault(); toggleNew(true)() }}
                onTouchEnd={toggleNew(false)}
              >
                {showNew ? '🙈' : '👁️'}
              </button>
            </div>
            <p className="password-hint" id="password-rules">
              Mindestens 8 Zeichen, ein Großbuchstabe, eine Zahl und ein Sonderzeichen.
            </p>
          </div>

          <div className="password-actions">
            <button type="submit" className="admin-primary-button" disabled={busy} data-testid="password-submit">
              Passwort ändern
            </button>
          </div>
        </form>

        <div data-testid="password-message">
          {error ? <ErrorMessage message={error} /> : null}
          {!error && status ? (
            <div
              role="status"
              aria-live="polite"
              className={status === 'Passwort geändert.' ? 'admin-message admin-success' : 'admin-message'}
            >
              {status}
            </div>
          ) : null}
        </div>

        <div className="password-divider">
          <button
            type="button"
            className="admin-secondary-button"
            disabled={busy}
            data-testid="password-logout"
            onClick={logout}
          >
            Logout
          </button>
        </div>
      </section>
    </main>
  )
}
