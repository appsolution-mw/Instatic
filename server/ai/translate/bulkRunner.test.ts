import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { createSqliteClient } from '../../db/sqlite'
import { sqliteMigrations } from '../../db/migrations-sqlite'
import { runMigrations } from '../../db/runMigrations'
import type { DbClient } from '../../db/client'
import { createCredentialForUser } from '../credentials/store'
import { setDefaultForScope } from '../defaults/store'
import { createDataRow } from '../../repositories/data/rows/mutations'
import {
  createTranslationRun,
  getTranslationRun,
} from '../../repositories/translationRuns'
import { tickBulkTranslation } from './bulkRunner'

// ---------------------------------------------------------------------------
// Fake HTTP harness — a good item echoes a translation; a "poison" item (its
// source text carries the POISON marker) gets an empty tool result, which the
// engine maps to a null patch (a deterministic per-item failure).
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch

function sseResponse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function anthropicToolStream(input: unknown): unknown[] {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 20 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'submit_translations' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } },
    { type: 'message_stop' },
  ]
}

function stubFetch(): void {
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    const u = String(url)
    if (u.includes('openrouter.ai/api/v1/models')) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    const serialized = typeof init?.body === 'string' ? init.body : ''
    if (serialized.includes('POISON')) {
      // Deterministic per-item failure: no usable items → null patch → skip.
      return sseResponse(anthropicToolStream({ items: [] }))
    }
    return sseResponse(anthropicToolStream({ items: [{ id: 'cell:title', text: 'Übersetzt' }] }))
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
  // Draft site with `de` as a published secondary locale.
  const settings = {
    shortcuts: {},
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
    values ('default', 'Test', ${{ cmsSiteSchemaVersion: 1, site: { id: 'default', settings } }})
  `
  const cred = await createCredentialForUser(db, 'u1', {
    providerId: 'anthropic',
    authMode: 'apiKey',
    displayLabel: 'Claude',
    apiKey: 'sk-test',
  })
  await setDefaultForScope(db, 'content', cred.id, 'claude-test-model', 'u1')
  return db
}

/** Seed a `posts` row; a POISON title makes the model return no translation. */
async function seedPost(db: DbClient, n: number, poison: boolean): Promise<void> {
  const label = poison ? `POISON ${n}` : `GOOD ${n}`
  await createDataRow(
    db,
    { id: `row-${poison ? 'p' : 'g'}-${n}`, tableId: 'posts', cells: { title: label }, slug: `${poison ? 'poison' : 'good'}-${n}` },
    'u1',
  )
}

/** Tick until the run leaves `running`, or a tick cap trips (guards a hang). */
async function drain(db: DbClient, runId: string, maxTicks = 30): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    const run = await getTranslationRun(db, runId)
    if (!run || run.status !== 'running') return
    await tickBulkTranslation(db)
  }
}

let db: DbClient
beforeEach(async () => {
  db = await freshDb()
  stubFetch()
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('bulk runner — poison-batch fail-fast (I3)', () => {
  it('translates good items even when the enumeration head is all poison, then fails with failed = poison count', async () => {
    // 4 poison items FIRST (the stable enumeration head), then 6 good ones.
    for (let n = 1; n <= 4; n += 1) await seedPost(db, n, true)
    for (let n = 1; n <= 6; n += 1) await seedPost(db, n, false)

    const run = await createTranslationRun(db, {
      id: 'run1',
      locale: 'de',
      mode: 'all',
      total: 10,
      createdByUserId: 'u1',
    })
    expect(run).not.toBeNull()

    await drain(db, 'run1')

    const finished = await getTranslationRun(db, 'run1')
    expect(finished?.status).toBe('failed')
    // The 6 good items were translated despite the poison head; only the 4
    // poison items are counted as failed.
    expect(finished?.done).toBe(6)
    expect(finished?.failed).toBe(4)

    // The good rows actually carry a `de` override now.
    const good = await db`select id, localizations_json from data_rows where id = ${'row-g-1'}`
    const loc = good.rows[0]!.localizations_json as Record<string, unknown> | null
    expect(loc).not.toBeNull()
    expect(loc!.de).toBeDefined()

    // The poison rows were NOT translated.
    const poison = await db`select localizations_json from data_rows where id = ${'row-p-1'}`
    expect(poison.rows[0]!.localizations_json).toBeNull()
  })

  it('fails the whole run when every item is poison', async () => {
    for (let n = 1; n <= 5; n += 1) await seedPost(db, n, true)

    await createTranslationRun(db, {
      id: 'run2',
      locale: 'de',
      mode: 'all',
      total: 5,
      createdByUserId: 'u1',
    })

    await drain(db, 'run2')

    const finished = await getTranslationRun(db, 'run2')
    expect(finished?.status).toBe('failed')
    expect(finished?.done).toBe(0)
    expect(finished?.failed).toBe(5)
  })
})
