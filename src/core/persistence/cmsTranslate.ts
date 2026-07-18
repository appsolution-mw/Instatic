/**
 * AI translation persistence wrapper — POST /admin/api/cms/translate plus the
 * bulk-run endpoints under /admin/api/cms/translate/runs.
 *
 * Thin `apiRequest` calls over `server/handlers/cms/translate.ts` and
 * `server/handlers/cms/translateRuns.ts`. Per-target callers (the editor's
 * "Translate page" action, the content-entry translate action) pass
 * `apply: 'return'` so the response carries the patch for THEM to apply
 * through a store action — the live workspace stays the source of truth. The
 * `apply: 'server'` mode exists for headless/bulk callers and is not used by
 * either editor surface. The bulk-run trio (`startTranslationRun` /
 * `getTranslationRuns` / `cancelTranslationRun`) is headless by design — see
 * `server/ai/translate/bulkRunner.ts` for the open-workspace hazard note — and
 * backs the Languages settings section's "Translate all content" control.
 *
 * Error signaling: `ApiError` carries the HTTP status plus the optional
 * `code` field from the server's `{ error, code }` envelope (see
 * `@core/http`'s `ApiError.code`). The not-configured case is distinguished
 * by `code === 'ai_not_configured'` rather than matching on the human-
 * readable message, which may be reworded independently. A run's own
 * "provider not configured" failure surfaces differently — it fast-fails the
 * RUN (`status: 'failed'`, `error` set) rather than the start request, since
 * the scheduler only discovers it on the first tick — so callers read that
 * off the polled run, not off `startTranslationRun`'s rejection. The single
 * start-time code callers DO need to distinguish is `run_in_progress` (409)
 * for the one-run-per-locale gate.
 */
import { apiRequest, type FetchLike } from '@core/http'
import type { LocaleContentOverride } from '@core/page-tree'
import {
  CmsTranslateResponseSchema,
  TranslationRunSchema,
  TranslationRunsListResponseSchema,
  type TranslationRun,
  type TranslationRunsListResponse,
} from './responseSchemas'

export type { TranslationRun, TranslationRunsListResponse }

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

// ---------------------------------------------------------------------------
// Bulk translation runs — POST/GET /admin/api/cms/translate/runs, POST .../:id/cancel
// ---------------------------------------------------------------------------

/** The stable machine key `startTranslationRun` returns when a run for the locale is already active. */
export const RUN_IN_PROGRESS_CODE = 'run_in_progress'

/**
 * POST /admin/api/cms/translate/runs
 *
 * Starts a "translate the whole site into `locale`" background run. Rejects
 * with `ApiError` (`status: 409`, `code: RUN_IN_PROGRESS_CODE`) when a run for
 * the locale is already running — the caller should treat that as a graceful
 * recovery: refetch via `getTranslationRuns` to pick up the in-flight run
 * rather than surfacing it as a hard failure.
 */
export async function startTranslationRun(
  input: { locale: string; mode: TranslateMode },
  signal?: AbortSignal,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
  basePath = '/admin/api/cms',
): Promise<TranslationRun> {
  return apiRequest(`${basePath}/translate/runs`, {
    method: 'POST',
    body: input,
    schema: TranslationRunSchema,
    signal,
    fetchImpl,
    fallbackMessage: 'Failed to start translation run',
  })
}

/**
 * GET /admin/api/cms/translate/runs?locale=xx
 *
 * Reads the latest + recent runs for a locale. Callers poll this while
 * `latest.status === 'running'` and stop once it reaches a terminal status.
 */
export async function getTranslationRuns(
  locale: string,
  signal?: AbortSignal,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
  basePath = '/admin/api/cms',
): Promise<TranslationRunsListResponse> {
  return apiRequest(`${basePath}/translate/runs?locale=${encodeURIComponent(locale)}`, {
    method: 'GET',
    schema: TranslationRunsListResponseSchema,
    signal,
    fetchImpl,
    fallbackMessage: 'Failed to load translation runs',
  })
}

/**
 * POST /admin/api/cms/translate/runs/:id/cancel
 *
 * Requests cancellation of a running run. The scheduler honors the cancel
 * flag between items (not mid-item), so the returned run may still briefly
 * read `running` immediately after this resolves — the next poll tick settles it.
 */
export async function cancelTranslationRun(
  id: string,
  signal?: AbortSignal,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
  basePath = '/admin/api/cms',
): Promise<TranslationRun> {
  return apiRequest(`${basePath}/translate/runs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    schema: TranslationRunSchema,
    signal,
    fetchImpl,
    fallbackMessage: 'Failed to cancel translation run',
  })
}
