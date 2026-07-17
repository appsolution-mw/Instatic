/**
 * Incremental row publish × per-locale Layer A artefacts (Task 7).
 *
 * Layer A serves baked files straight off disk with no route/DB awareness,
 * so an incremental publish must keep every locale's artefact in lockstep
 * with the row's CURRENT effective per-locale URL — including pruning the
 * OLD localized path when a locale's slug override changes or is deleted
 * (row publishes never trigger a full slot wipe, so a stale file would be
 * served as a 200 indefinitely while the router 404s the same URL).
 *
 * The old effective slug comes from the PREVIOUS version's frozen state
 * (`data_row_versions.slug` + `localizations_json` via
 * `readPreviousPublishedRoute`), not from the current row — exercised here
 * end-to-end through `publishDataRow` against a real SQLite DB.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestDb, type TestDb } from '../helpers/createTestDb'
import { publishDataRow } from '../../../server/publish/publishRow'
import {
  getActiveSlot,
  readArtefact,
  swapSlot,
} from '../../../server/publish/staticArtefact'
import type { RowLocalizations, SiteDocument } from '@core/page-tree'

const ROW_ID = 'row_post_1'

/**
 * Published site document carrying an entry template for `posts` and a
 * two-locale config: `de` (default) + `en` (secondary, published,
 * fallback 'primary', path prefix `/en`).
 */
function makePublishedSite(): SiteDocument {
  return {
    id: 'site_1',
    name: 'Test Site',
    pages: [
      {
        id: 'page_posts_template',
        slug: 'posts-template',
        title: 'Posts template',
        rootNodeId: 'root',
        template: { enabled: true, target: { kind: 'postTypes', tableSlugs: ['posts'] }, priority: 0 },
        nodes: {
          root: { id: 'root', moduleId: 'base.body', props: {}, breakpointOverrides: {}, children: ['msg'] },
          msg: {
            id: 'msg',
            moduleId: 'base.text',
            props: { text: 'Post entry content', tag: 'p' },
            breakpointOverrides: {},
            children: [],
          },
        },
      },
    ],
    files: [],
    visualComponents: [],
    breakpoints: [{ id: 'desktop', label: 'Desktop', width: 1440, icon: 'monitor' }],
    settings: {
      metaTitle: 'Test Site',
      shortcuts: {},
      localization: {
        defaultLocale: 'de',
        locales: [
          { code: 'de', label: 'Deutsch', published: true, fallback: 'primary' },
          { code: 'en', label: 'English', pathPrefix: 'en', published: true, fallback: 'primary' },
        ],
      },
    },
    styleRules: {},
    createdAt: 1000,
    updatedAt: 2000,
  } as unknown as SiteDocument
}

describe('publishDataRow — per-locale artefact updates', () => {
  let testDb: TestDb
  let uploadsDir: string

  beforeEach(async () => {
    testDb = await createTestDb()
    uploadsDir = await mkdtemp(join(tmpdir(), 'publish-row-locale-'))
    // Establish the `current` symlink so readArtefact (Layer A) can see the
    // active slot the incremental writes go into.
    await swapSlot(uploadsDir, await getActiveSlot(uploadsDir))

    const { db } = testDb

    // Published site snapshot (entry template + locale config), reachable via
    // getLatestPublishedSiteSnapshot: pages row → active version → snapshot.
    await db`
      insert into site_snapshots (id, site_json, content_hash)
      values ('snap_1', ${makePublishedSite()}, 'hash-1')
    `
    await db`
      insert into data_rows (id, table_id, slug, status, cells_json)
      values ('page_posts_template', 'pages', 'posts-template', 'published', ${{ title: 'Posts template', slug: 'posts-template' }})
    `
    await db`
      insert into data_row_versions (id, row_id, version_number, cells_json, slug, site_snapshot_id)
      values ('v_page_tpl', 'page_posts_template', 1, ${{ title: 'Posts template', slug: 'posts-template' }}, 'posts-template', 'snap_1')
    `
    await db`update data_rows set active_version_id = 'v_page_tpl' where id = 'page_posts_template'`

    // The post under test: primary (de) slug `hallo`, translated en slug `about`.
    await db`
      insert into data_rows (id, table_id, slug, status, cells_json, localizations_json)
      values (${ROW_ID}, 'posts', 'hallo', 'draft', ${{ title: 'Hallo', slug: 'hallo' }}, ${{ en: { slug: 'about' } }})
    `
  })

  afterEach(async () => {
    await rm(uploadsDir, { recursive: true, force: true })
    await testDb.cleanup()
  })

  async function setRowLocalizations(localizations: RowLocalizations | null): Promise<void> {
    await testDb.db`
      update data_rows set localizations_json = ${localizations} where id = ${ROW_ID}
    `
  }

  it('bakes the primary and translated-slug artefacts on first publish', async () => {
    await publishDataRow(testDb.db, ROW_ID, null, uploadsDir)

    expect(await readArtefact(uploadsDir, '/posts/hallo')).toContain('Post entry content')
    expect(await readArtefact(uploadsDir, '/en/posts/about')).toContain('Post entry content')
    // The translated slug replaces — never aliases — the primary slug for `en`.
    expect(await readArtefact(uploadsDir, '/en/posts/hallo')).toBeNull()
  })

  it('changing only the en slug override removes the old localized artefact and writes the new one', async () => {
    await publishDataRow(testDb.db, ROW_ID, null, uploadsDir)
    expect(await readArtefact(uploadsDir, '/en/posts/about')).not.toBeNull()

    // Rename ONLY the en override (primary slug unchanged) and republish.
    await setRowLocalizations({ en: { slug: 'about-us' } })
    await publishDataRow(testDb.db, ROW_ID, null, uploadsDir)

    expect(await readArtefact(uploadsDir, '/en/posts/about')).toBeNull()
    expect(await readArtefact(uploadsDir, '/en/posts/about-us')).toContain('Post entry content')
    // The primary path is untouched by an en-only rename.
    expect(await readArtefact(uploadsDir, '/posts/hallo')).toContain('Post entry content')
  })

  it('deleting the en slug override removes the translated-path artefact and bakes the primary-slug path', async () => {
    await publishDataRow(testDb.db, ROW_ID, null, uploadsDir)
    expect(await readArtefact(uploadsDir, '/en/posts/about')).not.toBeNull()

    // Drop the translation entirely — under fallback 'primary' the row stays
    // reachable at its primary slug under /en.
    await setRowLocalizations(null)
    await publishDataRow(testDb.db, ROW_ID, null, uploadsDir)

    expect(await readArtefact(uploadsDir, '/en/posts/about')).toBeNull()
    expect(await readArtefact(uploadsDir, '/en/posts/hallo')).toContain('Post entry content')
    expect(await readArtefact(uploadsDir, '/posts/hallo')).toContain('Post entry content')
  })
})
