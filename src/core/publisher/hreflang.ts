/**
 * `<link rel="alternate" hreflang="…">` alternates for a published page.
 *
 * Pure function — no I/O, no site/db access. Callers (the request-time
 * renderer) resolve `siteUrl` + the locale list + the primary page and hand
 * them in; this module only knows how to turn that into the alternate list
 * `render.ts` embeds in `<head>`.
 */
import type { Page, ResolvedLocale, RowLocalizations } from '@core/page-tree'
import { hasLocaleTranslation, localizedPageSlug, localizedRowSlug } from '@core/page-tree'
import { normalizeRouteBase } from '@core/templates/templateMatching'

export interface LocaleAlternate {
  hreflang: string
  href: string
}

/**
 * A page's absolute public URL under `locale` — the single source of truth
 * for page URL composition, shared by the alternate list below and the
 * sitemap builder (`server/publish/sitemap.ts`). `siteUrl` is the absolute
 * origin with no trailing slash. `index` collapses to the locale's root
 * (`basePath + '/'`); any other slug is appended after that root.
 */
export function pageAlternateHref(siteUrl: string, locale: ResolvedLocale, page: Page): string {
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
    if (!locale.isDefault && locale.fallback === 'hide' && !hasLocaleTranslation(page.localizations, locale.code)) {
      continue
    }
    alternates.push({ hreflang: locale.code, href: pageAlternateHref(siteUrl, locale, page) })
  }

  const defaultLocale = published.find((locale) => locale.isDefault) ?? published[0]
  alternates.push({ hreflang: 'x-default', href: pageAlternateHref(siteUrl, defaultLocale, page) })
  return alternates
}

/**
 * A data row's absolute public URL under `locale` — the row counterpart to
 * `pageAlternateHref`, and equally the single source of truth (the sitemap
 * builder consumes it too). Composition is `siteUrl + basePath +
 * routeBase + '/' + slug`: the table's route base joins the locale prefix
 * the same way `bakeDataRows.ts`'s `publicRowPath` does, which the
 * page-rooted `pageAlternateHref` doesn't know how to express. The slug is
 * resolved by the shared trim-checked `localizedRowSlug`, so a blank
 * override can never advertise a URL the router won't serve.
 */
export function rowAlternateHref(
  siteUrl: string,
  locale: ResolvedLocale,
  routeBase: string,
  slug: string,
  localizations: RowLocalizations | undefined,
): string {
  const normalizedBase = normalizeRouteBase(routeBase)
  const localizedSlug = localizedRowSlug(slug, localizations, locale.code, locale.isDefault)
  const path = `${normalizedBase === '/' ? '' : normalizedBase}/${localizedSlug}`
  return `${siteUrl}${locale.basePath}${path}`
}

/**
 * `<link rel="alternate" hreflang="…">` alternates for a published data row —
 * the row-rendered counterpart to `buildPageAlternates`. Same published-locale
 * enumeration, hide-rule, and trailing `x-default` entry; the only difference
 * is href composition, which needs the row's table route base rather than a
 * page's own slug.
 */
export function buildRowAlternates(input: {
  siteUrl: string
  locales: ResolvedLocale[]
  routeBase: string
  slug: string
  localizations?: RowLocalizations
}): LocaleAlternate[] {
  const { siteUrl, locales, routeBase, slug, localizations } = input
  const published = locales.filter((locale) => locale.published)
  if (published.length <= 1) return []

  const alternates: LocaleAlternate[] = []
  for (const locale of published) {
    if (!locale.isDefault && locale.fallback === 'hide' && !hasLocaleTranslation(localizations, locale.code)) {
      continue
    }
    alternates.push({
      hreflang: locale.code,
      href: rowAlternateHref(siteUrl, locale, routeBase, slug, localizations),
    })
  }

  const defaultLocale = published.find((locale) => locale.isDefault) ?? published[0]
  alternates.push({
    hreflang: 'x-default',
    href: rowAlternateHref(siteUrl, defaultLocale, routeBase, slug, localizations),
  })
  return alternates
}
