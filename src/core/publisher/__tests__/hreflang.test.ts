import { describe, expect, test } from 'bun:test'
import type { Page, ResolvedLocale } from '@core/page-tree'
import { buildPageAlternates, buildRowAlternates, localeOriginFor, pageAlternateHref, rowAlternateHref } from '../hreflang'

const locales: ResolvedLocale[] = [
  { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true },
  { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false },
  { code: 'fr', label: 'Français', basePath: '/fr', published: true, fallback: 'hide', isDefault: false },
]

const domainFr: ResolvedLocale = {
  code: 'fr', label: 'Français', basePath: '/fr', domain: 'example.fr', published: true, fallback: 'primary', isDefault: false,
}

const page: Page = {
  id: 'p1', slug: 'ueber-uns', title: '', rootNodeId: 'r', nodes: {},
  localizations: { en: { slug: 'about' } },
}

describe('localeOriginFor', () => {
  test('domain locale + http(s) siteUrl → scheme(siteUrl)://domain', () => {
    expect(localeOriginFor(domainFr, 'https://example.com')).toBe('https://example.fr')
    expect(localeOriginFor(domainFr, 'http://example.com')).toBe('http://example.fr')
  })
  test('scheme follows siteUrl, not the domain', () => {
    expect(localeOriginFor(domainFr, 'http://example.com')).toBe('http://example.fr')
  })
  test('domain is lowercased and trailing-slash-free', () => {
    const upper: ResolvedLocale = { ...domainFr, domain: 'Example.FR' }
    expect(localeOriginFor(upper, 'https://example.com')).toBe('https://example.fr')
  })
  test('no domain → null', () => {
    expect(localeOriginFor(locales[1], 'https://example.com')).toBeNull()
  })
  test('default locale ignores any configured domain → null', () => {
    const defaultWithDomain: ResolvedLocale = { ...locales[0], domain: 'example.de' }
    expect(localeOriginFor(defaultWithDomain, 'https://example.com')).toBeNull()
  })
  test('unpublished secondary locale with a configured domain → null', () => {
    // Doc contract: the origin only applies to a PUBLISHED secondary locale.
    // An unpublished locale is never routed, baked, or listed, so it must
    // never get a domain origin either — even though it still carries a
    // `domain` value in storage.
    const unpublished: ResolvedLocale = { ...domainFr, published: false }
    expect(localeOriginFor(unpublished, 'https://example.com')).toBeNull()
  })
  test('missing siteUrl → null', () => {
    expect(localeOriginFor(domainFr, undefined)).toBeNull()
  })
  test('unparseable / non-http siteUrl → null', () => {
    expect(localeOriginFor(domainFr, 'not a url')).toBeNull()
    expect(localeOriginFor(domainFr, 'ftp://example.com')).toBeNull()
  })
})

describe('pageAlternateHref — domain vs prefix', () => {
  const page: Page = { id: 'p', slug: 'about', title: '', rootNodeId: 'r', nodes: {}, localizations: {} }
  test('domain locale serves at the domain root, no basePath', () => {
    expect(pageAlternateHref('https://example.com', domainFr, page)).toBe('https://example.fr/about')
  })
  test('domain locale index collapses to the domain root', () => {
    const home = { ...page, slug: 'index' }
    expect(pageAlternateHref('https://example.com', domainFr, home)).toBe('https://example.fr/')
  })
  test('prefix locale unchanged (byte-identical) with a siteUrl set', () => {
    expect(pageAlternateHref('https://example.com', locales[1], page)).toBe('https://example.com/en/about')
  })
})

describe('rowAlternateHref — domain vs prefix', () => {
  test('domain locale drops the basePath, serves routeBase at the domain root', () => {
    expect(rowAlternateHref('https://example.com', domainFr, '/posts', 'hello', undefined)).toBe('https://example.fr/posts/hello')
  })
  test('prefix locale unchanged', () => {
    expect(rowAlternateHref('https://example.com', locales[1], '/posts', 'hello', undefined)).toBe('https://example.com/en/posts/hello')
  })
})

describe('buildPageAlternates — mixed domain + prefix config', () => {
  const page: Page = { id: 'p', slug: 'about', title: '', rootNodeId: 'r', nodes: {}, localizations: {} }
  const mixed: ResolvedLocale[] = [locales[0], locales[1], domainFr]
  test('domain locale emits absolute domain URL; x-default is the prefix-free default root', () => {
    const alts = buildPageAlternates({ siteUrl: 'https://example.com', locales: mixed, page })
    expect(alts).toEqual([
      { hreflang: 'de', href: 'https://example.com/about' },
      { hreflang: 'en', href: 'https://example.com/en/about' },
      { hreflang: 'fr', href: 'https://example.fr/about' },
      { hreflang: 'x-default', href: 'https://example.com/about' },
    ])
  })
})

describe('buildPageAlternates', () => {
  test('published locales + x-default, translated slug used, hide-locale without translation skipped', () => {
    const alts = buildPageAlternates({ siteUrl: 'https://example.com', locales: [...locales], page })
    expect(alts).toEqual([
      { hreflang: 'de', href: 'https://example.com/ueber-uns' },
      { hreflang: 'en', href: 'https://example.com/en/about' },
      // fr: fallback 'hide' and no fr translation → no alternate
      { hreflang: 'x-default', href: 'https://example.com/ueber-uns' },
    ])
  })
  test('index slug maps to the locale root', () => {
    const home = { ...page, slug: 'index', localizations: {} }
    const alts = buildPageAlternates({ siteUrl: 'https://example.com', locales: [...locales].slice(0, 2), page: home })
    expect(alts[0].href).toBe('https://example.com/')
    expect(alts[1].href).toBe('https://example.com/en/')
  })
  test('single published locale → empty', () => {
    expect(buildPageAlternates({ siteUrl: 'https://x.com', locales: [locales[0]], page })).toEqual([])
  })
})

describe('buildRowAlternates', () => {
  test('published locales + x-default, translated slug used, hide-locale without translation skipped', () => {
    const alts = buildRowAlternates({
      siteUrl: 'https://example.com',
      locales: [...locales],
      routeBase: '/posts',
      slug: 'hello-world',
      localizations: { en: { slug: 'hello-world-en' } },
    })
    expect(alts).toEqual([
      { hreflang: 'de', href: 'https://example.com/posts/hello-world' },
      { hreflang: 'en', href: 'https://example.com/en/posts/hello-world-en' },
      // fr: fallback 'hide' and no fr translation → no alternate
      { hreflang: 'x-default', href: 'https://example.com/posts/hello-world' },
    ])
  })

  test('empty-string slug override falls back to the primary slug (matches the router), locale still listed', () => {
    // `{ en: { slug: '' } }` counts as translated (`hasLocaleTranslation`),
    // but the empty override must not produce `/en/posts/` — the router
    // trim-checks and serves the primary slug, so alternates must too.
    const alts = buildRowAlternates({
      siteUrl: 'https://example.com',
      locales: [...locales].slice(0, 2),
      routeBase: '/posts',
      slug: 'hello-world',
      localizations: { en: { slug: '' } },
    })
    expect(alts).toEqual([
      { hreflang: 'de', href: 'https://example.com/posts/hello-world' },
      { hreflang: 'en', href: 'https://example.com/en/posts/hello-world' },
      { hreflang: 'x-default', href: 'https://example.com/posts/hello-world' },
    ])
  })

  test('untranslated slug falls back to the primary slug', () => {
    const alts = buildRowAlternates({
      siteUrl: 'https://example.com',
      locales: [...locales].slice(0, 2),
      routeBase: '/posts',
      slug: 'hello-world',
      localizations: undefined,
    })
    expect(alts).toEqual([
      { hreflang: 'de', href: 'https://example.com/posts/hello-world' },
      { hreflang: 'en', href: 'https://example.com/en/posts/hello-world' },
      { hreflang: 'x-default', href: 'https://example.com/posts/hello-world' },
    ])
  })

  test('single published locale → empty', () => {
    expect(buildRowAlternates({
      siteUrl: 'https://x.com',
      locales: [locales[0]],
      routeBase: '/posts',
      slug: 'hello-world',
    })).toEqual([])
  })
})
