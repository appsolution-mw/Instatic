/**
 * Round-trip tests for the `translation_runs` repository (migration 022).
 *
 * Covers: insert → read shape, progress update (running-only guard), finalize
 * (terminal guard), cancel, the single-active-run-per-locale read, and the
 * running-runs work list.
 */
import { describe, expect, it, beforeEach } from 'bun:test'
import { createSqliteClient } from '../../db/sqlite'
import { sqliteMigrations } from '../../db/migrations-sqlite'
import { runMigrations } from '../../db/runMigrations'
import type { DbClient } from '../../db/client'
import {
  cancelRun,
  createTranslationRun,
  finalizeRun,
  getActiveRunForLocale,
  getTranslationRun,
  listRecentRunsForLocale,
  listRunningRuns,
  updateRunProgress,
} from '../translationRuns'

let db: DbClient
beforeEach(async () => {
  db = createSqliteClient(':memory:')
  await runMigrations(db, sqliteMigrations)
})

describe('translation_runs repository', () => {
  it('inserts a running run and reads it back with the mapped shape', async () => {
    const run = (await createTranslationRun(db, {
      id: 'run-1',
      locale: 'de',
      mode: 'all',
      total: 5,
      createdByUserId: 'u_1',
    }))!
    expect(run).toMatchObject({
      id: 'run-1',
      locale: 'de',
      mode: 'all',
      status: 'running',
      total: 5,
      done: 0,
      failed: 0,
      error: null,
      createdByUserId: 'u_1',
      finishedAt: null,
    })
    expect(run.createdAt).toBeString()
    expect(run.updatedAt).toBeString()

    const read = await getTranslationRun(db, 'run-1')
    expect(read).toEqual(run)
  })

  it('updates live progress only while running', async () => {
    await createTranslationRun(db, { id: 'r', locale: 'de', mode: 'missing', total: 3, createdByUserId: null })
    await updateRunProgress(db, 'r', { done: 2, failed: 0, error: null })
    expect((await getTranslationRun(db, 'r'))?.done).toBe(2)

    await finalizeRun(db, 'r', { status: 'completed', done: 3, failed: 0, error: null })
    // A late progress update after finalize is a no-op (status guard).
    await updateRunProgress(db, 'r', { done: 99, failed: 99, error: 'x' })
    const read = await getTranslationRun(db, 'r')
    expect(read?.status).toBe('completed')
    expect(read?.done).toBe(3)
    expect(read?.finishedAt).toBeString()
  })

  it('cancel flips only a running run and reports whether it acted', async () => {
    await createTranslationRun(db, { id: 'r', locale: 'de', mode: 'all', total: 1, createdByUserId: null })
    expect(await cancelRun(db, 'r')).toBe(true)
    expect((await getTranslationRun(db, 'r'))?.status).toBe('cancelled')
    // Second cancel: already terminal → no-op.
    expect(await cancelRun(db, 'r')).toBe(false)
  })

  it('finds the single active run per locale and lists running runs', async () => {
    await createTranslationRun(db, { id: 'de1', locale: 'de', mode: 'all', total: 1, createdByUserId: null })
    await createTranslationRun(db, { id: 'fr1', locale: 'fr', mode: 'all', total: 1, createdByUserId: null })

    expect((await getActiveRunForLocale(db, 'de'))?.id).toBe('de1')
    expect((await getActiveRunForLocale(db, 'es'))).toBeNull()
    expect((await listRunningRuns(db)).map((r) => r.id).sort()).toEqual(['de1', 'fr1'])

    await finalizeRun(db, 'de1', { status: 'completed', done: 1, failed: 0, error: null })
    expect((await getActiveRunForLocale(db, 'de'))).toBeNull()
    expect((await listRunningRuns(db)).map((r) => r.id)).toEqual(['fr1'])
  })

  it('reports a lost start race as null instead of throwing (partial unique index)', async () => {
    const first = await createTranslationRun(db, { id: 'r1', locale: 'de', mode: 'all', total: 1, createdByUserId: null })
    expect(first).not.toBeNull()

    // Second insert for the SAME locale while r1 is running — the partial
    // unique index rejects it; the repository maps that to null (→ handler 409).
    const raced = await createTranslationRun(db, { id: 'r2', locale: 'de', mode: 'all', total: 1, createdByUserId: null })
    expect(raced).toBeNull()
    expect(await getTranslationRun(db, 'r2')).toBeNull()

    // A different locale is unaffected by de's active run.
    const other = await createTranslationRun(db, { id: 'fr1', locale: 'fr', mode: 'all', total: 1, createdByUserId: null })
    expect(other).not.toBeNull()

    // Once de's run is terminal, a new de run may start again.
    await finalizeRun(db, 'r1', { status: 'completed', done: 1, failed: 0, error: null })
    const next = await createTranslationRun(db, { id: 'r3', locale: 'de', mode: 'all', total: 1, createdByUserId: null })
    expect(next).not.toBeNull()
  })

  it('lists recent runs for a locale newest-first', async () => {
    await createTranslationRun(db, { id: 'a', locale: 'de', mode: 'all', total: 1, createdByUserId: null })
    await finalizeRun(db, 'a', { status: 'completed', done: 1, failed: 0, error: null })
    // Distinct created_at so the newest-first ordering is unambiguous.
    await new Promise((resolve) => setTimeout(resolve, 5))
    await createTranslationRun(db, { id: 'b', locale: 'de', mode: 'missing', total: 1, createdByUserId: null })

    const recent = await listRecentRunsForLocale(db, 'de', 10)
    expect(recent.map((r) => r.id)).toEqual(['b', 'a'])
  })
})
