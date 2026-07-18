/**
 * Unit tests for `mergeLocaleOverridePatch` — the single merge rule shared by
 * the server translate apply path and the editor's return-mode store action.
 *
 * The contract under test: the patch is a sparse overlay that wins per LEAF
 * (per cell field, per seo key, per node prop, plus slug + sourceHash) while
 * every key the patch omits survives from the existing override. This is what
 * keeps a `'missing'`-mode partial translation from clobbering already-present
 * translations, and what lets the two apply paths stay byte-identical.
 */
import { describe, expect, it } from 'bun:test'
import { mergeLocaleOverridePatch } from '../localizations'
import type { LocaleContentOverride } from '../localizations'

describe('mergeLocaleOverridePatch', () => {
  it('returns the patch as-is when there is no existing override', () => {
    const patch: LocaleContentOverride = { slug: 'ueber-uns', cells: { title: 'Über uns' }, sourceHash: 'h1' }
    expect(mergeLocaleOverridePatch(undefined, patch)).toEqual(patch)
  })

  it('merges cells per field, keeping fields the patch omits', () => {
    const existing: LocaleContentOverride = { cells: { title: 'Alt', body: 'Alt body' }, sourceHash: 'old' }
    const patch: LocaleContentOverride = { cells: { title: 'Neu' }, sourceHash: 'new' }
    const merged = mergeLocaleOverridePatch(existing, patch)
    expect(merged.cells).toEqual({ title: 'Neu', body: 'Alt body' })
  })

  it('merges tree per node AND per prop within a node', () => {
    const existing: LocaleContentOverride = {
      tree: { h1: { text: 'Alt', tag: 'h1' }, p1: { text: 'Absatz' } },
    }
    const patch: LocaleContentOverride = { tree: { h1: { text: 'Neu' } } }
    const merged = mergeLocaleOverridePatch(existing, patch)
    // h1.text is overlaid; h1.tag survives; the untouched p1 node survives.
    expect(merged.tree).toEqual({ h1: { text: 'Neu', tag: 'h1' }, p1: { text: 'Absatz' } })
  })

  it('merges seo per key', () => {
    const existing: LocaleContentOverride = { seo: { title: 'T', description: 'D' } }
    const patch: LocaleContentOverride = { seo: { title: 'T2' } }
    expect(mergeLocaleOverridePatch(existing, patch).seo).toEqual({ title: 'T2', description: 'D' })
  })

  it('replaces slug and sourceHash when the patch carries them, leaves them otherwise', () => {
    const existing: LocaleContentOverride = { slug: 'alt', sourceHash: 'old', cells: { title: 'X' } }
    // Patch with no slug/sourceHash leaves both intact.
    expect(mergeLocaleOverridePatch(existing, { cells: { title: 'Y' } })).toMatchObject({
      slug: 'alt',
      sourceHash: 'old',
    })
    // Patch with them replaces both.
    expect(mergeLocaleOverridePatch(existing, { slug: 'neu', sourceHash: 'new' })).toMatchObject({
      slug: 'neu',
      sourceHash: 'new',
    })
  })

  it('does not mutate the existing override', () => {
    const existing: LocaleContentOverride = { cells: { title: 'A' }, tree: { h1: { text: 'A' } } }
    const snapshot = structuredClone(existing)
    mergeLocaleOverridePatch(existing, { cells: { title: 'B' }, tree: { h1: { text: 'B' } } })
    expect(existing).toEqual(snapshot)
  })
})
