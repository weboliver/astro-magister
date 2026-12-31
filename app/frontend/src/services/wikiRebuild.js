/**
 * wikiRebuild.js - client half of the CMS rebuild hint.
 *
 * The server owns the truth: `GET /wiki/content-stamp` answers the newest change stamp of
 * the wiki content plus the cover `render_version`. The CMS only remembers the combined
 * value (`${stamp}|${render_version}`) the admin already acknowledged in `localStorage`
 * and compares **values** — a boolean flag would stay silent forever after the first
 * acknowledgement, because a later cover change could not raise it again. Comparing the
 * render version too (WR-01) makes the hint fire after a renderer bump even when no
 * content entry changed (the stamp alone would not move).
 *
 * This module is plain JavaScript and has no JSX on purpose: it must stay importable without
 * a bundler.
 *
 * @module wikiRebuild
 */

import { get } from './api'

/** `localStorage` key holding the stamp the admin already acknowledged. */
export const REBUILD_ACK_KEY = 'astronex-wiki-rebuild-ack'

/** `window` event fired after a successful change report, so the hint can update without reload. */
export const WIKI_CONTENT_CHANGED_EVENT = 'astronex:wiki-content-changed'

/**
 * Combines the ISO content stamp with the cover render version into the single
 * value the client acknowledges and compares (WR-01).
 *
 * The `stamp` part must stay a plain ISO date on the wire (`formatStamp` parses
 * it), so the combination happens client-side only. Without a render version
 * (older server / mocked response) the plain stamp is returned unchanged —
 * such an acknowledgement simply compares unequal after the next deploy that
 * sends a version, which fires the hint exactly once.
 *
 * @param {(string|null|undefined)} stamp - ISO-8601 stamp from the server
 * @param {(string|null|undefined)} renderVersion - `COVER_RENDER_VERSION` from the server
 * @returns {(string|null)} Combined value, or `null` without a stamp
 */
export function combineRebuildStamp(stamp, renderVersion){
  if (!stamp) return null
  const base = String(stamp)
  if (base.includes('|')) return base
  return renderVersion ? `${base}|${renderVersion}` : base
}

/**
 * Reads the acknowledged stamp.
 *
 * @returns {string} The stored stamp, `''` when nothing was acknowledged yet
 */
export function readAckedStamp(){
  if (typeof window === 'undefined') return ''
  try{
    return window.localStorage.getItem(REBUILD_ACK_KEY) || ''
  }catch(_){
    return ''
  }
}

/**
 * Stores the stamp the admin just acknowledged.
 *
 * @param {(string|null|undefined)} stamp - Combined stamp|render_version value to store; `null`/empty is a no-op
 * @returns {void}
 */
export function acknowledgeRebuild(stamp){
  if (!stamp) return
  if (typeof window === 'undefined') return
  try{
    window.localStorage.setItem(REBUILD_ACK_KEY, String(stamp))
  }catch(_){
    // Ein nicht beschreibbarer Speicher darf die Quittung nicht in einen Fehler verwandeln.
  }
}

/**
 * Announces a new content stamp to every listener in this tab.
 *
 * Accepts either raw values (`stamp`, `renderVersion`) or an already combined
 * value from `refreshRebuildStamp()`/`combineRebuildStamp()` as the first
 * argument — `AdminBuildWikiTab` passes the refresh result straight through.
 *
 * @param {(string|null|undefined)} stamp - New server stamp (or combined value); empty values are not announced
 * @param {(string|null|undefined)} [renderVersion] - Cover render version to combine with the stamp
 * @returns {void}
 */
export function notifyWikiContentChanged(stamp, renderVersion){
  const combined = combineRebuildStamp(stamp, renderVersion)
  if (!combined) return
  if (typeof window === 'undefined') return
  window.dispatchEvent(new window.CustomEvent(WIKI_CONTENT_CHANGED_EVENT, { detail: { stamp: combined } }))
}

/**
 * Fetches the current server stamp and announces it.
 *
 * A failure is logged and swallowed: it must never turn a successful save into an error
 * (the hint simply appears on the next successful fetch).
 *
 * @returns {Promise<(string|null)>} The combined stamp|render_version value
 *   (WR-01), or `null` when the request failed / no stamp exists yet
 */
export async function refreshRebuildStamp(){
  try{
    const resp = await get('/wiki/content-stamp')
    if (!resp.ok){
      console.warn(`[wikiRebuild] Änderungsstempel konnte nicht geladen werden (${resp.status})`)
      return null
    }
    const data = await resp.json()
    const stamp = combineRebuildStamp(data?.stamp || null, data?.render_version)
    notifyWikiContentChanged(stamp)
    return stamp
  }catch(err){
    console.warn('[wikiRebuild] Änderungsstempel konnte nicht geladen werden:', err)
    return null
  }
}
