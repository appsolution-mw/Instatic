/**
 * Handler-level tests for `POST /admin/api/cms/translate`.
 *
 * The translation engine + driver run for real; only the provider HTTP layer is
 * stubbed (mirrors the P3-2 engine test: a canned Anthropic `tool_use` SSE
 * stream carrying `{ items }`). This exercises the whole wire → handler → engine
 * → server-apply write seam.
 *
 * Coverage: capability gating per target kind, locale validation
 * (unknown/default), missing target, return-mode (response shape + NO db
 * write), server-mode (merged localizations + seq bump + unrelated locales and
 * untranslated keys survive), and the not-configured error mapping.
 */
import { describe, expect, it, afterEach, beforeEach } from 'bun:test'
import { createSqliteClient } from '../../../db/sqlite'
import { sqliteMigrations } from '../../../db/migrations-sqlite'
import { runMigrations } from '../../../db/runMigrations'
import type { DbClient } from '../../../db/client'
import { createUser } from '../../../repositories/users'
import { createSession } from '../../../auth/sessions'
import { hashSessionToken, SESSION_COOKIE_NAME } from '../../../auth/tokens'
import { createCustomRole } from '../../../repositories/roles'
import { createDataTable } from '../../../repositories/data/tables'
import { createDataRow } from '../../../repositories/data/rows/mutations'
import { getDataRow } from '../../../repositories/data/rows/read'
import { createCredentialForUser } from '../../../ai/credentials/store'
import { setDefaultForScope } from '../../../ai/defaults/store'
import { createEditorBridgeStream } from '../../../ai/mcp/editorBridge'
import { buildPostTypeDefaultFields } from '@core/data/fields'
import { DEFAULT_SITE_SETTINGS } from '@core/page-tree'
import type { CoreCapability } from '../../../auth/capabilities'
import { handleTranslateRoutes } from '../translate'

// ---------------------------------------------------------------------------
// Provider HTTP stub — same shape as runStructured.test.ts / engine.test.ts.
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch
let calls: { url: string }[] = []

function sseResponse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function anthropicToolStream(name: string, input: unknown): unknown[] {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 20 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } },
    { type: 'message_stop' },
  ]
}

/** Reply to every translate call with the given `{ items }`. */
function stubItems(items: { id: string; text: string }[]): void {
  calls = []
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url)
    if (u.includes('openrouter.ai/api/v1/models')) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    calls.push({ url: u })
    return sseResponse(anthropicToolStream('submit_translations', { items }))
  }) as unknown as typeof fetch
}

afterEach(() => {
  globalThis.fetch = realFetch
})

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async function freshDb(): Promise<DbClient> {
  const db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
  // Site shell with en (default) + de (secondary) locales.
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
  await createUser(db, {
    id,
    email: `${id}@example.com`,
    displayName: id,
    passwordHash: 'x',
    roleId,
  })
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

/** Create a non-system role with an exact capability set and return its id. */
async function seedRole(db: DbClient, name: string, capabilities: CoreCapability[]): Promise<string> {
  const role = await createCustomRole(db, { name, description: name, capabilities })
  return role.id
}

async function setScopeDefault(db: DbClient, scope: 'site' | 'content'): Promise<void> {
  const cred = await createCredentialForUser(db, 'u_0', {
    providerId: 'anthropic',
    authMode: 'apiKey',
    displayLabel: 'Claude',
    apiKey: 'sk-test',
  })
  await setDefaultForScope(db, scope, cred.id, 'claude-test-model', 'u_0')
}

async function seedPage(
  db: DbClient,
  localizations?: Record<string, unknown>,
): Promise<string> {
  const row = await createDataRow(db, {
    id: 'page-1',
    tableId: 'pages',
    cells: {
      title: 'About',
      slug: 'about',
      body: {
        rootNodeId: 'root',
        nodes: {
          root: { id: 'root', moduleId: 'base.body', props: {}, breakpointOverrides: {}, children: ['h1'], classIds: [] },
          h1: { id: 'h1', moduleId: 'base.text', props: { text: 'Hello', tag: 'h1' }, breakpointOverrides: {}, children: [], classIds: [] },
        },
      },
    },
    slug: 'about',
    ...(localizations ? { localizations: localizations as never } : {}),
  })
  return row.id
}

async function seedRowInTable(
  db: DbClient,
  localizations?: Record<string, unknown>,
): Promise<string> {
  await createDataTable(db, {
    id: 'tbl_articles',
    name: 'Articles',
    slug: 'articles',
    kind: 'postType',
    singularLabel: 'Article',
    pluralLabel: 'Articles',
    fields: buildPostTypeDefaultFields(),
  })
  const row = await createDataRow(db, {
    id: 'row-1',
    tableId: 'tbl_articles',
    cells: { title: 'Hello', body: 'Body', slug: 'hello' },
    slug: 'hello',
    ...(localizations ? { localizations: localizations as never } : {}),
  })
  return row.id
}

function postTranslate(token: string, body: unknown): Request {
  const req = new Request('http://localhost/admin/api/cms/translate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify(body),
  })
  req.headers.set('cookie', `${SESSION_COOKIE_NAME}=${token}`)
  return req
}

async function rowSeq(db: DbClient, id: string): Promise<number> {
  const { rows } = await db<{ seq: number }>`select seq from data_rows where id = ${id}`
  return Number(rows[0]?.seq ?? 0)
}

// Full-capability role: an AI-write + all-content operator (mirrors admin).
const FULL_CAPS: CoreCapability[] = [
  'ai.tools.write',
  'site.content.edit',
  'site.structure.edit',
  'content.edit.any',
  'content.manage',
]

let db: DbClient
beforeEach(async () => {
  db = await freshDb()
  userSeq = 0
})

// ---------------------------------------------------------------------------
// Gating
// ---------------------------------------------------------------------------

describe('translate endpoint — capability gating', () => {
  it('403 when the caller lacks ai.tools.write (even with content caps)', async () => {
    const roleId = await seedRole(db, 'no-ai', ['site.content.edit', 'content.edit.any'])
    const token = await seedUserSession(db, roleId)
    await seedPage(db)
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(403)
  })

  it('403 on a page target when the caller has ai.tools.write but no site-content cap', async () => {
    // content.edit.any authorizes ROWS, not pages — the per-kind gate must reject a page target.
    const roleId = await seedRole(db, 'rows-only', ['ai.tools.write', 'content.edit.any'])
    const token = await seedUserSession(db, roleId)
    await seedPage(db)
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(403)
  })

  it('does NOT reject a row target for the same ai.tools.write + content.edit.any caller', async () => {
    const roleId = await seedRole(db, 'rows-only-2', ['ai.tools.write', 'content.edit.any'])
    const token = await seedUserSession(db, roleId)
    await seedRowInTable(db)
    await setScopeDefault(db, 'content')
    stubItems([{ id: 'cell:title', text: 'Hallo' }])
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'row', id: 'row-1' }, locale: 'de', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// Locale + target validation
// ---------------------------------------------------------------------------

describe('translate endpoint — locale + target validation', () => {
  it('400 for an unconfigured locale', async () => {
    const roleId = await seedRole(db, 'full-a', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db)
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'zz', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(400)
  })

  it('400 for the default locale (nothing to translate)', async () => {
    const roleId = await seedRole(db, 'full-b', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db)
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'en', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(400)
  })

  it("row-kind targeting a PAGES row is rejected — closes the kind-swap authorization escape", async () => {
    // A caller with only ROW_WRITE_CAPS must not reach a page by declaring its
    // row id as kind:'row' (that would bypass the per-kind capability gate).
    const roleId = await seedRole(db, 'rows-only-3', ['ai.tools.write', 'content.edit.any'])
    const token = await seedUserSession(db, roleId)
    await seedPage(db)
    // A configured content default + stub proves the rejection is the table
    // guard, not an accidental not-configured 400.
    await setScopeDefault(db, 'content')
    stubItems([{ id: 'cell:title', text: 'Hallo' }])
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'row', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'server' }),
      db,
    )
    expect(res?.status).toBe(400)
    const json = (await res!.json()) as { error: string; code?: string }
    expect(json.code).not.toBe('ai_not_configured')
    expect(calls.length).toBe(0) // rejected before any model call
    // Nothing was written.
    const stored = await getDataRow(db, 'page-1')
    expect(stored?.localizations).toBeUndefined()
  })

  it('row-kind targeting a components/layouts row is rejected', async () => {
    const roleId = await seedRole(db, 'full-h', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await createDataRow(db, {
      id: 'vc-1',
      tableId: 'components',
      cells: { name: 'Card' },
      slug: 'card',
    })
    await setScopeDefault(db, 'content')
    stubItems([{ id: 'cell:name', text: 'Karte' }])
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'row', id: 'vc-1' }, locale: 'de', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(400)
    const json = (await res!.json()) as { error: string; code?: string }
    expect(json.code).not.toBe('ai_not_configured')
    expect(calls.length).toBe(0)
  })

  it('404 when the target row does not exist', async () => {
    const roleId = await seedRole(db, 'full-c', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'ghost' }, locale: 'de', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// return mode
// ---------------------------------------------------------------------------

describe('translate endpoint — return mode', () => {
  it('returns the patch + stats and writes NOTHING to the db', async () => {
    const roleId = await seedRole(db, 'full-d', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db)
    await setScopeDefault(db, 'site')
    stubItems([
      { id: 'node:h1:text', text: 'Hallo' },
      { id: 'slug', text: 'ueber-uns' },
    ])
    const seqBefore = await rowSeq(db, 'page-1')

    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(200)
    const json = (await res!.json()) as {
      applied: boolean
      patch: { tree?: Record<string, unknown>; slug?: string; sourceHash?: string } | null
      stats: { translated: number; skippedExisting: number; dropped: number }
      costUsd: number
    }
    expect(json.applied).toBe(false)
    expect(json.patch?.tree).toEqual({ h1: { text: 'Hallo' } })
    expect(json.patch?.slug).toBe('ueber-uns')
    expect(json.stats.translated).toBe(2)
    expect(typeof json.costUsd).toBe('number')

    // No write: localizations untouched, seq unchanged.
    const stored = await getDataRow(db, 'page-1')
    expect(stored?.localizations).toBeUndefined()
    expect(await rowSeq(db, 'page-1')).toBe(seqBefore)
  })
})

// ---------------------------------------------------------------------------
// server mode
// ---------------------------------------------------------------------------

describe('translate endpoint — server mode', () => {
  it('merges the patch into localizations, bumps the seq, and preserves unrelated locales + untranslated keys', async () => {
    const roleId = await seedRole(db, 'full-e', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    // Existing de override: an SEO title the engine will NOT translate (kept),
    // plus an fr locale that must remain untouched.
    await seedPage(db, {
      de: { tree: { h1: { text: 'ALT' } }, seo: { title: 'Alt Titel' }, sourceHash: 'old-hash' },
      fr: { slug: 'fr-slug' },
    })
    await setScopeDefault(db, 'site')
    stubItems([
      { id: 'node:h1:text', text: 'Hallo' },
      { id: 'slug', text: 'ueber-uns' },
    ])
    const seqBefore = await rowSeq(db, 'page-1')

    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'server' }),
      db,
    )
    expect(res?.status).toBe(200)
    const json = (await res!.json()) as { applied: boolean; patch: unknown }
    expect(json.applied).toBe(true)
    // Server mode never hands the patch back — the write already happened.
    expect(json.patch).toBeNull()

    const stored = await getDataRow(db, 'page-1')
    const de = stored?.localizations?.de as {
      tree?: Record<string, Record<string, unknown>>
      slug?: string
      seo?: { title?: string }
      sourceHash?: string
    }
    // Patch keys win.
    expect(de.tree?.h1?.text).toBe('Hallo')
    expect(de.slug).toBe('ueber-uns')
    // Untranslated existing key survives; sourceHash replaced by the patch's.
    expect(de.seo?.title).toBe('Alt Titel')
    expect(de.sourceHash).not.toBe('old-hash')
    // Unrelated locale untouched.
    expect((stored?.localizations?.fr as { slug?: string }).slug).toBe('fr-slug')
    // Seq bumped for reconciliation.
    expect(await rowSeq(db, 'page-1')).toBeGreaterThan(seqBefore)
  })

  it('server mode with an already-fully-translated page (missing mode) writes nothing', async () => {
    const roleId = await seedRole(db, 'full-f', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db, { de: { tree: { h1: { text: 'Hallo' } }, slug: 'ueber-uns' } })
    await setScopeDefault(db, 'site')
    stubItems([]) // never reached — empty inventory short-circuits.
    const seqBefore = await rowSeq(db, 'page-1')

    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'missing', apply: 'server' }),
      db,
    )
    expect(res?.status).toBe(200)
    const json = (await res!.json()) as { applied: boolean; stats: { skippedExisting: number } }
    expect(json.applied).toBe(false)
    expect(json.stats.skippedExisting).toBe(2)
    expect(calls.length).toBe(0) // no model call
    expect(await rowSeq(db, 'page-1')).toBe(seqBefore) // no write
  })
})

// ---------------------------------------------------------------------------
// open-workspace guard
// ---------------------------------------------------------------------------

describe('translate endpoint — open-workspace guard for server apply', () => {
  it("409 when the acting user's matching workspace bridge is open; return mode unaffected; works after close", async () => {
    const roleId = await seedRole(db, 'full-ws', FULL_CAPS)
    // First user in a fresh db is always 'u_0' (userSeq resets in beforeEach).
    const token = await seedUserSession(db, roleId)
    await seedPage(db)
    await setScopeDefault(db, 'site')
    stubItems([{ id: 'node:h1:text', text: 'Hallo' }])

    // Open the u_0 SITE workspace bridge (page targets map to the site scope).
    const ac = new AbortController()
    createEditorBridgeStream('u_0', 'site', ac.signal)
    try {
      const denied = await handleTranslateRoutes(
        postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'server' }),
        db,
      )
      expect(denied?.status).toBe(409)
      const deniedJson = (await denied!.json()) as { error: string; code?: string }
      expect(deniedJson.code).toBe('workspace_open')
      // Nothing was written.
      expect((await getDataRow(db, 'page-1'))?.localizations).toBeUndefined()

      // Return mode is the intended path while the workspace is open.
      const returned = await handleTranslateRoutes(
        postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'return' }),
        db,
      )
      expect(returned?.status).toBe(200)
    } finally {
      ac.abort()
    }

    // Bridge closed → server apply proceeds.
    const applied = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'server' }),
      db,
    )
    expect(applied?.status).toBe(200)
    expect((await getDataRow(db, 'page-1'))?.localizations?.de).toBeDefined()
  })

  it('row targets check the CONTENT scope bridge (a site bridge does not block them)', async () => {
    const roleId = await seedRole(db, 'full-ws2', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedRowInTable(db)
    await setScopeDefault(db, 'content')
    stubItems([{ id: 'cell:title', text: 'Hallo' }])

    const siteAc = new AbortController()
    const contentAc = new AbortController()
    createEditorBridgeStream('u_0', 'site', siteAc.signal)
    try {
      // Site bridge open, content bridge closed → row server-apply is allowed.
      const ok = await handleTranslateRoutes(
        postTranslate(token, { target: { kind: 'row', id: 'row-1' }, locale: 'de', mode: 'all', apply: 'server' }),
        db,
      )
      expect(ok?.status).toBe(200)

      createEditorBridgeStream('u_0', 'content', contentAc.signal)
      const denied = await handleTranslateRoutes(
        postTranslate(token, { target: { kind: 'row', id: 'row-1' }, locale: 'de', mode: 'all', apply: 'server' }),
        db,
      )
      expect(denied?.status).toBe(409)
    } finally {
      siteAc.abort()
      contentAc.abort()
    }
  })
})

// ---------------------------------------------------------------------------
// not-configured
// ---------------------------------------------------------------------------

describe('translate endpoint — not-configured mapping', () => {
  it('400 with a distinguishable code when no provider default is set for the scope', async () => {
    const roleId = await seedRole(db, 'full-g', FULL_CAPS)
    const token = await seedUserSession(db, roleId)
    await seedPage(db)
    // No setScopeDefault → runStructured throws AiNotConfiguredError.
    stubItems([{ id: 'node:h1:text', text: 'Hallo' }])
    const res = await handleTranslateRoutes(
      postTranslate(token, { target: { kind: 'page', id: 'page-1' }, locale: 'de', mode: 'all', apply: 'return' }),
      db,
    )
    expect(res?.status).toBe(400)
    const json = (await res!.json()) as { error: string; code?: string }
    expect(json.code).toBe('ai_not_configured')
    expect(json.error.length).toBeGreaterThan(0)
  })
})
