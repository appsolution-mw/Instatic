/**
 * useTranslateEntryAction — "Translate entry" flow for the Content workspace
 * (P3-7). The row-target twin of the site editor's `useTranslatePageAction`
 * (P3-4): drives `POST /admin/api/cms/translate` (`apply: 'return'`) and
 * hands the resulting patch back to the caller to apply.
 *
 * Why this ISN'T a thin wrapper around `useTranslatePageAction`: that hook
 * applies its patch through the Zustand editor store's
 * `applyLocaleOverridePatch` action. The Content workspace has no such
 * store — `useContentEntryDraft` holds the row's `localizations` overlay in
 * plain component state — so this hook takes the apply function as a
 * parameter (`applyPatch`) instead of reaching for a store action.
 * `translateEntryActionFor` below is a deliberate, tiny (5-line) duplicate of
 * `translatePageActionFor` rather than a shared import — import-edge hygiene,
 * not bundle size (the measured ContentPage chunk was the same either way;
 * today's bundler tree-shakes the unused sibling export): the Site hook's
 * module also exports `useTranslatePageAction`, which imports the Site
 * workspace's Zustand store (`@site/store/store`). An import edge into that
 * module couples the Content route to a different workspace's store file and
 * leaves the chunk one refactor away from swallowing it. Five lines of pure
 * status→label/mode logic is cheaper than that coupling.
 *
 * Save-first guard (P3-7 design decision — see the task report for the full
 * write-up): the translate endpoint reads the row's LAST-SAVED primary cells
 * from the database, not the open draft. If the draft has unsaved PRIMARY
 * edits, a translation would silently reflect stale source copy the user is
 * no longer looking at. Rather than allow that mismatch, `translate` checks
 * `isPrimaryDirty` up front and refuses with an informational toast — no
 * request is sent. Unsaved SECONDARY (localization) edits do NOT block the
 * action: the returned patch merges on top of them via the same
 * `applyTranslationPatchToDraft` merge rule as any other locale edit.
 *
 * Only one translate call runs at a time per hook instance; a second call
 * while `busy` is a no-op. The in-flight request is aborted on unmount, and
 * `cancel()` lets the caller abort it earlier — `ContentPage` calls it when
 * the selected entry changes, because the patch targets the PREVIOUS entry's
 * draft state and would otherwise merge into whichever entry is open when
 * the response lands.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, isAbortError } from '@core/http'
import { translateTarget, type TranslateMode } from '@core/persistence/cmsTranslate'
import type { LocaleContentOverride, TranslationStatus } from '@core/page-tree'
import { getErrorMessage } from '@core/utils/errorMessage'
import { pushToast } from '@ui/components/Toast'

export interface TranslateEntryActionLabel {
  /** Button label, WITHOUT "entry" — callers append it (`${label} entry`). */
  label: 'Translate' | 'Re-translate'
  mode: TranslateMode
}

/**
 * Resolve the "Translate entry" action's label + engine mode from a row's
 * translation status. `null` when no action should be offered (primary mode
 * / no status). See the module doc comment for why this duplicates
 * `translatePageActionFor` instead of importing it.
 */
export function translateEntryActionFor(status: TranslationStatus | null): TranslateEntryActionLabel | null {
  if (status === 'missing') return { label: 'Translate', mode: 'missing' }
  if (status === 'outdated' || status === 'current') return { label: 'Re-translate', mode: 'all' }
  return null
}

export interface UseTranslateEntryAction {
  /** True while a translate request is in flight. */
  busy: boolean
  /**
   * Kick off the translate flow for `rowId` into `localeCode` (`localeLabel`
   * feeds toast copy). Refuses up front — with a toast, no request sent —
   * when `isPrimaryDirty` is true (see the module doc comment). `applyPatch`
   * is called with the REQUESTED locale and the returned patch on success —
   * locale-explicit so the apply target cannot drift if the active editing
   * language changes mid-flight; it is never called when the endpoint
   * reports nothing to translate or when the request fails.
   */
  translate: (
    rowId: string,
    localeCode: string,
    localeLabel: string,
    mode: TranslateMode,
    isPrimaryDirty: boolean,
    applyPatch: (locale: string, patch: LocaleContentOverride) => void,
  ) => void
  /**
   * Abort the in-flight request (no-op when idle). Aborts are silent — no
   * toast, no patch application. See the module doc comment for when
   * callers must do this.
   */
  cancel: () => void
}

export function useTranslateEntryAction(): UseTranslateEntryAction {
  const [busy, setBusy] = useState(false)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => controllerRef.current?.abort()
  }, [])

  // Exception #1 (CLAUDE.md): referenced in ContentPage's entry-change
  // useEffect dep array, so it needs a stable identity that
  // react-hooks/exhaustive-deps can see.
  const cancel = useCallback(() => {
    controllerRef.current?.abort()
  }, [])

  function translate(
    rowId: string,
    localeCode: string,
    localeLabel: string,
    mode: TranslateMode,
    isPrimaryDirty: boolean,
    applyPatch: (locale: string, patch: LocaleContentOverride) => void,
  ): void {
    if (controllerRef.current) return // one in-flight translate at a time per hook instance
    if (isPrimaryDirty) {
      pushToast({
        kind: 'info',
        title: 'Save your changes first',
        body: 'Translating uses the last saved version of this entry — save your edits, then translate.',
        location: 'content',
      })
      return
    }
    const controller = new AbortController()
    controllerRef.current = controller
    setBusy(true)

    translateTarget(
      { target: { kind: 'row', id: rowId }, locale: localeCode, mode, apply: 'return' },
      controller.signal,
    )
      .then((result) => {
        if (!result.patch) {
          pushToast({
            kind: 'info',
            title: 'Nothing to translate',
            body: `${localeLabel} is already up to date.`,
            location: 'content',
          })
          return
        }
        applyPatch(localeCode, result.patch)
        const n = result.stats.translated
        pushToast({
          kind: 'success',
          title: `Translated ${n} ${n === 1 ? 'text' : 'texts'}`,
          body: result.costUsd > 0 ? `Cost: $${result.costUsd.toFixed(4)}` : undefined,
          location: 'content',
        })
      })
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        if (err instanceof ApiError && err.code === 'ai_not_configured') {
          // `err.message` already names the settings path to fix this
          // (`AiNotConfiguredError`, server/ai/structured/errors.ts) — see
          // `useTranslatePageAction`'s doc comment for why this doesn't also
          // offer an in-app link.
          pushToast({
            kind: 'error',
            title: 'AI is not configured',
            body: err.message,
            location: 'content',
            durationMs: null,
          })
          return
        }
        pushToast({
          kind: 'error',
          title: 'Translation failed',
          body: getErrorMessage(err, 'Unknown translation error'),
          location: 'content',
        })
      })
      .finally(() => {
        controllerRef.current = null
        setBusy(false)
      })
  }

  return { busy, translate, cancel }
}
