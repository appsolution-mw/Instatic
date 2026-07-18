/**
 * One-shot forced-tool call for the direct provider HTTP drivers.
 *
 * A structured model call (`server/ai/structured/`) needs exactly ONE provider
 * round: force the model to call a single tool and read that tool's arguments.
 * It does NOT execute tools, does NOT feed results back, and does NOT loop —
 * so `runToolLoop` (agentic, multi-round, tool-executing) is the wrong entry.
 *
 * This helper reuses every piece of the loop's plumbing that IS relevant — the
 * `ProviderAdapter` (headers, history mapping, request body with `forcedToolName`
 * → provider `tool_choice`), `parseSseStream`, and the per-provider
 * `TurnTranslator` — and stops after the first complete turn. There is no second
 * SSE parser or translator; the only thing that differs from one loop iteration
 * is that nothing happens after `translator.finish()`.
 */

import { parseSseStream } from './sse'
import { isAbortError, classifyHttpFailure } from './errors'
import type { ProviderAdapter, TurnToolCall, TurnUsage } from './toolLoop'
import type { AiStreamRequest } from '../types'

export interface SingleToolCallResult {
  /** The first tool call the model issued, or null when it produced none. */
  readonly toolCall: TurnToolCall | null
  /** Token usage the provider reported for the call, if any. */
  readonly usage: TurnUsage | null
  /** A user-facing failure message when the call did not complete, else null. */
  readonly error: string | null
}

/**
 * Drive one provider round through `adapter`, returning the first tool call's
 * arguments and the usage. Honours `req.signal`: an abort mid-flight rejects
 * with the underlying `AbortError` (detect via `isAbortError`), matching the
 * loop's behaviour.
 */
export async function runSingleToolCall<TMessage>(
  adapter: ProviderAdapter<TMessage>,
  req: AiStreamRequest,
): Promise<SingleToolCallResult> {
  const messages = adapter.mapHistory(req)
  const headers = adapter.buildHeaders(req)

  const res = await fetch(adapter.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(adapter.buildRequestBody(messages, req)),
    signal: req.signal,
  })

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '')
    console.error(`[ai/${adapter.label.toLowerCase()}] structured HTTP ${res.status}:`, bodyText.slice(0, 500))
    return { toolCall: null, usage: null, error: classifyHttpFailure(adapter.label, res.status, bodyText).message }
  }

  const translator = adapter.createTurnTranslator()
  let streamError: string | null = null
  try {
    for await (const frame of parseSseStream(res)) {
      for (const event of translator.translate(frame)) {
        if (event.type === 'error') {
          streamError = event.message
          break
        }
      }
      if (streamError) break
    }
  } catch (err) {
    if (isAbortError(err) || req.signal.aborted) throw err
    const detail = err instanceof Error ? err.message : String(err)
    console.error(`[ai/${adapter.label.toLowerCase()}] structured stream error:`, err)
    return { toolCall: null, usage: null, error: `${adapter.label} stream error: ${detail}` }
  }

  if (streamError) return { toolCall: null, usage: null, error: streamError }

  const turn = translator.finish()
  return { toolCall: turn.toolCalls[0] ?? null, usage: turn.usage, error: null }
}
