/**
 * rowLocaleDraft — `applyTranslationPatchToDraft` (P3-7).
 *
 * Pure-function coverage for merging an AI-translation patch into a row's
 * `localizations` overlay: merge semantics ride `mergeLocaleOverridePatch`
 * (patch wins per leaf, untouched keys survive), and the patch's
 * `sourceHash` must land byte-for-byte (no re-stamp) — see the function's
 * doc comment for why that's safe.
 */
import { describe, expect, it } from 'bun:test'
import type { LocaleContentOverride, RowLocalizations } from '@core/page-tree'
import { applyTranslationPatchToDraft } from '../rowLocaleDraft'

describe('applyTranslationPatchToDraft', () => {
  it('writes a fresh locale entry from the patch, hash included as-is', () => {
    const patch: LocaleContentOverride = {
      cells: { title: 'Hallo', body: 'Hallo Welt' },
      slug: 'hallo',
      sourceHash: 'abc123',
    }

    const result = applyTranslationPatchToDraft({}, 'de', patch)

    expect(result.de).toEqual({
      cells: { title: 'Hallo', body: 'Hallo Welt' },
      slug: 'hallo',
      sourceHash: 'abc123',
    })
  })

  it('merges into an existing override — patch wins per field, untouched keys survive', () => {
    const localizations: RowLocalizations = {
      de: { cells: { title: 'Alt', subtitle: 'Unverändert' }, sourceHash: 'old-hash' },
    }
    const patch: LocaleContentOverride = {
      cells: { title: 'Neu' },
      sourceHash: 'new-hash',
    }

    const result = applyTranslationPatchToDraft(localizations, 'de', patch)

    expect(result.de?.cells).toEqual({ title: 'Neu', subtitle: 'Unverändert' })
    // The fresher stamp wins — passed through exactly, not recomputed.
    expect(result.de?.sourceHash).toBe('new-hash')
  })

  it('shallow-merges seo per key, leaving the other seo key untouched', () => {
    const localizations: RowLocalizations = {
      de: { seo: { title: 'Alter Titel', description: 'Alte Beschreibung' }, sourceHash: 'h' },
    }
    const patch: LocaleContentOverride = { seo: { title: 'Neuer Titel' }, sourceHash: 'h2' }

    const result = applyTranslationPatchToDraft(localizations, 'de', patch)

    expect(result.de?.seo).toEqual({ title: 'Neuer Titel', description: 'Alte Beschreibung' })
  })

  it('does not touch other locales in the map', () => {
    const localizations: RowLocalizations = {
      fr: { cells: { title: 'Bonjour' }, sourceHash: 'fr-hash' },
    }
    const patch: LocaleContentOverride = { cells: { title: 'Hallo' }, sourceHash: 'de-hash' }

    const result = applyTranslationPatchToDraft(localizations, 'de', patch)

    expect(result.fr).toEqual({ cells: { title: 'Bonjour' }, sourceHash: 'fr-hash' })
    expect(result.de?.cells).toEqual({ title: 'Hallo' })
  })

  it('is a no-op that still prunes: a patch with no content and no prior override stays absent', () => {
    const patch: LocaleContentOverride = {}

    const result = applyTranslationPatchToDraft({}, 'de', patch)

    expect(result.de).toBeUndefined()
  })
})
