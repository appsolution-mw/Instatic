import { describe, expect, it } from 'bun:test'
import { createSqliteClient } from '../../../../db/sqlite'
import { sqliteMigrations } from '../../../../db/migrations-sqlite'
import { runMigrations } from '../../../../db/runMigrations'
import type { DbClient } from '../../../../db/client'
import { upsertDataRow, insertDataRowIfAbsent, replaceDataRow, type DataRowImportInput } from '../import'
import { getDataRow } from '../read'

async function freshDb(): Promise<DbClient> {
  const db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
  return db
}

function importInput(overrides: Partial<DataRowImportInput> = {}): DataRowImportInput {
  return {
    id: 'row_1',
    tableId: 'pages',
    cells: { title: 'Über uns', slug: 'ueber-uns' },
    slug: 'ueber-uns',
    status: 'draft',
    publishedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

// Bundle import must round-trip a row's per-locale translations — the exporter
// carries `localizations` on translated rows, and every import path (replace,
// merge-add insert, merge-overwrite upsert) must write `localizations_json`.
describe('data row import — localizations round-trip', () => {
  it('replaceDataRow (insert-new) writes localizations that survive on read', async () => {
    const db = await freshDb()
    await replaceDataRow(db, importInput({ localizations: { en: { slug: 'about' } } }))
    const loaded = await getDataRow(db, 'row_1')
    expect(loaded?.localizations?.en?.slug).toBe('about')
  })

  it('insertDataRowIfAbsent (insert-new) writes localizations that survive on read', async () => {
    const db = await freshDb()
    const inserted = await insertDataRowIfAbsent(
      db,
      importInput({ localizations: { fr: { slug: 'a-propos', seo: { title: 'À propos' } } } }),
    )
    expect(inserted).toBe(true)
    const loaded = await getDataRow(db, 'row_1')
    expect(loaded?.localizations?.fr?.slug).toBe('a-propos')
    expect(loaded?.localizations?.fr?.seo?.title).toBe('À propos')
  })

  it('upsertDataRow (upsert-existing) overwrites localizations from the bundle', async () => {
    const db = await freshDb()
    await replaceDataRow(db, importInput({ localizations: { en: { slug: 'old' } } }))
    await upsertDataRow(db, importInput({ localizations: { en: { slug: 'new' }, fr: { slug: 'nouveau' } } }))
    const loaded = await getDataRow(db, 'row_1')
    expect(loaded?.localizations?.en?.slug).toBe('new')
    expect(loaded?.localizations?.fr?.slug).toBe('nouveau')
  })

  it('an import that OMITS localizations clears a replaced row\'s stale translations (replace semantics)', async () => {
    // Import REPLACES the row — unlike a draft save it must not keep the prior
    // translations, or a restore would resurrect content the bundle dropped.
    const db = await freshDb()
    await replaceDataRow(db, importInput({ localizations: { en: { slug: 'about' } } }))
    await upsertDataRow(db, importInput()) // no `localizations` on the input
    const loaded = await getDataRow(db, 'row_1')
    expect(loaded?.localizations).toBeUndefined()
  })
})
