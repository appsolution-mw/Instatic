/**
 * Handler-level round-trip for a data row's translation map.
 *
 * The Content workspace saves per-locale cell / slug / SEO overrides through
 * `PATCH /admin/api/cms/data/rows/:id`. This pins that the handler threads
 * `body.localizations` into `saveDataRowDraft` (present → overwrite) and honours
 * omit-means-untouched (absent → the stored map survives an ordinary
 * primary-content save). The repository round-trip itself is covered separately
 * (`server/repositories/data/rows/__tests__/localizations.test.ts`); this guards
 * the wire → handler → repo seam that the UI depends on.
 */
import { describe, expect, it } from 'bun:test'
import { createSqliteClient } from '../../../../db/sqlite'
import { sqliteMigrations } from '../../../../db/migrations-sqlite'
import { runMigrations } from '../../../../db/runMigrations'
import type { DbClient } from '../../../../db/client'
import { createUser } from '../../../../repositories/users'
import { createSession } from '../../../../auth/sessions'
import { hashSessionToken, SESSION_COOKIE_NAME } from '../../../../auth/tokens'
import { createDataTable } from '../../../../repositories/data/tables'
import { createDataRow } from '../../../../repositories/data/rows/mutations'
import { getDataRow } from '../../../../repositories/data/rows/read'
import { handleDataRowRoutes } from '../rows'

async function freshDb(): Promise<DbClient> {
  const db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
  return db
}

async function seedSession(db: DbClient): Promise<string> {
  await createUser(db, {
    id: 'u_admin',
    email: 'admin@example.com',
    displayName: 'Admin',
    passwordHash: 'x',
    roleId: 'admin',
  })
  const token = 'test-session-token'
  await createSession(db, {
    idHash: await hashSessionToken(token),
    userId: 'u_admin',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ipAddress: null,
    userAgent: null,
  })
  return token
}

function patchRow(rowId: string, token: string, body: unknown): Request {
  const req = new Request(`http://localhost/admin/api/cms/data/rows/${rowId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  // `cookie` is a forbidden header in the Request init filter, so set it on the
  // constructed Headers (same trick the capability test harness uses).
  req.headers.set('cookie', `${SESSION_COOKIE_NAME}=${token}`)
  return req
}

describe('PATCH /data/rows/:id localizations round-trip', () => {
  it('threads localizations through the handler into the stored row', async () => {
    const db = await freshDb()
    const token = await seedSession(db)
    await createDataTable(db, {
      id: 'tbl_articles',
      name: 'Posts',
      slug: 'articles',
      kind: 'postType',
      singularLabel: 'Post',
      pluralLabel: 'Posts',
    })
    const row = await createDataRow(db, {
      tableId: 'tbl_articles',
      cells: { title: 'About us', slug: 'about-us' },
      slug: 'about-us',
    })

    const res = await handleDataRowRoutes(
      patchRow(row.id, token, {
        cells: { title: 'About us', slug: 'about-us' },
        localizations: { de: { cells: { title: 'Über uns' }, slug: 'ueber-uns', sourceHash: 'abc123' } },
      }),
      db,
    )
    expect(res?.status).toBe(200)

    const stored = await getDataRow(db, row.id)
    expect(stored?.localizations?.de?.cells?.title).toBe('Über uns')
    expect(stored?.localizations?.de?.slug).toBe('ueber-uns')
  })

  it('omitting localizations leaves the stored translation map untouched', async () => {
    const db = await freshDb()
    const token = await seedSession(db)
    await createDataTable(db, {
      id: 'tbl_articles',
      name: 'Posts',
      slug: 'articles',
      kind: 'postType',
      singularLabel: 'Post',
      pluralLabel: 'Posts',
    })
    const row = await createDataRow(db, {
      tableId: 'tbl_articles',
      cells: { title: 'About us', slug: 'about-us' },
      slug: 'about-us',
      localizations: { de: { cells: { title: 'Über uns' } } },
    })

    // Ordinary primary-content save — no `localizations` key.
    const res = await handleDataRowRoutes(
      patchRow(row.id, token, { cells: { title: 'About us (edited)', slug: 'about-us' } }),
      db,
    )
    expect(res?.status).toBe(200)

    const stored = await getDataRow(db, row.id)
    expect(stored?.cells.title).toBe('About us (edited)')
    expect(stored?.localizations?.de?.cells?.title).toBe('Über uns')
  })
})
