import { describe, it, expect } from 'bun:test'
import type { TranslatableSurface, TranslatableRowSurface, LocaleContentOverride } from '@core/page-tree'
import {
  buildPageInventory,
  buildRowInventory,
  buildPatch,
  type WriteTarget,
} from './inventory'

// ---------------------------------------------------------------------------
// buildPageInventory
// ---------------------------------------------------------------------------

const pageSurface: TranslatableSurface = {
  slug: 'about',
  title: 'About',
  nodes: {
    h1: { text: 'Hello' },
    btn: { label: 'Go' },
  },
}

describe('buildPageInventory', () => {
  it("mode 'all' emits every string (node props + slug) and omits the title", () => {
    const inv = buildPageInventory(pageSurface, undefined, 'all', undefined)
    const ids = inv.items.map((i) => i.id).sort()
    expect(ids).toEqual(['node:btn:label', 'node:h1:text', 'slug'])
    expect(inv.skippedExisting).toBe(0)
    // No `title` id — title has no per-locale override slot.
    expect(ids).not.toContain('title')
  })

  it('id round-trips to the exact write target via the targets map', () => {
    const inv = buildPageInventory(pageSurface, undefined, 'all', undefined)
    expect(inv.targets.get('node:h1:text')).toEqual({ kind: 'node', nodeId: 'h1', prop: 'text' })
    expect(inv.targets.get('node:btn:label')).toEqual({ kind: 'node', nodeId: 'btn', prop: 'label' })
    expect(inv.targets.get('slug')).toEqual({ kind: 'slug' })
  })

  it("mode 'missing' skips strings that already have an override for the locale", () => {
    const existing: LocaleContentOverride = {
      tree: { h1: { text: 'Hola' } },
      slug: 'acerca',
    }
    const inv = buildPageInventory(pageSurface, existing, 'missing', undefined)
    const ids = inv.items.map((i) => i.id)
    // h1.text and slug already translated → skipped; only btn.label remains.
    expect(ids).toEqual(['node:btn:label'])
    expect(inv.skippedExisting).toBe(2)
  })

  it("mode 'all' re-sends everything even when overrides exist", () => {
    const existing: LocaleContentOverride = { tree: { h1: { text: 'Hola' } }, slug: 'acerca' }
    const inv = buildPageInventory(pageSurface, existing, 'all', undefined)
    expect(inv.items.map((i) => i.id).sort()).toEqual(['node:btn:label', 'node:h1:text', 'slug'])
    expect(inv.skippedExisting).toBe(0)
  })

  it('includes SEO items only when a source is supplied, respecting mode', () => {
    const withSeo = buildPageInventory(pageSurface, undefined, 'all', {
      title: 'My title',
      description: 'My description',
    })
    const seoItems = withSeo.items.filter((i) => i.id.startsWith('seo.'))
    expect(seoItems.map((i) => i.id).sort()).toEqual(['seo.description', 'seo.title'])
    expect(withSeo.targets.get('seo.title')).toEqual({ kind: 'seo', key: 'title' })

    // Missing mode with an existing seo.title override skips only that key.
    const existing: LocaleContentOverride = { seo: { title: 'Mi título' } }
    const partial = buildPageInventory(pageSurface, existing, 'missing', {
      title: 'My title',
      description: 'My description',
    })
    const partialSeo = partial.items.filter((i) => i.id.startsWith('seo.')).map((i) => i.id)
    expect(partialSeo).toEqual(['seo.description'])
  })

  it('omits blank source strings', () => {
    const surface: TranslatableSurface = { slug: 'x', title: 'T', nodes: { n: { text: '   ' } } }
    const inv = buildPageInventory(surface, undefined, 'all', undefined)
    expect(inv.items.map((i) => i.id)).toEqual(['slug'])
  })
})

// ---------------------------------------------------------------------------
// buildRowInventory
// ---------------------------------------------------------------------------

const rowSurface: TranslatableRowSurface = {
  slug: 'hello',
  cells: { title: 'Hello', body: 'Body copy' },
}

describe('buildRowInventory', () => {
  it("mode 'all' emits cell:<fieldId> ids + slug", () => {
    const inv = buildRowInventory(rowSurface, undefined, 'all', undefined)
    expect(inv.items.map((i) => i.id).sort()).toEqual(['cell:body', 'cell:title', 'slug'])
    expect(inv.targets.get('cell:title')).toEqual({ kind: 'cell', fieldId: 'title' })
  })

  it("mode 'missing' skips already-translated cells", () => {
    const existing: LocaleContentOverride = { cells: { title: 'Hallo' } }
    const inv = buildRowInventory(rowSurface, existing, 'missing', undefined)
    expect(inv.items.map((i) => i.id).sort()).toEqual(['cell:body', 'slug'])
    expect(inv.skippedExisting).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// buildPatch
// ---------------------------------------------------------------------------

const targets = new Map<string, WriteTarget>([
  ['node:h1:text', { kind: 'node', nodeId: 'h1', prop: 'text' }],
  ['node:btn:label', { kind: 'node', nodeId: 'btn', prop: 'label' }],
  ['cell:body', { kind: 'cell', fieldId: 'body' }],
  ['slug', { kind: 'slug' }],
  ['seo.title', { kind: 'seo', key: 'title' }],
])

const identitySlug = (raw: string): string => raw.trim().toLowerCase().replace(/\s+/g, '-')

describe('buildPatch', () => {
  it('maps response items into a tree/cells/slug/seo patch and stamps sourceHash', () => {
    const result = buildPatch(
      [
        { id: 'node:h1:text', text: 'Hola' },
        { id: 'node:btn:label', text: 'Ir' },
        { id: 'cell:body', text: 'Cuerpo' },
        { id: 'slug', text: 'Acerca De' },
        { id: 'seo.title', text: 'Título' },
      ],
      targets,
      identitySlug,
      'abc123',
    )
    expect(result.patch).toEqual({
      tree: { h1: { text: 'Hola' }, btn: { label: 'Ir' } },
      cells: { body: 'Cuerpo' },
      slug: 'acerca-de',
      seo: { title: 'Título' },
      sourceHash: 'abc123',
    })
    expect(result.translated).toBe(5)
    expect(result.dropped).toBe(0)
  })

  it('drops unknown ids and duplicate ids, counting them', () => {
    const result = buildPatch(
      [
        { id: 'node:h1:text', text: 'Hola' },
        { id: 'node:h1:text', text: 'Duplicate' }, // duplicate → dropped
        { id: 'node:unknown:x', text: 'Ghost' }, // unknown → dropped
      ],
      targets,
      identitySlug,
      'h',
    )
    expect(result.patch).toEqual({ tree: { h1: { text: 'Hola' } }, sourceHash: 'h' })
    expect(result.translated).toBe(1)
    expect(result.dropped).toBe(2)
  })

  it('leaves inventory ids the model omitted untranslated', () => {
    const result = buildPatch([{ id: 'node:h1:text', text: 'Hola' }], targets, identitySlug, 'h')
    // Only h1.text present; btn.label / cell:body / slug / seo left out entirely.
    expect(result.patch).toEqual({ tree: { h1: { text: 'Hola' } }, sourceHash: 'h' })
    expect(result.translated).toBe(1)
  })

  it('ignores a slug that normalizes to empty (not written, not dropped)', () => {
    const emptyingSlug = (): string => ''
    const result = buildPatch(
      [
        { id: 'slug', text: '!!!' },
        { id: 'node:h1:text', text: 'Hola' },
      ],
      targets,
      emptyingSlug,
      'h',
    )
    expect(result.patch).toEqual({ tree: { h1: { text: 'Hola' } }, sourceHash: 'h' })
    expect(result.patch?.slug).toBeUndefined()
    expect(result.translated).toBe(1)
    expect(result.dropped).toBe(0)
  })

  it('returns patch null (no sourceHash) when nothing was translated', () => {
    const result = buildPatch(
      [{ id: 'node:unknown:x', text: 'Ghost' }],
      targets,
      identitySlug,
      'h',
    )
    expect(result.patch).toBeNull()
    expect(result.translated).toBe(0)
    expect(result.dropped).toBe(1)
  })

  it('patch carries ONLY translated keys — skipped keys are absent for the caller to merge', () => {
    // 'missing'-mode-style: only btn.label was in the inventory/response.
    const result = buildPatch([{ id: 'node:btn:label', text: 'Ir' }], targets, identitySlug, 'h')
    expect(result.patch).toEqual({ tree: { btn: { label: 'Ir' } }, sourceHash: 'h' })
    // h1.text is NOT in the patch — the caller keeps its prior translation.
    expect(result.patch?.tree?.h1).toBeUndefined()
  })
})
