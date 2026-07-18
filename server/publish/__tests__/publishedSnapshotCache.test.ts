/**
 * `warmLatestSnapshotMemo` — the boot/publish-time warm of the published-
 * snapshot memo.
 *
 * The public router's zero-DB fast paths read locale settings from a DB-free
 * `peek` of this memo; on a fully-static site nothing else ever warms it, so
 * a cold memo after a restart (or a rows-less publish) would serve a domain
 * host the default locale's artefacts indefinitely. The warm closes that
 * window with one tolerant DB read at boot (`server/index.ts`) and after
 * every publish bump (`publishSite.ts` / `publishRow.ts`).
 */
import { beforeEach, describe, expect, it } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DbClient, DbResult } from '../../db'
import type { PublishedPageSnapshot } from '../../repositories/publish'
// Importing the cache module also registers its post-bump warm hook into
// `publishState` (`registerPostBumpWarm`) — exactly as the server does — so
// the `bumpPublishVersionSerialized` tests below observe the re-warm.
import {
  peekLatestSnapshotForVersion,
  warmLatestSnapshotMemo,
} from '../publishedSnapshotCache'
import { bumpPublishVersionSerialized, getPublishVersion, resetPublishStateForTests } from '../publishState'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function makeSnapshotDb(snapshot: PublishedPageSnapshot | null): DbClient {
  const handle = async <Row extends Record<string, unknown> = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ..._values: unknown[]
  ): Promise<DbResult<Row>> => {
    const sql = strings.join(' ').replace(/\s+/g, ' ').trim().toLowerCase()
    if (sql.includes('site_snapshots.site_json')) {
      return {
        rows: snapshot
          ? [{
              row_id: snapshot.pageRowId,
              site_json: snapshot.site,
              runtime_assets_json: null,
              importmap_body: null,
              importmap_sha256: null,
            } as unknown as Row]
          : [],
        rowCount: snapshot ? 1 : 0,
      }
    }
    return { rows: [], rowCount: 0 }
  }
  handle.transaction = async <T>(cb: (tx: DbClient) => Promise<T>): Promise<T> =>
    cb(handle as unknown as DbClient)
  return handle as DbClient
}

function makeSnapshot(): PublishedPageSnapshot {
  return {
    cmsSnapshotVersion: 1,
    pageRowId: 'page_1',
    site: {
      id: 'site_1',
      name: 'Test Site',
      pages: [],
      files: [],
      visualComponents: [],
      breakpoints: [{ id: 'desktop', label: 'Desktop', width: 1440, icon: 'monitor' }],
      settings: { metaTitle: 'Test Site', shortcuts: {} },
      styleRules: {},
      createdAt: 1000,
      updatedAt: 2000,
    },
  }
}

beforeEach(() => {
  resetPublishStateForTests()
})

describe('warmLatestSnapshotMemo', () => {
  it('warms the memo for the current publish version (peek turns warm)', async () => {
    const db = makeSnapshotDb(makeSnapshot())
    expect(peekLatestSnapshotForVersion(getPublishVersion())).toBeUndefined()
    await warmLatestSnapshotMemo(db)
    expect(peekLatestSnapshotForVersion(getPublishVersion())).toBeDefined()
  })

  it('tolerates an unpublished site (no snapshot) without throwing', async () => {
    const db = makeSnapshotDb(null)
    await warmLatestSnapshotMemo(db)
    // Null results are never cached — the peek simply stays cold.
    expect(peekLatestSnapshotForVersion(getPublishVersion())).toBeUndefined()
  })

  it('tolerates a failing DB without throwing (warm is never fatal)', async () => {
    const explodingDb = (async () => {
      throw new Error('db down')
    }) as unknown as DbClient
    await warmLatestSnapshotMemo(explodingDb)
    expect(peekLatestSnapshotForVersion(getPublishVersion())).toBeUndefined()
  })
})

describe('bumpPublishVersionSerialized', () => {
  it('bumps the version and re-warms the memo for the NEW version', async () => {
    // The retraction path (unpublish / soft-delete / table move): the bump
    // resets the memo's effective entry; without the follow-up warm, a
    // fully-static site would serve domain hosts the default locale's
    // artefacts until the next live render, publish, or restart.
    const db = makeSnapshotDb(makeSnapshot())
    const before = getPublishVersion()
    await bumpPublishVersionSerialized(db)
    expect(getPublishVersion()).toBe(before + 1)
    expect(peekLatestSnapshotForVersion(getPublishVersion())).toBeDefined()
  })

  it('never throws when the re-warm cannot load (warm is tolerant)', async () => {
    const explodingDb = (async () => {
      throw new Error('db down')
    }) as unknown as DbClient
    const before = getPublishVersion()
    await bumpPublishVersionSerialized(explodingDb)
    // The bump itself still landed; only the warm was skipped.
    expect(getPublishVersion()).toBe(before + 1)
    expect(peekLatestSnapshotForVersion(getPublishVersion())).toBeUndefined()
  })
})

describe('warm wiring', () => {
  it('server boot warms the memo before serving begins', async () => {
    const source = await readFile(join(ROOT, 'server', 'index.ts'), 'utf-8')
    const warmIdx = source.indexOf('await warmLatestSnapshotMemo(db)')
    const serveIdx = source.indexOf('Bun.serve(')
    expect(warmIdx).toBeGreaterThan(-1)
    expect(serveIdx).toBeGreaterThan(-1)
    expect(warmIdx).toBeLessThan(serveIdx)
  })

  it('every publish path re-warms the memo after bumping the version', async () => {
    for (const file of ['publishSite.ts', 'publishRow.ts']) {
      const source = await readFile(join(ROOT, 'server', 'publish', file), 'utf-8')
      const bumpIdx = source.lastIndexOf('bumpPublishVersion()')
      const warmIdx = source.lastIndexOf('await warmLatestSnapshotMemo(db)')
      expect(bumpIdx).toBeGreaterThan(-1)
      expect(warmIdx).toBeGreaterThan(bumpIdx)
    }
  })
})
