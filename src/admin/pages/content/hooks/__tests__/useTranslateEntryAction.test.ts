/**
 * useTranslateEntryAction — busy/apply/dirty-guard coverage (P3-7).
 *
 * Mirrors the site editor's `useTranslatePageAction` test intent, adapted for
 * this hook's parameterized `applyPatch` (the Content workspace has no store
 * action to reach for) and its save-first guard.
 */
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { subscribeToasts, __resetToastBusForTests, type Toast } from '@ui/components/Toast/toastBus'
import { useTranslateEntryAction } from '../useTranslateEntryAction'

afterEach(() => {
  cleanup()
  mock.restore()
  __resetToastBusForTests()
})

function collectToasts(): Toast[] {
  const seen: Toast[] = []
  subscribeToasts((toasts) => {
    seen.length = 0
    seen.push(...toasts)
  })
  return seen
}

describe('useTranslateEntryAction', () => {
  it('refuses and toasts when primary fields are dirty — no request sent, patch not applied', () => {
    const fetchSpy = spyOn(globalThis, 'fetch')
    const applyPatch = mock(() => {})
    const { result } = renderHook(() => useTranslateEntryAction())
    const toasts = collectToasts()

    act(() => {
      result.current.translate('row_1', 'de', 'Deutsch', 'missing', true, applyPatch)
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(applyPatch).not.toHaveBeenCalled()
    expect(result.current.busy).toBe(false)
    expect(toasts.at(-1)?.title).toBe('Save your changes first')
    expect(toasts.at(-1)?.kind).toBe('info')
  })

  it('applies the returned patch and toasts success when not dirty', async () => {
    const patch = { cells: { title: 'Hallo' }, sourceHash: 'hash-1' }
    spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({
          applied: false,
          patch,
          stats: { translated: 1, skippedExisting: 0, dropped: 0 },
          costUsd: 0.002,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    const applyPatch = mock(() => {})
    const { result } = renderHook(() => useTranslateEntryAction())
    const toasts = collectToasts()

    act(() => {
      result.current.translate('row_1', 'de', 'Deutsch', 'missing', false, applyPatch)
    })
    expect(result.current.busy).toBe(true)

    await waitFor(() => expect(result.current.busy).toBe(false))
    // Locale-explicit: applyPatch receives the REQUESTED locale so the apply
    // target cannot drift if the active editing language changed mid-flight.
    expect(applyPatch).toHaveBeenCalledWith('de', patch)
    // sourceHash reaches the caller's applyPatch exactly as returned by the endpoint.
    expect((applyPatch.mock.calls[0]![1] as typeof patch).sourceHash).toBe('hash-1')
    expect(toasts.at(-1)?.title).toBe('Translated 1 text')
  })

  it('toasts "nothing to translate" and does not call applyPatch when the patch is null', async () => {
    spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({
          applied: false,
          patch: null,
          stats: { translated: 0, skippedExisting: 3, dropped: 0 },
          costUsd: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    const applyPatch = mock(() => {})
    const { result } = renderHook(() => useTranslateEntryAction())
    const toasts = collectToasts()

    act(() => {
      result.current.translate('row_1', 'de', 'Deutsch', 'all', false, applyPatch)
    })
    await waitFor(() => expect(result.current.busy).toBe(false))

    expect(applyPatch).not.toHaveBeenCalled()
    expect(toasts.at(-1)?.title).toBe('Nothing to translate')
  })

  it('surfaces the ai_not_configured error with a persistent toast naming the settings path', async () => {
    spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({ error: 'Configure a default AI provider at /admin/ai/defaults', code: 'ai_not_configured' }),
        { status: 422, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    const applyPatch = mock(() => {})
    const { result } = renderHook(() => useTranslateEntryAction())
    const toasts = collectToasts()

    act(() => {
      result.current.translate('row_1', 'de', 'Deutsch', 'missing', false, applyPatch)
    })
    await waitFor(() => expect(result.current.busy).toBe(false))

    expect(applyPatch).not.toHaveBeenCalled()
    const last = toasts.at(-1)
    expect(last?.title).toBe('AI is not configured')
    expect(last?.body).toContain('/admin/ai/defaults')
    expect(last?.durationMs).toBeNull()
  })

  it('cancel() aborts the in-flight request silently — no toast, no patch application', async () => {
    // A fetch that never resolves on its own; rejects with AbortError when
    // the request's signal aborts — mirrors real fetch cancellation.
    spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          )
        }),
    )
    const applyPatch = mock(() => {})
    const { result } = renderHook(() => useTranslateEntryAction())
    const toasts = collectToasts()

    act(() => {
      result.current.translate('row_1', 'de', 'Deutsch', 'missing', false, applyPatch)
    })
    expect(result.current.busy).toBe(true)

    act(() => {
      result.current.cancel()
    })
    await waitFor(() => expect(result.current.busy).toBe(false))

    expect(applyPatch).not.toHaveBeenCalled()
    expect(toasts).toHaveLength(0)
  })

  it('ignores a second call while a request is already in flight', async () => {
    let resolveFetch: (() => void) | null = null
    spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = () =>
            resolve(
              new Response(
                JSON.stringify({
                  applied: false,
                  patch: null,
                  stats: { translated: 0, skippedExisting: 0, dropped: 0 },
                  costUsd: 0,
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              ),
            )
        }),
    )
    const applyPatch = mock(() => {})
    const { result } = renderHook(() => useTranslateEntryAction())

    act(() => {
      result.current.translate('row_1', 'de', 'Deutsch', 'missing', false, applyPatch)
      result.current.translate('row_1', 'de', 'Deutsch', 'missing', false, applyPatch)
    })
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFetch?.()
    })
    await waitFor(() => expect(result.current.busy).toBe(false))
  })
})
