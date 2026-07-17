/**
 * Locale navigation resolution for `base.locale-switcher`.
 *
 * The publisher pre-resolves the visitor-facing language nav into
 * `_resolvedLocaleNav` before calling the module's pure render() — the same
 * injection pattern as `_resolvedMediaByKey` / `_resolvedAutoSizes` in
 * renderNode.ts. The module never touches site settings; it renders whatever
 * this builder produced.
 *
 * Hrefs are RELATIVE (`basePath + '/' + slug`), unlike the ABSOLUTE
 * `hreflang` alternates in hreflang.ts. hreflang metadata is a cross-host SEO
 * signal that needs a full origin; the switcher is same-host visitor
 * navigation, where a relative path is both correct and independent of a
 * configured `siteUrl`.
 */
import type { Page, ResolvedLocale } from '@core/page-tree'
import { hasLocaleTranslation, localizedPageSlug, resolveSiteLocales } from '@core/page-tree'
import type { RenderConfig } from './renderConfig'

export interface ResolvedLocaleNavItem {
  /** BCP-47 locale code (also used for `hreflang` / `lang`). */
  code: string
  /** Human label shown as the link text. */
  label: string
  /** Relative href to this page under the locale. */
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
 * This page's relative URL under `locale`. Mirrors `pageAlternateHref`'s
 * slug/index rule minus the `siteUrl` origin:
 *   - `index` collapses to the locale root (`basePath + '/'`)
 *   - any other slug is appended after that root
 *
 * A page hidden in a secondary locale (`fallback:'hide'` with no translation)
 * routes nowhere, so it links the locale root instead of a per-page URL the
 * router would 404 on — matching the hide-rule in `buildPageAlternates`.
 */
function localePageHref(locale: ResolvedLocale, page: Page): string {
  const root = `${locale.basePath}/`
  if (!locale.isDefault && locale.fallback === 'hide' && !hasLocaleTranslation(page.localizations, locale.code)) {
    return root
  }
  const slug = localizedPageSlug(page, locale.code, locale.isDefault)
  return slug === 'index' ? root : `${root}${slug}`
}

/**
 * Build the locale nav for the page currently being rendered, or `undefined`
 * when at most one locale is published (a language switcher is noise on a
 * single-language site — the module then renders nothing).
 *
 * Template (row) pages don't carry the rendered row's per-locale slug in this
 * render context, so every locale links its root — accepted Phase-2 behavior.
 */
export function buildLocaleNav(config: RenderConfig): ResolvedLocaleNav | undefined {
  const locales = resolveSiteLocales(config.site.settings).filter((l) => l.published)
  if (locales.length < 2) return undefined

  const isTemplate = config.page.template?.enabled === true
  const currentCode = config.localeCode ?? (locales.find((l) => l.isDefault)?.code ?? locales[0]!.code)

  const items: ResolvedLocaleNavItem[] = locales.map((locale) => ({
    code: locale.code,
    label: locale.label,
    href: isTemplate ? `${locale.basePath}/` : localePageHref(locale, config.page),
    isCurrent: locale.code === currentCode,
  }))

  return { current: currentCode, items }
}
