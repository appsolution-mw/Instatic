import { describe, expect, it } from 'bun:test'
import { createSqliteClient } from '../../../../db/sqlite'
import { sqliteMigrations } from '../../../../db/migrations-sqlite'
import { runMigrations } from '../../../../db/runMigrations'
import type { DbClient } from '../../../../db/client'
import { createDataRow, saveDataRowDraft } from '../mutations'
import { listDataRows, getDataRow } from '../read'

async function freshDb(): Promise<DbClient> {
  const db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
  return db
}

describe('data row localizations round-trip', () => {
  it('saving a row with localizations returns them on read', async () => {
    const db = await freshDb()
    const row = await createDataRow(db, {
      tableId: 'pages',
      cells: { title: 'Über uns', slug: 'ueber-uns', body: { nodes: {}, rootNodeId: 'root' } },
      slug: 'ueber-uns',
      localizations: { en: { slug: 'about', tree: { h1: { text: 'Hello' } } } },
    })
    expect(row.localizations?.en?.slug).toBe('about')

    const loaded = (await listDataRows(db, 'pages')).find((r) => r.id === row.id)
    expect(loaded?.localizations?.en?.slug).toBe('about')
  })

  it('rows without localizations read as undefined', async () => {
    const db = await freshDb()
    const row = await createDataRow(db, { tableId: 'pages', cells: { title: 'x', slug: 'x' }, slug: 'x' })
    const loaded = (await listDataRows(db, 'pages')).find((r) => r.id === row.id)
    expect(loaded?.localizations).toBeUndefined()
  })

  it('a draft save that omits localizations leaves stored localizations untouched', async () => {
    // Regression guard for the undefined-means-untouched branch in
    // updateDataRowDraftCells: every existing caller saves drafts WITHOUT a
    // `localizations` key — if that branch were "simplified" into an
    // unconditional `localizations_json = input.localizations ?? null`
    // UPDATE, the very next ordinary content save would wipe a row's
    // translations.
    const db = await freshDb()
    const row = await createDataRow(db, {
      tableId: 'pages',
      cells: { title: 'Über uns', slug: 'ueber-uns' },
      slug: 'ueber-uns',
      localizations: { en: { slug: 'about', seo: { title: 'About us' } } },
    })

    // Exact call shape of today's callers: cells + slug only.
    const updated = await saveDataRowDraft(db, row.id, {
      cells: { title: 'Über uns (edited)', slug: 'ueber-uns' },
      slug: 'ueber-uns',
    })
    expect(updated?.cells.title).toBe('Über uns (edited)')
    expect(updated?.localizations?.en?.slug).toBe('about')

    const reloaded = await getDataRow(db, row.id)
    expect(reloaded?.localizations?.en?.slug).toBe('about')
    expect(reloaded?.localizations?.en?.seo?.title).toBe('About us')
  })

  it('saveDataRowDraft can add localizations to an existing row', async () => {
    const db = await freshDb()
    const row = await createDataRow(db, { tableId: 'pages', cells: { title: 'x', slug: 'x' }, slug: 'x' })
    expect(row.localizations).toBeUndefined()

    const updated = await saveDataRowDraft(db, row.id, {
      cells: { title: 'x', slug: 'x' },
      slug: 'x',
      localizations: { fr: { slug: 'a-propos' } },
    })
    expect(updated?.localizations?.fr?.slug).toBe('a-propos')

    const reloaded = await getDataRow(db, row.id)
    expect(reloaded?.localizations?.fr?.slug).toBe('a-propos')
  })
})
