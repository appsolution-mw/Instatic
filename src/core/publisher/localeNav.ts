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
 * Hrefs are RELATIVE (`basePath + '/' + slug`) by default, unlike the ABSOLUTE
 * `hreflang` alternates in hreflang.ts. hreflang metadata is a cross-host SEO
 * signal that needs a full origin; the switcher is same-host visitor
 * navigation, where a relative path is both correct and independent of a
 * configured `siteUrl`.
 *
 * The exception is domain routing (Phase 4): locales served on their own
 * `domain` live on a DIFFERENT host, so a relative path cannot express the
 * switch in either direction. With a `siteUrl` threaded (published render),
 * hrefs follow a host-crossing matrix keyed on the CURRENT render locale:
 *
 *   - target is a domain locale → ABSOLUTE `scheme://domain + path` (scheme
 *     from `siteUrl`, NO basePath — the domain serves at its root; see
 *     `localeOriginFor`). Always absolute: any non-domain host must cross to
 *     it, and on its own host it is the current locale's non-link `<span>`.
 *   - target is a prefix/default locale AND the CURRENT locale is a domain
 *     locale → the render is ON the domain host, so a relative `/en/about`
 *     would resolve against the wrong host (the router host-matches the
 *     domain locale first → 404/wrong locale). The link back to the main host
 *     must be ABSOLUTE: `siteUrl + basePath + path`.
 *   - target and current locale are both on the main host → relative
 *     `basePath + path`, byte-identical to prefix-only behavior.
 *
 * Without a `siteUrl` every href stays prefix-relative — that includes a
 * current DOMAIN locale, which cannot arise on a properly served domain host
 * anyway (domain hreflang/sitemap URLs are only emitted with a `siteUrl`);
 * dev prefix serving keeps working. The editor preview and entry preview pass
 * `siteUrl: undefined` on purpose for exactly this same-origin behavior. The
 * current-locale `<span>` is a non-link and is unaffected throughout.
 */
import type { Page, ResolvedLocale, RowLocalizations, SiteSettings } from '@core/page-tree'
import {
  hasLocaleTranslation,
  localizedPageSlug,
  localizedRowSlug,
  resolveSiteLocales,
} from '@core/page-tree'
import { normalizeRouteBase } from '@core/templates/templateMatching'
import { localeOriginFor } from './hreflang'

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

/**
 * The target's URL under `locale`, host-crossing-aware per the module
 * docstring's matrix: absolute for a domain-locale target, absolute back to
 * the main host when the CURRENT render locale is a domain locale, relative
 * otherwise.
 */
function localeHref(
  locale: ResolvedLocale,
  target: LocaleNavTarget,
  siteUrl: string | undefined,
  currentLocale: ResolvedLocale | undefined,
): string {
  // Domain-locale target → its own origin at root. Non-domain target rendered
  // ON a domain host (current locale is a domain locale — which only happens
  // with a parseable siteUrl) → absolute main-host base. Same-host otherwise →
  // relative prefix ('' for the default locale, '/<prefix>' for a secondary).
  const renderedOnDomainHost =
    currentLocale !== undefined && siteUrl !== undefined && localeOriginFor(currentLocale, siteUrl) !== null
  const mainHostBase = renderedOnDomainHost ? siteUrl.trim().replace(/\/+$/, '') : null
  const prefix =
    localeOriginFor(locale, siteUrl) ??
    (mainHostBase !== null ? `${mainHostBase}${locale.basePath}` : locale.basePath)
  const root = `${prefix}/`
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
      return `${prefix}${normalizedBase === '/' ? '' : normalizedBase}/${slug}`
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
 *
 * `siteUrl` gates absolute host-crossing hrefs (domain-locale links AND the
 * main-host back-links from a domain-locale render — see the module
 * docstring's matrix): pass `settings.siteUrl` from a published render; pass
 * `undefined` from the editor/entry preview to keep every link prefix-relative
 * (dev-safe).
 */
export function buildLocaleNav(input: {
  settings: SiteSettings
  localeCode?: string
  target: LocaleNavTarget
  siteUrl?: string
}): ResolvedLocaleNav | undefined {
  const locales = resolveSiteLocales(input.settings).filter((l) => l.published)
  if (locales.length < 2) return undefined

  const currentCode = input.localeCode ?? (locales.find((l) => l.isDefault)?.code ?? locales[0]!.code)
  // The current render locale drives the host-crossing decision in
  // `localeHref`: rendering ON a domain host makes main-host links absolute.
  const currentLocale = locales.find((l) => l.code === currentCode)

  const items: ResolvedLocaleNavItem[] = locales.map((locale) => ({
    code: locale.code,
    label: locale.label,
    href: localeHref(locale, input.target, input.siteUrl, currentLocale),
    isCurrent: locale.code === currentCode,
  }))

  return { current: currentCode, items }
}
