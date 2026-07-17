/**
 * `listPublishedDataRowsByRouteBase` — the router's secondary-locale row
 * scan (Task 5 of the localization phase). Same join as
 * `getPublishedDataRowByRoute`, minus the slug predicate, so the caller can
 * match a translated slug against `localizations_json` in JS.
 */
import { describe, expect, it, beforeEach } from 'bun:test'
import { nanoid } from 'nanoid'
import { createSqliteClient } from '../../../db/sqlite'
import { sqliteMigrations } from '../../../db/migrations-sqlite'
import { runMigrations } from '../../../db/runMigrations'
import type { DbClient } from '../../../db/client'
import {
  getPublishedDataRowByRoute,
  listPublishedDataRowsByRouteBase,
} from '../publish'

async function freshDb(): Promise<DbClient> {
  const db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
  return db
}

async function publishRow(
  db: DbClient,
  opts: { slug: string; localizations?: unknown; tableId?: string },
): Promise<{ rowId: string }> {
  const rowId = nanoid()
  const versionId = nanoid()
  const tableId = opts.tableId ?? 'posts'
  await db`
    insert into data_rows (id, table_id, cells_json, slug, status)
    values (${rowId}, ${tableId}, ${'{}'}, ${opts.slug}, ${'published'})
  `
  await db`
    insert into data_row_versions (id, row_id, version_number, cells_json, slug, localizations_json)
    values (${versionId}, ${rowId}, ${1}, ${'{}'}, ${opts.slug}, ${opts.localizations ?? null})
  `
  await db`update data_rows set active_version_id = ${versionId} where id = ${rowId}`
  return { rowId }
}

describe('listPublishedDataRowsByRouteBase', () => {
  let db: DbClient

  beforeEach(async () => {
    db = await freshDb()
  })

  it('returns every published row under the route base, regardless of slug', async () => {
    const a = await publishRow(db, { slug: 'hello-world' })
    const b = await publishRow(db, {
      slug: 'zweite-geschichte',
      localizations: { en: { slug: 'second-story' } },
    })

    const rows = await listPublishedDataRowsByRouteBase(db, '/posts')
    const ids = rows.map((r) => r.rowId).sort()
    expect(ids).toEqual([a.rowId, b.rowId].sort())

    const translated = rows.find((r) => r.rowId === b.rowId)
    expect(translated?.localizations?.en?.slug).toBe('second-story')
    expect(translated?.slug).toBe('zweite-geschichte')
  })

  it('excludes rows under a different route base', async () => {
    await publishRow(db, { slug: 'hello-world' })
    const rows = await listPublishedDataRowsByRouteBase(db, '/pages')
    expect(rows).toEqual([])
  })

  it('excludes unpublished (draft) rows', async () => {
    const rowId = nanoid()
    await db`
      insert into data_rows (id, table_id, cells_json, slug, status)
      values (${rowId}, ${'posts'}, ${'{}'}, ${'draft-post'}, ${'draft'})
    `
    // No active_version_id set — matches how a never-published row looks.
    const rows = await listPublishedDataRowsByRouteBase(db, '/posts')
    expect(rows).toEqual([])
  })

  it('finds by translated slug what a primary-slug lookup misses — the router\'s fallback path', async () => {
    await publishRow(db, {
      slug: 'zweite-geschichte',
      localizations: { en: { slug: 'second-story' } },
    })

    // The router tries the primary-slug lookup first; it misses because the
    // URL carries the translated slug.
    expect(await getPublishedDataRowByRoute(db, '/posts', 'second-story')).toBeNull()

    // Falling through to the route-base scan finds it via the JS-side
    // localizations match, exactly as `findSecondaryLocaleRow` does.
    const candidates = await listPublishedDataRowsByRouteBase(db, '/posts')
    const match = candidates.find((r) => r.localizations?.en?.slug === 'second-story')
    expect(match?.slug).toBe('zweite-geschichte')
  })
})
