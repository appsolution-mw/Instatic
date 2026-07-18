import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import type { Page, SiteSettings } from '@core/page-tree'
import { createSqliteClient } from '../../db/sqlite'
import { sqliteMigrations } from '../../db/migrations-sqlite'
import { runMigrations } from '../../db/runMigrations'
import type { DbClient } from '../../db/client'
import { createCredentialForUser } from '../credentials/store'
import { setDefaultForScope } from '../defaults/store'
import { translatePage, translateRow } from './engine'

// ---------------------------------------------------------------------------
// Fake HTTP harness — mirrors runStructured.test.ts: record request bodies,
// reply with a canned Anthropic tool_use SSE stream carrying `{ items }`.
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch

interface RecordedCall {
  url: string
  body: Record<string, unknown> | null
}
let calls: RecordedCall[] = []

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

function stubFetch(handler: (url: string, body: Record<string, unknown> | null) => Response): void {
  calls = []
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    const u = String(url)
    if (u.includes('openrouter.ai/api/v1/models')) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
    calls.push({ url: u, body })
    return handler(u, body)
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
  await db`
    insert into users (id, email, email_normalized, display_name, password_hash, role_id)
    values ('u1', 'u1@example.com', 'u1@example.com', 'User One', 'x', 'owner')
  `
  return db
}

async function setDefault(db: DbClient, scope: 'site' | 'content'): Promise<void> {
  const cred = await createCredentialForUser(db, 'u1', {
    providerId: 'anthropic',
    authMode: 'apiKey',
    displayLabel: 'Claude',
    apiKey: 'sk-test',
  })
  await setDefaultForScope(db, scope, cred.id, 'claude-test-model', 'u1')
}

const siteSettings: SiteSettings = {
  shortcuts: {},
  localization: {
    defaultLocale: 'en',
    locales: [
      { code: 'en', label: 'English', published: true, fallback: 'primary' },
      { code: 'de', label: 'German', published: true, fallback: 'primary' },
    ],
  },
}

function makePage(): Page {
  return {
    id: 'p1',
    slug: 'about',
    title: 'About',
    rootNodeId: 'root',
    nodes: {
      root: { id: 'root', moduleId: 'base.body', props: {}, breakpointOverrides: {}, children: ['h1'], classIds: [] },
      h1: { id: 'h1', moduleId: 'base.text', props: { text: 'Hello', tag: 'h1' }, breakpointOverrides: {}, children: [], classIds: [] },
    },
  } as unknown as Page
}

let db: DbClient
beforeEach(async () => {
  db = await freshDb()
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('engine self-registers the base modules', () => {
  it("engine.ts carries the side-effect import '@modules/base'", async () => {
    // A runtime "registry is empty without the import" test is impractical:
    // bun test runs the whole suite in one process and the registry is a global
    // singleton other suites populate, so absence can't be observed reliably.
    // Instead pin the source itself (architecture-test pattern): without this
    // import, `registry.get(nodeType)` is undefined for every node, the page
    // predicate yields false, all body copy is silently skipped, AND a wrong
    // empty-surface sourceHash gets stamped. See pageDiff.ts for the precedent.
    const source = await Bun.file(new URL('./engine.ts', import.meta.url)).text()
    expect(source).toContain(`import '@modules/base'`)
  })

  it('the page predicate resolves base.text props through the registry', async () => {
    // Behavioral counterpart: importing ONLY the engine must be enough for a
    // page with base.text copy to produce a non-empty inventory (one provider
    // call carrying the node item), proving registration is not left to callers.
    await setDefault(db, 'site')
    stubFetch(() =>
      sseResponse(
        anthropicToolStream('submit_translations', { items: [{ id: 'node:h1:text', text: 'Hallo' }] }),
      ),
    )
    const result = await translatePage(db, {
      page: makePage(),
      siteSettings,
      targetLocale: 'de',
      mode: 'all',
      actorUserId: 'u1',
    })
    expect(calls.length).toBe(1)
    expect(JSON.stringify(calls[0]!.body)).toContain('node:h1:text')
    expect(result.patch?.tree).toEqual({ h1: { text: 'Hallo' } })
  })
})

describe('translatePage — happy path', () => {
  it('drives one model call and maps the response into a mergeable patch', async () => {
    await setDefault(db, 'site')
    stubFetch(() =>
      sseResponse(
        anthropicToolStream('submit_translations', {
          items: [
            { id: 'node:h1:text', text: 'Hallo' },
            { id: 'slug', text: 'ueber-uns' },
          ],
        }),
      ),
    )

    const result = await translatePage(db, {
      page: makePage(),
      siteSettings,
      targetLocale: 'de',
      mode: 'all',
      actorUserId: 'u1',
    })

    expect(result.patch?.tree).toEqual({ h1: { text: 'Hallo' } })
    expect(result.patch?.slug).toBe('ueber-uns')
    expect(typeof result.patch?.sourceHash).toBe('string')
    expect(result.translated).toBe(2)
    expect(result.skippedExisting).toBe(0)
    expect(result.dropped).toBe(0)

    // Exactly one provider call, forcing the translate tool, with the target locale in the prompt.
    expect(calls.length).toBe(1)
    const body = calls[0]!.body!
    expect(body.tool_choice).toEqual({ type: 'tool', name: 'submit_translations' })
    const serialized = JSON.stringify(body)
    expect(serialized).toContain('German')
    expect(serialized).toContain('node:h1:text')
  })
})

describe('translatePage — empty inventory short-circuit', () => {
  it('returns patch null WITHOUT calling the model when everything is already translated', async () => {
    await setDefault(db, 'site')
    stubFetch(() => sseResponse([]))

    const page = makePage()
    // Pre-translate every string in the surface for `de`: h1.text + slug.
    page.localizations = { de: { tree: { h1: { text: 'Hallo' } }, slug: 'ueber-uns' } }

    const result = await translatePage(db, {
      page,
      siteSettings,
      targetLocale: 'de',
      mode: 'missing',
      actorUserId: 'u1',
    })

    expect(result.patch).toBeNull()
    expect(result.translated).toBe(0)
    expect(result.skippedExisting).toBe(2)
    expect(result.costUsd).toBe(0)
    // No model call was ever made.
    expect(calls.length).toBe(0)
  })
})

describe('translateRow — happy path', () => {
  const fields = [
    { type: 'text', id: 'title', label: 'Title' },
    { type: 'richText', id: 'body', label: 'Body' },
    { type: 'text', id: 'slug', label: 'Slug' },
    { type: 'number', id: 'rating', label: 'Rating' },
  ] as unknown as Parameters<typeof translateRow>[1]['fields']

  it('translates text-like cells + slug, skipping non-translatable fields', async () => {
    await setDefault(db, 'content')
    stubFetch(() =>
      sseResponse(
        anthropicToolStream('submit_translations', {
          items: [
            { id: 'cell:title', text: 'Hallo' },
            { id: 'cell:body', text: 'Textkörper' },
            { id: 'slug', text: 'Hallo Welt' },
          ],
        }),
      ),
    )

    const result = await translateRow(db, {
      cells: { title: 'Hello', body: 'Body', slug: 'hello', rating: 5 },
      slug: 'hello',
      localizations: undefined,
      fields,
      siteSettings,
      targetLocale: 'de',
      mode: 'all',
      actorUserId: 'u1',
    })

    expect(result.patch?.cells).toEqual({ title: 'Hallo', body: 'Textkörper' })
    expect(result.patch?.slug).toBe('hallo-welt') // normalized via slugFromTitle
    expect(result.translated).toBe(3)
    expect(calls.length).toBe(1)
  })

  it('routes seoTitle / seoDescription cells into patch.seo, never patch.cells', async () => {
    await setDefault(db, 'content')
    const seoFields = [
      { type: 'text', id: 'title', label: 'Title' },
      { type: 'text', id: 'seoTitle', label: 'SEO title' },
      { type: 'longText', id: 'seoDescription', label: 'SEO description' },
      { type: 'text', id: 'slug', label: 'Slug' },
    ] as unknown as Parameters<typeof translateRow>[1]['fields']

    stubFetch(() =>
      sseResponse(
        anthropicToolStream('submit_translations', {
          items: [
            { id: 'cell:title', text: 'Hallo' },
            { id: 'cell:seoTitle', text: 'SEO Titel' },
            { id: 'cell:seoDescription', text: 'SEO Beschreibung' },
          ],
        }),
      ),
    )

    const result = await translateRow(db, {
      cells: { title: 'Hello', seoTitle: 'SEO Title', seoDescription: 'SEO Description', slug: 'hello' },
      slug: 'hello',
      localizations: undefined,
      fields: seoFields,
      siteSettings,
      targetLocale: 'de',
      mode: 'all',
      actorUserId: 'u1',
    })

    // SEO lands in `.seo` (where the Content UI + publisher read it)...
    expect(result.patch?.seo).toEqual({ title: 'SEO Titel', description: 'SEO Beschreibung' })
    // ...and NOT in `.cells` (the old, invisible slot).
    expect(result.patch?.cells).toEqual({ title: 'Hallo' })
    expect(result.patch?.cells?.seoTitle).toBeUndefined()
    expect(result.patch?.cells?.seoDescription).toBeUndefined()
  })
})
