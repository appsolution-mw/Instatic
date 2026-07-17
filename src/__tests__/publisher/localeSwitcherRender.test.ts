/**
 * localeSwitcherRender.test.ts — the publisher injects `_resolvedLocaleNav`
 * for a `base.locale-switcher` node and its render() emits a clean, JS-free
 * `<nav>` of per-locale links. The current locale renders as a non-link
 * `<span aria-current="true">`; a page hidden in a locale links that locale's
 * root; a single-locale site renders nothing.
 */
import { describe, it, expect } from 'bun:test'
import { renderNode, type RenderConfig } from '@core/publisher'
import { DEFAULT_SITE_SETTINGS, type SiteSettings } from '@core/page-tree'
import { LocaleSwitcherModule } from '@modules/base/locale-switcher'
import { makeRegistry, makePage, makeSite, makeAccumulators } from './helpers'

const registry = makeRegistry({ 'base.locale-switcher': LocaleSwitcherModule })

function localization(
  locales: Array<{ code: string; label: string; published?: boolean; fallback?: 'primary' | 'hide' }>,
): SiteSettings['localization'] {
  return {
    defaultLocale: locales[0]!.code,
    locales: locales.map((l) => ({
      code: l.code,
      label: l.label,
      published: l.published ?? true,
      fallback: l.fallback ?? 'primary',
    })),
  }
}

function renderSwitcher(input: {
  localization: SiteSettings['localization']
  localeCode?: string
  slug?: string
  pageLocalizations?: Record<string, unknown>
}): string {
  const page = makePage({ root: { moduleId: 'base.locale-switcher', props: {} } })
  page.slug = input.slug ?? 'about'
  if (input.pageLocalizations) page.localizations = input.pageLocalizations as never
  const site = makeSite({
    settings: { ...structuredClone(DEFAULT_SITE_SETTINGS), localization: input.localization },
  })
  const config: RenderConfig = {
    page,
    site,
    registry,
    breakpointId: undefined,
    localeCode: input.localeCode,
  }
  return renderNode('root', config, makeAccumulators())
}

describe('base.locale-switcher render', () => {
  it('renders nothing on a single-locale site', () => {
    expect(renderSwitcher({ localization: localization([{ code: 'en', label: 'English' }]) })).toBe('')
  })

  it('renders nothing when localization is absent', () => {
    const page = makePage({ root: { moduleId: 'base.locale-switcher', props: {} } })
    const site = makeSite()
    expect(renderNode('root', { page, site, registry, breakpointId: undefined }, makeAccumulators())).toBe('')
  })

  it('marks the default locale current and links the secondary (default render)', () => {
    const html = renderSwitcher({
      localization: localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch' },
      ]),
    })
    expect(html).toBe(
      '<nav aria-label="Languages">' +
        '<span aria-current="true" lang="en">English</span>' +
        '<a href="/de/about" hreflang="de" lang="de">Deutsch</a>' +
        '</nav>',
    )
  })

  it('marks the secondary locale current when rendering under it', () => {
    const html = renderSwitcher({
      localization: localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch' },
      ]),
      localeCode: 'de',
    })
    expect(html).toBe(
      '<nav aria-label="Languages">' +
        '<a href="/about" hreflang="en" lang="en">English</a>' +
        '<span aria-current="true" lang="de">Deutsch</span>' +
        '</nav>',
    )
  })

  it('uses the per-locale translated slug in the secondary href', () => {
    const html = renderSwitcher({
      localization: localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch' },
      ]),
      pageLocalizations: { de: { slug: 'ueber-uns' } },
    })
    expect(html).toContain('<a href="/de/ueber-uns" hreflang="de" lang="de">Deutsch</a>')
  })

  it('collapses the index slug to the locale root', () => {
    const html = renderSwitcher({
      localization: localization([
        { code: 'en', label: 'English' },
        { code: 'de', label: 'Deutsch' },
      ]),
      slug: 'index',
    })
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
