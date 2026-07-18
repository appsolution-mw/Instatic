/**
 * Bulk translation runner tests — the leader-locked scheduler in
 * `server/ai/translate/bulkRunner.ts`.
 *
 * The engine + driver run for real; only the provider HTTP layer is stubbed (a
 * canned Anthropic `tool_use` SSE stream, same shape as the translate handler
 * test). This exercises the real status-derived cursor end to end: a successful
 * translate stamps `sourceHash` and flips the page to `'current'`, which is what
 * lets the next tick skip it.
 *
 * Coverage: start → ticks → complete with counts, cancel between items, per-item
 * failure continues then fails once only the failing items remain, external
 * pending-set growth mid-tick (stays running), the poison-batch guarantee (a
 * failing enumeration head never starves the tail — every item is attempted
 * once per run via the skip set), cross-run self-heal of a transient failure
 * (skipped this run, translated by a later run), and not-configured fast-fail.
 */
import { describe, expect, it, afterEach, beforeEach } from 'bun:test'
import { createSqliteClient } from '../../../server/db/sqlite'
import { sqliteMigrations } from '../../../server/db/migrations-sqlite'
import { runMigrations } from '../../../server/db/runMigrations'
import type { DbClient } from '../../../server/db/client'
import { createDataRow } from '../../../server/repositories/data/rows/mutations'
import { getDataRow } from '../../../server/repositories/data/rows/read'
import { createUser } from '../../../server/repositories/users'
import { createCustomRole } from '../../../server/repositories/roles'
import { createCredentialForUser } from '../../../server/ai/credentials/store'
import { setDefaultForScope } from '../../../server/ai/defaults/store'
import { DEFAULT_SITE_SETTINGS } from '@core/page-tree'
import {
  countPendingTranslationItems,
  tickBulkTranslation,
} from '../../../server/ai/translate'
import {
  cancelRun,
  createTranslationRun,
  getTranslationRun,
} from '../../../server/repositories/translationRuns'

// ---------------------------------------------------------------------------
// Provider HTTP stub
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch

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

/**
 * Install a fetch stub. `translate(body)` returns either the `{ items }` to echo
 * or the string 'FAIL' to force a provider 500. `onCall` fires per translate
 * call (used to inject a concurrent cancel).
 */
function installFetch(
  translate: (body: string) => { items: { id: string; text: string }[] } | 'FAIL',
  onCall?: (body: string) => void | Promise<void>,
): void {
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u.includes('openrouter.ai/api/v1/models')) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    const body = typeof init?.body === 'string' ? init.body : ''
    if (onCall) await onCall(body)
    const decision = translate(body)
    if (decision === 'FAIL') {
      return new Response(JSON.stringify({ error: { message: 'provider boom' } }), { status: 500 })
    }
    return sseResponse(anthropicToolStream('submit_translations', decision))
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

async function setSiteDefault(db: DbClient): Promise<void> {
  const role = await createCustomRole(db, { name: 'op', description: 'op', capabilities: [] })
  await createUser(db, { id: 'u_op', email: 'op@example.com', displayName: 'Op', passwordHash: 'x', roleId: role.id })
  const cred = await createCredentialForUser(db, 'u_op', {
    providerId: 'anthropic',
    authMode: 'apiKey',
    displayLabel: 'Claude',
    apiKey: 'sk-test',
  })
  await setDefaultForScope(db, 'site', cred.id, 'claude-test-model', 'u_op')
}

let pageSeq = 0
async function seedPage(db: DbClient, text: string): Promise<string> {
  const id = `page-${pageSeq++}`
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
          h1: { id: 'h1', moduleId: 'base.text', props: { text, tag: 'h1' }, breakpointOverrides: {}, children: [], classIds: [] },
        },
      },
    },
    slug: id,
  })
  return id
}

/** Start a 'de' run, asserting the create didn't lose a (nonexistent) race. */
async function startRun(db: DbClient, total: number): Promise<{ id: string }> {
  const run = await createTranslationRun(db, { id: 'r', locale: 'de', mode: 'all', total, createdByUserId: 'u_op' })
  if (!run) throw new Error('unexpected lost start race in test')
  return run
}

/** Drive the tick until the run is terminal (bounded so a stuck run can't hang). */
async function runToCompletion(db: DbClient, runId: string, maxTicks = 20): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    const run = await getTranslationRun(db, runId)
    if (!run || run.status !== 'running') return
    await tickBulkTranslation(db)
  }
}

let db: DbClient
beforeEach(async () => {
  db = await freshDb()
  pageSeq = 0
})

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

describe('bulk translation runner — lifecycle', () => {
  it('translates every pending page across ticks and completes with counts', async () => {
    // Six pages > one batch (4), so completion needs at least two ticks.
    for (let i = 0; i < 6; i++) await seedPage(db, 'Hello')
    await setSiteDefault(db)
    installFetch(() => ({ items: [{ id: 'node:h1:text', text: 'Hallo' }, { id: 'slug', text: 'ueber' }] }))

    const total = await countPendingTranslationItems(db, 'de', 'all')
    expect(total).toBe(6)
    const run = await startRun(db, total)

    await runToCompletion(db, run.id)

    const done = await getTranslationRun(db, run.id)
    expect(done?.status).toBe('completed')
    expect(done?.done).toBe(6)
    expect(done?.failed).toBe(0)

    // Every page now carries a de override → all 'current', nothing left pending.
    expect(await countPendingTranslationItems(db, 'de', 'all')).toBe(0)
    const first = await getDataRow(db, 'page-0')
    expect((first?.localizations?.de as { tree?: Record<string, { text?: string }> })?.tree?.h1?.text).toBe('Hallo')
  })

  it('completes immediately when there is nothing pending', async () => {
    await setSiteDefault(db)
    const total = await countPendingTranslationItems(db, 'de', 'all')
    expect(total).toBe(0)
    const run = await startRun(db, total)
    await tickBulkTranslation(db)
    expect((await getTranslationRun(db, run.id))?.status).toBe('completed')
  })
})

// ---------------------------------------------------------------------------
// Cancel between items
// ---------------------------------------------------------------------------

describe('bulk translation runner — cancel', () => {
  it('honors a cancel raised between items and stops writing', async () => {
    for (let i = 0; i < 4; i++) await seedPage(db, 'Hello')
    await setSiteDefault(db)

    const total = await countPendingTranslationItems(db, 'de', 'all')
    const run = await startRun(db, total)

    // Cancel the run during the first translate call — the loop must bail before
    // the next item.
    let cancelled = false
    installFetch(
      () => ({ items: [{ id: 'node:h1:text', text: 'Hallo' }] }),
      async () => {
        if (!cancelled) {
          cancelled = true
          await cancelRun(db, run.id)
        }
      },
    )

    await tickBulkTranslation(db)

    const state = await getTranslationRun(db, run.id)
    expect(state?.status).toBe('cancelled')
    // At most one page was written before the cancel took effect.
    const remaining = await countPendingTranslationItems(db, 'de', 'all')
    expect(remaining).toBeGreaterThanOrEqual(total - 1)
  })
})

// ---------------------------------------------------------------------------
// Per-item failure
// ---------------------------------------------------------------------------

describe('bulk translation runner — per-item failure', () => {
  it('keeps translating good items, then fails the run when only the bad one remains', async () => {
    await seedPage(db, 'Hello') // page-0 succeeds
    await seedPage(db, 'FAILME') // page-1 always errors at the provider
    await setSiteDefault(db)

    const total = await countPendingTranslationItems(db, 'de', 'all')
    expect(total).toBe(2)
    const run = await startRun(db, total)

    installFetch((body) => (body.includes('FAILME') ? 'FAIL' : { items: [{ id: 'node:h1:text', text: 'Hallo' }] }))

    await runToCompletion(db, run.id)

    const state = await getTranslationRun(db, run.id)
    expect(state?.status).toBe('failed')
    expect(state?.done).toBe(1) // the good page was translated
    expect(state?.failed).toBe(1) // the bad page remains
    expect(state?.error).toBeString()
    // The good page really was written; the bad one was not.
    expect((await getDataRow(db, 'page-0'))?.localizations?.de).toBeDefined()
    expect((await getDataRow(db, 'page-1'))?.localizations).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// External growth mid-tick (a successful tick must never read as a stall)
// ---------------------------------------------------------------------------

describe('bulk translation runner — external pending-set growth', () => {
  it('keeps a fully-successful tick running when an editor adds >= batch-size items mid-tick', async () => {
    // 4 pages = exactly one batch; total is stamped before the growth.
    for (let i = 0; i < 4; i++) await seedPage(db, 'Hello')
    await setSiteDefault(db)

    const total = await countPendingTranslationItems(db, 'de', 'all')
    expect(total).toBe(4)
    const run = await startRun(db, total)

    // During the FIRST translate call, an "editor" seeds 4 more pages — the
    // pending set after the tick (4 new) is not smaller than before it (4 old),
    // which the old remaining-count stall check misread as zero progress.
    let grown = false
    installFetch(
      () => ({ items: [{ id: 'node:h1:text', text: 'Hallo' }] }),
      async () => {
        if (!grown) {
          grown = true
          for (let i = 0; i < 4; i++) await seedPage(db, 'Hello')
        }
      },
    )

    await tickBulkTranslation(db)

    // Every batch item succeeded → the run STAYS RUNNING with honest counts,
    // not failed-with-done=0.
    const state = await getTranslationRun(db, run.id)
    expect(state?.status).toBe('running')
    expect(state?.done).toBe(4)
    expect(state?.failed).toBe(0)
    expect(state?.error).toBeNull()

    // Subsequent ticks drain the externally-added pages and complete.
    await runToCompletion(db, run.id)
    const final = await getTranslationRun(db, run.id)
    expect(final?.status).toBe('completed')
    expect(final?.done).toBe(4) // capped at the total stamped at start
    expect(final?.failed).toBe(0)
    expect(await countPendingTranslationItems(db, 'de', 'all')).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Poison-batch guarantee — a failing enumeration head must not starve the tail
// ---------------------------------------------------------------------------

describe('bulk translation runner — poison batch', () => {
  it('translates the good tail even when the enumeration head is all poison, then fails with failed = poison count', async () => {
    // 4 deterministically-failing items FIRST (the stable enumeration head that
    // fills the first batch), then 6 good ones. The skip set guarantees the good
    // tail is still attempted instead of being starved by the poison head.
    for (let i = 0; i < 4; i++) await seedPage(db, 'POISON')
    for (let i = 0; i < 6; i++) await seedPage(db, 'Hello')
    await setSiteDefault(db)

    const total = await countPendingTranslationItems(db, 'de', 'all')
    expect(total).toBe(10)
    const run = await startRun(db, total)

    installFetch((body) => (body.includes('POISON') ? 'FAIL' : { items: [{ id: 'node:h1:text', text: 'Hallo' }] }))

    await runToCompletion(db, run.id)

    const state = await getTranslationRun(db, run.id)
    expect(state?.status).toBe('failed')
    expect(state?.done).toBe(6) // all 6 good pages translated despite the poison head
    expect(state?.failed).toBe(4) // only the 4 poison pages counted as failed
    // The good pages really were written; the poison ones were not.
    expect((await getDataRow(db, 'page-4'))?.localizations?.de).toBeDefined()
    expect((await getDataRow(db, 'page-0'))?.localizations).toBeUndefined()
  })

  it('fails the whole run when every item is poison', async () => {
    for (let i = 0; i < 5; i++) await seedPage(db, 'POISON')
    await setSiteDefault(db)

    const total = await countPendingTranslationItems(db, 'de', 'all')
    const run = await startRun(db, total)
    installFetch(() => 'FAIL')

    await runToCompletion(db, run.id)

    const state = await getTranslationRun(db, run.id)
    expect(state?.status).toBe('failed')
    expect(state?.done).toBe(0)
    expect(state?.failed).toBe(5)
  })
})

// ---------------------------------------------------------------------------
// Transient failure — skipped this run, self-heals across runs
// ---------------------------------------------------------------------------

describe('bulk translation runner — transient failure', () => {
  it('does not retry a transient failure within the same run, but a later run self-heals it', async () => {
    await seedPage(db, 'Hello')
    await seedPage(db, 'FLAKY') // fails on the first provider call only
    await setSiteDefault(db)

    const total = await countPendingTranslationItems(db, 'de', 'all')
    expect(total).toBe(2)
    const run = await startRun(db, total)

    let flaked = false
    installFetch((body) => {
      if (body.includes('FLAKY') && !flaked) {
        flaked = true
        return 'FAIL'
      }
      return { items: [{ id: 'node:h1:text', text: 'Hallo' }] }
    })

    // The good page succeeds; the flaky one errors ONCE and is added to the run's
    // in-memory skip set — NOT retried this run — so the run fails with the flaky
    // page counted. (Trading within-run retry for the poison-batch guarantee.)
    await runToCompletion(db, run.id)
    const failed = await getTranslationRun(db, run.id)
    expect(failed?.status).toBe('failed')
    expect(failed?.done).toBe(1)
    expect(failed?.failed).toBe(1)
    expect(failed?.error).toBeString()
    expect((await getDataRow(db, 'page-1'))?.localizations).toBeUndefined()

    // A SECOND run starts with a fresh (empty) skip set; the flake has cleared, so
    // the flaky page now translates and the run completes — cross-run self-heal.
    const total2 = await countPendingTranslationItems(db, 'de', 'all')
    expect(total2).toBe(1)
    const run2 = await createTranslationRun(db, { id: 'r2', locale: 'de', mode: 'all', total: total2, createdByUserId: 'u_op' })
    if (!run2) throw new Error('unexpected lost start race in test')
    await runToCompletion(db, run2.id)
    const done = await getTranslationRun(db, run2.id)
    expect(done?.status).toBe('completed')
    expect(done?.done).toBe(1)
    expect(done?.failed).toBe(0)
    expect(done?.error).toBeNull()
    expect((await getDataRow(db, 'page-1'))?.localizations?.de).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// Not-configured fast-fail
// ---------------------------------------------------------------------------

describe('bulk translation runner — not configured', () => {
  it('fails the whole run fast when no provider default is set', async () => {
    for (let i = 0; i < 3; i++) await seedPage(db, 'Hello')
    // No setSiteDefault → runStructured throws AiNotConfiguredError.
    installFetch(() => ({ items: [{ id: 'node:h1:text', text: 'Hallo' }] }))

    const total = await countPendingTranslationItems(db, 'de', 'all')
    const run = await startRun(db, total)

    await tickBulkTranslation(db)

    const state = await getTranslationRun(db, run.id)
    expect(state?.status).toBe('failed')
    expect(state?.error).toBeString()
    // Fast-fail: nothing was written for any page.
    expect((await getDataRow(db, 'page-0'))?.localizations).toBeUndefined()
  })
})
