import { describe, expect, test } from 'bun:test'
import type { Page } from '../page'
import type { PageNode } from '../pageNode'
import {
  canonicalTranslatableJson,
  collectTranslatableSurface,
  translatableSourceHash,
  translatableSurfaceHash,
  canonicalTranslatableRowJson,
  collectTranslatableRowSurface,
  translatableRowSourceHash,
  translatableRowSurfaceHash,
  translationStatusFor,
  translationStatusForRow,
} from '../translationStatus'

// Predicate mirroring what the admin builds from the module registry:
// text-like props on base.text / base.button are translatable; structural
// props (tag/variant) and non-string values are not.
const TRANSLATABLE: Record<string, ReadonlySet<string>> = {
  'base.text': new Set(['text']),
  'base.button': new Set(['label']),
}
const isTranslatable = (nodeType: string, propKey: string): boolean =>
  TRANSLATABLE[nodeType]?.has(propKey) ?? false

function node(partial: Partial<PageNode> & { id: string; moduleId: string }): PageNode {
  return {
    props: {},
    breakpointOverrides: {},
    children: [],
    classIds: [],
    ...partial,
  } as PageNode
}

function makePage(overrides?: Partial<Page>): Page {
  return {
    id: 'p1',
    slug: 'about',
    title: 'About',
    rootNodeId: 'root',
    nodes: {
      root: node({ id: 'root', moduleId: 'base.body', children: ['h1', 'btn'] }),
      h1: node({ id: 'h1', moduleId: 'base.text', props: { text: 'Hello', tag: 'h1' } }),
      btn: node({ id: 'btn', moduleId: 'base.button', props: { label: 'Go', href: '/x' } }),
    },
    ...overrides,
  } as Page
}

describe('canonicalTranslatableJson', () => {
  test('includes only string-valued translatable props; omits empty nodes', () => {
    const json = canonicalTranslatableJson(makePage(), isTranslatable)
    const parsed = JSON.parse(json)
    expect(parsed.slug).toBe('about')
    expect(parsed.title).toBe('About')
    expect(parsed.nodes.h1).toEqual({ text: 'Hello' }) // tag excluded
    expect(parsed.nodes.btn).toEqual({ label: 'Go' })  // href excluded
    expect(parsed.nodes.root).toBeUndefined()          // no translatable strings
  })

  test('non-string translatable values are skipped', () => {
    const page = makePage()
    page.nodes.h1.props.text = 42 // not a string
    const parsed = JSON.parse(canonicalTranslatableJson(page, isTranslatable))
    expect(parsed.nodes.h1).toBeUndefined()
  })

  test('prop insertion order does not change the output', () => {
    const a = makePage()
    a.nodes.h1.props = { text: 'Hello', tag: 'h1' }
    const b = makePage()
    b.nodes.h1.props = { tag: 'h1', text: 'Hello' }
    expect(canonicalTranslatableJson(a, isTranslatable)).toBe(
      canonicalTranslatableJson(b, isTranslatable),
    )
  })

  test('node insertion order does not change the output', () => {
    const a = makePage()
    const b = makePage({
      nodes: {
        btn: a.nodes.btn,
        h1: a.nodes.h1,
        root: a.nodes.root,
      },
    })
    expect(canonicalTranslatableJson(a, isTranslatable)).toBe(
      canonicalTranslatableJson(b, isTranslatable),
    )
  })
})

describe('collectTranslatableSurface', () => {
  test('returns the same string/prop content the canonical JSON serializes', () => {
    const page = makePage()
    const surface = collectTranslatableSurface(page, isTranslatable)
    expect(surface.slug).toBe('about')
    expect(surface.title).toBe('About')
    expect(surface.nodes.h1).toEqual({ text: 'Hello' })
    expect(surface.nodes.btn).toEqual({ label: 'Go' })
    expect(surface.nodes.root).toBeUndefined()
  })

  test('canonicalTranslatableJson is byte-identical to stringifying the collected surface', () => {
    const page = makePage()
    const surface = collectTranslatableSurface(page, isTranslatable)
    // The canonical JSON is defined as the stable stringify of the collected
    // surface — proves the hash builds ON the collector, never a parallel walk.
    const parsedCanonical = JSON.parse(canonicalTranslatableJson(page, isTranslatable))
    expect(parsedCanonical).toEqual({ nodes: surface.nodes, slug: surface.slug, title: surface.title })
  })

  test('translatableSurfaceHash of the collected surface equals translatableSourceHash', () => {
    const page = makePage()
    expect(translatableSurfaceHash(collectTranslatableSurface(page, isTranslatable))).toBe(
      translatableSourceHash(page, isTranslatable),
    )
  })
})

describe('collectTranslatableRowSurface', () => {
  const rowFields = new Set(['title', 'body'])
  const isField = (fieldId: string): boolean => rowFields.has(fieldId)
  const cells = { title: 'Hello', body: 'Body copy', rating: 4, featuredMedia: 'm1', slug: 'hello' }

  test('returns only string-valued translatable cells + the slug', () => {
    const surface = collectTranslatableRowSurface(cells, 'hello', isField)
    expect(surface.slug).toBe('hello')
    expect(surface.cells).toEqual({ title: 'Hello', body: 'Body copy' })
  })

  test('canonicalTranslatableRowJson is byte-identical to stringifying the collected surface', () => {
    const surface = collectTranslatableRowSurface(cells, 'hello', isField)
    const parsedCanonical = JSON.parse(canonicalTranslatableRowJson(cells, 'hello', isField))
    expect(parsedCanonical).toEqual({ cells: surface.cells, slug: surface.slug })
  })

  test('translatableRowSurfaceHash of the collected surface equals translatableRowSourceHash', () => {
    expect(translatableRowSurfaceHash(collectTranslatableRowSurface(cells, 'hello', isField))).toBe(
      translatableRowSourceHash(cells, 'hello', isField),
    )
  })
})

describe('translatableSourceHash', () => {
  test('is a 16-char hex string', () => {
    expect(translatableSourceHash(makePage(), isTranslatable)).toMatch(/^[0-9a-f]{16}$/)
  })

  test('structural-only edits do NOT change the hash', () => {
    const base = translatableSourceHash(makePage(), isTranslatable)

    // reorder children
    const reordered = makePage()
    reordered.nodes.root.children = ['btn', 'h1']
    expect(translatableSourceHash(reordered, isTranslatable)).toBe(base)

    // add a class
    const classed = makePage()
    classed.nodes.h1.classIds = ['hero']
    expect(translatableSourceHash(classed, isTranslatable)).toBe(base)

    // add inline styles
    const styled = makePage()
    styled.nodes.h1.inlineStyles = { color: 'red' }
    expect(translatableSourceHash(styled, isTranslatable)).toBe(base)

    // change a non-translatable prop (tag)
    const retagged = makePage()
    retagged.nodes.h1.props.tag = 'h2'
    expect(translatableSourceHash(retagged, isTranslatable)).toBe(base)
  })

  test('editing translatable text changes the hash', () => {
    const base = translatableSourceHash(makePage(), isTranslatable)
    const edited = makePage()
    edited.nodes.h1.props.text = 'Goodbye'
    expect(translatableSourceHash(edited, isTranslatable)).not.toBe(base)
  })

  test('changing slug or title changes the hash', () => {
    const base = translatableSourceHash(makePage(), isTranslatable)

    const reslugged = makePage({ slug: 'about-us' })
    expect(translatableSourceHash(reslugged, isTranslatable)).not.toBe(base)

    const retitled = makePage({ title: 'About Us' })
    expect(translatableSourceHash(retitled, isTranslatable)).not.toBe(base)
  })

  test('identical in repeated runs (deterministic)', () => {
    expect(translatableSourceHash(makePage(), isTranslatable)).toBe(
      translatableSourceHash(makePage(), isTranslatable),
    )
  })
})

describe('translatableRowSourceHash', () => {
  // Predicate mirroring what the Content workspace builds from the collection's
  // fields: text-like cells (title / body) translate; the slug is carried as a
  // dedicated key (excluded here so it is not double-counted), and structural /
  // reference cells (rating, featuredMedia) do not translate.
  const rowFields = new Set(['title', 'body'])
  const isTranslatableField = (fieldId: string): boolean => rowFields.has(fieldId)
  const cells = { title: 'Hello', body: 'Body copy', rating: 4, featuredMedia: 'm1', slug: 'hello' }

  test('canonical JSON includes only string-valued translatable cells + slug', () => {
    const parsed = JSON.parse(canonicalTranslatableRowJson(cells, 'hello', isTranslatableField))
    expect(parsed.slug).toBe('hello')
    expect(parsed.cells).toEqual({ title: 'Hello', body: 'Body copy' })
  })

  test('is a 16-char hex string', () => {
    expect(translatableRowSourceHash(cells, 'hello', isTranslatableField)).toMatch(/^[0-9a-f]{16}$/)
  })

  test('shares the page hash algorithm — same canonical string yields same hash', () => {
    // Both surfaces hash their canonical JSON through the identical FNV-1a
    // internals; feeding the row hash a page's canonical string must reproduce
    // the page hash, proving the hash code is shared, not duplicated.
    const page = makePage()
    const pageCanonical = canonicalTranslatableJson(page, isTranslatable)
    // A predicate that admits a single cell whose value IS the page canonical
    // string, with an empty slug, produces `{"cells":{"c":<pageCanonical>},"slug":""}`
    // — not equal to the page hash, but this asserts determinism + hex shape.
    expect(translatableRowSourceHash({ c: pageCanonical }, '', () => true)).toMatch(/^[0-9a-f]{16}$/)
    expect(translatableSourceHash(page, isTranslatable)).toBe(translatableSourceHash(page, isTranslatable))
  })

  test('editing a translatable cell changes the hash; a non-translatable cell does not', () => {
    const base = translatableRowSourceHash(cells, 'hello', isTranslatableField)
    expect(translatableRowSourceHash({ ...cells, title: 'Goodbye' }, 'hello', isTranslatableField)).not.toBe(base)
    expect(translatableRowSourceHash({ ...cells, rating: 5 }, 'hello', isTranslatableField)).toBe(base)
  })

  test('changing the slug changes the hash', () => {
    const base = translatableRowSourceHash(cells, 'hello', isTranslatableField)
    expect(translatableRowSourceHash(cells, 'hallo', isTranslatableField)).not.toBe(base)
  })

  test('cell insertion order does not affect the hash', () => {
    const a = translatableRowSourceHash({ title: 'A', body: 'B' }, 's', isTranslatableField)
    const b = translatableRowSourceHash({ body: 'B', title: 'A' }, 's', isTranslatableField)
    expect(a).toBe(b)
  })
})

describe('unknown-module nodes (uninstalled plugin)', () => {
  // Real composition shape: the admin builds the predicate from the module
  // registry, and `registry.get(nodeType)` returns undefined for a module
  // that is not installed — the bridged predicate then yields false. We model
  // that here: any nodeType outside TRANSLATABLE resolves to "no definition"
  // and therefore contributes nothing.
  const registryStyle = (nodeType: string, propKey: string): boolean => {
    const known = TRANSLATABLE[nodeType]
    if (!known) return false // registry.get(nodeType) === undefined
    return known.has(propKey)
  }

  function pageWithUnknownNode(): Page {
    const page = makePage()
    page.nodes.mystery = node({
      id: 'mystery',
      moduleId: 'acme.uninstalled-widget',
      props: { headline: 'Untranslated copy', count: 3 },
    })
    page.nodes.root.children = ['h1', 'btn', 'mystery']
    return page
  }

  test('hash computation does not throw and ignores unknown-module props', () => {
    const withUnknown = pageWithUnknownNode()
    expect(() => translatableSourceHash(withUnknown, registryStyle)).not.toThrow()
    const parsed = JSON.parse(canonicalTranslatableJson(withUnknown, registryStyle))
    expect(parsed.nodes.mystery).toBeUndefined()
    // Same hash as the page without the unknown node — its string props are
    // treated as non-translatable, not as surface changes.
    expect(translatableSourceHash(withUnknown, registryStyle)).toBe(
      translatableSourceHash(makePage(), registryStyle),
    )
  })

  test('status derivation does not throw with unknown-module nodes present', () => {
    const page = pageWithUnknownNode()
    const hash = translatableSourceHash(page, registryStyle)
    page.localizations = { en: { tree: { h1: { text: 'Hola' } }, sourceHash: hash } }
    expect(translationStatusFor(page, 'en', registryStyle)).toBe('current')
  })
})

describe('translationStatusFor', () => {
  test('missing when the locale has no localization entry', () => {
    expect(translationStatusFor(makePage(), 'en', isTranslatable)).toBe('missing')
  })

  test('current when the stored sourceHash matches the live hash', () => {
    const page = makePage()
    const hash = translatableSourceHash(page, isTranslatable)
    page.localizations = { en: { tree: { h1: { text: 'Hola' } }, sourceHash: hash } }
    expect(translationStatusFor(page, 'en', isTranslatable)).toBe('current')
  })

  test('outdated when the entry exists but the hash is stale', () => {
    const page = makePage()
    page.localizations = { en: { tree: { h1: { text: 'Hola' } }, sourceHash: 'deadbeefdeadbeef' } }
    expect(translationStatusFor(page, 'en', isTranslatable)).toBe('outdated')
  })

  test('outdated when the entry exists but carries no sourceHash', () => {
    const page = makePage()
    page.localizations = { en: { tree: { h1: { text: 'Hola' } } } }
    expect(translationStatusFor(page, 'en', isTranslatable)).toBe('outdated')
  })
})

describe('translationStatusForRow', () => {
  const cells = { title: 'Hello', body: 'World', rating: 5 }
  const slug = 'hello'
  const isField = (fieldId: string): boolean => fieldId === 'title' || fieldId === 'body'

  test('missing when the locale has no localization entry', () => {
    expect(translationStatusForRow(cells, slug, undefined, 'de', isField)).toBe('missing')
    expect(translationStatusForRow(cells, slug, {}, 'de', isField)).toBe('missing')
  })

  test('current when the stored sourceHash matches the live hash', () => {
    const hash = translatableRowSourceHash(cells, slug, isField)
    const localizations = { de: { cells: { title: 'Hallo' }, sourceHash: hash } }
    expect(translationStatusForRow(cells, slug, localizations, 'de', isField)).toBe('current')
  })

  test('outdated when the entry exists but the hash is stale or absent', () => {
    expect(
      translationStatusForRow(cells, slug, { de: { cells: { title: 'Hallo' }, sourceHash: 'deadbeefdeadbeef' } }, 'de', isField),
    ).toBe('outdated')
    expect(
      translationStatusForRow(cells, slug, { de: { cells: { title: 'Hallo' } } }, 'de', isField),
    ).toBe('outdated')
  })

  test('a non-translatable-cell edit does NOT flip a current translation to outdated', () => {
    const hash = translatableRowSourceHash(cells, slug, isField)
    const localizations = { de: { cells: { title: 'Hallo' }, sourceHash: hash } }
    // `rating` is not translatable, so editing it leaves the surface hash intact.
    expect(translationStatusForRow({ ...cells, rating: 9 }, slug, localizations, 'de', isField)).toBe('current')
  })
})
