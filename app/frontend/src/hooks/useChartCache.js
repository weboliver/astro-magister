/**
 * useChartCache.js - Chart graphic cache, auto-fetch, blob URL lifecycle hook
 * @module useChartCache
 * @description Encapsulates the chart graphic cache and fetch logic shared by
 *              Horoscope.jsx and Mondknoten.jsx. Provides fetchGraphic as a
 *              building block; pages wire it into their own useEffect.
 *              The auto-fetch useEffect remains page-specific because the guard
 *              logic (checking payload sync with source person) is page-specific.
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import { postWithSignal } from '../services/api'

/** Module-level cache shared across all component instances using this hook. */
const _chartCache = new Map()

/**
 * React hook providing chart graphic cache management, auto-fetch capability,
 * and blob URL lifecycle management.
 *
 * @param {object} options
 * @param {string} options.graphicEndpointPath - API endpoint for graphic (e.g. '/horoscope/graphic')
 * @param {string} options.cacheKeyPrefix - Namespace prefix for cache key isolation (e.g. 'horoscope')
 * @param {string|number|null} [options.cacheKeyExtra] - Extra cache-key part only, never sent in the request body
 * @param {boolean} [options.detailedErrors] - Expose structured API error info via `imageErrorInfo`
 * @returns {object} Full chart cache interface
 */
export function useChartCache({
  graphicEndpointPath,
  cacheKeyPrefix,
  cacheKeyExtra = null,
  detailedErrors = false,
}) {
  const [chartImage, setChartImage] = useState(null)
  const [imageLoading, setImageLoading] = useState(false)
  const [imageError, setImageErrorState] = useState('')
  // B-1: structured error {kind, status, detail} only when `detailedErrors` is on, otherwise null.
  const [imageErrorInfo, setImageErrorInfo] = useState(null)

  // Existing pages call `setImageError('')` to clear an error; the wrapper clears the
  // structured error info at the same time so both stay in sync.
  const setImageError = useCallback((value) => {
    if (value === '') setImageErrorInfo(null)
    setImageErrorState(value)
  }, [])

  const chartCacheRef = useRef(_chartCache)
  const graphicAbortRef = useRef(null)
  const activeChartCacheKeyRef = useRef(null)
  // Cache key of the newest *started* request. This is the live state the stale guard compares
  // against after the `await` (62.1-A4-01); it is not the key of the displayed chart.
  const latestRequestKeyRef = useRef(null)
  const imageUrlRef = useRef(null)

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * Revokes a previous blob URL after a 500ms delay, skipping the revoke
   * if the URL is still the currently active one.
   */
  const revokeObjectUrlLater = useCallback((url) => {
    if (!url || typeof window === 'undefined') return
    const candidate = url
    window.setTimeout(() => {
      try {
        if (imageUrlRef.current === candidate) {
          console.debug('[useChartCache] skip revoke of active URL')
          return
        }
        URL.revokeObjectURL(candidate)
        console.debug('[useChartCache] revoked object URL')
      } catch (e) {
        console.debug('[useChartCache] revoke failed', e)
      }
    }, 500)
  }, [])

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Sets chartImage from a blob, manages blob URL lifecycle. */
  const displayChartBlob = useCallback((blob) => {
    const previousUrl = imageUrlRef.current
    const url = URL.createObjectURL(blob)
    imageUrlRef.current = url
    setChartImage(url)
    revokeObjectUrlLater(previousUrl)
  }, [revokeObjectUrlLater])

  /**
   * Computes the ideal graphic render size, capped at 1200px.
   * Scaled by devicePixelRatio for crisp rendering on HiDPI displays.
   */
  const computeGraphicSize = useCallback(() => {
    const ratio = (typeof window !== 'undefined' && window.devicePixelRatio)
      ? window.devicePixelRatio
      : 1
    return Math.min(1200, Math.round(750 * Math.max(1, ratio)))
  }, [])

  /**
   * Computes a deterministic cache key for a given payload and render size.
   */
  const computeCacheKey = useCallback((payload, size) => {
    const subjectId = payload.person_id || 'manual'
    return JSON.stringify({
      type: cacheKeyPrefix,
      subjectId,
      ...payload,
      width: size,
      height: size,
      ...(cacheKeyExtra != null ? { extra: cacheKeyExtra } : {}),
    })
  }, [cacheKeyPrefix, cacheKeyExtra])

  /**
   * Fetches the chart graphic from the backend, caching the result.
   * Handles abort, cache-hit, and stale-response detection.
   *
   * @param {object} payload - Request payload (person data, coordinates, etc.)
   */
  const fetchGraphic = useCallback(async (payload) => {
    // Abort any previous in-flight request
    try {
      if (graphicAbortRef.current) graphicAbortRef.current.abort()
    } catch (_) { /* ignore */ }

    const controller = new AbortController()
    graphicAbortRef.current = controller

    setImageLoading(true)
    setImageError('')
    setImageErrorInfo(null)

    try {
      const size = computeGraphicSize()
      // 62.1-A4-01: The key of THIS request is frozen before the fetch. After the `await` it is
      // compared against the live `latestRequestKeyRef`; recomputing it from the same arguments
      // (the old code) could never change and made the stale guard a tautology.
      const cacheKey = computeCacheKey(payload, size)
      latestRequestKeyRef.current = cacheKey

      // Cache hit
      const cached = chartCacheRef.current.get(cacheKey)
      if (cached) {
        displayChartBlob(cached.blob)
        activeChartCacheKeyRef.current = cacheKey
        graphicAbortRef.current = null
        return
      }

      // Cache miss — fetch from backend
      console.debug('[useChartCache] fetchGraphic start', {
        cacheKey,
        endpoint: graphicEndpointPath,
      })

      const graphicResp = await postWithSignal(
        `${graphicEndpointPath}?width=${size}&height=${size}`,
        payload,
        controller.signal,
      )

      if (!graphicResp.ok) {
        // B-1: keep the API's text (string detail only; a pydantic 422 list becomes null) and
        // attach it to the error so `detailedErrors` can surface it. Message stays unchanged.
        const body = await graphicResp.json().catch(() => null)
        const detail = typeof body?.detail === 'string' ? body.detail : null
        const err = new Error(`Graphic request failed (${graphicResp.status})`)
        err.status = graphicResp.status
        err.detail = detail
        throw err
      }

      setImageErrorInfo(null)
      const blob = await graphicResp.blob()
      chartCacheRef.current.set(cacheKey, { blob })

      // 62.1-A4-01: Only display if this request is still the newest one. A newer
      // `fetchGraphic()` has overwritten the live key in the meantime, so its late predecessor is
      // dropped here — the guard is a real comparison now, not a recomputation of its own key.
      if (latestRequestKeyRef.current !== cacheKey) {
        console.debug('[useChartCache] fetchGraphic dropped display (stale)', {
          cacheKey,
          currentKey: latestRequestKeyRef.current,
        })
        return
      }

      console.debug('[useChartCache] fetchGraphic display', { cacheKey })
      displayChartBlob(blob)
      activeChartCacheKeyRef.current = cacheKey

      // Never clear a successor's controller: only our own abort handle belongs to this call.
      if (graphicAbortRef.current === controller) graphicAbortRef.current = null
    } catch (err) {
      // Ein `.catch` beim Lesen des Fehler-Bodys kann den AbortError verschlucken; deshalb
      // zählt neben dem Namen auch das Abort-Signal des eigenen Controllers.
      if (err.name === 'AbortError' || controller.signal.aborted) {
        console.debug('[useChartCache] fetchGraphic aborted')
        return
      }
      setImageError(err.message || 'Graphic konnte nicht geladen werden')
      if (detailedErrors) {
        setImageErrorInfo(
          err.status
            ? { kind: 'http', status: err.status, detail: err.detail ?? null }
            : { kind: 'network', status: null, detail: null },
        )
      }
    } finally {
      // Ein abgelöster Abruf darf den Ladezustand seines Nachfolgers nicht beenden.
      if (graphicAbortRef.current === controller || graphicAbortRef.current === null) {
        setImageLoading(false)
      }
    }
  }, [graphicEndpointPath, computeGraphicSize, computeCacheKey, displayChartBlob, detailedErrors, setImageError])

  /**
   * Clears the module-level cache, resets all state, revokes blob URLs.
   * Called on logout to prevent data leakage between sessions.
   */
  const handleLogoutCleanup = useCallback(() => {
    const previousUrl = imageUrlRef.current
    chartCacheRef.current.clear()
    setChartImage(null)
    setImageError('')
    setImageErrorInfo(null)
    activeChartCacheKeyRef.current = null
    latestRequestKeyRef.current = null
    imageUrlRef.current = null
    revokeObjectUrlLater(previousUrl)
  }, [revokeObjectUrlLater, setImageError])

  // ---------------------------------------------------------------------------
  // Cleanup on unmount
  // ---------------------------------------------------------------------------

  useEffect(() => {
    return () => {
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current)
      }
    }
  }, [])

  // ---------------------------------------------------------------------------
  // Public interface
  // ---------------------------------------------------------------------------

  return {
    chartImage,
    setChartImage,
    imageLoading,
    setImageLoading,
    imageError,
    setImageError,
    imageErrorInfo,
    displayChartBlob,
    computeGraphicSize,
    computeCacheKey,
    chartCacheRef,
    graphicAbortRef,
    activeChartCacheKeyRef,
    imageUrlRef,
    handleLogoutCleanup,
    fetchGraphic,
  }
}
