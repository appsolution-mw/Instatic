/**
 * Typed errors for the one-shot structured model call.
 *
 * Callers (the translate engine, its HTTP endpoint) distinguish these to render
 * the right UI state: "configure a provider" vs. "the model failed, retry".
 * Both carry an HTTP `status` so a thin handler can map them straight to a
 * response without a lookup table.
 */

/**
 * No provider is configured for the requested scope — the scope has no
 * `ai_defaults` row, or its credential has vanished. The message is written for
 * an operator to act on (point them at the AI settings).
 */
export class AiNotConfiguredError extends Error {
  readonly status = 400
  constructor(message: string) {
    super(message)
    this.name = 'AiNotConfiguredError'
  }
}

/** Why a structured call failed after the model was reached. */
export type AiStructuredFailureReason = 'provider' | 'invalidOutput'

/**
 * The model was reached but the call did not yield a usable structured result:
 *   - `provider`      — the provider errored, or returned no tool call at all.
 *   - `invalidOutput` — the tool arguments failed schema validation twice
 *                       (initial call + one corrective retry).
 */
export class AiStructuredCallError extends Error {
  readonly status = 502
  readonly reason: AiStructuredFailureReason
  constructor(reason: AiStructuredFailureReason, message: string) {
    super(message)
    this.name = 'AiStructuredCallError'
    this.reason = reason
  }
}
