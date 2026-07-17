/**
 * useTranslatePageAction — shared "Translate page" flow (P3-4).
 *
 * Drives `POST /admin/api/cms/translate` (`apply: 'return'`) for a PAGE
 * target and applies the resulting patch through the store's
 * `applyLocaleOverridePatch` action, so the two editor entry points —
 * `LocaleSwitcher`'s menu and `LocalizePageDialog` — share one implementation
 * instead of two copies that could drift on error handling or toast wording.
 *
 * Mode selection mirrors the page's translation status
 * (`selectPageTranslationStatus` / `TranslationStatus`):
 *   - `missing`             → mode `'missing'` (translate the untranslated surface)
 *   - `outdated` / `current` → mode `'all'` (re-translate everything; the data
 *     model has no per-string "changed since last translation" signal, so a
 *     re-translate always re-covers the full surface — see
 *     `docs/features/localization.md`).
 *
 * Only one translate call runs at a time per hook instance; a second call
 * while `busy` is a no-op. The in-flight request is aborted on unmount.
 *
 * Deliberately does NOT use the admin router to link the not-configured error
 * toast to Settings → AI: `LocaleSwitcher` (one of this hook's two callers)
 * mounts unconditionally as part of the canvas chrome, on every page — including
 * single-locale sites, where it self-guards and renders nothing. A hook it
 * calls unconditionally can't depend on `useNavigate()` (throws outside
 * `<Router>`) without forcing Router context onto every canvas test that
 * mounts the chrome, most of which have nothing to do with locales. The
 * server's `AiNotConfiguredError` message already names the exact settings
 * path (e.g. "/admin/ai/defaults"), so the toast body alone satisfies
 * "point the user at Settings → AI" without that dependency.
 */
import { useEffect, useRef, useState } from 'react'
import { ApiError, isAbortError } from '@core/http'
import { translateTarget, type TranslateMode } from '@core/persistence/cmsTranslate'
import type { TranslationStatus } from '@core/page-tree'
import { getErrorMessage } from '@core/utils/errorMessage'
import { pushToast } from '@ui/components/Toast'
import { useEditorStore } from '@site/store/store'

export interface TranslatePageActionLabel {
  /** Menu-item / button label, WITHOUT the locale name (callers append "to <label>" as needed). */
  label: 'Translate' | 'Re-translate'
  mode: TranslateMode
}

/**
 * Resolve the action's label + engine mode from a page's translation status.
 * `null` when no translate action should be offered (primary mode / no
 * status — `status === null`, the same case `selectPageTranslationStatus`
 * returns for a template or a primary-mode document).
 */
export function translatePageActionFor(status: TranslationStatus | null): TranslatePageActionLabel | null {
  if (status === 'missing') return { label: 'Translate', mode: 'missing' }
  if (status === 'outdated' || status === 'current') return { label: 'Re-translate', mode: 'all' }
  return null
}

export interface UseTranslatePageAction {
  /** True while a translate request is in flight. */
  busy: boolean
  /**
   * Kick off the translate flow for `pageId` into `localeCode` (`localeLabel`
   * feeds toast copy). `onApplied`, when given, runs once the request settles
   * WITHOUT an error (patch applied or "nothing to translate") — never on
   * failure, so a caller that closes on it (`LocalizePageDialog`, whose local
   * slug/SEO inputs would otherwise go stale against the newly-applied patch)
   * leaves the dialog open for the user to retry after an error.
   */
  translate: (
    pageId: string,
    localeCode: string,
    localeLabel: string,
    mode: TranslateMode,
    onApplied?: () => void,
  ) => void
}

export function useTranslatePageAction(): UseTranslatePageAction {
  const applyLocaleOverridePatch = useEditorStore((s) => s.applyLocaleOverridePatch)
  const [busy, setBusy] = useState(false)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => controllerRef.current?.abort()
  }, [])

  function translate(
    pageId: string,
    localeCode: string,
    localeLabel: string,
    mode: TranslateMode,
    onApplied?: () => void,
  ): void {
    if (controllerRef.current) return // one in-flight translate at a time per hook instance
    const controller = new AbortController()
    controllerRef.current = controller
    setBusy(true)

    translateTarget(
      { target: { kind: 'page', id: pageId }, locale: localeCode, mode, apply: 'return' },
      controller.signal,
    )
      .then((result) => {
        if (!result.patch) {
          pushToast({
            kind: 'info',
            title: 'Nothing to translate',
            body: `${localeLabel} is already up to date.`,
            location: 'site-editor',
          })
          onApplied?.()
          return
        }
        applyLocaleOverridePatch(pageId, localeCode, result.patch)
        const n = result.stats.translated
        pushToast({
          kind: 'success',
          title: `Translated ${n} ${n === 1 ? 'text' : 'texts'}`,
          body: result.costUsd > 0 ? `Cost: $${result.costUsd.toFixed(4)}` : undefined,
          location: 'site-editor',
        })
        onApplied?.()
      })
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        if (err instanceof ApiError && err.code === 'ai_not_configured') {
          // `err.message` already names the settings path to fix this
          // (`AiNotConfiguredError`, server/ai/structured/errors.ts) — see the
          // module doc comment for why this doesn't also offer an in-app link.
          pushToast({
            kind: 'error',
            title: 'AI is not configured',
            body: err.message,
            location: 'site-editor',
            durationMs: null,
          })
          return
        }
        pushToast({
          kind: 'error',
          title: 'Translation failed',
          body: getErrorMessage(err, 'Unknown translation error'),
          location: 'site-editor',
        })
      })
      .finally(() => {
        controllerRef.current = null
        setBusy(false)
      })
  }

  return { busy, translate }
}
