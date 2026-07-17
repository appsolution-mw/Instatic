/**
 * `<link rel="alternate" hreflang="…">` alternates for a published page.
 *
 * Pure function — no I/O, no site/db access. Callers (the request-time
 * renderer) resolve `siteUrl` + the locale list + the primary page and hand
 * them in; this module only knows how to turn that into the alternate list
 * `render.ts` embeds in `<head>`.
 */
import type { Page, ResolvedLocale } from '@core/page-tree'
import { localizedPageSlug } from '@core/page-tree'

export interface LocaleAlternate {
  hreflang: string
  href: string
}

/**
 * `siteUrl` is the absolute origin with no trailing slash. `index` collapses
 * to the locale's root (`basePath + '/'`); any other slug is appended after
 * that root, e.g. `basePath + '/' + slug`.
 */
function buildAlternateHref(siteUrl: string, locale: ResolvedLocale, page: Page): string {
  const slug = localizedPageSlug(page, locale.code, locale.isDefault)
  const root = `${siteUrl}${locale.basePath}/`
  return slug === 'index' ? root : `${root}${slug}`
}

/**
 * One entry per *published* locale, plus a trailing `x-default` entry
 * pointing at the default locale's URL. A `fallback: 'hide'` locale only
 * contributes an entry when the page carries an explicit
 * `localizations[code]` override — otherwise that locale never routes to
 * this page at all (see `resolveSecondaryLocaleRoute` in `publicRouter.ts`),
 * so an alternate link would 404.
 *
 * Returns `[]` when at most one locale is published — hreflang is noise on
 * a single-language site.
 */
export function buildPageAlternates(input: {
  siteUrl: string
  locales: ResolvedLocale[]
  page: Page
}): LocaleAlternate[] {
  const { siteUrl, locales, page } = input
  const published = locales.filter((locale) => locale.published)
  if (published.length <= 1) return []

  const alternates: LocaleAlternate[] = []
  for (const locale of published) {
    if (!locale.isDefault && locale.fallback === 'hide' && !page.localizations?.[locale.code]) {
      continue
    }
    alternates.push({ hreflang: locale.code, href: buildAlternateHref(siteUrl, locale, page) })
  }

  const defaultLocale = published.find((locale) => locale.isDefault) ?? published[0]
  alternates.push({ hreflang: 'x-default', href: buildAlternateHref(siteUrl, defaultLocale, page) })
  return alternates
}
