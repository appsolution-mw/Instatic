import { describe, expect, it } from 'bun:test'
import {
  cancelTranslationRun,
  getTranslationRuns,
  RUN_IN_PROGRESS_CODE,
  startTranslationRun,
  translateTarget,
} from '@core/persistence/cmsTranslate'
import { ApiError } from '@core/http'

function makeRun(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'run-1',
    locale: 'de',
    mode: 'missing',
    status: 'running',
    total: 10,
    done: 3,
    failed: 0,
    error: null,
    createdByUserId: 'user-1',
    createdAt: '2026-07-18T00:00:00.000Z',
    updatedAt: '2026-07-18T00:00:01.000Z',
    finishedAt: null,
    ...over,
  }
}

describe('translateTarget', () => {
  it('posts the target/locale/mode/apply body and validates the response', async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []

    const result = await translateTarget(
      { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'missing', apply: 'return' },
      undefined,
      async (input, init) => {
        calls.push({ input, init })
        return new Response(
          JSON.stringify({
            applied: false,
            patch: { tree: { 'text-1': { text: 'Hallo' } }, sourceHash: 'abc123' },
            stats: { translated: 1, skippedExisting: 0, dropped: 0 },
            costUsd: 0.0012,
          }),
          { status: 200 },
        )
      },
    )

    expect(result.patch).toEqual({ tree: { 'text-1': { text: 'Hallo' } }, sourceHash: 'abc123' })
    expect(result.stats).toEqual({ translated: 1, skippedExisting: 0, dropped: 0 })
    expect(result.costUsd).toBe(0.0012)
    expect(calls[0].input).toBe('/admin/api/cms/translate')
    expect(calls[0].init).toMatchObject({ method: 'POST', credentials: 'include' })
    expect(JSON.parse(calls[0].init!.body as string)).toEqual({
      target: { kind: 'page', id: 'page-1' },
      locale: 'de',
      mode: 'missing',
      apply: 'return',
    })
  })

  it('round-trips a null patch (nothing to translate)', async () => {
    const result = await translateTarget(
      { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'missing', apply: 'return' },
      undefined,
      async () =>
        new Response(
          JSON.stringify({
            applied: false,
            patch: null,
            stats: { translated: 0, skippedExisting: 3, dropped: 0 },
            costUsd: 0,
          }),
          { status: 200 },
        ),
    )

    expect(result.patch).toBeNull()
    expect(result.stats.skippedExisting).toBe(3)
  })

  it('passes the abort signal through to fetch', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | null | undefined

    await translateTarget(
      { target: { kind: 'row', id: 'row-1' }, locale: 'fr', mode: 'all', apply: 'return' },
      controller.signal,
      async (_input, init) => {
        seenSignal = init?.signal as AbortSignal | undefined
        return new Response(
          JSON.stringify({
            applied: false,
            patch: null,
            stats: { translated: 0, skippedExisting: 0, dropped: 0 },
            costUsd: 0,
          }),
          { status: 200 },
        )
      },
    )

    expect(seenSignal).toBe(controller.signal)
  })

  it('surfaces the ai_not_configured code on ApiError so callers can distinguish it from a generic 400', async () => {
    const promise = translateTarget(
      { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'missing', apply: 'return' },
      undefined,
      async () =>
        new Response(
          JSON.stringify({ error: 'No AI provider is configured for content.', code: 'ai_not_configured' }),
          { status: 400 },
        ),
    )

    await expect(promise).rejects.toThrow('No AI provider is configured for content.')
    try {
      await promise
      throw new Error('expected translateTarget to reject')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).status).toBe(400)
      expect((err as ApiError).code).toBe('ai_not_configured')
    }
  })

  it('leaves code undefined for a generic error envelope without one', async () => {
    try {
      await translateTarget(
        { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'missing', apply: 'return' },
        undefined,
        async () => new Response(JSON.stringify({ error: 'Site is not configured' }), { status: 400 }),
      )
      throw new Error('expected translateTarget to reject')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).code).toBeUndefined()
    }
  })
})

describe('startTranslationRun', () => {
  it('posts the locale/mode body and validates the created run', async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []

    const run = await startTranslationRun(
      { locale: 'de', mode: 'all' },
      undefined,
      async (input, init) => {
        calls.push({ input, init })
        return new Response(JSON.stringify(makeRun({ mode: 'all', total: 5, done: 0 })), { status: 201 })
      },
    )

    expect(run.locale).toBe('de')
    expect(run.mode).toBe('all')
    expect(run.status).toBe('running')
    expect(calls[0].input).toBe('/admin/api/cms/translate/runs')
    expect(calls[0].init).toMatchObject({ method: 'POST', credentials: 'include' })
    expect(JSON.parse(calls[0].init!.body as string)).toEqual({ locale: 'de', mode: 'all' })
  })

  it('surfaces the run_in_progress code on a 409 so callers can recover gracefully', async () => {
    try {
      await startTranslationRun(
        { locale: 'de', mode: 'missing' },
        undefined,
        async () =>
          new Response(
            JSON.stringify({ error: 'A translation run for "de" is already in progress', code: RUN_IN_PROGRESS_CODE }),
            { status: 409 },
          ),
      )
      throw new Error('expected startTranslationRun to reject')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).status).toBe(409)
      expect((err as ApiError).code).toBe(RUN_IN_PROGRESS_CODE)
    }
  })

  it('passes the abort signal through to fetch', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | null | undefined

    await startTranslationRun({ locale: 'de', mode: 'missing' }, controller.signal, async (_input, init) => {
      seenSignal = init?.signal as AbortSignal | undefined
      return new Response(JSON.stringify(makeRun()), { status: 201 })
    })

    expect(seenSignal).toBe(controller.signal)
  })
})

describe('getTranslationRuns', () => {
  it('GETs with the locale query param and validates the latest+recent envelope', async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []
    const runningRun = makeRun()

    const result = await getTranslationRuns('de', undefined, async (input, init) => {
      calls.push({ input, init })
      return new Response(JSON.stringify({ latest: runningRun, recent: [runningRun] }), { status: 200 })
    })

    expect(calls[0].input).toBe('/admin/api/cms/translate/runs?locale=de')
    expect(calls[0].init).toMatchObject({ method: 'GET', credentials: 'include' })
    expect(result.latest?.id).toBe('run-1')
    expect(result.recent).toHaveLength(1)
  })

  it('round-trips a null latest run (no run has ever been started)', async () => {
    const result = await getTranslationRuns(
      'de',
      undefined,
      async () => new Response(JSON.stringify({ latest: null, recent: [] }), { status: 200 }),
    )

    expect(result.latest).toBeNull()
    expect(result.recent).toEqual([])
  })

  it('URL-encodes a locale with special characters', async () => {
    const calls: Array<{ input: RequestInfo | URL }> = []
    await getTranslationRuns('fr CH', undefined, async (input) => {
      calls.push({ input })
      return new Response(JSON.stringify({ latest: null, recent: [] }), { status: 200 })
    })
    expect(calls[0].input).toBe('/admin/api/cms/translate/runs?locale=fr%20CH')
  })
})

describe('cancelTranslationRun', () => {
  it('POSTs to the cancel route and validates the updated run', async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []

    const run = await cancelTranslationRun('run-1', undefined, async (input, init) => {
      calls.push({ input, init })
      return new Response(JSON.stringify(makeRun({ status: 'cancelled' })), { status: 200 })
    })

    expect(run.status).toBe('cancelled')
    expect(calls[0].input).toBe('/admin/api/cms/translate/runs/run-1/cancel')
    expect(calls[0].init).toMatchObject({ method: 'POST', credentials: 'include' })
  })

  it('404s surface as ApiError', async () => {
    try {
      await cancelTranslationRun(
        'ghost',
        undefined,
        async () => new Response(JSON.stringify({ error: 'Translation run not found' }), { status: 404 }),
      )
      throw new Error('expected cancelTranslationRun to reject')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).status).toBe(404)
    }
  })
})
