import { useState, useCallback } from 'react'
import { get, del, postStream } from '../services/api'
import { parseSseBlock } from '../utils/sseParser'
import {
  ERROR_KIND,
  STREAM_TEXT,
  isUsableDetail,
  readRetryAfterSeconds,
  streamError,
} from '../utils/streamErrors'

export function useInterpretations() {
  const [interpretations, setInterpretations] = useState([])
  const [loadingList, setLoadingList] = useState(false)

  const listInterpretations = useCallback(async (contextType, userPersonsId) => {
    setLoadingList(true)
    try {
      const params = new URLSearchParams({ limit: '20' })
      if (contextType) params.set('context_type', contextType)
      if (userPersonsId != null) {
        params.set('user_persons_id', String(userPersonsId))
      } else {
        params.set('own_profile_only', 'true')
      }
      const resp = await get(`/interpretations?${params}`)
      if (!resp.ok) return []
      const data = await resp.json()
      setInterpretations(data)
      return data
    } catch (_) {
      return []
    } finally {
      setLoadingList(false)
    }
  }, [])

  const loadInterpretation = useCallback(async (id) => {
    try {
      const resp = await get(`/interpretations/${id}`)
      if (!resp.ok) return null
      return resp.json()
    } catch (_) {
      return null
    }
  }, [])

  const deleteInterpretation = useCallback(async (id) => {
    try {
      const resp = await del(`/interpretations/${id}`)
      if (resp.ok) {
        setInterpretations((prev) => prev.filter((i) => i.id !== id))
      }
      return resp.ok
    } catch (_) {
      return false
    }
  }, [])

  return { interpretations, loadingList, listInterpretations, loadInterpretation, deleteInterpretation }
}

/**
 * Deletes an interpretation by id.
 * The backend enforces that only the owner can delete (user_id check).
 * Returns true on success, false on failure.
 */
export async function deleteInterpretation(id) {
  try {
    const resp = await del(`/interpretations/${id}`)
    return resp.ok
  } catch (_) {
    return false
  }
}

/**
 * Streams a followup message to an existing interpretation session.
 * Calls POST /interpretations/{id}/messages (SSE stream).
 *
 * Jeder Ausgang wird klassifiziert (CHAT-06): ein Wurf vor der Antwort ist `network`, ein
 * Nicht-2xx ist `http` (mit Status und `Retry-After`), ein SSE-`error`-Event ist `stream`
 * und ein Ende ohne `done` ist `aborted`. Die Meldung ist das brauchbare Backend-Detail,
 * sonst die deutsche Standardmeldung der Klasse — ein generischer Client-Text wird nie
 * als Detail weitergereicht (G1).
 *
 * @param {number} interpretationId
 * @param {string} question
 * @param {{ onDelta: (chunk: string) => void, onDone: (summary: string) => void, onError: (err: Error) => void, onStatus?: (phase: string) => void }} callbacks
 */
export async function streamFollowup(interpretationId, question, { onDelta, onDone, onError, onStatus } = {}) {
  let resp
  try {
    resp = await postStream(`/interpretations/${interpretationId}/messages`, { content: question })
  } catch (err) {
    if (onError) onError(streamError(ERROR_KIND.NETWORK, err?.message))
    return
  }

  if (!resp.ok) {
    const retryAfterSeconds = readRetryAfterSeconds(resp.headers)
    const body = await resp.json().catch(() => null)
    // Nur ein brauchbares Detail durchreichen: sonst greift die Standardmeldung der Klasse.
    const detail = isUsableDetail(body?.detail) ? body.detail : ''
    if (onError) {
      onError(streamError(ERROR_KIND.HTTP, detail, {
        status: resp.status,
        retryAfterSeconds,
        fallback: resp.status === 403
          ? STREAM_TEXT.standard403Followup
          : resp.status === 429
            ? STREAM_TEXT.standard429
            : undefined,
      }))
    }
    return
  }

  if (!resp.body) {
    if (onError) onError(streamError(ERROR_KIND.NETWORK, 'Streaming wird von diesem Browser nicht unterstützt'))
    return
  }

  const reader = resp.body.getReader()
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
        // 62.1-A4-03: the one shared block parser instead of a second inline copy. A block whose
        // `data:` line is not JSON is discarded here, exactly like on the initial-answer path —
        // it is never handed on as raw event data.
        const parsed = parseSseBlock(block)
        if (!parsed) continue
        const { event, data } = parsed

        if (event === 'status') {
          if (data?.phase === 'thinking' && onStatus) onStatus(data.phase)
        } else if (event === 'summary_delta') {
          if (onDelta) onDelta(data?.content || '')
        } else if (event === 'done') {
          sawDone = true
          if (onDone) onDone(data?.summary || '')
        } else if (event === 'error') {
          if (onError) onError(streamError(ERROR_KIND.STREAM, data?.detail))
          return
        }
      }

      if (done) break
    }
  } catch (err) {
    // Response war da, das Lesen brach ab. Kam `done` bereits an, ist die Antwort vollständig:
    // ein Verbindungsabbau nach `done` (der Server speichert die Zeile zwischen `done` und
    // `saved`) darf eine fertige Antwort nicht als Abbruch markieren (CR-01).
    if (sawDone) return
    if (onError) onError(streamError(ERROR_KIND.ABORTED, err?.message))
    return
  }

  // D-10: ein 200er ohne `done` darf nicht still als Erfolg gelten.
  if (!sawDone && onError) onError(streamError(ERROR_KIND.ABORTED, null))
}
