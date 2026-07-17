import { describe, expect, it } from 'bun:test'
import { translateTarget } from '@core/persistence/cmsTranslate'
import { ApiError } from '@core/http'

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
