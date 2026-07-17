/**
 * Locale-aware public route resolution — Task 5 of the localization phase.
 *
 * Exercises `renderPublicResolution` (and, transitively, `resolvePublicRoute`)
 * against a fixture site with `settings.localization` configured: a default
 * `de` locale plus a secondary `en` locale (`pathPrefix: 'en'`). Follows the
 * fake-DB harness style of `publicRouterCache.test.ts` (SQL-text sniffing
 * over a plain async function), extended with slug/id-aware page lookups so
 * `getPublishedPageBySlug` / `getPublishedPageSnapshotById` /
 * `getLatestPublishedSiteSnapshot` — all built on the same `SnapshotQueryRow`
 * select shape — return the right page for each query.
 *
 * Every URL under test resolves to a page (single path segment after the
 * locale prefix is stripped), so no data-row queries are exercised here —
 * row-route secondary-locale resolution is implemented but only reachable via
 * `/table/slug`-shaped URLs, out of scope for these fixtures.
 */
import { beforeEach, describe, expect, it } from 'bun:test'
import type { DbClient, DbResult } from '../../../server/db'
import type { PublishedPageSnapshot } from '../../../server/repositories/publish'
import type { Page, SiteSettings } from '@core/page-tree'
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

/**
 * A site published with `de` as the default locale and `en` as a secondary,
 * published locale at `/en`. `pageAbout` has an explicit `en` slug
 * translation (`ueber-uns` → `about`); `pageContact` has none at all
 * (a genuinely untranslated page), so its `en` behaviour is governed by
 * `enFallback`.
 */
function makeLocaleSnapshot(enFallback: 'primary' | 'hide'): PublishedPageSnapshot {
  const pageAbout = textPage({
    id: 'page_about',
    slug: 'ueber-uns',
    title: 'About',
    localizations: { en: { slug: 'about' } },
  })
  const pageContact = textPage({ id: 'page_contact', slug: 'kontakt', title: 'Contact' })

  const settings: SiteSettings = {
    metaTitle: 'Test Site',
    shortcuts: {},
    localization: {
      defaultLocale: 'de',
      locales: [
        { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
        { code: 'en', label: 'English', pathPrefix: 'en', published: true, fallback: enFallback },
      ],
    },
  }

  return {
    cmsSnapshotVersion: 1,
    pageRowId: pageAbout.id,
    site: {
      id: 'site_1',
      name: 'Test Site',
      pages: [pageAbout, pageContact],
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

/**
 * Serves `getPublishedPageBySlug`, `getPublishedPageSnapshotById`, and
 * `getLatestPublishedSiteSnapshot` off the same in-memory page list — all
 * three share the `SnapshotQueryRow` select shape (`site_snapshots.site_json`
 * joined in), distinguished by their `where` predicate:
 *   - `data_rows.slug =`  → by-slug lookup (default-locale path lookup)
 *   - `data_rows.id =`    → by-id lookup (secondary-locale path lookup)
 *   - neither             → latest-published (locale settings + row routes)
 *
 * Row-route queries (`db.unsafe`, used by `getPublishedDataRowByRoute` /
 * `listPublishedDataRowsByRouteBase`) return empty — no fixture here has a
 * `/table/slug`-shaped route under test.
 */
function makeLocaleDb(snapshot: PublishedPageSnapshot | null): DbClient {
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
    _sql: string,
    _params?: unknown[],
  ): Promise<DbResult<Row>> => ({ rows: [], rowCount: 0 })

  handle.transaction = async <T>(cb: (tx: DbClient) => Promise<T>): Promise<T> =>
    cb(handle as unknown as DbClient)

  return handle as DbClient
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  resetForTests()
})

describe('locale-aware public route resolution', () => {
  it('serves the page at its translated slug under the locale prefix', async () => {
    const db = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/about'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('About content')
  })

  it('404s the primary slug under a locale prefix once a translated slug exists', async () => {
    const db = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/ueber-uns'))
    expect(res).toBeNull()
  })

  it('untranslated page: fallback "primary" serves the primary content at the locale URL', async () => {
    const db = makeLocaleDb(makeLocaleSnapshot('primary'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/kontakt'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('Contact content')
  })

  it('untranslated page: fallback "hide" 404s at the locale URL', async () => {
    const db = makeLocaleDb(makeLocaleSnapshot('hide'))
    const res = await renderPublicResolution(db, new URL('http://localhost/en/kontakt'))
    expect(res).toBeNull()
  })

  it('an unpublished locale prefix 404s (falls through to default-locale lookup, no match)', async () => {
    const db = makeLocaleDb(makeLocaleSnapshot('primary'))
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
    const db = makeLocaleDb(singleLangSnapshot)
    const res = await renderPublicResolution(db, new URL('http://localhost/about'))
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('About content')
  })
})
