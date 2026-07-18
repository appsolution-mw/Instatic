import { describe, expect, test } from 'bun:test'
import type { Page, ResolvedLocale } from '@core/page-tree'
import { buildSitemaps } from '../sitemap'

/** The root (`/sitemap.xml`) document — always index 0. */
function rootXml(sitemaps: { path: string; xml: string }[]): string {
  const root = sitemaps.find((s) => s.path === '/sitemap.xml')
  if (!root) throw new Error('no root sitemap')
  return root.xml
}

test('root sitemap lists every main-host locale URL with alternates', () => {
  const [root, ...rest] = buildSitemaps({
    siteUrl: 'https://example.com',
    locales: [
      { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true },
      { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false },
    ],
    pages: [{ id: 'p1', slug: 'ueber-uns', title: '', rootNodeId: 'r', nodes: {}, localizations: { en: { slug: 'about' } } } satisfies Page],
    rows: [],
  })
  expect(root.path).toBe('/sitemap.xml')
  expect(rest).toHaveLength(0) // no domain locales → single root sitemap
  expect(root.xml).toContain('<loc>https://example.com/ueber-uns</loc>')
  expect(root.xml).toContain('<loc>https://example.com/en/about</loc>')
  expect(root.xml).toContain('hreflang="x-default"')
  expect(root.xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true)
})

describe('buildSitemaps — prefix-only + single-locale (no domain locales)', () => {
  const locales: ResolvedLocale[] = [
    { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true },
    { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false },
    { code: 'fr', label: 'Français', basePath: '/fr', published: true, fallback: 'hide', isDefault: false },
  ]

  test('returns exactly one root sitemap with the namespace header', () => {
    const sitemaps = buildSitemaps({ siteUrl: 'https://example.com', locales, pages: [], rows: [] })
    expect(sitemaps).toHaveLength(1)
    expect(sitemaps[0].path).toBe('/sitemap.xml')
    expect(sitemaps[0].xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">')
    expect(sitemaps[0].xml).toContain('</urlset>')
  })

  test('one <url> per data row × published locale, hide-rule applied, and hreflang alternates attached', () => {
    const xml = rootXml(buildSitemaps({
      siteUrl: 'https://example.com',
      locales,
      pages: [],
      rows: [{ routeBase: '/posts', slug: 'hello-world', localizations: { en: { slug: 'hello-world-en' } } }],
    }))
    expect(xml).toContain('<loc>https://example.com/posts/hello-world</loc>')
    expect(xml).toContain('<loc>https://example.com/en/posts/hello-world-en</loc>')
    // fr: fallback 'hide' and no fr translation → no <url> for fr at all
    expect(xml).not.toContain('/fr/posts/')
    expect(xml).toContain('hreflang="en"')
    expect(xml).toContain('href="https://example.com/en/posts/hello-world-en"')
  })

  test('empty-string row slug override falls back to the primary slug (matches the router)', () => {
    const xml = rootXml(buildSitemaps({
      siteUrl: 'https://example.com',
      locales: [...locales].slice(0, 2),
      pages: [],
      rows: [{ routeBase: '/posts', slug: 'hello-world', localizations: { en: { slug: '' } } }],
    }))
    expect(xml).toContain('<loc>https://example.com/en/posts/hello-world</loc>')
    expect(xml).not.toContain('<loc>https://example.com/en/posts/</loc>')
  })

  test('a page under a hide-rule locale with no translation is skipped for that locale only', () => {
    const xml = rootXml(buildSitemaps({
      siteUrl: 'https://example.com',
      locales,
      pages: [{ id: 'p1', slug: 'about', title: '', rootNodeId: 'r', nodes: {} } satisfies Page],
      rows: [],
    }))
    expect(xml).toContain('<loc>https://example.com/about</loc>')
    expect(xml).toContain('<loc>https://example.com/en/about</loc>')
    expect(xml).not.toContain('/fr/about')
  })

  test('XML-escapes special characters in URLs', () => {
    const xml = rootXml(buildSitemaps({
      siteUrl: 'https://example.com',
      locales: [locales[0]],
      pages: [{ id: 'p1', slug: 'a&b', title: '', rootNodeId: 'r', nodes: {} } satisfies Page],
      rows: [],
    }))
    expect(xml).toContain('<loc>https://example.com/a&amp;b</loc>')
    expect(xml).not.toContain('a&b<')
  })

  test('single published locale → no hreflang alternates emitted', () => {
    const xml = rootXml(buildSitemaps({
      siteUrl: 'https://example.com',
      locales: [locales[0]],
      pages: [{ id: 'p1', slug: 'about', title: '', rootNodeId: 'r', nodes: {} } satisfies Page],
      rows: [{ routeBase: '/posts', slug: 'hello-world' }],
    }))
    expect(xml).not.toContain('xhtml:link')
  })
})

describe('buildSitemaps — mixed domain + prefix config', () => {
  // de = default (main host), en = prefix locale (main host), fr = domain
  // locale (example.fr), it = domain locale with fallback 'hide' (example.it).
  const locales: ResolvedLocale[] = [
    { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true },
    { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false },
    { code: 'fr', label: 'Français', basePath: '/fr', domain: 'example.fr', published: true, fallback: 'primary', isDefault: false },
    { code: 'it', label: 'Italiano', basePath: '/it', domain: 'example.it', published: true, fallback: 'hide', isDefault: false },
  ]

  const pages: Page[] = [
    { id: 'p1', slug: 'about', title: '', rootNodeId: 'r', nodes: {}, localizations: { fr: { slug: 'a-propos' }, it: { slug: 'chi-siamo' } } } satisfies Page,
  ]

  test('root sitemap contains ONLY main-host URLs (default + prefix), never domain-locale URLs', () => {
    const sitemaps = buildSitemaps({ siteUrl: 'https://example.com', locales, pages, rows: [] })
    const root = rootXml(sitemaps)
    expect(root).toContain('<loc>https://example.com/about</loc>')
    expect(root).toContain('<loc>https://example.com/en/about</loc>')
    // Domain-locale <loc> entries are excluded from the root sitemap.
    expect(root).not.toContain('<loc>https://example.fr/a-propos</loc>')
    expect(root).not.toContain('<loc>https://example.it/chi-siamo</loc>')
  })

  test('each published domain locale gets its own sitemap at <basePath>/sitemap.xml', () => {
    const sitemaps = buildSitemaps({ siteUrl: 'https://example.com', locales, pages, rows: [] })
    const paths = sitemaps.map((s) => s.path).sort()
    expect(paths).toEqual(['/fr/sitemap.xml', '/it/sitemap.xml', '/sitemap.xml'])
  })

  test('a domain sitemap lists ONLY that domain’s absolute URLs', () => {
    const sitemaps = buildSitemaps({ siteUrl: 'https://example.com', locales, pages, rows: [] })
    const fr = sitemaps.find((s) => s.path === '/fr/sitemap.xml')!
    expect(fr.xml).toContain('<loc>https://example.fr/a-propos</loc>')
    // No main-host or other-domain <loc> leaks into the fr sitemap.
    expect(fr.xml).not.toContain('<loc>https://example.com/')
    expect(fr.xml).not.toContain('<loc>https://example.it/')
  })

  test('alternates in EVERY sitemap reference ALL published locales with absolute URLs (reciprocity)', () => {
    const sitemaps = buildSitemaps({ siteUrl: 'https://example.com', locales, pages, rows: [] })
    const root = rootXml(sitemaps)
    const fr = sitemaps.find((s) => s.path === '/fr/sitemap.xml')!.xml
    for (const doc of [root, fr]) {
      expect(doc).toContain('<xhtml:link rel="alternate" hreflang="de" href="https://example.com/about"/>')
      expect(doc).toContain('<xhtml:link rel="alternate" hreflang="en" href="https://example.com/en/about"/>')
      expect(doc).toContain('<xhtml:link rel="alternate" hreflang="fr" href="https://example.fr/a-propos"/>')
      expect(doc).toContain('<xhtml:link rel="alternate" hreflang="it" href="https://example.it/chi-siamo"/>')
      expect(doc).toContain('<xhtml:link rel="alternate" hreflang="x-default" href="https://example.com/about"/>')
    }
  })

  test('hide-rule still applies within a domain sitemap (no translation → no <url>)', () => {
    // A page with no `it` localization: the it domain locale is fallback 'hide',
    // so it produces no <url> in the it sitemap.
    const untranslated: Page[] = [
      { id: 'p2', slug: 'blog', title: '', rootNodeId: 'r', nodes: {} } satisfies Page,
    ]
    const sitemaps = buildSitemaps({ siteUrl: 'https://example.com', locales, pages: untranslated, rows: [] })
    const it = sitemaps.find((s) => s.path === '/it/sitemap.xml')!.xml
    const fr = sitemaps.find((s) => s.path === '/fr/sitemap.xml')!.xml
    // fr is fallback 'primary' → serves the untranslated page at its domain root.
    expect(fr).toContain('<loc>https://example.fr/blog</loc>')
    // it is fallback 'hide' with no translation → no <url> at all.
    expect(it).not.toContain('<loc>')
  })

  test('a domain locale on the DEFAULT locale is ignored (stays in the root sitemap)', () => {
    // localeOriginFor ignores a default-locale domain — de keeps serving at the
    // siteUrl root, so no /de/sitemap.xml is produced.
    const defaultDomain: ResolvedLocale[] = [
      { code: 'de', label: 'Deutsch', basePath: '', domain: 'example.de', published: true, fallback: 'primary', isDefault: true },
      { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false },
    ]
    const sitemaps = buildSitemaps({ siteUrl: 'https://example.com', locales: defaultDomain, pages, rows: [] })
    expect(sitemaps.map((s) => s.path)).toEqual(['/sitemap.xml'])
    expect(rootXml(sitemaps)).toContain('<loc>https://example.com/about</loc>')
  })

  test('an unpublished domain locale gets no sitemap file', () => {
    const withUnpublished: ResolvedLocale[] = [
      { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true },
      { code: 'fr', label: 'Français', basePath: '/fr', domain: 'example.fr', published: false, fallback: 'primary', isDefault: false },
    ]
    const sitemaps = buildSitemaps({ siteUrl: 'https://example.com', locales: withUnpublished, pages, rows: [] })
    expect(sitemaps.map((s) => s.path)).toEqual(['/sitemap.xml'])
  })
})
