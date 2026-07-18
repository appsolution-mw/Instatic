/**
 * useContentEntryDraft — custom (non-built-in) field coverage.
 *
 * Custom fields live in the same `cells_json` record as the built-ins but are
 * edited generically through `setCustomCell`. This pins the three behaviors
 * the Content settings panel relies on: custom values hydrate into the draft,
 * editing one flips `isDirty`, and saving merges them back into the payload
 * without clobbering the built-in cells.
 */
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { DataRow, DataTable } from '@core/data/schemas'
import type { SiteSettings } from '@core/page-tree'
import { translatableRowSourceHash } from '@core/page-tree'
import { slugFromTitle } from '@core/utils/slug'
import { useContentEntryDraft } from '../useContentEntryDraft'
import { rowFieldTranslatable } from '../rowLocaleDraft'

const TWO_LOCALE_SETTINGS: SiteSettings = {
  shortcuts: {},
  localization: {
    defaultLocale: 'en',
    locales: [
      { code: 'en', label: 'English', published: true, fallback: 'primary' },
      { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
    ],
  },
}

function fakeCollection(): DataTable {
  return {
    id: 'tbl_posts',
    name: 'Posts',
    slug: 'posts',
    kind: 'postType',
    system: false,
    singularLabel: 'Post',
    pluralLabel: 'Posts',
    primaryFieldId: 'title',
    routeBase: '/blog',
    fields: [
      { type: 'text', id: 'title', label: 'Title', builtIn: true },
      { type: 'text', id: 'slug', label: 'Slug', builtIn: true },
      { type: 'richText', id: 'body', label: 'Body', format: 'markdown', builtIn: true },
      { type: 'text', id: 'subtitle', label: 'Subtitle' },
      { type: 'number', id: 'rating', label: 'Rating' },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as DataTable
}

afterEach(() => {
  cleanup()
  mock.restore()
})

function fakeRow(cells: DataRow['cells']): DataRow {
  return {
    id: 'row_1',
    tableId: 'tbl_posts',
    cells,
    slug: typeof cells.slug === 'string' ? cells.slug : '',
    status: 'draft',
    authorUserId: null,
    createdByUserId: null,
    updatedByUserId: null,
    publishedByUserId: null,
    author: null,
    createdBy: null,
    updatedBy: null,
    publishedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    publishedAt: null,
    scheduledPublishAt: null,
    deletedAt: null,
  }
}

function renderDraft(
  entry: DataRow,
  options: { collection?: DataTable | null; siteSettings?: SiteSettings | null } = {},
) {
  const updateSelectedEntry = mock(() => {})
  const setError = mock(() => {})
  const rendered = renderHook(() =>
    useContentEntryDraft({
      selectedEntry: entry,
      selectedCollection: options.collection ?? null,
      siteSettings: options.siteSettings ?? null,
      updateSelectedEntry,
      setError,
    }),
  )
  return { ...rendered, updateSelectedEntry, setError }
}

describe('useContentEntryDraft custom cells', () => {
  it('hydrates customCells from the entry, excluding built-in field ids', () => {
    const { result } = renderDraft(fakeRow({
      title: 'Hello',
      slug: 'hello',
      body: '# Hello',
      subtitle: 'World',
      rating: 4,
    }))

    expect(result.current.customCells).toEqual({ subtitle: 'World', rating: 4 })
    expect(result.current.isDirty).toBe(false)
  })

  it('marks the draft dirty when a custom cell changes', () => {
    const { result } = renderDraft(fakeRow({ title: 'Hello', slug: 'hello', subtitle: 'World' }))

    act(() => result.current.setCustomCell('subtitle', 'Universe'))

    expect(result.current.customCells).toEqual({ subtitle: 'Universe' })
    expect(result.current.isDirty).toBe(true)
  })

  it('saves custom cells merged with the built-in cells', async () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello', body: '# Hello', subtitle: 'World' })
    let patchBody: unknown = null
    spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      patchBody = JSON.parse(String(init?.body))
      const saved = fakeRow({ ...entry.cells, subtitle: 'Universe' })
      return new Response(JSON.stringify({ row: saved }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const { result, updateSelectedEntry } = renderDraft(entry)
    act(() => result.current.setCustomCell('subtitle', 'Universe'))
    await act(() => result.current.handleSaveDraft())

    await waitFor(() => expect(result.current.saveMessage).toBe('saved'))
    expect(patchBody).toEqual({
      cells: {
        title: 'Hello',
        slug: 'hello',
        body: '# Hello',
        subtitle: 'Universe',
        featuredMedia: null,
        seoTitle: '',
        seoDescription: '',
      },
    })
    expect(updateSelectedEntry).toHaveBeenCalledTimes(1)
  })
})

describe('useContentEntryDraft per-locale editing', () => {
  const opts = { collection: fakeCollection(), siteSettings: TWO_LOCALE_SETTINGS }

  it('exposes the resolved locales and defaults to the primary locale', () => {
    const { result } = renderDraft(fakeRow({ title: 'Hello', slug: 'hello' }), opts)
    expect(result.current.hasMultipleLocales).toBe(true)
    expect(result.current.activeLocale).toBe('en')
    expect(result.current.isSecondaryLocale).toBe(false)
  })

  it('writing a field in a secondary locale targets the localizations overlay, not primary', () => {
    const { result } = renderDraft(fakeRow({ title: 'Hello', slug: 'hello', body: '# Hello' }), opts)

    act(() => result.current.setActiveLocale('de'))
    expect(result.current.isSecondaryLocale).toBe(true)
    // Not yet overridden: the effective title is empty (primary shows as placeholder).
    expect(result.current.title).toBe('')
    // Primary stays visible for the placeholder / snapshots.
    expect(result.current.primaryTitle).toBe('Hello')

    act(() => result.current.setTitle('Hallo'))
    expect(result.current.title).toBe('Hallo')
    // Primary title is untouched.
    expect(result.current.primaryTitle).toBe('Hello')
    expect(result.current.isDirty).toBe(true)
  })

  it('displays the override value when set and inherits (empty) when not', () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello' })
    entry.localizations = { de: { cells: { title: 'Hallo' }, sourceHash: 'seed' } }
    const { result } = renderDraft(entry, opts)

    act(() => result.current.setActiveLocale('de'))
    expect(result.current.title).toBe('Hallo')
    // A field with no override inherits — effective value is empty.
    expect(result.current.slug).toBe('')
    expect(result.current.primarySlug).toBe('hello')
  })

  it('normalizes a localized slug through the same normaliser as the primary path', () => {
    const { result } = renderDraft(fakeRow({ title: 'Hello', slug: 'hello' }), opts)

    act(() => result.current.setActiveLocale('de'))
    act(() => result.current.setSlug('Hallo Welt Über'))
    // The secondary path runs the SAME normaliser as the primary slug field
    // (`slugFromTitle`), so the raw input becomes a routable slug — lower-cased,
    // spaces → hyphens — instead of being stored verbatim.
    expect(result.current.slug).toBe(slugFromTitle('Hallo Welt Über'))
    expect(result.current.slug).toMatch(/^[a-z0-9-]+$/)
    expect(result.current.slug.startsWith('hallo-welt')).toBe(true)
  })

  it('clearing a translated field removes the override key (inherit)', () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello' })
    entry.localizations = { de: { cells: { title: 'Hallo' }, sourceHash: 'seed' } }
    const { result } = renderDraft(entry, opts)

    act(() => result.current.setActiveLocale('de'))
    act(() => result.current.setTitle(''))
    expect(result.current.title).toBe('')
    // The override for this locale is emptied (and pruned) → back to primary.
    expect(result.current.isDirty).toBe(true)
  })

  it('stamps a source hash the first time a locale override gains content', async () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello', body: '# Hello' })
    let patchBody: { cells: unknown; localizations?: Record<string, { cells?: Record<string, unknown>; sourceHash?: string }> } | null = null
    spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      patchBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ row: { ...entry } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const { result } = renderDraft(entry, opts)
    act(() => result.current.setActiveLocale('de'))
    act(() => result.current.setTitle('Hallo'))
    await act(() => result.current.handleSaveDraft())

    await waitFor(() => expect(result.current.saveMessage).toBe('saved'))
    expect(patchBody?.localizations?.de?.cells?.title).toBe('Hallo')
    // A source hash was stamped for staleness tracking.
    expect(patchBody?.localizations?.de?.sourceHash).toMatch(/^[0-9a-f]{16}$/)
    // Primary cells are unchanged by the translation.
    expect((patchBody?.cells as { title: string }).title).toBe('Hello')
  })

  it('stamps a hash reproducible from the PERSISTED row even with a blank slug box', async () => {
    // The editor's slug box is blank — the persisted slug derives from the
    // title (`slugFromTitle`). The stamp must use that derived slug, not the
    // raw editor state, or a staleness recompute against the stored row would
    // read 'outdated' immediately.
    const entry = fakeRow({ title: 'Hello World', slug: '' })
    let patchBody: {
      cells: Record<string, unknown>
      localizations?: Record<string, { sourceHash?: string }>
    } | null = null
    spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      patchBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ row: { ...entry } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const { result } = renderDraft(entry, opts)
    act(() => result.current.setActiveLocale('de'))
    act(() => result.current.setTitle('Hallo Welt'))
    await act(() => result.current.handleSaveDraft())
    await waitFor(() => expect(result.current.saveMessage).toBe('saved'))

    // Recompute from exactly what was persisted — cells + the derived slug.
    const persisted = patchBody!
    const persistedSlug = persisted.cells.slug as string
    expect(persistedSlug).toBe('hello-world')
    const recomputed = translatableRowSourceHash(
      persisted.cells,
      persistedSlug,
      rowFieldTranslatable(opts.collection),
    )
    expect(persisted.localizations?.de?.sourceHash).toBe(recomputed)
  })

  it('translationStatus is null in primary mode and reflects the persisted row in secondary mode', () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello' })
    const { result } = renderDraft(entry, opts)
    expect(result.current.translationStatus).toBeNull()

    act(() => result.current.setActiveLocale('de'))
    expect(result.current.translationStatus).toBe('missing')
  })

  it('translationStatus reads "current" once the persisted localization hash matches, "outdated" once primary drifts', () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello' })
    const hash = translatableRowSourceHash(entry.cells, entry.slug, rowFieldTranslatable(opts.collection))
    entry.localizations = { de: { cells: { title: 'Hallo' }, sourceHash: hash } }
    const { result } = renderDraft(entry, opts)

    act(() => result.current.setActiveLocale('de'))
    expect(result.current.translationStatus).toBe('current')

    // Primary content drifts (new entry object, same id, changed cells) — the
    // stored hash no longer matches the live primary surface.
    const driftedEntry = fakeRow({ title: 'Hello There', slug: 'hello' })
    driftedEntry.localizations = entry.localizations
    const { result: driftedResult } = renderDraft(driftedEntry, opts)
    act(() => driftedResult.current.setActiveLocale('de'))
    expect(driftedResult.current.translationStatus).toBe('outdated')
  })

  it('isPrimaryDirty flips on a primary edit but NOT on a localization-only edit', () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello' })
    const { result } = renderDraft(entry, opts)
    expect(result.current.isPrimaryDirty).toBe(false)

    act(() => result.current.setActiveLocale('de'))
    act(() => result.current.setTitle('Hallo'))
    // Only the localization overlay changed — primary fields are untouched.
    expect(result.current.isPrimaryDirty).toBe(false)
    expect(result.current.isDirty).toBe(true)

    act(() => result.current.setActiveLocale('en'))
    act(() => result.current.setTitle('Hello there'))
    expect(result.current.isPrimaryDirty).toBe(true)
  })

  it('applyTranslationPatch merges the patch into the given locale and marks the draft dirty', () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello' })
    const { result } = renderDraft(entry, opts)

    act(() => result.current.setActiveLocale('de'))
    act(() => result.current.applyTranslationPatch('de', { cells: { title: 'Hallo' }, sourceHash: 'stamped-hash' }))

    expect(result.current.title).toBe('Hallo')
    expect(result.current.isDirty).toBe(true)
    // Applying a patch is not a primary-field edit.
    expect(result.current.isPrimaryDirty).toBe(false)
  })

  it('applyTranslationPatch is locale-explicit: lands in the requested locale even when primary is active', () => {
    // The patch arrives asynchronously — if the user switched back to the
    // primary language while the request was in flight, the translation must
    // still land in the locale it was requested for, not be dropped.
    const entry = fakeRow({ title: 'Hello', slug: 'hello' })
    const { result } = renderDraft(entry, opts)

    act(() => result.current.applyTranslationPatch('de', { cells: { title: 'Hallo' }, sourceHash: 'x' }))

    // Primary view stays untouched…
    expect(result.current.title).toBe('Hello')
    expect(result.current.isPrimaryDirty).toBe(false)
    // …but the de overlay carries the translation (dirty → saved on next save).
    expect(result.current.isDirty).toBe(true)
    act(() => result.current.setActiveLocale('de'))
    expect(result.current.title).toBe('Hallo')
  })

  it('an ordinary primary save omits localizations (untouched)', async () => {
    const entry = fakeRow({ title: 'Hello', slug: 'hello' })
    let patchBody: Record<string, unknown> | null = null
    spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      patchBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ row: { ...entry } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const { result } = renderDraft(entry, opts)
    act(() => result.current.setTitle('Hello there'))
    await act(() => result.current.handleSaveDraft())

    await waitFor(() => expect(result.current.saveMessage).toBe('saved'))
    expect('localizations' in (patchBody ?? {})).toBe(false)
  })
})
