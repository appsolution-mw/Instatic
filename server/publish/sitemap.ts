/**
 * `sitemap.xml` builder — one `<url>` per (page|row) × published locale.
 *
 * Pure function — no I/O, no DB access. `publishSite.ts` gathers the pages +
 * row list from the freshly-published site and hands them in; this module
 * only knows how to turn that into the XML document baked to
 * `/sitemap.xml`.
 *
 * Rules (mirrors the per-locale bake loop in `publishSite.ts` /
 * `bakeDataRows.ts`):
 *   - `pages` must already be filtered to non-template pages (`isTemplatePage`)
 *     — a template page (including the 404 template) is never a real route.
 *   - A `fallback: 'hide'` secondary locale with no `localizations` entry for
 *     an item is skipped for that locale (the router would never resolve
 *     there — see `hasLocaleTranslation`).
 *   - Each `<url>` carries the full `<xhtml:link rel="alternate" hreflang>`
 *     set (via `buildPageAlternates` / `buildRowAlternates`) whenever more
 *     than one locale is published; both builders already return `[]` on a
 *     single-locale site.
 */
import type { Page, ResolvedLocale, RowLocalizations } from '@core/page-tree'
import { hasLocaleTranslation, localizedPageSlug } from '@core/page-tree'
import { buildPageAlternates, buildRowAlternates, type LocaleAlternate } from '@core/publisher'
import { normalizeRouteBase } from '@core/templates/templateMatching'

export interface SitemapRowInput {
  routeBase: string
  slug: string
  localizations?: RowLocalizations
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function urlEntry(loc: string, alternates: LocaleAlternate[]): string {
  const links = alternates
    .map((alt) => `<xhtml:link rel="alternate" hreflang="${escapeXml(alt.hreflang)}" href="${escapeXml(alt.href)}"/>`)
    .join('')
  return `<url><loc>${escapeXml(loc)}</loc>${links}</url>`
}

/** A page's public URL under `locale` — `index` collapses to the locale root. */
function pageLoc(siteUrl: string, locale: ResolvedLocale, page: Page): string {
  const slug = localizedPageSlug(page, locale.code, locale.isDefault)
  const root = `${siteUrl}${locale.basePath}/`
  return slug === 'index' ? root : `${root}${slug}`
}

/** A data row's public URL under `locale` — `siteUrl + basePath + routeBase + '/' + slug`. */
function rowLoc(siteUrl: string, locale: ResolvedLocale, row: SitemapRowInput): string {
  const slug = locale.isDefault ? row.slug : (row.localizations?.[locale.code]?.slug ?? row.slug)
  const normalizedBase = normalizeRouteBase(row.routeBase)
  const path = `${normalizedBase === '/' ? '' : normalizedBase}/${slug}`
  return `${siteUrl}${locale.basePath}${path}`
}

export function buildSitemapXml(input: {
  siteUrl: string
  locales: ResolvedLocale[]
  /** Non-template, published pages — callers filter with `isTemplatePage`. */
  pages: Page[]
  rows: SitemapRowInput[]
}): string {
  const siteUrl = input.siteUrl.replace(/\/+$/, '')
  const published = input.locales.filter((locale) => locale.published)

  const urls: string[] = []

  for (const page of input.pages) {
    const alternates = buildPageAlternates({ siteUrl, locales: input.locales, page })
    for (const locale of published) {
      if (!locale.isDefault && locale.fallback === 'hide' && !hasLocaleTranslation(page.localizations, locale.code)) {
        continue
      }
      urls.push(urlEntry(pageLoc(siteUrl, locale, page), alternates))
    }
  }

  for (const row of input.rows) {
    const alternates = buildRowAlternates({
      siteUrl,
      locales: input.locales,
      routeBase: row.routeBase,
      slug: row.slug,
      localizations: row.localizations,
    })
    for (const locale of published) {
      if (!locale.isDefault && locale.fallback === 'hide' && !hasLocaleTranslation(row.localizations, locale.code)) {
        continue
      }
      urls.push(urlEntry(rowLoc(siteUrl, locale, row), alternates))
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...urls,
    '</urlset>',
  ].join('')
}
