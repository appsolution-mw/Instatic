/**
 * Handler tests for the bulk translation run endpoints
 * (`POST/GET /admin/api/cms/translate/runs`, `POST .../runs/:id/cancel`).
 *
 * Coverage: capability gating (ai-write floor + BOTH content cap families),
 * locale validation, the create → response shape, single-active-run 409,
 * GET latest+recent progress, and cancel.
 *
 * No provider HTTP is stubbed — creating a run only ENUMERATES pending items
 * (pure reads) and inserts a row; the translation itself happens on the
 * scheduler tick, which these endpoint tests do not drive.
 */
import { describe, expect, it, beforeEach } from 'bun:test'
import { createSqliteClient } from '../../../db/sqlite'
import { sqliteMigrations } from '../../../db/migrations-sqlite'
import { runMigrations } from '../../../db/runMigrations'
import type { DbClient } from '../../../db/client'
import { createUser } from '../../../repositories/users'
import { createSession } from '../../../auth/sessions'
import { hashSessionToken, SESSION_COOKIE_NAME } from '../../../auth/tokens'
import { createCustomRole } from '../../../repositories/roles'
import { createDataRow } from '../../../repositories/data/rows/mutations'
import { getActiveRunForLocale } from '../../../repositories/translationRuns'
import { DEFAULT_SITE_SETTINGS } from '@core/page-tree'
import type { CoreCapability } from '../../../auth/capabilities'
import { handleTranslateRunRoutes } from '../translateRuns'

async function freshDb(): Promise<DbClient> {
  const db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
  const settings = {
    ...structuredClone(DEFAULT_SITE_SETTINGS),
    localization: {
      defaultLocale: 'en',
      locales: [
        { code: 'en', label: 'English', published: true, fallback: 'primary' },
        { code: 'de', label: 'German', published: true, fallback: 'primary' },
      ],
    },
  }
  await db`
    insert into site (id, name, settings_json)
    values ('default', 'Test', ${{ cmsSiteSchemaVersion: 1, site: { settings } }})
  `
  return db
}

let userSeq = 0
async function seedUserSession(db: DbClient, roleId: string): Promise<string> {
  const id = `u_${userSeq++}`
  await createUser(db, { id, email: `${id}@example.com`, displayName: id, passwordHash: 'x', roleId })
  const token = `tok_${id}`
  await createSession(db, {
    idHash: await hashSessionToken(token),
    userId: id,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ipAddress: null,
    userAgent: null,
  })
  return token
}

async function seedRole(db: DbClient, name: string, capabilities: CoreCapability[]): Promise<string> {
  const role = await createCustomRole(db, { name, description: name, capabilities })
  return role.id
}

async function seedPage(db: DbClient, id: string): Promise<void> {
  await createDataRow(db, {
    id,
    tableId: 'pages',
    cells: {
      title: 'About',
      slug: id,
      body: {
        rootNodeId: 'root',
        nodes: {
          root: { id: 'root', moduleId: 'base.body', props: {}, breakpointOverrides: {}, children: ['h1'], classIds: [] },
          h1: { id: 'h1', moduleId: 'base.text', props: { text: 'Hello', tag: 'h1' }, breakpointOverrides: {}, children: [], classIds: [] },
        },
      },
    },
    slug: id,
  })
}

function post(token: string, path: string, body?: unknown): Request {
  const req = new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  req.headers.set('cookie', `${SESSION_COOKIE_NAME}=${token}`)
  return req
}

function get(token: string, path: string): Request {
  const req = new Request(`http://localhost${path}`, { method: 'GET' })
  req.headers.set('cookie', `${SESSION_COOKIE_NAME}=${token}`)
  return req
}

const FULL_CAPS: CoreCapability[] = [
  'ai.tools.write',
  'site.content.edit',
  'content.edit.any',
]

let db: DbClient
beforeEach(async () => {
  db = await freshDb()
  userSeq = 0
})

// ---------------------------------------------------------------------------
// Gating
// ---------------------------------------------------------------------------

describe('translate runs — gating', () => {
  it('403 without ai.tools.write', async () => {
    const roleId = await seedRole(db, 'no-ai', ['site.content.edit', 'content.edit.any'])
    const token = await seedUserSession(db, roleId)
    const res = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)
    expect(res?.status).toBe(403)
  })

  it('403 when missing a page-content cap (only row caps)', async () => {
    const roleId = await seedRole(db, 'rows-only', ['ai.tools.write', 'content.edit.any'])
    const token = await seedUserSession(db, roleId)
    const res = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)
    expect(res?.status).toBe(403)
  })

  it('403 when missing a row-content cap (only page caps)', async () => {
    const roleId = await seedRole(db, 'pages-only', ['ai.tools.write', 'site.content.edit'])
    const token = await seedUserSession(db, roleId)
    const res = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)
    expect(res?.status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// Locale validation
// ---------------------------------------------------------------------------

describe('translate runs — locale validation', () => {
  it('400 for an unconfigured locale', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    const res = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'zz', mode: 'all' }), db)
    expect(res?.status).toBe(400)
  })

  it('400 for the default locale', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    const res = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'en', mode: 'all' }), db)
    expect(res?.status).toBe(400)
  })
})

// ---------------------------------------------------------------------------
// Create + single active run
// ---------------------------------------------------------------------------

describe('translate runs — create', () => {
  it('creates a running run with total = pending count', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db, 'page-1')

    const res = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)
    expect(res?.status).toBe(201)
    const run = (await res!.json()) as { id: string; locale: string; status: string; total: number; done: number }
    expect(run.locale).toBe('de')
    expect(run.status).toBe('running')
    expect(run.total).toBe(1)
    expect(run.done).toBe(0)
    expect((await getActiveRunForLocale(db, 'de'))?.id).toBe(run.id)
  })

  it('completes immediately when nothing is pending', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    // No pages seeded → nothing to translate.
    const res = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)
    expect(res?.status).toBe(201)
    const run = (await res!.json()) as { status: string; total: number }
    expect(run.total).toBe(0)
    expect(run.status).toBe('completed')
  })

  it('409 when a run for the locale is already in progress', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db, 'page-1')

    const first = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)
    expect(first?.status).toBe(201)

    const second = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)
    expect(second?.status).toBe(409)
    const json = (await second!.json()) as { code?: string }
    expect(json.code).toBe('run_in_progress')
  })
})

// ---------------------------------------------------------------------------
// GET + cancel
// ---------------------------------------------------------------------------

describe('translate runs — read + cancel', () => {
  it('GET returns latest + recent for the locale', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db, 'page-1')
    await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)

    const res = await handleTranslateRunRoutes(get(token, '/admin/api/cms/translate/runs?locale=de'), db)
    expect(res?.status).toBe(200)
    const json = (await res!.json()) as { latest: { locale: string } | null; recent: unknown[] }
    expect(json.latest?.locale).toBe('de')
    expect(json.recent.length).toBe(1)
  })

  it('GET 400 without a locale query parameter', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    const res = await handleTranslateRunRoutes(get(token, '/admin/api/cms/translate/runs'), db)
    expect(res?.status).toBe(400)
  })

  it('cancel flips a running run to cancelled', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db, 'page-1')
    const created = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs', { locale: 'de', mode: 'all' }), db)
    const { id } = (await created!.json()) as { id: string }

    const res = await handleTranslateRunRoutes(post(token, `/admin/api/cms/translate/runs/${id}/cancel`), db)
    expect(res?.status).toBe(200)
    const run = (await res!.json()) as { status: string }
    expect(run.status).toBe('cancelled')
  })

  it('cancel 404 for an unknown run id', async () => {
    const roleId = await seedRole(db, 'full', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    const res = await handleTranslateRunRoutes(post(token, '/admin/api/cms/translate/runs/ghost/cancel'), db)
    expect(res?.status).toBe(404)
  })
})
