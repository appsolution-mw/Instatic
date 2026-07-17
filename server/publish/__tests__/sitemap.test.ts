import { describe, expect, test } from 'bun:test'
import type { Page, ResolvedLocale } from '@core/page-tree'
import { buildSitemapXml } from '../sitemap'

test('sitemap lists every locale URL with alternates', () => {
  const xml = buildSitemapXml({
    siteUrl: 'https://example.com',
    locales: [
      { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true },
      { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false },
    ],
    pages: [{ id: 'p1', slug: 'ueber-uns', title: '', rootNodeId: 'r', nodes: {}, localizations: { en: { slug: 'about' } } } satisfies Page],
    rows: [],
  })
  expect(xml).toContain('<loc>https://example.com/ueber-uns</loc>')
  expect(xml).toContain('<loc>https://example.com/en/about</loc>')
  expect(xml).toContain('hreflang="x-default"')
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true)
})

describe('buildSitemapXml', () => {
  const locales: ResolvedLocale[] = [
    { code: 'de', label: 'Deutsch', basePath: '', published: true, fallback: 'primary', isDefault: true },
    { code: 'en', label: 'English', basePath: '/en', published: true, fallback: 'primary', isDefault: false },
    { code: 'fr', label: 'Français', basePath: '/fr', published: true, fallback: 'hide', isDefault: false },
  ]

  test('carries the sitemap namespace header', () => {
    const xml = buildSitemapXml({ siteUrl: 'https://example.com', locales, pages: [], rows: [] })
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">')
    expect(xml).toContain('</urlset>')
  })

  test('one <url> per data row × published locale, hide-rule applied, and hreflang alternates attached', () => {
    const xml = buildSitemapXml({
      siteUrl: 'https://example.com',
      locales,
      pages: [],
      rows: [{ routeBase: '/posts', slug: 'hello-world', localizations: { en: { slug: 'hello-world-en' } } }],
    })
    expect(xml).toContain('<loc>https://example.com/posts/hello-world</loc>')
    expect(xml).toContain('<loc>https://example.com/en/posts/hello-world-en</loc>')
    // fr: fallback 'hide' and no fr translation → no <url> for fr at all
    expect(xml).not.toContain('/fr/posts/')
    expect(xml).toContain('hreflang="en"')
    expect(xml).toContain('href="https://example.com/en/posts/hello-world-en"')
  })

  test('empty-string row slug override falls back to the primary slug (matches the router)', () => {
    const xml = buildSitemapXml({
      siteUrl: 'https://example.com',
      locales: [...locales].slice(0, 2),
      pages: [],
      rows: [{ routeBase: '/posts', slug: 'hello-world', localizations: { en: { slug: '' } } }],
    })
    expect(xml).toContain('<loc>https://example.com/en/posts/hello-world</loc>')
    expect(xml).not.toContain('<loc>https://example.com/en/posts/</loc>')
  })

  test('a page under a hide-rule locale with no translation is skipped for that locale only', () => {
    const xml = buildSitemapXml({
      siteUrl: 'https://example.com',
      locales,
      pages: [{ id: 'p1', slug: 'about', title: '', rootNodeId: 'r', nodes: {} } satisfies Page],
      rows: [],
    })
    expect(xml).toContain('<loc>https://example.com/about</loc>')
    expect(xml).toContain('<loc>https://example.com/en/about</loc>')
    expect(xml).not.toContain('/fr/about')
  })

  test('XML-escapes special characters in URLs', () => {
    const xml = buildSitemapXml({
      siteUrl: 'https://example.com',
      locales: [locales[0]],
      pages: [{ id: 'p1', slug: 'a&b', title: '', rootNodeId: 'r', nodes: {} } satisfies Page],
      rows: [],
    })
    expect(xml).toContain('<loc>https://example.com/a&amp;b</loc>')
    expect(xml).not.toContain('a&b<')
  })

  test('single published locale → no hreflang alternates emitted', () => {
    const xml = buildSitemapXml({
      siteUrl: 'https://example.com',
      locales: [locales[0]],
      pages: [{ id: 'p1', slug: 'about', title: '', rootNodeId: 'r', nodes: {} } satisfies Page],
      rows: [{ routeBase: '/posts', slug: 'hello-world' }],
    })
    expect(xml).not.toContain('xhtml:link')
  })
})
