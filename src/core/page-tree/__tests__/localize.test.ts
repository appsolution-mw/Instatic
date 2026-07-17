import { describe, expect, test } from 'bun:test'
import type { Page } from '../page'
import { localizePage, localizedPageSlug, localizedRowSlug, localizeCells } from '../localize'
import { parseRowLocalizations } from '../localizations'

function makePage(): Page {
  return {
    id: 'p1', slug: 'ueber-uns', title: 'Über uns', rootNodeId: 'root',
    nodes: {
      root: { id: 'root', type: 'base.body', props: {}, children: ['h1'] },
      h1: { id: 'h1', type: 'base.text', props: { text: 'Hallo', tag: 'h1' }, children: [] },
    },
    localizations: {
      en: { slug: 'about', tree: { h1: { text: 'Hello' } }, seo: { title: 'About us' } },
    },
  } as Page
}

describe('localizePage', () => {
  test('default locale returns the page unchanged (same reference)', () => {
    const page = makePage()
    expect(localizePage(page, 'de', true)).toBe(page)
  })

  test('secondary locale applies tree prop overrides and slug, keeps structure', () => {
    const page = makePage()
    const en = localizePage(page, 'en', false)
    expect(en.nodes.h1.props.text).toBe('Hello')
    expect(en.nodes.h1.props.tag).toBe('h1')            // untouched props survive
    expect(en.slug).toBe('about')
    expect(en.nodes.root.children).toEqual(['h1'])       // structure from primary
    expect(page.nodes.h1.props.text).toBe('Hallo')       // source not mutated
  })

  test('locale without overrides falls back to primary values', () => {
    const page = makePage()
    const fr = localizePage(page, 'fr', false)
    expect(fr.nodes.h1.props.text).toBe('Hallo')
    expect(fr.slug).toBe('ueber-uns')
  })

  test('overrides for deleted nodes are ignored', () => {
    const page = makePage()
    page.localizations = { en: { tree: { ghost: { text: 'X' } } } }
    expect(() => localizePage(page, 'en', false)).not.toThrow()
  })
})

describe('localizedPageSlug', () => {
  test('translated slug wins, primary slug is the fallback', () => {
    const page = makePage()
    expect(localizedPageSlug(page, 'en', false)).toBe('about')
    expect(localizedPageSlug(page, 'fr', false)).toBe('ueber-uns')
    expect(localizedPageSlug(page, 'de', true)).toBe('ueber-uns')
  })

  test('empty-string slug override falls back to the primary slug', () => {
    const page = makePage()
    page.localizations = { en: { slug: '' } }
    expect(localizedPageSlug(page, 'en', false)).toBe('ueber-uns')
  })
})

describe('localizedRowSlug', () => {
  test('translated slug wins, primary slug is the fallback', () => {
    const loc = { en: { slug: 'hello-en' } }
    expect(localizedRowSlug('hallo', loc, 'en', false)).toBe('hello-en')
    expect(localizedRowSlug('hallo', loc, 'fr', false)).toBe('hallo')
    expect(localizedRowSlug('hallo', undefined, 'en', false)).toBe('hallo')
  })

  test('the default locale IS the primary content — its own override is ignored', () => {
    expect(localizedRowSlug('hallo', { de: { slug: 'nope' } }, 'de', true)).toBe('hallo')
  })

  test('empty-string and whitespace-only overrides fall back to the primary slug (matches the router)', () => {
    expect(localizedRowSlug('hallo', { en: { slug: '' } }, 'en', false)).toBe('hallo')
    expect(localizedRowSlug('hallo', { en: { slug: '   ' } }, 'en', false)).toBe('hallo')
  })

  test('a whitespace-padded override is returned TRIMMED so it composes a routable URL', () => {
    expect(localizedRowSlug('hallo', { en: { slug: '  about  ' } }, 'en', false)).toBe('about')
    expect(localizedRowSlug('hallo', { en: { slug: '\tabout\n' } }, 'en', false)).toBe('about')
  })
})

describe('localizeCells', () => {
  test('field-granular override with fallback', () => {
    const loc = parseRowLocalizations({ en: { cells: { title: 'Hello' } } })
    const cells = localizeCells({ title: 'Hallo', body: 'Text' }, loc, 'en')
    expect(cells).toEqual({ title: 'Hello', body: 'Text' })
  })
})

describe('parseRowLocalizations', () => {
  test('invalid payloads return undefined', () => {
    expect(parseRowLocalizations('nope')).toBeUndefined()
    expect(parseRowLocalizations({ en: { tree: 5 } })).toBeUndefined()
  })
})
