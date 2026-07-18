/**
 * Locale-aware public route resolution — Task 5 of the localization phase.
 *
 * Exercises `renderPublicResolution` (and, transitively, `resolvePublicRoute`)
 * against a fixture site with `settings.localization` configured: a default
 * `de` locale plus a secondary `en` locale (`pathPrefix: 'en'`). Follows the
 * fake-DB harness style of `publicRouterCache.test.ts` (SQL-text sniffing
 * over a plain async function), extended with:
 *
 *   - slug/id-aware page lookups, so `getPublishedPageBySlug` /
 *     `getPublishedPageSnapshotById` / `getLatestPublishedSiteSnapshot` — all
 *     built on the same `SnapshotQueryRow` select shape — return the right
 *     page for each query;
 *   - a published-row store served through `db.unsafe` for
 *     `getPublishedDataRowByRoute` (slug predicate present) and
 *     `listPublishedDataRowsByRouteBase` (route-base scan, counted so the
 *     per-publish-version memoization is observable).
 *
 * Renderers are locale-aware as of Task 6: a translated page's tree/SEO
 * overrides are now baked into the response (`localizePage` /
 * `localizedSeo`), `<html lang>` reflects the resolved locale, and hreflang
 * alternates are emitted when `settings.siteUrl` is set. The default-locale
 * path stays byte-identical to the pre-localization renderer — the tests
 * below cover both: primary-slug routing (unaffected) AND locale-aware
 * render output (translated text, `<html lang>`, hreflang links) for the
 * cases that carry it.
 */
import { beforeEach, describe, expect, it } from 'bun:test'
import type { DbClient, DbResult } from '../../../server/db'
import type { PublishedPageSnapshot } from '../../../server/repositories/publish'
import type { Page, RowLocalizations, SiteSettings } from '@core/page-tree'
import { renderPublicResolution } from '../../../server/publish/publicRouter'
import { resetForTests } from '../../../server/publish/renderCache'

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

function textPage(overrides: Partial<Page> & Pick<Page, 'id' | 'slug' | 'title'>): Page {
  return {
    rootNodeId: 'root',
    nodes: {
      root: { id: 'root', moduleId: 'base.body', props: {}, breakpointOverrides: {}, children: ['msg'] },
      msg: {
        id: 'msg',
        moduleId: 'base.text',
        props: { text: `${overrides.title} content`, tag: 'p' },
        breakpointOverrides: {},
        children: [],
      },
    },
    ...overrides,
  }
}

interface FixtureRow {
  rowId: string
  /** Primary (default-locale) slug — what the active version stores. */
  slug: string
  localizations?: RowLocalizations
}

/**
 * A site published with `de` as the default locale and `en` as a secondary,
 * published locale at `/en`:
 *
 *   - `pageAbout`   — explicit `en` slug translation (`ueber-uns` → `about`)
 *   - `pageBlog`    — content-only `en` translation (tree override, NO slug)
 *   - `pageContact` — no translation entry at all (genuinely untranslated)
 *   - an entry template for the `posts` table, so row routes render
 *
 * `enFallback` governs the untranslated page/row policy for `en`.
 */
function makeLocaleSnapshot(enFallback: 'primary' | 'hide', siteUrl?: string, enDomain?: string): PublishedPageSnapshot {
  const pageAbout = textPage({
    id: 'page_about',
    slug: 'ueber-uns',
    title: 'About',
    localizations: { en: { slug: 'about' } },
  })
  const pageBlog = textPage({
    id: 'page_blog',
    slug: 'blog',
    title: 'Blog',
    localizations: { en: { tree: { msg: { text: 'Blog EN content' } } } },
  })
  const pageContact = textPage({ id: 'page_contact', slug: 'kontakt', title: 'Contact' })
  const postsTemplate = textPage({
    id: 'page_posts_template',
    slug: 'posts-template',
    title: 'Posts template',
    template: { enabled: true, target: { kind: 'postTypes', tableSlugs: ['posts'] }, priority: 0 },
  })

  const settings: SiteSettings = {
    metaTitle: 'Test Site',
    shortcuts: {},
    ...(siteUrl ? { siteUrl } : {}),
    localization: {
      defaultLocale: 'de',
      locales: [
        { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
        { code: 'en', label: 'English', pathPrefix: 'en', published: true, fallback: enFallback, ...(enDomain ? { domain: enDomain } : {}) },
      ],
    },
  }

  return {
    cmsSnapshotVersion: 1,
    pageRowId: pageAbout.id,
    site: {
      id: 'site_1',
      name: 'Test Site',
      pages: [pageAbout, pageBlog, pageContact, postsTemplate],
      files: [],
      visualComponents: [],
      breakpoints: [{ id: 'desktop', label: 'Desktop', width: 1440, icon: 'monitor' }],
      settings,
      styleRules: {},
      createdAt: 1000,
      updatedAt: 2000,
    },
  }
}

// ---------------------------------------------------------------------------
// Fake DB
// ---------------------------------------------------------------------------

/** `PublishedDataRowQueryRow`-shaped record for one fixture row. */
function publishedRowQueryRow(r: FixtureRow): Record<string, unknown> {
  return {
    id: `v_${r.rowId}`,
    row_id: r.rowId,
    table_id: 'posts',
    table_slug: 'posts',
    table_kind: 'postType',
    table_route_base: '/posts',
    version_number: 1,
    cells_json: { title: r.slug, slug: r.slug },
    slug: r.slug,
    published_at: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    localizations_json: r.localizations ?? null,
  }
}

interface LocaleDb {
  db: DbClient
  /** How many times the route-base row scan (`listPublishedDataRowsByRouteBase`) ran. */
  scanCount: () => number
}

/**
 * Serves `getPublishedPageBySlug`, `getPublishedPageSnapshotById`, and
 * `getLatestPublishedSiteSnapshot` off the snapshot's page list — all three
 * share the `SnapshotQueryRow` select shape (`site_snapshots.site_json`
 * joined in), distinguished by their `where` predicate:
 *   - `data_rows.slug =`  → by-slug lookup (default-locale path lookup)
 *   - `data_rows.id =`    → by-id lookup (secondary-locale path lookup)
 *   - neither             → latest-published (locale settings + row routes)
 *
 * Row-route queries run through `db.unsafe`:
 *   - slug predicate present → `getPublishedDataRowByRoute`
 *   - route-base only        → `listPublishedDataRowsByRouteBase` (counted)
 */
function makeLocaleDb(snapshot: PublishedPageSnapshot | null, rows: FixtureRow[] = []): LocaleDb {
  let scans = 0

  const handle = async <Row extends Record<string, unknown> = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<DbResult<Row>> => {
    const sql = strings.reduce<string>((acc, s, i) => (i === 0 ? s : `${acc}$${i}${s}`), '')
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase()

    if (!normalized.includes('site_snapshots.site_json')) {
      return { rows: [], rowCount: 0 }
    }
    if (!snapshot) return { rows: [], rowCount: 0 }

    const row = (page: Page) => ({
      row_id: page.id,
      site_json: snapshot.site,
      runtime_assets_json: null,
      importmap_body: null,
      importmap_sha256: null,
    } as unknown as Row)

    if (normalized.includes('data_rows.slug =')) {
      const slug = values[0] as string
      const page = snapshot.site.pages.find((p) => p.slug === slug)
      return page ? { rows: [row(page)], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (normalized.includes('data_rows.id =')) {
      const id = values[0] as string
      const page = snapshot.site.pages.find((p) => p.id === id)
      return page ? { rows: [row(page)], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    // getLatestPublishedSiteSnapshot — no slug/id predicate.
    const page = snapshot.site.pages.find((p) => p.id === snapshot.pageRowId)!
    return { rows: [row(page)], rowCount: 1 }
  }

  handle.unsafe = async <Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<DbResult<Row>> => {
    if (!sql.includes('from data_rows')) return { rows: [], rowCount: 0 }
    if (sql.includes('data_row_versions.slug =')) {
      // getPublishedDataRowByRoute — [routeBase, rowSlug]
      const [base, slug] = params as [string, string]
      const match = base === '/posts' ? rows.find((r) => r.slug === slug) : undefined
      return match
        ? { rows: [publishedRowQueryRow(match) as unknown as Row], rowCount: 1 }
        : { rows: [], rowCount: 0 }
    }
    // listPublishedDataRowsByRouteBase — [routeBase]
    scans++
    const [base] = params as [string]
    const list = base === '/posts' ? rows.map((r) => publishedRowQueryRow(r) as unknown as Row) : []
    return { rows: list, rowCount: list.length }
  }

  handle.transaction = async <T>(cb: (tx: DbClient) => Promise<T>): Promise<T> =>
    cb(handle as unknown as DbClient)

  return { db: handle as DbClient, scanCount: () => scans }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  resetForTests()
})

describe('locale-aware public route resolution — pages', () => {
  it('serves the page at its translated slug under the locale prefix', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/about'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('About content')
  })

  it('404s the primary slug under a locale prefix once a translated slug exists', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/ueber-uns'))
    expect(res).toBeNull()
  })

  it('serves a content-only translation (tree override, no slug) at its primary slug — fallback "primary"', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/blog'))
    expect(res?.status).toBe(200)
    // Task 6: the tree override is baked into the response — translated text
    // renders, not the primary "Blog content".
    expect(await res!.text()).toContain('Blog EN content')
  })

  it('serves a content-only translation at its primary slug even under fallback "hide"', async () => {
    // The hide policy targets UNTRANSLATED content; an entry with tree/SEO
    // overrides but no slug override is translated — it must not 404.
    const { db } = makeLocaleDb(makeLocaleSnapshot('hide'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/blog'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('Blog EN content')
  })

  it('<html lang> reflects the resolved secondary locale', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/about'))
    expect(await res!.text()).toContain('<html lang="en">')
  })

  it('the default locale emits reciprocal, self-referencing hreflang alternates when siteUrl is set and 2+ locales are published', async () => {
    // Reciprocal hreflang (spec §5): the default page must declare its own
    // alternate AND every secondary locale's, so search engines that require
    // reciprocal pairs trust the annotation. `<html lang>` is unchanged.
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary', 'https://example.com'))
    const res = await renderPublicResolution(db, new URL('http://localhost/ueber-uns'))
    const html = await res!.text()
    expect(html).toContain('<html lang="de">')
    expect(html).toContain('<link rel="alternate" hreflang="de" href="https://example.com/ueber-uns">')
    expect(html).toContain('<link rel="alternate" hreflang="en" href="https://example.com/en/about">')
    expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://example.com/ueber-uns">')
  })

  it('the default locale stays byte-identical (no hreflang) when siteUrl is unset', async () => {
    // No siteUrl → no absolute origin to build alternates from → no localeMeta
    // at all for the default locale, exactly as before localization shipped.
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/ueber-uns'))
    const html = await res!.text()
    expect(html).toContain('<html lang="de">')
    expect(html).not.toContain('rel="alternate"')
  })

  it('emits hreflang alternates (including x-default) when siteUrl is set and 2+ locales are published', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary', 'https://example.com'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/about'))
    const html = await res!.text()
    expect(html).toContain('<link rel="alternate" hreflang="de" href="https://example.com/ueber-uns">')
    expect(html).toContain('<link rel="alternate" hreflang="en" href="https://example.com/en/about">')
    expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://example.com/ueber-uns">')
  })

  it('mixed domain+prefix config: the domain locale alternate is an absolute domain URL; x-default stays on the domain-free default host', async () => {
    // The `en` secondary carries a `domain` (example.co.uk) → its hreflang
    // alternate serves at that domain root (no `/en` prefix). The default `de`
    // locale is domain-free, so its own alternate + x-default stay on the main
    // siteUrl host. Serving still works via the dev prefix path.
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary', 'https://example.com', 'example.co.uk'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/about'))
    const html = await res!.text()
    expect(html).toContain('<link rel="alternate" hreflang="de" href="https://example.com/ueber-uns">')
    expect(html).toContain('<link rel="alternate" hreflang="en" href="https://example.co.uk/about">')
    expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://example.com/ueber-uns">')
  })

  it('untranslated page: fallback "primary" serves the primary content at the locale URL', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/kontakt'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('Contact content')
  })

  it('untranslated page: fallback "hide" 404s at the locale URL', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('hide'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/kontakt'))
    expect(res).toBeNull()
  })

  it('an unpublished locale prefix 404s (falls through to default-locale lookup, no match)', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/fr/about'))
    expect(res).toBeNull()
  })

  it('single-language site (no localization settings): default-locale lookup, unchanged', async () => {
    const singleLangSnapshot: PublishedPageSnapshot = {
      cmsSnapshotVersion: 1,
      pageRowId: 'page_about',
      site: {
        id: 'site_1',
        name: 'Test Site',
        pages: [textPage({ id: 'page_about', slug: 'about', title: 'About' })],
        files: [],
        visualComponents: [],
        breakpoints: [{ id: 'desktop', label: 'Desktop', width: 1440, icon: 'monitor' }],
        settings: { metaTitle: 'Test Site', shortcuts: {} },
        styleRules: {},
        createdAt: 1000,
        updatedAt: 2000,
      },
    }
    const { db } = makeLocaleDb(singleLangSnapshot)
    const res = await renderPublicResolution(db, new URL('http://localhost/about'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('About content')
  })
})

describe('locale-aware public route resolution — rows', () => {
  const cellsOnlyRow: FixtureRow = {
    rowId: 'row_cells',
    slug: 'cells-only',
    localizations: { en: { cells: { title: 'Cells Only EN' } } },
  }
  const renamedRow: FixtureRow = {
    rowId: 'row_renamed',
    slug: 'zweite-geschichte',
    localizations: { en: { slug: 'second-story' } },
  }
  const plainRow: FixtureRow = { rowId: 'row_plain', slug: 'plain-post' }

  it('serves a cells-only translation (no slug override) at its primary slug under fallback "hide"', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('hide'), [cellsOnlyRow])
    const res = await renderPublicResolution(db, new URL('http://localhost/en/posts/cells-only'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('Posts template content')
  })

  it('serves a row at its translated slug, and 404s its old primary slug', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'), [renamedRow])
    const translated = await renderPublicResolution(db, new URL('http://localhost/en/posts/second-story'))
    expect(translated?.status).toBe(200)
    const primary = await renderPublicResolution(db, new URL('http://localhost/en/posts/zweite-geschichte'))
    expect(primary).toBeNull()
  })

  it('untranslated row: fallback "primary" serves, fallback "hide" 404s', async () => {
    const served = await renderPublicResolution(
      makeLocaleDb(makeLocaleSnapshot('primary'), [plainRow]).db,
      new URL('http://localhost/en/posts/plain-post'),
    )
    expect(served?.status).toBe(200)

    resetForTests()
    const hidden = await renderPublicResolution(
      makeLocaleDb(makeLocaleSnapshot('hide'), [plainRow]).db,
      new URL('http://localhost/en/posts/plain-post'),
    )
    expect(hidden).toBeNull()
  })

  it('emits hreflang alternates (including x-default) on a row-rendered page when siteUrl is set and 2+ locales are published', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary', 'https://example.com'), [renamedRow])
    const res = await renderPublicResolution(db, new URL('http://localhost/en/posts/second-story'))
    const html = await res!.text()
    expect(html).toContain('<link rel="alternate" hreflang="de" href="https://example.com/posts/zweite-geschichte">')
    expect(html).toContain('<link rel="alternate" hreflang="en" href="https://example.com/en/posts/second-story">')
    expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://example.com/posts/zweite-geschichte">')
  })

  it('emits reciprocal, self-referencing hreflang alternates on a row-rendered page for the default locale when siteUrl is set', async () => {
    // Row counterpart to the page reciprocal-hreflang case (spec §5): the
    // default-locale row artefact declares its own alternate and the secondary
    // locale's, so the hreflang cluster is reciprocal.
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary', 'https://example.com'), [plainRow])
    const res = await renderPublicResolution(db, new URL('http://localhost/posts/plain-post'))
    expect(res?.status).toBe(200)
    const html = await res!.text()
    expect(html).toContain('<link rel="alternate" hreflang="de" href="https://example.com/posts/plain-post">')
    expect(html).toContain('<link rel="alternate" hreflang="en" href="https://example.com/en/posts/plain-post">')
    expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://example.com/posts/plain-post">')
  })

  it('emits no hreflang alternates on a row-rendered page for the default locale when siteUrl is unset (byte-identical invariant)', async () => {
    const { db } = makeLocaleDb(makeLocaleSnapshot('primary'), [plainRow])
    const res = await renderPublicResolution(db, new URL('http://localhost/posts/plain-post'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).not.toContain('rel="alternate"')
  })

  it('memoizes the route-base scan per publish version across row-route 404s', async () => {
    const { db, scanCount } = makeLocaleDb(makeLocaleSnapshot('primary'), [renamedRow])
    // 404s are never stored in the Layer B cache, so each request re-resolves —
    // but the route-base scan must only run once per publish version.
    expect(await renderPublicResolution(db, new URL('http://localhost/en/posts/nope'))).toBeNull()
    expect(await renderPublicResolution(db, new URL('http://localhost/en/posts/nope'))).toBeNull()
    expect(await renderPublicResolution(db, new URL('http://localhost/en/posts/also-nope'))).toBeNull()
    expect(scanCount()).toBe(1)
  })
})
