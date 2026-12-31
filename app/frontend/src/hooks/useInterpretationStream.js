/**
 * useInterpretationStream.js - SSE stream reading, parsing, and event dispatching
 * @module useInterpretationStream
 * @description Provides both a standalone async `streamInterpret` function and a
 *              React hook `useInterpretationStream` wrapping it with isStreaming state.
 *              `streamInterpret` rejects on error (for try/catch callers), while
 *              `useInterpretationStream`'s `startStream` dispatches errors via onError.
 */

import { useState, useCallback } from 'react'
import { postStream } from '../services/api'
import { parseSseBlock } from '../utils/sseParser'
import {
  ERROR_KIND,
  STREAM_TEXT,
  isUsableDetail,
  readRetryAfterSeconds,
  streamError,
} from '../utils/streamErrors'

/**
 * Standalone async SSE stream reader — resolves on completion or rejects on error.
 *
 * Jeder Ausgang wird klassifiziert (CHAT-06/D-09): ein Wurf vor der Antwort ist `network`,
 * ein Nicht-2xx ist `http` (mit Status und `Retry-After`), ein SSE-`error`-Event ist `stream`
 * und ein Ende ohne `done` ist `aborted`. Die Meldung ist das brauchbare Backend-Detail,
 * sonst die deutsche Standardmeldung der Klasse — ein generischer Client-Text („Request
 * failed (500)“) wird nie als Detail weitergereicht (G1).
 *
 * @param {string} path - API endpoint path (e.g. '/houses/stream')
 * @param {object} payload - POST body payload
 * @param {object} callbacks
 * @param {(data: object) => void} callbacks.onMeta - Called on 'meta' event
 * @param {(content: string) => void} callbacks.onSummaryDelta - Called on 'summary_delta' event
 * @param {(summary: string) => void} callbacks.onDone - Called on 'done' event
 * @param {(id: number) => void} callbacks.onSaved - Called on 'saved' event
 * @param {(phase: string) => void} [callbacks.onStatus] - Called on 'status' event (optional)
 */
export async function streamInterpret(path, payload, { onMeta, onSummaryDelta, onDone, onSaved, onStatus }) {
  let streamResp
  try {
    streamResp = await postStream(path, payload)
  } catch (err) {
    // Kein Response: DNS, offline, abgebrochene Verbindung — `network`, nie ein roher TypeError.
    throw streamError(ERROR_KIND.NETWORK, err?.message)
  }

  if (!streamResp.ok) {
    const retryAfterSeconds = readRetryAfterSeconds(streamResp.headers)
    const body = await streamResp.json().catch(() => null)
    // Nur ein brauchbares Detail durchreichen: sonst greift die Standardmeldung der Klasse.
    const detail = isUsableDetail(body?.detail) ? body.detail : ''
    throw streamError(ERROR_KIND.HTTP, detail, {
      status: streamResp.status,
      retryAfterSeconds,
      fallback: streamResp.status === 403
        ? STREAM_TEXT.standard403Initial
        : streamResp.status === 429
          ? STREAM_TEXT.standard429
          : undefined,
    })
  }

  if (!streamResp.body) {
    throw streamError(ERROR_KIND.NETWORK, 'Streaming wird von diesem Browser nicht unterstützt')
  }

  const reader = streamResp.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let sawDone = false

  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done })

      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = blocks.pop() || ''

      for (const block of blocks) {
        const parsed = parseSseBlock(block)
        if (!parsed) continue

        if (parsed.event === 'meta') {
          onMeta(parsed.data)
        } else if (parsed.event === 'status') {
          if (parsed.data?.phase === 'thinking') onStatus?.('thinking')
        } else if (parsed.event === 'summary_delta') {
          onSummaryDelta(parsed.data.content || '')
        } else if (parsed.event === 'done') {
          sawDone = true
          onDone(parsed.data.summary || '')
        } else if (parsed.event === 'saved') {
          onSaved(parsed.data.interpretation_id)
        } else if (parsed.event === 'error') {
          throw streamError(ERROR_KIND.STREAM, parsed.data?.detail)
        }
      }

      if (done) break
    }
  } catch (err) {
    // Kam `done` bereits an, ist die Antwort vollständig: ein Transportfehler beim Abbau
    // der Verbindung darf eine fertige Erstantwort nicht als Abbruch verwerfen (CR-01).
    if (sawDone) return
    // Ein klassifizierter Wurf (SSE-`error`) behält seine Art; nur ein unklassifizierter
    // Lesefehler ist ein Abbruch — sonst erschiene ein `error`-Event als `aborted` (T-61-13).
    if (err && err.kind) throw err
    throw streamError(ERROR_KIND.ABORTED, err?.message)
  }

  // D-10: ein 200er ohne `done` darf nicht still als Erfolg gelten.
  if (!sawDone) throw streamError(ERROR_KIND.ABORTED, null)
}

/**
 * React hook providing SSE stream start capability with event dispatching and
 * isStreaming state management. Errors are dispatched via onError callback
 * (the promise never rejects).
 *
 * @returns {{ startStream: Function, isStreaming: boolean }}
 *   - `isStreaming` — true while an SSE stream is active
 *   - `startStream(path, payload, callbacks)` — initiates and reads the SSE stream
 */
export function useInterpretationStream() {
  const [isStreaming, setIsStreaming] = useState(false)

  /**
   * Initiates an SSE stream, reads all events, and dispatches to callbacks.
   *
   * @param {string} path - API endpoint path (e.g. '/horoscope/stream')
   * @param {object} payload - POST body payload
   * @param {object} callbacks
   * @param {(data: object) => void} callbacks.onMeta - Called on 'meta' event
   * @param {(content: string) => void} callbacks.onSummaryDelta - Called on 'summary_delta' event
   * @param {(summary: string) => void} callbacks.onDone - Called on 'done' event
   * @param {(id: number) => void} callbacks.onSaved - Called on 'saved' event
   * @param {(phase: string) => void} [callbacks.onStatus] - Called on 'status' event (optional)
   * @param {(err: Error) => void} [callbacks.onError] - Called on error (optional)
   */
  const startStream = useCallback(async (path, payload, callbacks) => {
    setIsStreaming(true)
    try {
      await streamInterpret(path, payload, callbacks)
    } catch (err) {
      if (callbacks.onError) callbacks.onError(err)
    } finally {
      setIsStreaming(false)
    }
  }, [])

  return { startStream, isStreaming }
}
