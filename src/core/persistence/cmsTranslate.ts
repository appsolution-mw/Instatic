/**
 * AI translation persistence wrapper — POST /admin/api/cms/translate.
 *
 * Thin `apiRequest` call over `server/handlers/cms/translate.ts`. Callers
 * (the editor's "Translate page" action, the content-entry translate action)
 * pass `apply: 'return'` so the response carries the patch for THEM to apply
 * through a store action — the live workspace stays the source of truth. The
 * `apply: 'server'` mode exists for headless/bulk callers and is not used by
 * either editor surface.
 *
 * Error signaling: `ApiError` carries the HTTP status plus the optional
 * `code` field from the server's `{ error, code }` envelope (see
 * `@core/http`'s `ApiError.code`). The not-configured case is distinguished
 * by `code === 'ai_not_configured'` rather than matching on the human-
 * readable message, which may be reworded independently.
 */
import { apiRequest, type FetchLike } from '@core/http'
import type { LocaleContentOverride } from '@core/page-tree'
import { CmsTranslateResponseSchema } from './responseSchemas'

export type TranslateApplyMode = 'return' | 'server'
export type TranslateMode = 'missing' | 'all'

export interface TranslateTargetInput {
  target: { kind: 'page' | 'row'; id: string }
  locale: string
  mode: TranslateMode
  apply: TranslateApplyMode
}

export interface TranslateTargetResult {
  applied: boolean
  patch: LocaleContentOverride | null
  stats: { translated: number; skippedExisting: number; dropped: number }
  costUsd: number
}

/** The stable machine key the endpoint returns when no AI provider is configured for the scope. */
export const AI_NOT_CONFIGURED_CODE = 'ai_not_configured'

/**
 * POST /admin/api/cms/translate
 *
 * Runs the one-shot translation engine over a page or content row. Pass an
 * `AbortSignal` so a request superseded by unmount/target-change cancels
 * cleanly; detect cancellation with `isAbortError` from `@core/http`.
 */
export async function translateTarget(
  input: TranslateTargetInput,
  signal?: AbortSignal,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
  basePath = '/admin/api/cms',
): Promise<TranslateTargetResult> {
  return apiRequest(`${basePath}/translate`, {
    method: 'POST',
    body: input,
    schema: CmsTranslateResponseSchema,
    signal,
    fetchImpl,
    fallbackMessage: 'Translation request failed',
  })
}
