import { describe, expect, test } from 'bun:test'
import type { Page } from '../page'
import type { PageNode } from '../pageNode'
import {
  canonicalTranslatableJson,
  translatableSourceHash,
  translationStatusFor,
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
