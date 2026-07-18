/**
 * useBulkTranslateRun — per-secondary-locale "Translate all content" state
 * (P3-6), backing the bulk translate control in `LanguagesSection`.
 *
 * Owns the lifecycle around `server/handlers/cms/translateRuns.ts`'s three
 * endpoints:
 *   - on mount (and whenever `localeCode` changes): load the latest run so a
 *     reopened Settings modal shows the last outcome, or resumes polling a
 *     run still in flight from a previous session/tab.
 *   - while the known run is `running`: poll `GET .../runs?locale=` every
 *     ~2s; stop the instant it settles into a terminal status.
 *   - `start(mode)` / `cancel()` drive the POST endpoints directly.
 *
 * Two effects rather than one shared poll-loop function: the mount effect
 * keys on `localeCode` alone (loads once per locale, aborts its own fetch on
 * unmount/locale change); the poll effect keys on `[run?.status, localeCode]`
 * — both plain values, so neither needs a `useCallback`-wrapped helper to
 * satisfy `exhaustive-deps` (the three-exception carve-out in CLAUDE.md's
 * React Compiler section). `announceOutcome` is a module-level function, not
 * a closure captured from render, so it isn't a reactive dependency either.
 *
 * A run's own "AI not configured" failure is NOT a `startTranslationRun`
 * rejection — the scheduler only discovers it on its first tick, so it
 * surfaces as a terminal `status: 'failed'` run with `error` set (see
 * `bulkRunner.ts`'s `AiNotConfiguredError` fast-fail). The polled run's
 * `error` string already names the Settings → AI path, so the failed-run
 * summary line IS the not-configured hint; no separate toast is needed for
 * that case. Genuine request failures (network error, unexpected 5xx, the
 * 409 one-run-per-locale race) DO toast — those are the "a user-triggered
 * request failed" case CLAUDE.md's error-handling rules call out for toasts,
 * as opposed to the persisted run outcome, which is long-lived state and
 * stays inline.
 */
import { useEffect, useRef, useState } from 'react'
import { ApiError, isAbortError } from '@core/http'
import {
  cancelTranslationRun,
  getTranslationRuns,
  RUN_IN_PROGRESS_CODE,
  startTranslationRun,
  type TranslationRun,
} from '@core/persistence/cmsTranslate'
import type { TranslateMode } from '@core/persistence/cmsTranslate'
import { getErrorMessage } from '@core/utils/errorMessage'
import { pushToast } from '@ui/components/Toast'

const POLL_INTERVAL_MS = 2000

/** Toast the outcome of a run that just settled while this component was watching it. */
function announceOutcome(run: TranslationRun, localeLabel: string): void {
  if (run.status === 'completed') {
    const n = run.done
    pushToast({
      kind: run.failed > 0 ? 'warning' : 'success',
      title: run.failed > 0 ? `Translated ${n} of ${run.total} — ${run.failed} failed` : `Translated ${n} ${n === 1 ? 'item' : 'items'}`,
      body: `${localeLabel} bulk translation finished.`,
      location: 'settings:languages',
    })
    return
  }
  if (run.status === 'failed') {
    pushToast({
      kind: 'error',
      title: 'Bulk translation failed',
      body: run.error ?? `${localeLabel} translation run failed.`,
      location: 'settings:languages',
      durationMs: null,
    })
    return
  }
  if (run.status === 'cancelled') {
    pushToast({
      kind: 'info',
      title: 'Bulk translation cancelled',
      body: `${localeLabel}: ${run.done} of ${run.total} translated before stopping.`,
      location: 'settings:languages',
    })
  }
}

export interface UseBulkTranslateRun {
  /** The latest known run for this locale (from initial load or polling), or null before any run has ever started. */
  run: TranslationRun | null
  /** True while the start request is in flight. */
  starting: boolean
  /** True while the cancel request is in flight. */
  cancelling: boolean
  start: (mode: TranslateMode) => void
  cancel: () => void
}

export function useBulkTranslateRun(localeCode: string, localeLabel: string): UseBulkTranslateRun {
  const [run, setRun] = useState<TranslationRun | null>(null)
  const [starting, setStarting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const actionControllerRef = useRef<AbortController | null>(null)

  // Initial load whenever the locale in view changes.
  useEffect(() => {
    const controller = new AbortController()
    getTranslationRuns(localeCode, controller.signal)
      .then((res) => setRun(res.latest))
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        console.error('[LanguagesSection] failed to load translation run', err)
      })
    return () => controller.abort()
  }, [localeCode])

  // Poll while the known run is still running; stops the instant it settles.
  useEffect(() => {
    if (run?.status !== 'running') return
    const controller = new AbortController()
    const interval = setInterval(() => {
      getTranslationRuns(localeCode, controller.signal)
        .then((res) => {
          setRun((prev) => {
            if (prev?.status === 'running' && res.latest && res.latest.status !== 'running') {
              announceOutcome(res.latest, localeLabel)
            }
            return res.latest
          })
        })
        .catch((err: unknown) => {
          if (isAbortError(err)) return
          console.error('[LanguagesSection] failed to poll translation run', err)
        })
    }, POLL_INTERVAL_MS)
    return () => {
      clearInterval(interval)
      controller.abort()
    }
  }, [run?.status, localeCode, localeLabel])

  // Abort any in-flight start/cancel request on unmount.
  useEffect(() => () => actionControllerRef.current?.abort(), [])

  function start(mode: TranslateMode): void {
    if (starting || run?.status === 'running') return
    const controller = new AbortController()
    actionControllerRef.current = controller
    setStarting(true)
    startTranslationRun({ locale: localeCode, mode }, controller.signal)
      .then((created) => {
        setRun(created)
        if (created.status === 'completed' && created.total === 0) {
          pushToast({
            kind: 'info',
            title: 'Nothing to translate',
            body: `${localeLabel} is already up to date.`,
            location: 'settings:languages',
          })
        }
      })
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        if (err instanceof ApiError && err.code === RUN_IN_PROGRESS_CODE) {
          pushToast({
            kind: 'info',
            title: 'Translation already running',
            body: `A translation run for ${localeLabel} is already in progress.`,
            location: 'settings:languages',
          })
          // Recover gracefully — pick up the in-progress run so the UI shows
          // its live progress instead of leaving the user stuck on a 409.
          getTranslationRuns(localeCode)
            .then((res) => setRun(res.latest))
            .catch((loadErr: unknown) => console.error('[LanguagesSection] failed to recover active run', loadErr))
          return
        }
        pushToast({
          kind: 'error',
          title: 'Failed to start translation',
          body: getErrorMessage(err, 'Unknown translation error'),
          location: 'settings:languages',
        })
      })
      .finally(() => setStarting(false))
  }

  function cancel(): void {
    if (!run || run.status !== 'running' || cancelling) return
    const controller = new AbortController()
    actionControllerRef.current = controller
    setCancelling(true)
    cancelTranslationRun(run.id, controller.signal)
      .then((updated) => setRun(updated))
      .catch((err: unknown) => {
        if (isAbortError(err)) return
        pushToast({
          kind: 'error',
          title: 'Failed to cancel translation',
          body: getErrorMessage(err, 'Unknown error'),
          location: 'settings:languages',
        })
      })
      .finally(() => setCancelling(false))
  }

  return { run, starting, cancelling, start, cancel }
}
