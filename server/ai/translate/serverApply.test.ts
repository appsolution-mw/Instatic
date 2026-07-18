import { describe, it, expect, beforeEach } from 'bun:test'
import {
  collectTranslatableRowSurface,
  translatableRowSurfaceHash,
  translationStatusForRow,
  type LocaleContentOverride,
} from '@core/page-tree'
import type { DataField } from '@core/data/schemas'
import { createSqliteClient } from '../../db/sqlite'
import { sqliteMigrations } from '../../db/migrations-sqlite'
import { runMigrations } from '../../db/runMigrations'
import type { DbClient } from '../../db/client'
import { createDataTable } from '../../repositories/data/tables'
import { createDataRow, updateDataRowDraftCells } from '../../repositories/data/rows/mutations'
import { getDataRow } from '../../repositories/data/rows/read'
import { rowTranslatableFieldPredicate } from './engine'
import { applyTranslationPatch } from './serverApply'

const FIELDS = [
  { type: 'text', id: 'title', label: 'Title' },
  { type: 'text', id: 'slug', label: 'Slug' },
] as unknown as DataField[]

const predicate = rowTranslatableFieldPredicate(FIELDS)

async function freshDb(): Promise<DbClient> {
  const db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
  await db`
    insert into users (id, email, email_normalized, display_name, password_hash, role_id)
    values ('u1', 'u1@example.com', 'u1@example.com', 'User One', 'x', 'owner')
  `
  await createDataTable(db, {
    id: 'articles',
    name: 'Articles',
    slug: 'articles',
    kind: 'postType',
    singularLabel: 'Article',
    pluralLabel: 'Articles',
    primaryFieldId: 'title',
    fields: FIELDS,
    createdByUserId: 'u1',
  })
  return db
}

let db: DbClient
beforeEach(async () => {
  db = await freshDb()
})

describe('applyTranslationPatch — stale-snapshot lost-update (C1)', () => {
  it('re-reads the fresh row so a concurrent primary edit survives and status is outdated', async () => {
    // Row as it existed when the caller loaded the snapshot, before the model call.
    const created = await createDataRow(
      db,
      { id: 'r1', tableId: 'articles', cells: { title: 'Hello', slug: 'hello' }, slug: 'hello' },
      'u1',
    )
    const snapshot = created // the PRE-CALL snapshot the caller holds across the model round-trip

    // The patch's sourceHash is stamped from the PRE-CALL primary surface.
    const preCallHash = translatableRowSurfaceHash(
      collectTranslatableRowSurface(snapshot.cells, snapshot.slug, predicate),
    )
    const patch: LocaleContentOverride = { cells: { title: 'Hallo' }, sourceHash: preCallHash }

    // Meanwhile, a concurrent saved edit lands (rows PATCH / plugin / other locale):
    // the primary title changes AND a sibling locale override is written.
    await updateDataRowDraftCells(
      db,
      'r1',
      {
        cells: { title: 'Hello EDITED', slug: 'hello' },
        slug: 'hello',
        localizations: { fr: { cells: { title: 'Bonjour' }, sourceHash: 'fr-hash' } },
      },
      'u1',
    )

    // Apply the translation built from the STALE snapshot.
    await applyTranslationPatch(db, {
      kind: 'row',
      row: snapshot,
      locale: 'de',
      patch,
      actorUserId: 'u1',
    })

    const after = await getDataRow(db, 'r1')
    expect(after).not.toBeNull()

    // 1. The concurrent primary edit SURVIVED — not reverted to the snapshot value.
    expect(after!.cells.title).toBe('Hello EDITED')

    // 2. The translation landed for `de`.
    expect(after!.localizations?.de?.cells).toEqual({ title: 'Hallo' })

    // 3. The sibling-locale override written mid-flight was preserved (merge read
    //    the FRESH localizations, not the stale snapshot's empty map).
    expect(after!.localizations?.fr?.cells).toEqual({ title: 'Bonjour' })

    // 4. Status is 'outdated' — the stamped hash was computed from the pre-call
    //    primary, which the concurrent edit superseded. Intended semantics.
    const status = translationStatusForRow(
      after!.cells,
      after!.slug,
      after!.localizations,
      'de',
      predicate,
    )
    expect(status).toBe('outdated')
  })

  it('throws when the target row was deleted between the model call and the write', async () => {
    const created = await createDataRow(
      db,
      { id: 'r2', tableId: 'articles', cells: { title: 'Hello', slug: 'hello2' }, slug: 'hello2' },
      'u1',
    )
    await db`update data_rows set deleted_at = current_timestamp where id = ${'r2'}`

    await expect(
      applyTranslationPatch(db, {
        kind: 'row',
        row: created,
        locale: 'de',
        patch: { cells: { title: 'Hallo' }, sourceHash: 'x' },
        actorUserId: 'u1',
      }),
    ).rejects.toThrow('no longer exists')
  })
})
