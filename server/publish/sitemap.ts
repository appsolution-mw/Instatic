/**
 * Sitemap builder — partitions the published `(page|row) × locale` URL set
 * into one root sitemap plus one sitemap per domain locale.
 *
 * Pure function — no I/O, no DB access. `publishSite.ts` gathers the pages +
 * row list from the freshly-published site and hands them in; this module
 * only knows how to turn that into the XML documents baked into the slot.
 *
 * Partitioning (why more than one file):
 *   - A domain locale (`localeOriginFor` returns an origin — a published
 *     SECONDARY locale with a configured `domain` and a valid `siteUrl`) serves
 *     at its OWN host root, so its `<url>` entries belong in a sitemap hosted on
 *     that domain (`<basePath>/sitemap.xml`, e.g. `current/fr/sitemap.xml`), not
 *     the main host's `/sitemap.xml`. A search engine crawling `example.fr`
 *     reads `example.fr/sitemap.xml`; it must list only `example.fr` URLs.
 *   - The ROOT `/sitemap.xml` therefore lists ONLY main-host URLs (the default
 *     locale + every prefix locale). Domain-locale URLs are excluded — they live
 *     in their own per-domain file.
 *   - `<xhtml:link rel="alternate">` alternates in EVERY sitemap still reference
 *     ALL published locales with their correct absolute URLs (via the shared
 *     `buildPageAlternates` / `buildRowAlternates` composers) — Google requires
 *     each URL in each sitemap to advertise the full reciprocal alternate set,
 *     regardless of which host the sitemap is served from.
 *
 * Prefix-only + single-locale sites have no domain locale, so `buildSitemaps`
 * returns exactly one entry (`/sitemap.xml`) whose XML is byte-identical to the
 * pre-domain-routing output.
 *
 * Rules (mirror the per-locale bake loop in `publishSite.ts` /
 * `bakeDataRows.ts`):
 *   - `pages` must already be filtered to non-template pages (`isTemplatePage`)
 *     — a template page (including the 404 template) is never a real route.
 *   - A `fallback: 'hide'` secondary locale with no `localizations` entry for
 *     an item is skipped for that locale (the router would never resolve
 *     there — see `hasLocaleTranslation`).
 *   - Each `<url>` carries the full `<xhtml:link rel="alternate" hreflang>`
 *     set whenever more than one locale is published; both composers already
 *     return `[]` on a single-locale site.
 *   - `<loc>` URLs come from the same `pageAlternateHref` / `rowAlternateHref`
 *     composers the alternate lists use — one source of truth for URL
 *     composition, so `<loc>` and its alternates can never disagree.
 */
import type { Page, ResolvedLocale, RowLocalizations } from '@core/page-tree'
import { hasLocaleTranslation } from '@core/page-tree'
import {
  buildPageAlternates,
  buildRowAlternates,
  localeOriginFor,
  pageAlternateHref,
  rowAlternateHref,
  type LocaleAlternate,
} from '@core/publisher'

export interface SitemapRowInput {
  routeBase: string
  slug: string
  localizations?: RowLocalizations
}

/** A baked sitemap document and the slot-relative path it writes to. */
export interface Sitemap {
  /** Slot-relative path, e.g. `/sitemap.xml` or `/fr/sitemap.xml`. */
  path: string
  xml: string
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

function renderUrlset(urls: string[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...urls,
    '</urlset>',
  ].join('')
}

export function buildSitemaps(input: {
  siteUrl: string
  locales: ResolvedLocale[]
  /** Non-template, published pages — callers filter with `isTemplatePage`. */
  pages: Page[]
  rows: SitemapRowInput[]
}): Sitemap[] {
  const siteUrl = input.siteUrl.replace(/\/+$/, '')
  const published = input.locales.filter((locale) => locale.published)

  // A domain locale serves at its own host root — its URLs go into a dedicated
  // per-domain sitemap; every other published locale (default + prefix) lands
  // in the root sitemap.
  const domainLocales = published.filter((locale) => localeOriginFor(locale, siteUrl) !== null)
  const domainBuckets = new Map<string, string[]>(domainLocales.map((locale) => [locale.code, []]))
  const rootUrls: string[] = []

  const pushEntry = (locale: ResolvedLocale, entry: string): void => {
    const bucket = domainBuckets.get(locale.code)
    if (bucket) bucket.push(entry)
    else rootUrls.push(entry)
  }

  for (const page of input.pages) {
    const alternates = buildPageAlternates({ siteUrl, locales: input.locales, page })
    for (const locale of published) {
      if (!locale.isDefault && locale.fallback === 'hide' && !hasLocaleTranslation(page.localizations, locale.code)) {
        continue
      }
      pushEntry(locale, urlEntry(pageAlternateHref(siteUrl, locale, page), alternates))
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
      pushEntry(locale, urlEntry(rowAlternateHref(siteUrl, locale, row.routeBase, row.slug, row.localizations), alternates))
    }
  }

  const sitemaps: Sitemap[] = [{ path: '/sitemap.xml', xml: renderUrlset(rootUrls) }]
  for (const locale of domainLocales) {
    sitemaps.push({ path: `${locale.basePath}/sitemap.xml`, xml: renderUrlset(domainBuckets.get(locale.code)!) })
  }
  return sitemaps
}
