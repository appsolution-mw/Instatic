import { describe, expect, test } from 'bun:test'
import type { Page, ResolvedLocale } from '@core/page-tree'
import { buildPageAlternates, buildRowAlternates } from '../hreflang'

const locales: ResolvedLocale[] = [
  { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true },
  { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false },
  { code: 'fr', label: 'Français', basePath: '/fr', published: true, fallback: 'hide', isDefault: false },
]

const page: Page = {
  id: 'p1', slug: 'ueber-uns', title: '', rootNodeId: 'r', nodes: {},
  localizations: { en: { slug: 'about' } },
}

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
