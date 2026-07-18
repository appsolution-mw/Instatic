/**
 * Domain-locale public routing — Phase 4 Task 2.
 *
 * Exercises `renderPublicResolution` / `renderNotFoundResponse` against a
 * fixture site whose `fr` locale carries a `domain` (`example.fr`). The router
 * resolves `{ locale, innerPath }` ONCE per request from `url.pathname` +
 * `url.hostname`, computes `qualifiedPath = locale.basePath + innerPath`, and
 * uses that path for BOTH the Layer-A artefact read and the Layer-B cache key.
 *
 * Coverage:
 *   - `Host: example.fr` `/about` serves the FRENCH artefact (Layer A) and the
 *     French live render (Layer B) even though the path has no `/fr` prefix.
 *   - cache isolation: `example.com/about` (default) and `example.fr/about`
 *     (domain) share a request pathname but map to distinct qualified keys —
 *     two entries, two bodies, no cross-eviction.
 *   - canonical 301: the main host's `/fr/x` prefix path 301s to the locale's
 *     own domain, query preserved; a dev host keeps serving the prefix path.
 *   - `Host: example.fr` 404 serves the French 404 artefact.
 *
 * The default-locale and prefix-only suites (`publicRouterLocale.test.ts`,
 * `publicRouterCache.test.ts`) stay green unmodified — this file only adds the
 * domain-host cases.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DbClient, DbResult } from '../../../server/db'
import type { PublishedPageSnapshot } from '../../../server/repositories/publish'
import type { Page, SiteSettings } from '@core/page-tree'
import { renderNotFoundResponse, renderPublicResolution } from '../../../server/publish/publicRouter'
import { getStats, resetForTests } from '../../../server/publish/renderCache'
import { getLatestSnapshotForVersion } from '../../../server/publish/publishedSnapshotCache'
import { getPublishVersion } from '../../../server/publish/publishState'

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
 * Default `de`, prefix `en`, and domain `fr` (`example.fr`). `pageAbout`
 * carries an `fr` content-only translation so it is reachable at its primary
 * slug (`/about`) on the domain host, and its localized text differs from the
 * default so the two hosts render observably different bodies.
 */
function makeDomainSnapshot(siteUrl?: string): PublishedPageSnapshot {
  const pageAbout = textPage({
    id: 'page_about',
    slug: 'about',
    title: 'About',
    localizations: { fr: { tree: { msg: { text: 'À propos FR' } } } },
  })
  const notFoundPage = textPage({
    id: 'page_nf',
    slug: 'not-found',
    title: 'Missing',
    template: { enabled: true, target: { kind: 'notFound' }, priority: 0 },
  })

  const settings: SiteSettings = {
    metaTitle: 'Test Site',
    shortcuts: {},
    ...(siteUrl ? { siteUrl } : {}),
    localization: {
      defaultLocale: 'de',
      locales: [
        { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
        { code: 'en', label: 'English', pathPrefix: 'en', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', domain: 'example.fr', published: true, fallback: 'primary' },
      ],
    },
  }

  return {
    cmsSnapshotVersion: 1,
    pageRowId: pageAbout.id,
    site: {
      id: 'site_1',
      name: 'Test Site',
      pages: [pageAbout, notFoundPage],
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
// Fake DB (SQL-text sniffing, mirrors publicRouterLocale.test.ts)
// ---------------------------------------------------------------------------

function makeDomainDb(snapshot: PublishedPageSnapshot | null): DbClient {
  const handle = async <Row extends Record<string, unknown> = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<DbResult<Row>> => {
    const sql = strings.reduce<string>((acc, s, i) => (i === 0 ? s : `${acc}$${i}${s}`), '')
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase()
    if (!normalized.includes('site_snapshots.site_json') || !snapshot) {
      return { rows: [], rowCount: 0 }
    }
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
    const latest = snapshot.site.pages.find((p) => p.id === snapshot.pageRowId)!
    return { rows: [row(latest)], rowCount: 1 }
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

/**
 * Warm the snapshot memo, mirroring how real traffic reaches domain routing:
 * the publish bake pre-warms the memo (and any prior request warms it), so the
 * DB-free `peek` in the router's fast path sees the locale settings. Without a
 * warm memo the very first request degrades to the default locale (documented,
 * self-healing) — these single-request tests prime it explicitly.
 */
async function warmMemo(db: DbClient): Promise<void> {
  await getLatestSnapshotForVersion(db, getPublishVersion())
}

describe('domain-locale routing — live render (Layer B)', () => {
  it('serves the French page at the domain host root (no /fr prefix in the URL)', async () => {
    const db = makeDomainDb(makeDomainSnapshot('https://example.com'))
    await warmMemo(db)
    const res = await renderPublicResolution(db, new URL('http://example.fr/about'))
    expect(res?.status).toBe(200)
    const html = await res!.text()
    expect(html).toContain('À propos FR')
    expect(html).toContain('<html lang="fr">')
  })

  it('the same pathname on two hosts yields distinct cache entries and bodies (no collision)', async () => {
    const db = makeDomainDb(makeDomainSnapshot('https://example.com'))

    const def = await renderPublicResolution(db, new URL('http://example.com/about'))
    const dom = await renderPublicResolution(db, new URL('http://example.fr/about'))
    const defHtml = await def!.text()
    const domHtml = await dom!.text()

    expect(defHtml).toContain('About content')
    expect(defHtml).toContain('<html lang="de">')
    expect(domHtml).toContain('À propos FR')
    expect(domHtml).toContain('<html lang="fr">')
    expect(getStats().size).toBe(2)

    // Re-request the default host — served from its own warm entry, the domain
    // entry never evicted it.
    const again = await renderPublicResolution(db, new URL('http://example.com/about'))
    expect(await again!.text()).toBe(defHtml)
    expect(getStats()).toMatchObject({ hits: 1, size: 2 })
  })
})

describe('domain-locale routing — canonical 301', () => {
  it('main-host prefix path 301s to the locale domain with the query preserved', async () => {
    const db = makeDomainDb(makeDomainSnapshot('https://example.com'))
    await warmMemo(db)
    const res = await renderPublicResolution(db, new URL('http://example.com/fr/about?ref=1'))
    expect(res?.status).toBe(301)
    expect(res?.headers.get('location')).toBe('https://example.fr/about?ref=1')
    // A redirect is never cached.
    expect(getStats()).toMatchObject({ size: 0 })
  })

  it('a dev host keeps serving the /fr prefix path (no redirect, no siteUrl match)', async () => {
    const db = makeDomainDb(makeDomainSnapshot('https://example.com'))
    const res = await renderPublicResolution(db, new URL('http://localhost/fr/about'))
    expect(res?.status).toBe(200)
    const html = await res!.text()
    expect(html).toContain('À propos FR')
    expect(html).toContain('<html lang="fr">')
  })

  it('no canonical 301 when siteUrl is unset (nothing identifies the main host)', async () => {
    const db = makeDomainDb(makeDomainSnapshot())
    const res = await renderPublicResolution(db, new URL('http://example.com/fr/about'))
    // Falls through to normal prefix serving.
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('À propos FR')
  })

  it('a mixed-case stored domain is lowercased in the redirect Location', async () => {
    // The persisted `locale.domain` is not guaranteed lowercase (every other
    // composer — localeOriginFor, matchDomainLocale — normalizes at its own
    // use site rather than trusting storage). The 301 compose site must do
    // the same instead of echoing the raw stored casing into the Location
    // header.
    const snapshot = makeDomainSnapshot('https://example.com')
    const fr = snapshot.site.settings.localization!.locales.find((l) => l.code === 'fr')!
    fr.domain = 'Example.FR'
    const db = makeDomainDb(snapshot)
    await warmMemo(db)
    const res = await renderPublicResolution(db, new URL('http://example.com/fr/about?ref=1'))
    expect(res?.status).toBe(301)
    expect(res?.headers.get('location')).toBe('https://example.fr/about?ref=1')
  })
})

describe('domain-locale routing — Layer A artefact + 404', () => {
  let uploadsDir: string

  beforeEach(async () => {
    uploadsDir = await mkdtemp(join(tmpdir(), 'instatic-domain-'))
    const slot = join(uploadsDir, 'published', 'a')
    await mkdir(join(slot, 'fr'), { recursive: true })
    await writeFile(join(slot, 'fr', 'about.html'), '<!DOCTYPE html><h1>baked FR about</h1>', 'utf-8')
    await writeFile(join(slot, 'fr', '404.html'), '<!DOCTYPE html><h1>baked FR 404</h1>', 'utf-8')
    await symlink('a', join(uploadsDir, 'published', 'current'))
  })

  afterEach(async () => {
    await rm(uploadsDir, { recursive: true, force: true })
  })

  it('serves the domain locale artefact from the qualified /fr/about path', async () => {
    const db = makeDomainDb(makeDomainSnapshot('https://example.com'))
    await warmMemo(db)
    const res = await renderPublicResolution(db, new URL('http://example.fr/about'), uploadsDir)
    expect(res?.status).toBe(200)
    expect(await res!.text()).toContain('baked FR about')
  })

  it('serves the domain locale 404 artefact for a miss on the domain host', async () => {
    const db = makeDomainDb(makeDomainSnapshot('https://example.com'))
    const url = new URL('http://example.fr/nonexistent')
    // Faithful to the dispatcher order: `tryServePublicRoute`
    // (`renderPublicResolution`) runs first and returns null for the miss,
    // warming the shared snapshot memo. `renderNotFoundResponse`'s Layer A
    // localized-404 read is DB-free (`peek`) and relies on that warm memo.
    expect(await renderPublicResolution(db, url, uploadsDir)).toBeNull()
    const res = await renderNotFoundResponse(db, url, uploadsDir)
    expect(res?.status).toBe(404)
    expect(await res!.text()).toContain('baked FR 404')
  })
})
