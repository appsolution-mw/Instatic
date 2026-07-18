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
    const inv = buildPageInventory(pageSurface, undefined, 'all')
    const ids = inv.items.map((i) => i.id).sort()
    expect(ids).toEqual(['node:btn:label', 'node:h1:text', 'slug'])
    expect(inv.skippedExisting).toBe(0)
    // No `title` id — title has no per-locale override slot.
    expect(ids).not.toContain('title')
  })

  it('id round-trips to the exact write target via the targets map', () => {
    const inv = buildPageInventory(pageSurface, undefined, 'all')
    expect(inv.targets.get('node:h1:text')).toEqual({ kind: 'node', nodeId: 'h1', prop: 'text' })
    expect(inv.targets.get('node:btn:label')).toEqual({ kind: 'node', nodeId: 'btn', prop: 'label' })
    expect(inv.targets.get('slug')).toEqual({ kind: 'slug' })
  })

  it("mode 'missing' skips strings that already have an override for the locale", () => {
    const existing: LocaleContentOverride = {
      tree: { h1: { text: 'Hola' } },
      slug: 'acerca',
    }
    const inv = buildPageInventory(pageSurface, existing, 'missing')
    const ids = inv.items.map((i) => i.id)
    // h1.text and slug already translated → skipped; only btn.label remains.
    expect(ids).toEqual(['node:btn:label'])
    expect(inv.skippedExisting).toBe(2)
  })

  it("mode 'all' re-sends everything even when overrides exist", () => {
    const existing: LocaleContentOverride = { tree: { h1: { text: 'Hola' } }, slug: 'acerca' }
    const inv = buildPageInventory(pageSurface, existing, 'all')
    expect(inv.items.map((i) => i.id).sort()).toEqual(['node:btn:label', 'node:h1:text', 'slug'])
    expect(inv.skippedExisting).toBe(0)
  })

  it('omits blank source strings', () => {
    const surface: TranslatableSurface = { slug: 'x', title: 'T', nodes: { n: { text: '   ' } } }
    const inv = buildPageInventory(surface, undefined, 'all')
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
    const inv = buildRowInventory(rowSurface, undefined, 'all')
    expect(inv.items.map((i) => i.id).sort()).toEqual(['cell:body', 'cell:title', 'slug'])
    expect(inv.targets.get('cell:title')).toEqual({ kind: 'cell', fieldId: 'title' })
  })

  it("mode 'missing' skips already-translated cells", () => {
    const existing: LocaleContentOverride = { cells: { title: 'Hallo' } }
    const inv = buildRowInventory(rowSurface, existing, 'missing')
    expect(inv.items.map((i) => i.id).sort()).toEqual(['cell:body', 'slug'])
    expect(inv.skippedExisting).toBe(1)
  })

  it('routes seoTitle / seoDescription cells to the seo WriteTarget (not cells)', () => {
    const surface: TranslatableRowSurface = {
      slug: 'hello',
      cells: { title: 'Hello', seoTitle: 'SEO Title', seoDescription: 'SEO Description' },
    }
    const inv = buildRowInventory(surface, undefined, 'all')
    // Ids keep the opaque `cell:<fieldId>` form (unchanged surface/hash)...
    expect(inv.items.map((i) => i.id).sort()).toEqual([
      'cell:seoDescription',
      'cell:seoTitle',
      'cell:title',
      'slug',
    ])
    // ...but their write target is `seo`, so the translation lands in `.seo`.
    expect(inv.targets.get('cell:seoTitle')).toEqual({ kind: 'seo', key: 'title' })
    expect(inv.targets.get('cell:seoDescription')).toEqual({ kind: 'seo', key: 'description' })
    expect(inv.targets.get('cell:title')).toEqual({ kind: 'cell', fieldId: 'title' })
  })

  it("mode 'missing' checks the seo slot (not cells) for an existing SEO override", () => {
    const surface: TranslatableRowSurface = {
      slug: 'hello',
      cells: { seoTitle: 'SEO Title', seoDescription: 'SEO Description' },
    }
    // seo.title already translated → skipped; seo.description still pending.
    const existing: LocaleContentOverride = { seo: { title: 'Título SEO' } }
    const inv = buildRowInventory(surface, existing, 'missing')
    expect(inv.items.map((i) => i.id).sort()).toEqual(['cell:seoDescription', 'slug'])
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
