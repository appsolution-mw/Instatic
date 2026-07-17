/**
 * Locale navigation resolution for `base.locale-switcher`.
 *
 * `buildLocaleNav` is a pure function the SERVER renderer calls once per
 * render pass — from `server/publish/publicRenderer.ts`, which holds the
 * UNTRANSLATED primary page / published row. The result is threaded through
 * `PublishPageOptions.localeNav` into `RenderConfig.localeNav`, and the
 * publisher injects it as `props._resolvedLocaleNav` before the module's pure
 * render() runs (same pattern as `_resolvedMediaByKey` / `_resolvedAutoSizes`).
 *
 * The builder deliberately does NOT read the page being walked
 * (`config.page`): on a secondary-locale render that page is the OVERLAID
 * document — `localizePage` has already rewritten its `slug` to the localized
 * one — and on a template-composed render it is the merged template tree.
 * Composing URLs from either produces wrong hrefs (e.g. the default-locale
 * link pointing at the translated slug, a 404). URL composition always starts
 * from the primary page / row the caller passes as `target`.
 *
 * Hrefs are RELATIVE (`basePath + '/' + slug`), unlike the ABSOLUTE
 * `hreflang` alternates in hreflang.ts. hreflang metadata is a cross-host SEO
 * signal that needs a full origin; the switcher is same-host visitor
 * navigation, where a relative path is both correct and independent of a
 * configured `siteUrl`.
 */
import type { Page, ResolvedLocale, RowLocalizations, SiteSettings } from '@core/page-tree'
import {
  hasLocaleTranslation,
  localizedPageSlug,
  localizedRowSlug,
  resolveSiteLocales,
} from '@core/page-tree'
import { normalizeRouteBase } from '@core/templates/templateMatching'

export interface ResolvedLocaleNavItem {
  /** BCP-47 locale code (also used for `hreflang` / `lang`). */
  code: string
  /** Human label shown as the link text. */
  label: string
  /** Relative href to this content under the locale. */
  href: string
  /** True for the locale this render pass is producing. */
  isCurrent: boolean
}

export interface ResolvedLocaleNav {
  /** The current locale's code. */
  current: string
  /** One entry per published locale, default first. */
  items: ResolvedLocaleNavItem[]
}

/**
 * What the switcher links to under each locale:
 *
 * - `page` — the PRIMARY (untranslated) page; per-locale slugs come from its
 *   `localizations` map via `localizedPageSlug`.
 * - `row` — a published data row rendered through an entry template; hrefs
 *   mirror `rowAlternateHref` (`basePath + routeBase + '/' + localizedRowSlug`)
 *   minus the `siteUrl` origin.
 * - `roots` — every locale links its root (`basePath + '/'`). Used where no
 *   per-locale URL for the current content exists (the 404 template).
 */
export type LocaleNavTarget =
  | { kind: 'page'; page: Page }
  | { kind: 'row'; routeBase: string; slug: string; localizations?: RowLocalizations }
  | { kind: 'roots' }

/**
 * Whether `fallback:'hide'` suppresses this content under `locale` — same rule
 * as `buildPageAlternates` / `buildRowAlternates`: a hidden, untranslated item
 * routes nowhere, so the switcher links the locale root instead of a per-item
 * URL the router would 404 on.
 */
function isHiddenIn(locale: ResolvedLocale, localizations: RowLocalizations | undefined): boolean {
  return !locale.isDefault && locale.fallback === 'hide' && !hasLocaleTranslation(localizations, locale.code)
}

/** The target's relative URL under `locale`. */
function localeHref(locale: ResolvedLocale, target: LocaleNavTarget): string {
  const root = `${locale.basePath}/`
  switch (target.kind) {
    case 'page': {
      if (isHiddenIn(locale, target.page.localizations)) return root
      const slug = localizedPageSlug(target.page, locale.code, locale.isDefault)
      return slug === 'index' ? root : `${root}${slug}`
    }
    case 'row': {
      if (isHiddenIn(locale, target.localizations)) return root
      const normalizedBase = normalizeRouteBase(target.routeBase)
      const slug = localizedRowSlug(target.slug, target.localizations, locale.code, locale.isDefault)
      return `${locale.basePath}${normalizedBase === '/' ? '' : normalizedBase}/${slug}`
    }
    case 'roots':
      return root
  }
}

/**
 * Build the locale nav for the content being rendered, or `undefined` when at
 * most one locale is published (a language switcher is noise on a
 * single-language site — the module then renders nothing).
 *
 * `localeCode` is the locale of the render pass; `undefined` means the
 * default locale (mirroring `RenderConfig.localeCode`).
 */
export function buildLocaleNav(input: {
  settings: SiteSettings
  localeCode?: string
  target: LocaleNavTarget
}): ResolvedLocaleNav | undefined {
  const locales = resolveSiteLocales(input.settings).filter((l) => l.published)
  if (locales.length < 2) return undefined

  const currentCode = input.localeCode ?? (locales.find((l) => l.isDefault)?.code ?? locales[0]!.code)

  const items: ResolvedLocaleNavItem[] = locales.map((locale) => ({
    code: locale.code,
    label: locale.label,
    href: localeHref(locale, input.target),
    isCurrent: locale.code === currentCode,
  }))

  return { current: currentCode, items }
}
