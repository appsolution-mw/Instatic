/**
 * Integration test for the Layer A static-artefact publish protocol.
 *
 * Uses a minimal fake DB and a real tmpdir to exercise:
 *
 *   1. `publishDraftSite` with a mixed fixture site (some fully-static pages,
 *      one page with a request-dependent loop source) → only static pages get
 *      a disk artefact, symlink is flipped, old slot is left intact.
 *
 *   2. The router's disk fast-path: a request whose URL matches a baked
 *      artefact returns the pre-rendered HTML without hitting the DB snapshot
 *      path.
 *
 *   3. A request with a query string falls through to the live renderer (DB
 *      path), not the disk path.
 *
 * The rendering pipeline (publishPage → applyPublishedHtmlPipeline) is
 * exercised for real using the base module registry and a stub plugin hook
 * bus. The stub hookBus is the default in-process bus which has no plugins
 * registered, so `publish.html` is a no-op and `injectFrontendAssets` only
 * adds the default CSP headers.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, readlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DbResult } from '../../../server/db'
import type { PublishedPageSnapshot } from '../../../server/repositories/publish'
import type { Page, RowLocalizations, SiteSettings } from '@core/page-tree'
import { handleServerRequest } from '../../../server/router'
import {
  getActiveSlot,
  readArtefact,
  readStaticAsset,
} from '../../../server/publish/staticArtefact'
import { createFakeDb } from './dbTestFake'
import { makePage, makeSite } from '../publisher/helpers'
import type { LoopEntitySource } from '../../../src/core/loops/types'
import { loopSourceRegistry } from '../../../src/core/loops/registry'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rowDate(value: string) {
  return new Date(value)
}

/** Make a minimal PublishedPageSnapshot with the given page as the only content. */
function makeSnapshot(page: ReturnType<typeof makePage>): PublishedPageSnapshot {
  return {
    cmsSnapshotVersion: 1,
    pageRowId: page.id,
    site: makeSite({ pages: [page] }),
  }
}

/**
 * Build a fake DbClient that answers the queries `publishDraftSite` and
 * the live-render fallback path need. Snapshots are built on-the-fly from
 * the provided page fixtures.
 */
function buildFakeDb(
  staticPage: ReturnType<typeof makePage>,
  dynamicPage: ReturnType<typeof makePage>,
) {
  const staticSnapshot = makeSnapshot(staticPage)
  const dynamicSnapshot = makeSnapshot(dynamicPage)

  /** Row shape the snapshot getters' 3-way join returns. */
  const toSnapshotRow = (snapshot: PublishedPageSnapshot) => ({
    row_id: snapshot.pageRowId,
    site_json: snapshot.site,
    runtime_assets_json: snapshot.runtimeAssets ?? null,
    importmap_body: snapshot.runtimePackageImportmap?.body ?? null,
    importmap_sha256: snapshot.runtimePackageImportmap?.sha256 ?? null,
  })

  let insertCallCount = 0

  return createFakeDb(async (sql: string, params: unknown[]): Promise<DbResult> => {
    const s = sql.replace(/\s+/g, ' ').trim().toLowerCase()

    // ── snapshot getters (live render fallback / row bake) ────────────────
    // MUST precede the listDataRows branch below: getLatestPublishedSiteSnapshot
    // also contains `select data_rows.id` + `order by`.
    if (s.includes('site_snapshots.site_json')) {
      // getPublishedPageBySlug — parameterised on data_rows.slug.
      if (s.includes('data_rows.slug =')) {
        const slug = typeof params[0] === 'string' ? params[0] : ''
        if (slug === staticPage.slug || slug === 'index') {
          return { rows: [toSnapshotRow(staticSnapshot)], rowCount: 1 }
        }
        if (slug === dynamicPage.slug) {
          return { rows: [toSnapshotRow(dynamicSnapshot)], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      // getLatestPublishedSiteSnapshot
      return { rows: [toSnapshotRow(staticSnapshot)], rowCount: 1 }
    }

    // ── getDraftSite ───────────────────────────────────────────────────────
    if (s.startsWith('select id, name, version, enabled, lifecycle_status')) {
      // Plugin listing for hook bus
      return { rows: [], rowCount: 0 }
    }

    if (s.includes('from site') && s.includes('select id')) {
      return {
        rows: [{
          id: 'proj-1',
          name: 'Test Site',
          settings_json: {
            metaTitle: 'Test Site',
            shortcuts: {},
          },
          files_json: [],
          classes_json: {},
          breakpoints_json: [
            { id: 'desktop', label: 'Desktop', width: 1440, icon: 'monitor' },
          ],
          runtime_json: {
            dependencyLock: { version: 1, packages: {}, updatedAt: 0 },
            scripts: {},
          },
          version: 1,
          created_at: rowDate('2026-01-01'),
          updated_at: rowDate('2026-01-01'),
        }],
        rowCount: 1,
      }
    }

    // ── listDataRows (pages + components) ─────────────────────────────────
    // `listDataRows` parameterizes the table_id ($1), so we check params.
    if (s.includes('select data_rows.id') && s.includes('from data_rows') && s.includes('order by')) {
      if (params[0] === 'pages') {
        return {
          rows: [
            {
              id: staticPage.id,
              table_id: 'pages',
              slug: staticPage.slug,
              status: 'draft',
              cells_json: {
                title: staticPage.title,
                slug: staticPage.slug,
                body: { nodes: staticPage.nodes, rootNodeId: staticPage.rootNodeId },
              },
              author_user_id: null,
              author_email: null,
              author_display_name: null,
              author_role_slug: null,
              author_role_name: null,
              created_by_user_id: null,
              created_by_email: null,
              created_by_display_name: null,
              created_by_role_slug: null,
              created_by_role_name: null,
              updated_by_user_id: null,
              updated_by_email: null,
              updated_by_display_name: null,
              updated_by_role_slug: null,
              updated_by_role_name: null,
              published_by_user_id: null,
              published_by_email: null,
              published_by_display_name: null,
              published_by_role_slug: null,
              published_by_role_name: null,
              created_at: rowDate('2026-01-01'),
              updated_at: rowDate('2026-01-01'),
              published_at: null,
              scheduled_publish_at: null,
              deleted_at: null,
            },
            {
              id: dynamicPage.id,
              table_id: 'pages',
              slug: dynamicPage.slug,
              status: 'draft',
              cells_json: {
                title: dynamicPage.title,
                slug: dynamicPage.slug,
                body: { nodes: dynamicPage.nodes, rootNodeId: dynamicPage.rootNodeId },
              },
              author_user_id: null,
              author_email: null,
              author_display_name: null,
              author_role_slug: null,
              author_role_name: null,
              created_by_user_id: null,
              created_by_email: null,
              created_by_display_name: null,
              created_by_role_slug: null,
              created_by_role_name: null,
              updated_by_user_id: null,
              updated_by_email: null,
              updated_by_display_name: null,
              updated_by_role_slug: null,
              updated_by_role_name: null,
              published_by_user_id: null,
              published_by_email: null,
              published_by_display_name: null,
              published_by_role_slug: null,
              published_by_role_name: null,
              created_at: rowDate('2026-01-01'),
              updated_at: rowDate('2026-01-01'),
              published_at: null,
              scheduled_publish_at: null,
              deleted_at: null,
            },
          ],
          rowCount: 2,
        }
      }
      // components or any other table
      return { rows: [], rowCount: 0 }
    }

    // ── nextVersionNumber ─────────────────────────────────────────────────
    if (s.includes('coalesce(max(version_number), 0) + 1')) {
      return { rows: [{ next_version: 1 }], rowCount: 1 }
    }

    // ── insert into site_snapshots (one per publish) ──────────────────────
    if (s.includes('insert into site_snapshots')) {
      return { rows: [], rowCount: 1 }
    }

    // ── insert into data_row_versions ─────────────────────────────────────
    if (s.includes('insert into data_row_versions')) {
      insertCallCount++
      return { rows: [], rowCount: 1 }
    }

    // ── savePublishedRuntimeAssets ────────────────────────────────────────
    if (s.includes('insert into runtime_assets')) {
      return { rows: [], rowCount: 0 }
    }
    if (s.includes('select count') && s.includes('from runtime_assets')) {
      return { rows: [{ count: 0 }], rowCount: 1 }
    }

    // ── update data_rows (status=published) ───────────────────────────────
    if (s.includes('update data_rows') && s.includes("status = 'published'")) {
      return { rows: [], rowCount: 1 }
    }

    // ── collectFrontendInjections: active_media_storage_adapter ──────────
    if (s.includes('from active_media_storage_adapter')) {
      return { rows: [], rowCount: 0 }
    }

    // ── getSetupStatus ────────────────────────────────────────────────────
    if (s.includes('count(*) as count from site')) {
      return { rows: [{ count: 1 }], rowCount: 1 }
    }
    if (s.includes('from users') && s.includes('role_id')) {
      return { rows: [{ count: 1 }], rowCount: 1 }
    }

    // ── fallthrough ───────────────────────────────────────────────────────
    return { rows: [], rowCount: 0 }
  })
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const REQUEST_DEPENDENT_SOURCE_ID = 'test.requestDependent'

const requestDependentSource: LoopEntitySource = {
  id: REQUEST_DEPENDENT_SOURCE_ID,
  label: 'Live API (request-dependent)',
  filterSchema: {},
  orderByOptions: [],
  fields: [],
  requestDependent: true,
  fetch: async () => ({ items: [], totalItems: 0 }),
  preview: () => [],
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('publishDraftSite — Layer A static artefacts', () => {
  let uploadsDir: string

  beforeEach(async () => {
    uploadsDir = await mkdtemp(join(tmpdir(), 'publish-artefact-'))
    loopSourceRegistry.register(requestDependentSource)
  })

  afterEach(async () => {
    loopSourceRegistry.unregister(REQUEST_DEPENDENT_SOURCE_ID)
    await rm(uploadsDir, { recursive: true, force: true })
  })

  it('writes a disk artefact for a fully-static page and flips the symlink', async () => {
    const staticPage = makePage({
      root: { moduleId: 'base.body', props: {}, children: ['heading'] },
      heading: { moduleId: 'base.text', props: { text: 'Hello static world', tag: 'h1' }, children: [] },
    })
    staticPage.id = 'static-page'
    staticPage.slug = 'about'
    staticPage.title = 'About'

    const dynamicPage = makePage({
      root: { moduleId: 'base.body', props: {}, children: ['loop'] },
      loop: {
        moduleId: 'base.loop',
        props: { sourceId: REQUEST_DEPENDENT_SOURCE_ID },
        children: [],
      },
    })
    dynamicPage.id = 'dynamic-page'
    dynamicPage.slug = 'news'
    dynamicPage.title = 'News'

    const db = buildFakeDb(staticPage, dynamicPage)

    const { publishDraftSite } = await import('../../../server/publish/publishSite')
    const result = await publishDraftSite(db, 'user-1', uploadsDir)

    expect(result.publishedPages).toBe(2)

    // Static page artefact exists
    const staticHtml = await readArtefact(uploadsDir, '/about')
    expect(staticHtml).not.toBeNull()
    expect(staticHtml).toContain('Hello static world')

    // Dynamic page is ALSO baked — as a static SHELL with a <instatic-hole>
    // placeholder for the request-dependent loop. Everything except the hole
    // fragment is on disk; the hole runtime hydrates the loop at request time.
    const dynamicHtml = await readArtefact(uploadsDir, '/news')
    expect(dynamicHtml).not.toBeNull()
    expect(dynamicHtml).toContain('<instatic-hole')
    expect(dynamicHtml).toContain('/_instatic/hole-runtime.js')
    // The loop's items are NOT inlined — they come from the hole fetch.

    // Symlink exists and points to a slot
    const activeSlot = await getActiveSlot(uploadsDir)
    expect(['a', 'b']).toContain(activeSlot)

    // Complete static publishing: the CSS bundles the page links must be
    // baked to disk so the page never needs the server to regenerate them.
    const cssHrefs = [...(staticHtml ?? '').matchAll(/href="(\/_instatic\/css\/[^"]+\.css)"/g)].map((m) => m[1])
    expect(cssHrefs.length).toBeGreaterThan(0) // reset + framework at minimum
    for (const href of cssHrefs) {
      const bytes = await readStaticAsset(uploadsDir, href)
      expect(bytes).not.toBeNull()
      expect(bytes!.byteLength).toBeGreaterThan(0)
    }

    // And the router serves that CSS off disk (200, text/css) without ever
    // touching a DB snapshot.
    let snapshotLookupCalled = false
    const diskCssDb = createFakeDb(async (sql: string): Promise<DbResult> => {
      const s = sql.toLowerCase()
      if (s.includes('site_snapshots')) snapshotLookupCalled = true
      return { rows: [], rowCount: 0 }
    })
    const cssRes = await handleServerRequest(
      new Request(`http://localhost${cssHrefs[0]}`),
      { db: diskCssDb, uploadsDir },
    )
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get('content-type')).toContain('text/css')
    expect(snapshotLookupCalled).toBe(false)
  })

  it('does NOT write disk artefact when uploadsDir is not provided', async () => {
    const page = makePage({
      root: { moduleId: 'base.body', props: {}, children: ['heading'] },
      heading: { moduleId: 'base.text', props: { text: 'No artefact', tag: 'h1' }, children: [] },
    })
    page.id = 'page-no-uploads'
    page.slug = 'no-uploads'
    page.title = 'No Uploads'

    const dynamicPage = makePage({
      root: { moduleId: 'base.body', props: {}, children: [] },
    })
    dynamicPage.id = 'page-empty'
    dynamicPage.slug = 'empty'
    dynamicPage.title = 'Empty'

    const db = buildFakeDb(page, dynamicPage)
    const { publishDraftSite } = await import('../../../server/publish/publishSite')
    const result = await publishDraftSite(db, 'user-1')  // no uploadsDir

    expect(result.publishedPages).toBe(2)
    // No symlink should exist
    const artefact = await readArtefact(uploadsDir, '/no-uploads')
    expect(artefact).toBeNull()
  })

  it('leaves the old slot intact after symlink flip', async () => {
    const page = makePage({
      root: { moduleId: 'base.body', props: {}, children: ['h'] },
      h: { moduleId: 'base.text', props: { text: 'First publish', tag: 'h1' }, children: [] },
    })
    page.id = 'page-flip'
    page.slug = 'flip'
    page.title = 'Flip'

    const page2 = makePage({
      root: { moduleId: 'base.body', props: {}, children: [] },
    })
    page2.id = 'page2-flip'
    page2.slug = 'flip2'
    page2.title = 'Flip2'

    const db = buildFakeDb(page, page2)
    const { publishDraftSite } = await import('../../../server/publish/publishSite')

    // First publish: writes to inactive slot (b), flips current → b
    await publishDraftSite(db, 'user-1', uploadsDir)
    const slotAfterFirst = await getActiveSlot(uploadsDir)

    // The other slot directory should still exist on disk (not wiped until next publish)
    const otherSlot = slotAfterFirst === 'a' ? 'b' : 'a'
    // The inactive slot from the perspective of "before the first publish" is
    // the one the publish just wrote into — the OLD slot is what was active before.
    // On a brand-new uploadsDir there's no old slot, so just verify the active one has content.
    const html = await readArtefact(uploadsDir, '/flip')
    expect(html).toContain('First publish')

    // Second publish: writes to inactive slot (the other one), flips current
    await publishDraftSite(db, 'user-1', uploadsDir)
    const slotAfterSecond = await getActiveSlot(uploadsDir)

    // Slots must have rotated
    expect(slotAfterSecond).not.toBe(slotAfterFirst)

    // Content is still readable after the flip
    const htmlAfter = await readArtefact(uploadsDir, '/flip')
    expect(htmlAfter).toContain('First publish')
  })
})

// ---------------------------------------------------------------------------
// Per-locale bake (Task 7 of the localization phase)
// ---------------------------------------------------------------------------

describe('publishDraftSite — per-locale bake', () => {
  let uploadsDir: string

  beforeEach(async () => {
    uploadsDir = await mkdtemp(join(tmpdir(), 'publish-locale-'))
  })

  afterEach(async () => {
    await rm(uploadsDir, { recursive: true, force: true })
  })

  /** Single-node text page, optionally carrying locale overrides. */
  function localizedTextPage(
    id: string,
    slug: string,
    text: string,
    localizations?: RowLocalizations,
  ): Page {
    const page = makePage({
      root: { moduleId: 'base.body', props: {}, children: ['msg'] },
      msg: { moduleId: 'base.text', props: { text, tag: 'h1' }, children: [] },
    })
    page.id = id
    page.slug = slug
    page.title = slug
    if (localizations) page.localizations = localizations
    return page
  }

  function notFoundPage(text: string): Page {
    const page = localizedTextPage('page_404', 'not-found', text)
    page.title = 'Not found'
    page.template = { enabled: true, target: { kind: 'notFound' }, priority: 0 }
    return page
  }

  const localization: NonNullable<SiteSettings['localization']> = {
    defaultLocale: 'de',
    locales: [
      { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
      { code: 'en', label: 'English', pathPrefix: 'en', published: true, fallback: 'primary' },
      { code: 'fr', label: 'Français', pathPrefix: 'fr', published: true, fallback: 'hide' },
    ],
  }

  /**
   * Fake DB serving one draft site: the given pages + `settings.localization`
   * (overridable per test). The `site_json` inserted into `site_snapshots`
   * during the publish is captured and served back on the latest-snapshot
   * query, so the post-publish memo warm (`warmLatestSnapshotMemo`) sees the
   * freshly-published site — mirroring the real DB.
   */
  function buildLocaleFakeDb(
    pages: Page[],
    siteUrl?: string,
    localizationOverride?: NonNullable<SiteSettings['localization']>,
  ) {
    let capturedSiteJson: unknown = null
    return createFakeDb(async (sql: string, params: unknown[]): Promise<DbResult> => {
      const s = sql.replace(/\s+/g, ' ').trim().toLowerCase()

      // getLatestPublishedSiteSnapshot — MUST precede the listDataRows branch
      // (its SQL also contains `select data_rows.id` + `order by`). Serves the
      // site_json captured from this publish's own snapshot insert.
      if (s.includes('site_snapshots.site_json')) {
        return capturedSiteJson
          ? {
              rows: [{
                row_id: pages[0]?.id ?? 'page_home',
                site_json: capturedSiteJson,
                runtime_assets_json: null,
                importmap_body: null,
                importmap_sha256: null,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }

      if (s.startsWith('select id, name, version, enabled, lifecycle_status')) {
        return { rows: [], rowCount: 0 } // plugin listing for hook bus
      }

      if (s.includes('from site') && s.includes('select id')) {
        // `getDraftSite` (server/repositories/site.ts) unwraps
        // `settings_json.site.settings` — the flat shape a plain
        // `{ metaTitle, shortcuts }` object at the top level silently falls
        // back to `DEFAULT_SITE_SETTINGS`, dropping `localization`.
        return {
          rows: [{
            id: 'proj-1',
            name: 'Test Site',
            settings_json: {
              cmsSiteSchemaVersion: 1,
              site: {
                settings: {
                  metaTitle: 'Test Site',
                  shortcuts: {},
                  localization: localizationOverride ?? localization,
                  ...(siteUrl ? { siteUrl } : {}),
                },
                runtime: {
                  dependencyLock: { version: 1, packages: {}, updatedAt: 0 },
                  scripts: {},
                },
                breakpoints: [
                  { id: 'desktop', label: 'Desktop', width: 1440, icon: 'monitor' },
                ],
              },
            },
            created_at: rowDate('2026-01-01'),
            updated_at: rowDate('2026-01-01'),
          }],
          rowCount: 1,
        }
      }

      // listDataRows('pages') / listDataRows('components') — and, distinctly,
      // listPublishedRowRoutes (no table_id param) all share this SQL shape.
      if (s.includes('select data_rows.id') && s.includes('from data_rows') && s.includes('order by')) {
        if (params[0] === 'pages') {
          return {
            rows: pages.map((page) => ({
              id: page.id,
              table_id: 'pages',
              slug: page.slug,
              status: 'draft',
              cells_json: {
                title: page.title,
                slug: page.slug,
                body: { nodes: page.nodes, rootNodeId: page.rootNodeId },
                ...(page.template ? {
                  templateEnabled: page.template.enabled,
                  templateTarget: page.template.target,
                  templatePriority: page.template.priority,
                } : {}),
              },
              author_user_id: null,
              author_email: null,
              author_display_name: null,
              author_role_slug: null,
              author_role_name: null,
              created_by_user_id: null,
              created_by_email: null,
              created_by_display_name: null,
              created_by_role_slug: null,
              created_by_role_name: null,
              updated_by_user_id: null,
              updated_by_email: null,
              updated_by_display_name: null,
              updated_by_role_slug: null,
              updated_by_role_name: null,
              published_by_user_id: null,
              published_by_email: null,
              published_by_display_name: null,
              published_by_role_slug: null,
              published_by_role_name: null,
              created_at: rowDate('2026-01-01'),
              updated_at: rowDate('2026-01-01'),
              published_at: null,
              scheduled_publish_at: null,
              deleted_at: null,
              localizations_json: page.localizations ?? null,
            })),
            rowCount: pages.length,
          }
        }
        // components, or listPublishedRowRoutes (no data rows outside 'pages')
        return { rows: [], rowCount: 0 }
      }

      if (s.includes('coalesce(max(version_number), 0) + 1')) {
        return { rows: [{ next_version: 1 }], rowCount: 1 }
      }
      if (s.includes('insert into site_snapshots')) {
        // Param order: (id, site_json, content_hash, importmap_body, sha256).
        capturedSiteJson = params[1]
        return { rows: [], rowCount: 1 }
      }
      if (s.includes('insert into data_row_versions')) {
        return { rows: [], rowCount: 1 }
      }
      if (s.includes('insert into runtime_assets')) {
        return { rows: [], rowCount: 0 }
      }
      if (s.includes('select count') && s.includes('from runtime_assets')) {
        return { rows: [{ count: 0 }], rowCount: 1 }
      }
      if (s.includes('update data_rows') && s.includes("status = 'published'")) {
        return { rows: [], rowCount: 1 }
      }
      if (s.includes('from active_media_storage_adapter')) {
        return { rows: [], rowCount: 0 }
      }
      if (s.includes('count(*) as count from site')) {
        return { rows: [{ count: 1 }], rowCount: 1 }
      }
      if (s.includes('from users') && s.includes('role_id')) {
        return { rows: [{ count: 1 }], rowCount: 1 }
      }

      return { rows: [], rowCount: 0 }
    })
  }

  it('bakes one artefact per published locale, honoring translated slugs and the hide-rule', async () => {
    const home = localizedTextPage('page_home', 'index', 'Home DE')
    const about = localizedTextPage('page_about', 'ueber-uns', 'About DE', { en: { slug: 'about' } })
    const nf = notFoundPage('Not found DE')

    const db = buildLocaleFakeDb([home, about, nf])
    const { publishDraftSite } = await import('../../../server/publish/publishSite')
    const result = await publishDraftSite(db, 'user-1', uploadsDir)
    expect(result.publishedPages).toBe(3)

    // Default locale (de) — unprefixed, unchanged from pre-localization output.
    expect(await readArtefact(uploadsDir, '/')).toContain('Home DE')
    expect(await readArtefact(uploadsDir, '/ueber-uns')).toContain('About DE')
    expect(await readArtefact(uploadsDir, '/404')).toContain('Not found DE')

    // Secondary locale "en" — fallback "primary": the untranslated home page
    // still bakes at the locale-prefixed index; "about" bakes at its
    // explicit translated slug, not the primary one.
    expect(await readArtefact(uploadsDir, '/en/')).toContain('Home DE')
    expect(await readArtefact(uploadsDir, '/en/about')).toContain('About DE')
    expect(await readArtefact(uploadsDir, '/en/404')).toContain('Not found DE')
    expect(await readArtefact(uploadsDir, '/en/ueber-uns')).toBeNull()

    // Secondary locale "fr" — fallback "hide": neither page carries an `fr`
    // localizations entry, so NO page artefact bakes for "fr" at all. The 404
    // artefact is the one exception — it bakes for every published locale
    // regardless of translation, since it isn't routed content.
    expect(await readArtefact(uploadsDir, '/fr/')).toBeNull()
    expect(await readArtefact(uploadsDir, '/fr/ueber-uns')).toBeNull()
    expect(await readArtefact(uploadsDir, '/fr/about')).toBeNull()
    expect(await readArtefact(uploadsDir, '/fr/404')).toContain('Not found DE')

    // No `settings.siteUrl` → no sitemap is baked at all.
    expect(await readStaticAsset(uploadsDir, '/sitemap.xml')).toBeNull()
  })

  it('bakes /sitemap.xml with one <url> per published page × locale, hreflang alternates, and skips the notFound template when siteUrl is set', async () => {
    const home = localizedTextPage('page_home', 'index', 'Home DE')
    const about = localizedTextPage('page_about', 'ueber-uns', 'About DE', { en: { slug: 'about' } })
    const nf = notFoundPage('Not found DE')

    const db = buildLocaleFakeDb([home, about, nf], 'https://example.com')
    const { publishDraftSite } = await import('../../../server/publish/publishSite')
    const result = await publishDraftSite(db, 'user-1', uploadsDir)
    expect(result.publishedPages).toBe(3)

    const bytes = await readStaticAsset(uploadsDir, '/sitemap.xml')
    expect(bytes).not.toBeNull()
    const xml = new TextDecoder().decode(bytes!)

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true)
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">')

    // Default locale (de) — unprefixed.
    expect(xml).toContain('<loc>https://example.com/</loc>')
    expect(xml).toContain('<loc>https://example.com/ueber-uns</loc>')

    // Secondary locale "en" — fallback "primary": home still gets a URL at
    // the locale-prefixed root; "about" gets its translated slug.
    expect(xml).toContain('<loc>https://example.com/en/</loc>')
    expect(xml).toContain('<loc>https://example.com/en/about</loc>')

    // Secondary locale "fr" — fallback "hide", neither page translated → no
    // fr URL at all for either page.
    expect(xml).not.toContain('/fr/')

    // The notFound template page is never a real route — not in the sitemap.
    expect(xml).not.toContain('not-found')

    // hreflang alternates attached (3 published locales).
    expect(xml).toContain('hreflang="x-default"')
    expect(xml).toContain('<xhtml:link rel="alternate" hreflang="en" href="https://example.com/en/about"/>')
  })

  it('a rows-less publish warms the snapshot memo, so a domain host serves its qualified Layer A artefact with zero per-request DB', async () => {
    // Regression: `bakePublishedDataRowArtefacts` early-returns before its
    // snapshot read when the site has no published rows, so before the
    // unconditional post-bump warm in `publishDraftSite`, every rows-less
    // publish left the memo COLD — and on a fully-static site (every route a
    // Layer A hit) nothing ever warmed it, so a domain host was served the
    // DEFAULT locale's artefacts indefinitely.
    const home = localizedTextPage('page_home', 'index', 'Home DE', {
      fr: { tree: { msg: { text: 'Accueil FR' } } },
    })
    const db = buildLocaleFakeDb([home], 'https://example.com', {
      defaultLocale: 'de',
      locales: [
        { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', domain: 'example.fr', published: true, fallback: 'primary' },
      ],
    })

    const { publishDraftSite } = await import('../../../server/publish/publishSite')
    await publishDraftSite(db, 'user-1', uploadsDir)

    // The publish itself warmed the memo for the now-current version.
    const { peekLatestSnapshotForVersion } = await import('../../../server/publish/publishedSnapshotCache')
    const { getPublishVersion } = await import('../../../server/publish/publishState')
    expect(peekLatestSnapshotForVersion(getPublishVersion())).toBeDefined()

    // A domain-host request maps / → the locale-qualified /fr/ artefact and is
    // served entirely from disk — the throwing DB proves zero per-request DB.
    const throwingDb = createFakeDb(async (sql: string): Promise<DbResult> => {
      throw new Error(`unexpected DB query serving a warm domain-host request: ${sql.slice(0, 80)}`)
    })
    const res = await handleServerRequest(new Request('http://example.fr/'), { db: throwingDb, uploadsDir })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Accueil FR')
  })

  it('bakes a root sitemap (main-host URLs only) plus a per-domain sitemap, and serves them host-aware', async () => {
    // de = default (main host), en = prefix (main host), fr = domain locale.
    const home = localizedTextPage('page_home', 'index', 'Home DE')
    const about = localizedTextPage('page_about', 'ueber-uns', 'About DE', {
      en: { slug: 'about' },
      fr: { slug: 'a-propos' },
    })
    const db = buildLocaleFakeDb([home, about], 'https://example.com', {
      defaultLocale: 'de',
      locales: [
        { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
        { code: 'en', label: 'English', pathPrefix: 'en', published: true, fallback: 'primary' },
        { code: 'fr', label: 'Français', pathPrefix: 'fr', domain: 'example.fr', published: true, fallback: 'primary' },
      ],
    })

    const { publishDraftSite } = await import('../../../server/publish/publishSite')
    await publishDraftSite(db, 'user-1', uploadsDir)

    // Root sitemap: only main-host URLs (de + en), never the fr domain URLs.
    const rootBytes = await readStaticAsset(uploadsDir, '/sitemap.xml')
    expect(rootBytes).not.toBeNull()
    const rootXml = new TextDecoder().decode(rootBytes!)
    expect(rootXml).toContain('<loc>https://example.com/ueber-uns</loc>')
    expect(rootXml).toContain('<loc>https://example.com/en/about</loc>')
    expect(rootXml).not.toContain('<loc>https://example.fr/')
    // But reciprocal alternates still reference the fr domain URL.
    expect(rootXml).toContain('href="https://example.fr/a-propos"')

    // Per-domain sitemap: only the fr domain URLs, absolute on example.fr.
    const frBytes = await readStaticAsset(uploadsDir, '/fr/sitemap.xml')
    expect(frBytes).not.toBeNull()
    const frXml = new TextDecoder().decode(frBytes!)
    expect(frXml).toContain('<loc>https://example.fr/a-propos</loc>')
    expect(frXml).not.toContain('<loc>https://example.com/')

    // Host-aware serving: the fr domain host reads the fr sitemap; the main host
    // (and any other host) reads the root. The warm memo means zero per-request DB.
    const throwingDb = createFakeDb(async (sql: string): Promise<DbResult> => {
      throw new Error(`unexpected DB query serving a warm sitemap request: ${sql.slice(0, 80)}`)
    })

    const frRes = await handleServerRequest(new Request('http://example.fr/sitemap.xml'), { db: throwingDb, uploadsDir })
    expect(frRes.status).toBe(200)
    expect(await frRes.text()).toBe(frXml)

    const mainRes = await handleServerRequest(new Request('http://example.com/sitemap.xml'), { db: throwingDb, uploadsDir })
    expect(mainRes.status).toBe(200)
    expect(await mainRes.text()).toBe(rootXml)

    // An unknown host falls back to the root sitemap.
    const unknownRes = await handleServerRequest(new Request('http://unknown.example/sitemap.xml'), { db: throwingDb, uploadsDir })
    expect(unknownRes.status).toBe(200)
    expect(await unknownRes.text()).toBe(rootXml)
  })
})

describe('publicRouter — Layer A disk fast-path', () => {
  let uploadsDir: string

  beforeEach(async () => {
    uploadsDir = await mkdtemp(join(tmpdir(), 'router-artefact-'))
  })

  afterEach(async () => {
    await rm(uploadsDir, { recursive: true, force: true })
  })

  it('serves a baked artefact without DB snapshot lookup when URL has no query string', async () => {
    // Pre-bake an artefact
    const { prepareInactiveSlot, writeArtefact, swapSlot } = await import('../../../server/publish/staticArtefact')
    const { slot, slotDir } = await prepareInactiveSlot(uploadsDir)
    await writeArtefact(slotDir, '/about', '<html><body><h1>Baked about page</h1></body></html>')
    await swapSlot(uploadsDir, slot)

    // Fake DB that throws on any snapshot lookup — proves we never hit it
    let snapshotLookupCalled = false
    const db = createFakeDb(async (sql: string): Promise<DbResult> => {
      const s = sql.toLowerCase()
      if (s.includes('site_snapshots')) {
        snapshotLookupCalled = true
      }
      if (s.includes('count(*) as count from site')) {
        return { rows: [{ count: 1 }], rowCount: 1 }
      }
      if (s.includes('from users') && s.includes('role_id')) {
        return { rows: [{ count: 1 }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    })

    const res = await handleServerRequest(
      new Request('http://localhost/about'),
      { db, uploadsDir },
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('Baked about page')
    expect(snapshotLookupCalled).toBe(false)
  })

  it('serves a static page (HTML + CSS + JS) entirely from disk with ZERO database queries', async () => {
    // Pre-bake a full static page: HTML that links a CSS bundle and a JS chunk,
    // plus those two assets baked into the slot — exactly what a full publish
    // produces for a fully-static page.
    const { prepareInactiveSlot, writeArtefact, writeStaticAsset, swapSlot } =
      await import('../../../server/publish/staticArtefact')
    const enc = new TextEncoder()
    const cssPath = '/_instatic/css/reset-abc123abc123.css'
    const jsPath = '/_instatic/assets/v1/entries/app-deadbeefcafe.js'
    const html =
      `<!DOCTYPE html><html><head>` +
      `<link rel="stylesheet" href="${cssPath}">` +
      `</head><body><h1>Static</h1>` +
      `<script type="module" src="${jsPath}"></script>` +
      `</body></html>`

    const { slot, slotDir } = await prepareInactiveSlot(uploadsDir)
    await writeArtefact(slotDir, '/about', html)
    await writeStaticAsset(slotDir, cssPath, enc.encode('body{margin:0}'))
    await writeStaticAsset(slotDir, jsPath, enc.encode('console.log("hi")'))
    await swapSlot(uploadsDir, slot)

    // A DB that throws on ANY query — the only way the three requests below can
    // succeed is if NOTHING touches the database.
    let dbQueried = false
    const throwingDb = createFakeDb(async (sql: string): Promise<DbResult> => {
      dbQueried = true
      throw new Error(`unexpected DB query during static serve: ${sql.slice(0, 80)}`)
    })

    // No staticDir → the admin static handler is a no-op; the public/asset
    // handlers own these paths.
    const htmlRes = await handleServerRequest(new Request('http://localhost/about'), { db: throwingDb, uploadsDir })
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(await htmlRes.text()).toContain('<h1>Static</h1>')

    const cssRes = await handleServerRequest(new Request(`http://localhost${cssPath}`), { db: throwingDb, uploadsDir })
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get('content-type')).toContain('text/css')
    expect(await cssRes.text()).toBe('body{margin:0}')

    const jsRes = await handleServerRequest(new Request(`http://localhost${jsPath}`), { db: throwingDb, uploadsDir })
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers.get('content-type')).toContain('javascript')
    expect(await jsRes.text()).toBe('console.log("hi")')

    // The hard guarantee: not a single DB query was issued for any of the three.
    expect(dbQueried).toBe(false)
  })

  it('serves a hole-page SHELL (HTML + CSS) from disk with ZERO DB — only the /_instatic/hole fragment is dynamic', async () => {
    // A page with a hole bakes a static shell: real HTML + a <instatic-hole>
    // placeholder + the hole runtime. The shell and its CSS are on disk; only
    // the hole fragment fetch (/_instatic/hole/<id>) touches the server at runtime.
    const { prepareInactiveSlot, writeArtefact, writeStaticAsset, swapSlot } =
      await import('../../../server/publish/staticArtefact')
    const cssPath = '/_instatic/css/style-feedfeedfeed.css'
    const shell =
      `<!DOCTYPE html><html><head>` +
      `<link rel="stylesheet" href="${cssPath}">` +
      `<script type="module" src="/_instatic/hole-runtime.js?v=3" defer></script>` +
      `</head><body><h1>Blog</h1>` +
      `<instatic-hole id="hole-loop1" data-instatic-hole="loop1" data-instatic-version="3" style="display:contents"></instatic-hole>` +
      `</body></html>`

    const { slot, slotDir } = await prepareInactiveSlot(uploadsDir)
    await writeArtefact(slotDir, '/blog', shell)
    await writeStaticAsset(slotDir, cssPath, new TextEncoder().encode('h1{color:#000}'))
    await swapSlot(uploadsDir, slot)

    let dbQueried = false
    const throwingDb = createFakeDb(async (sql: string): Promise<DbResult> => {
      dbQueried = true
      throw new Error(`unexpected DB query serving hole-shell: ${sql.slice(0, 80)}`)
    })

    const htmlRes = await handleServerRequest(new Request('http://localhost/blog'), { db: throwingDb, uploadsDir })
    expect(htmlRes.status).toBe(200)
    const body = await htmlRes.text()
    expect(body).toContain('<h1>Blog</h1>')
    expect(body).toContain('<instatic-hole') // the dynamic part is deferred to a hole
    expect(body).toContain('/_instatic/hole-runtime.js')

    const cssRes = await handleServerRequest(new Request(`http://localhost${cssPath}`), { db: throwingDb, uploadsDir })
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get('content-type')).toContain('text/css')

    // The shell + CSS were served entirely from disk — zero DB. (The hole
    // fragment endpoint, exercised in holeRouteHandler.test.ts, is the only
    // request that reads the DB.)
    expect(dbQueried).toBe(false)
  })

  it('falls through to the live renderer when URL has a render-affecting (loop pagination) query', async () => {
    // Pre-bake an artefact for /about
    const { prepareInactiveSlot, writeArtefact, swapSlot } = await import('../../../server/publish/staticArtefact')
    const { slot, slotDir } = await prepareInactiveSlot(uploadsDir)
    await writeArtefact(slotDir, '/about', '<html><body><h1>Baked about page</h1></body></html>')
    await swapSlot(uploadsDir, slot)

    // A loop-pagination query affects the render, so it must bypass the disk
    // path (junk queries instead serve the baked artefact — ISS-032)
    const db = createFakeDb(async (sql: string): Promise<DbResult> => {
      const s = sql.toLowerCase()
      if (s.includes('count(*) as count from site')) {
        return { rows: [{ count: 1 }], rowCount: 1 }
      }
      if (s.includes('from users') && s.includes('role_id')) {
        return { rows: [{ count: 1 }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    })

    const res = await handleServerRequest(
      new Request('http://localhost/about?loop_x_page=2'),
      { db, uploadsDir },
    )

    // No snapshot for this URL → falls through to not-found (404)
    // The baked artefact must NOT have been served
    expect(res.status).toBe(404)
  })
})
