/**
 * localeSwitcherRender.test.ts — `buildLocaleNav` composes the per-locale nav
 * from the UNTRANSLATED primary page / row (never the overlaid page being
 * walked), and a `base.locale-switcher` node renders the injected
 * `RenderConfig.localeNav` as a clean, JS-free `<nav>` of per-locale links.
 * The current locale renders as a non-link `<span aria-current="true">`; a
 * page hidden in a locale links that locale's root; a single-locale site
 * renders nothing.
 */
import { describe, it, expect } from 'bun:test'
import { buildLocaleNav, renderNode, type RenderConfig, type ResolvedLocaleNav } from '@core/publisher'
import {
  DEFAULT_SITE_SETTINGS,
  localizePage,
  type Page,
  type SiteSettings,
} from '@core/page-tree'
import { LocaleSwitcherModule } from '@modules/base/locale-switcher'
import { makeRegistry, makePage, makeSite, makeAccumulators } from './helpers'

const registry = makeRegistry({ 'base.locale-switcher': LocaleSwitcherModule })

function localization(
  locales: Array<{ code: string; label: string; published?: boolean; fallback?: 'primary' | 'hide'; domain?: string }>,
): SiteSettings['localization'] {
  return {
    defaultLocale: locales[0]!.code,
    locales: locales.map((l) => ({
      code: l.code,
      label: l.label,
      published: l.published ?? true,
      fallback: l.fallback ?? 'primary',
      ...(l.domain ? { domain: l.domain } : {}),
    })),
  }
}

function settingsWith(loc: SiteSettings['localization']): SiteSettings {
  return { ...structuredClone(DEFAULT_SITE_SETTINGS), localization: loc }
}

const EN_DE = localization([
  { code: 'en', label: 'English' },
  { code: 'de', label: 'Deutsch' },
])

function switcherPage(input: { slug?: string; localizations?: Record<string, unknown> }): Page {
  const page = makePage({ root: { moduleId: 'base.locale-switcher', props: {} } })
  page.slug = input.slug ?? 'about'
  if (input.localizations) page.localizations = input.localizations as never
  return page
}

/**
 * Mirror the real pipeline: build the nav from the PRIMARY page, localize the
 * walked page for a secondary render, thread both into RenderConfig.
 */
function renderSwitcher(input: {
  localization: SiteSettings['localization']
  localeCode?: string
  slug?: string
  pageLocalizations?: Record<string, unknown>
}): string {
  const settings = settingsWith(input.localization)
  const primaryPage = switcherPage({ slug: input.slug, localizations: input.pageLocalizations })
  const localeNav = buildLocaleNav({
    settings,
    localeCode: input.localeCode,
    target: { kind: 'page', page: primaryPage },
  })
  const walkedPage = input.localeCode
    ? localizePage(primaryPage, input.localeCode, false)
    : primaryPage
  const site = makeSite({ settings })
  const config: RenderConfig = {
    page: walkedPage,
    site,
    registry,
    breakpointId: undefined,
    localeCode: input.localeCode,
    localeNav,
  }
  return renderNode('root', config, makeAccumulators())
}

describe('base.locale-switcher render', () => {
  it('renders nothing on a single-locale site', () => {
    expect(renderSwitcher({ localization: localization([{ code: 'en', label: 'English' }]) })).toBe('')
  })

  it('renders nothing when no localeNav was threaded (e.g. surfaces without locale context)', () => {
    const page = switcherPage({})
    const site = makeSite({ settings: settingsWith(EN_DE) })
    expect(renderNode('root', { page, site, registry, breakpointId: undefined }, makeAccumulators())).toBe('')
  })

  it('marks the default locale current and links the secondary (default render)', () => {
    const html = renderSwitcher({ localization: EN_DE })
    expect(html).toBe(
      '<nav aria-label="Languages">' +
        '<span aria-current="true" lang="en">English</span>' +
        '<a href="/de/about" hreflang="de" lang="de">Deutsch</a>' +
        '</nav>',
    )
  })

  it('marks the secondary locale current when rendering under it', () => {
    const html = renderSwitcher({ localization: EN_DE, localeCode: 'de' })
    expect(html).toBe(
      '<nav aria-label="Languages">' +
        '<a href="/about" hreflang="en" lang="en">English</a>' +
        '<span aria-current="true" lang="de">Deutsch</span>' +
        '</nav>',
    )
  })

  it('uses the per-locale translated slug in the secondary href', () => {
    const html = renderSwitcher({
      localization: EN_DE,
      pageLocalizations: { de: { slug: 'ueber-uns' } },
    })
    expect(html).toContain('<a href="/de/ueber-uns" hreflang="de" lang="de">Deutsch</a>')
  })

  it('REGRESSION: on a secondary render with a translated slug, the default link is the PRIMARY path', () => {
    // The walked page's slug is already localized ('ueber-uns') — the nav must
    // come from the primary page, or the en link would be /ueber-uns (404).
    const html = renderSwitcher({
      localization: EN_DE,
      localeCode: 'de',
      pageLocalizations: { de: { slug: 'ueber-uns' } },
    })
    expect(html).toContain('<a href="/about" hreflang="en" lang="en">English</a>')
    expect(html).toContain('<span aria-current="true" lang="de">Deutsch</span>')
    expect(html).not.toContain('href="/ueber-uns"')
  })

  it('REGRESSION: secondary render of a translated index page links the default root', () => {
    const html = renderSwitcher({
      localization: EN_DE,
      localeCode: 'de',
      slug: 'index',
      pageLocalizations: { de: { slug: 'willkommen' } },
    })
    expect(html).toContain('<a href="/" hreflang="en" lang="en">English</a>')
    expect(html).toContain('<span aria-current="true" lang="de">Deutsch</span>')
  })

  it('secondary render links other secondaries through their translated slugs', () => {
    const html = renderSwitcher({
      localization: localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch' },
        { code: 'fr', label: 'Français' },
      ]),
      localeCode: 'de',
      pageLocalizations: { de: { slug: 'ueber-uns' }, fr: { slug: 'a-propos' } },
    })
    expect(html).toContain('<a href="/about" hreflang="en" lang="en">English</a>')
    expect(html).toContain('<a href="/fr/a-propos" hreflang="fr" lang="fr">Français</a>')
    expect(html).toContain('<span aria-current="true" lang="de">Deutsch</span>')
  })

  it('collapses the index slug to the locale root', () => {
    const html = renderSwitcher({ localization: EN_DE, slug: 'index' })
    expect(html).toContain('<span aria-current="true" lang="en">English</span>')
    expect(html).toContain('<a href="/de/" hreflang="de" lang="de">Deutsch</a>')
  })

  it('links the locale root for a page hidden in that locale', () => {
    const html = renderSwitcher({
      localization: localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch', fallback: 'hide' },
      ]),
    })
    // No `de` translation on the page + fallback:'hide' → link the locale root,
    // not a per-page URL the router would 404 on.
    expect(html).toContain('<a href="/de/" hreflang="de" lang="de">Deutsch</a>')
  })

  it('links the hidden locale page when a translation exists', () => {
    const html = renderSwitcher({
      localization: localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch', fallback: 'hide' },
      ]),
      pageLocalizations: { de: { slug: 'ueber-uns' } },
    })
    expect(html).toContain('<a href="/de/ueber-uns" hreflang="de" lang="de">Deutsch</a>')
  })

  it('excludes an unpublished locale from the nav', () => {
    const html = renderSwitcher({
      localization: localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch' },
        { code: 'fr', label: 'Français', published: false },
      ]),
    })
    expect(html).not.toContain('Français')
    expect(html).toContain('Deutsch')
  })
})

describe('buildLocaleNav — row and roots targets', () => {
  const settings = settingsWith(EN_DE)

  function hrefs(nav: ResolvedLocaleNav | undefined): Record<string, string> {
    return Object.fromEntries((nav?.items ?? []).map((i) => [i.code, i.href]))
  }

  it('row target composes basePath + routeBase + localized slug', () => {
    const nav = buildLocaleNav({
      settings,
      localeCode: 'de',
      target: {
        kind: 'row',
        routeBase: '/posts',
        slug: 'hello-world',
        localizations: { de: { slug: 'hallo-welt' } },
      },
    })
    expect(nav?.current).toBe('de')
    expect(hrefs(nav)).toEqual({ en: '/posts/hello-world', de: '/de/posts/hallo-welt' })
  })

  it('row target falls back to the primary slug without an override', () => {
    const nav = buildLocaleNav({
      settings,
      target: { kind: 'row', routeBase: '/posts', slug: 'hello-world' },
    })
    expect(hrefs(nav)).toEqual({ en: '/posts/hello-world', de: '/de/posts/hello-world' })
  })

  it('row target links the locale root when hidden and untranslated', () => {
    const nav = buildLocaleNav({
      settings: settingsWith(localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch', fallback: 'hide' },
      ])),
      target: { kind: 'row', routeBase: '/posts', slug: 'hello-world' },
    })
    expect(hrefs(nav)).toEqual({ en: '/posts/hello-world', de: '/de/' })
  })

  it('roots target links every locale root (404 template)', () => {
    const nav = buildLocaleNav({ settings, localeCode: 'de', target: { kind: 'roots' } })
    expect(hrefs(nav)).toEqual({ en: '/', de: '/de/' })
  })
})

describe('buildLocaleNav — domain locale hrefs (absolute vs prefix-relative)', () => {
  const domainSettings = settingsWith(localization([
    { code: 'en', label: 'English' },
    { code: 'de', label: 'Deutsch', domain: 'example.de' },
  ]))
  const page = switcherPage({ slug: 'about' })

  function hrefs(nav: ResolvedLocaleNav | undefined): Record<string, string> {
    return Object.fromEntries((nav?.items ?? []).map((i) => [i.code, i.href]))
  }

  it('with siteUrl → domain locale link is absolute at its host root, prefix locale stays relative', () => {
    const nav = buildLocaleNav({
      settings: domainSettings,
      target: { kind: 'page', page },
      siteUrl: 'https://example.com',
    })
    expect(hrefs(nav)).toEqual({ en: '/about', de: 'https://example.de/about' })
  })

  it('domain index page collapses to the absolute domain root', () => {
    const nav = buildLocaleNav({
      settings: domainSettings,
      target: { kind: 'page', page: switcherPage({ slug: 'index' }) },
      siteUrl: 'https://example.com',
    })
    expect(hrefs(nav)).toEqual({ en: '/', de: 'https://example.de/' })
  })

  it('domain row link drops the basePath and serves routeBase at the domain root', () => {
    const nav = buildLocaleNav({
      settings: domainSettings,
      target: { kind: 'row', routeBase: '/posts', slug: 'hello' },
      siteUrl: 'https://example.com',
    })
    expect(hrefs(nav)).toEqual({ en: '/posts/hello', de: 'https://example.de/posts/hello' })
  })

  it('WITHOUT siteUrl (preview / dev) → domain locale keeps a prefix-relative href', () => {
    const nav = buildLocaleNav({ settings: domainSettings, target: { kind: 'page', page } })
    expect(hrefs(nav)).toEqual({ en: '/about', de: '/de/about' })
  })

  it('rendering ON the domain host → main-host links are ABSOLUTE back to siteUrl', () => {
    // Current locale is the domain locale (render served from example.de): a
    // relative /about would resolve against example.de, where the router
    // host-matches de first → wrong locale. The en link must cross hosts.
    const nav = buildLocaleNav({
      settings: domainSettings,
      localeCode: 'de',
      target: { kind: 'page', page },
      siteUrl: 'https://example.com',
    })
    expect(hrefs(nav)).toEqual({ en: 'https://example.com/about', de: 'https://example.de/about' })
    expect(nav?.current).toBe('de')
  })

  it('domain-host render: main-host back-link trims trailing slashes off siteUrl and keeps the basePath of prefix locales', () => {
    const threeLocales = settingsWith(localization([
      { code: 'en', label: 'English' },
      { code: 'de', label: 'Deutsch', domain: 'example.de' },
      { code: 'fr', label: 'Français' },
    ]))
    const nav = buildLocaleNav({
      settings: threeLocales,
      localeCode: 'de',
      target: { kind: 'page', page },
      siteUrl: 'https://example.com/',
    })
    expect(hrefs(nav)).toEqual({
      en: 'https://example.com/about',
      de: 'https://example.de/about',
      fr: 'https://example.com/fr/about',
    })
  })

  it('domain-host render of a row target → absolute main-host row URLs', () => {
    const nav = buildLocaleNav({
      settings: domainSettings,
      localeCode: 'de',
      target: { kind: 'row', routeBase: '/posts', slug: 'hello' },
      siteUrl: 'https://example.com',
    })
    expect(hrefs(nav)).toEqual({
      en: 'https://example.com/posts/hello',
      de: 'https://example.de/posts/hello',
    })
  })

  it('domain-host render WITHOUT siteUrl falls back to relative (config cannot serve domains anyway)', () => {
    // No siteUrl → localeOriginFor is null for every locale, so nothing is
    // "on a domain host" and all hrefs stay prefix-relative (dev-safe).
    const nav = buildLocaleNav({ settings: domainSettings, localeCode: 'de', target: { kind: 'page', page } })
    expect(hrefs(nav)).toEqual({ en: '/about', de: '/de/about' })
  })

  it('renders the absolute main-host back-link in the switcher <a> on a domain-host render', () => {
    const settings = domainSettings
    const localeNav = buildLocaleNav({
      settings,
      localeCode: 'de',
      target: { kind: 'page', page },
      siteUrl: 'https://example.com',
    })
    const site = makeSite({ settings })
    const walkedPage = localizePage(page, 'de', false)
    const config: RenderConfig = { page: walkedPage, site, registry, breakpointId: undefined, localeCode: 'de', localeNav }
    const html = renderNode('root', config, makeAccumulators())
    expect(html).toContain('<a href="https://example.com/about" hreflang="en" lang="en">English</a>')
    expect(html).toContain('<span aria-current="true" lang="de">Deutsch</span>')
  })

  it('renders the absolute domain href in the switcher <a>, current <span> unaffected', () => {
    const settings = domainSettings
    const localeNav = buildLocaleNav({ settings, target: { kind: 'page', page }, siteUrl: 'https://example.com' })
    const site = makeSite({ settings })
    const config: RenderConfig = { page, site, registry, breakpointId: undefined, localeNav }
    const html = renderNode('root', config, makeAccumulators())
    expect(html).toContain('<span aria-current="true" lang="en">English</span>')
    expect(html).toContain('<a href="https://example.de/about" hreflang="de" lang="de">Deutsch</a>')
  })
})
