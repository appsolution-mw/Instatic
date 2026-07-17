/**
 * Handler-level round-trip for a page's translation map through the
 * transactional site-document save (`PUT /admin/api/cms/site-document`).
 *
 * Regression guard for the "cleared translations resurrect on reload" bug: the
 * editor prunes a page's last locale override to `localizations: {}` (never
 * `undefined`), and this handler must forward that `{}` to the write layer so
 * the stored `localizations_json` is OVERWRITTEN to empty. If the handler (or
 * the editor) sent `undefined` instead, the omit-means-untouched branch would
 * leave the stored map in place and the removed translations would come back on
 * the next load and in publish.
 *
 * The repository-level omit/overwrite contract is covered separately
 * (`server/repositories/data/rows/__tests__/localizations.test.ts`); this pins
 * the wire → handler → repo seam the site editor depends on.
 */
import { describe, expect, it } from 'bun:test'
import { createSqliteClient } from '../../../db/sqlite'
import { sqliteMigrations } from '../../../db/migrations-sqlite'
import { runMigrations } from '../../../db/runMigrations'
import type { DbClient } from '../../../db/client'
import { createUser } from '../../../repositories/users'
import { createSession } from '../../../auth/sessions'
import { hashSessionToken, SESSION_COOKIE_NAME } from '../../../auth/tokens'
import { getDataRow } from '../../../repositories/data/rows/read'
import { handleSiteDocumentRoutes } from '../siteDocument'
import { makePage, makeSite } from '../../../../src/__tests__/fixtures'
import type { Page } from '@core/page-tree'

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

function saveSite(token: string, page: Page): Request {
  const site = makeSite({ pages: [page] })
  const req = new Request('http://localhost/admin/api/cms/site-document', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mode: 'incremental',
      site,
      changedPages: [page],
      deletedPageIds: [],
      changedComponents: [],
      deletedComponentIds: [],
      changedLayouts: [],
      deletedLayoutIds: [],
    }),
  })
  req.headers.set('cookie', `${SESSION_COOKIE_NAME}=${token}`)
  return req
}

describe('PUT /site-document localizations clear round-trip', () => {
  it('a page carrying localizations: {} clears the stored map', async () => {
    const db = await freshDb()
    const token = await seedSession(db)

    // 1. Save the page WITH a translation override.
    const translated = makePage({
      id: 'page-1',
      slug: 'index',
      title: 'Home',
      localizations: { de: { slug: 'startseite', seo: { title: 'Titel' }, sourceHash: 'abcdef0123456789' } },
    })
    const res1 = await handleSiteDocumentRoutes(saveSite(token, translated), db)
    expect(res1?.status).toBe(200)
    const stored1 = await getDataRow(db, 'page-1')
    expect(stored1?.localizations?.de?.slug).toBe('startseite')

    // 2. Clear the last override — the editor sends `localizations: {}`.
    const cleared = makePage({ id: 'page-1', slug: 'index', title: 'Home', localizations: {} })
    const res2 = await handleSiteDocumentRoutes(saveSite(token, cleared), db)
    expect(res2?.status).toBe(200)

    // The stored map is overwritten to empty — the stale `de` override is gone,
    // so nothing resurrects on the next load or in publish. (`{}` and NULL are
    // equivalent "no translations" at the read layer; the fix is that the old
    // map no longer survives the save.)
    const stored2 = await getDataRow(db, 'page-1')
    expect(stored2?.localizations?.de).toBeUndefined()
    expect(stored2?.localizations ?? {}).toEqual({})
  })

  it('an untouched page (localizations omitted) leaves a stored map intact', async () => {
    const db = await freshDb()
    const token = await seedSession(db)

    const translated = makePage({
      id: 'page-2',
      slug: 'about',
      title: 'About',
      localizations: { de: { slug: 'ueber-uns', sourceHash: 'abcdef0123456789' } },
    })
    expect((await handleSiteDocumentRoutes(saveSite(token, translated), db))?.status).toBe(200)

    // Re-save the SAME page object without touching localizations. `makePage`
    // carries `localizations` through, so to model "never had translations" we
    // save a page whose key is absent — the omit path must not clear a map that
    // a different save had written.
    const primaryEdit = makePage({ id: 'page-2', slug: 'about', title: 'About (edited)' })
    delete (primaryEdit as { localizations?: unknown }).localizations
    expect((await handleSiteDocumentRoutes(saveSite(token, primaryEdit), db))?.status).toBe(200)

    const stored = await getDataRow(db, 'page-2')
    expect(stored?.localizations?.de?.slug).toBe('ueber-uns')
  })
})
