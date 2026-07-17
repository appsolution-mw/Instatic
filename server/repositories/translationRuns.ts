/**
 * Bulk translation runs — persistence layer for the `translation_runs` table
 * (see `migrations-{pg,sqlite}.ts` → `022_translation_runs`).
 *
 * One row per "translate the whole site into locale X" job. The leader-locked
 * scheduler (`server/ai/translate/bulkRunner.ts`) ticks every `running` row,
 * translating a bounded batch of pending items per tick and advancing
 * `done` / `failed` until the run reaches a terminal status
 * (`completed` / `failed` / `cancelled`).
 *
 * Only ONE `running` run may exist per locale. That is enforced both at the
 * application layer (`getActiveRunForLocale` → 409 on the create endpoint) and
 * structurally by the partial unique index `translation_runs_active_locale_idx`.
 *
 * Repository functions follow the dialect-naive rules in CLAUDE.md: only
 * ANSI-standard SQL, no `now()` in DML, no `::int` / `::jsonb` casts. Explicit
 * ISO timestamps are passed in, never computed in SQL. There is no JSON column,
 * so no `*_json` naming applies.
 */
import type { DbClient } from '../db/client'
import { isoDate, isoDateOrNull } from '@core/utils/isoDate'

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export type TranslationRunStatus = 'running' | 'completed' | 'failed' | 'cancelled'

/** Same two modes as the per-target translate engine (`TranslateMode`). */
export type TranslationRunMode = 'missing' | 'all'

export interface TranslationRun {
  id: string
  locale: string
  mode: TranslationRunMode
  status: TranslationRunStatus
  /** Pending items counted at run start. */
  total: number
  /** Items translated (or that had nothing left to translate). */
  done: number
  /** Items that could not be translated when the run reached a terminal state. */
  failed: number
  /** First error message recorded during the run, or null. */
  error: string | null
  createdByUserId: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

interface TranslationRunRow {
  id: string
  locale: string
  mode: string
  status: string
  total: number
  done: number
  failed: number
  error: string | null
  created_by_user_id: string | null
  created_at: string | Date
  updated_at: string | Date
  finished_at: string | Date | null
}

function parseStatus(value: string): TranslationRunStatus {
  return value === 'completed' || value === 'failed' || value === 'cancelled' ? value : 'running'
}

function parseMode(value: string): TranslationRunMode {
  return value === 'all' ? 'all' : 'missing'
}

function mapRun(row: TranslationRunRow): TranslationRun {
  return {
    id: row.id,
    locale: row.locale,
    mode: parseMode(row.mode),
    status: parseStatus(row.status),
    total: Number(row.total),
    done: Number(row.done),
    failed: Number(row.failed),
    error: row.error,
    createdByUserId: row.created_by_user_id,
    createdAt: isoDate(row.created_at),
    updatedAt: isoDate(row.updated_at),
    finishedAt: isoDateOrNull(row.finished_at),
  }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface CreateTranslationRunInput {
  id: string
  locale: string
  mode: TranslationRunMode
  total: number
  createdByUserId: string | null
}

/**
 * Insert a fresh run in `running` status. Returns the created run, or `null`
 * when a CONCURRENT start for the same locale won the race: the partial unique
 * index `translation_runs_active_locale_idx` rejects a second `running` row per
 * locale, and rather than parsing dialect-specific constraint-violation errors
 * we re-query for the active run — one being present means we lost the race
 * (the caller answers 409, same as the sequential pre-check); none present
 * means a genuine insert failure, which is rethrown.
 */
export async function createTranslationRun(
  db: DbClient,
  input: CreateTranslationRunInput,
): Promise<TranslationRun | null> {
  const now = new Date().toISOString()
  try {
    await db`
      insert into translation_runs (
        id, locale, mode, status, total, done, failed, error,
        created_by_user_id, created_at, updated_at, finished_at
      )
      values (
        ${input.id}, ${input.locale}, ${input.mode}, ${'running'}, ${input.total}, ${0}, ${0}, ${null},
        ${input.createdByUserId}, ${now}, ${now}, ${null}
      )
    `
  } catch (err) {
    const active = await getActiveRunForLocale(db, input.locale)
    if (active) return null
    throw err
  }
  const run = await getTranslationRun(db, input.id)
  if (!run) throw new Error('translation run vanished immediately after insert')
  return run
}

/**
 * Advance the live progress of a `running` run. No-op once the run is terminal
 * (the `status = 'running'` guard) so a late tick can't resurrect counters on a
 * finished/cancelled run.
 */
export async function updateRunProgress(
  db: DbClient,
  id: string,
  progress: { done: number; failed: number; error: string | null },
): Promise<void> {
  await db`
    update translation_runs
    set done = ${progress.done},
        failed = ${progress.failed},
        error = ${progress.error},
        updated_at = ${new Date().toISOString()}
    where id = ${id} and status = ${'running'}
  `
}

/**
 * Move a `running` run to a terminal status. Guarded on `status = 'running'`
 * so two racing ticks can't both finalize (only the first wins).
 */
export async function finalizeRun(
  db: DbClient,
  id: string,
  outcome: {
    status: Exclude<TranslationRunStatus, 'running'>
    done: number
    failed: number
    error: string | null
  },
): Promise<void> {
  const now = new Date().toISOString()
  await db`
    update translation_runs
    set status = ${outcome.status},
        done = ${outcome.done},
        failed = ${outcome.failed},
        error = ${outcome.error},
        updated_at = ${now},
        finished_at = ${now}
    where id = ${id} and status = ${'running'}
  `
}

/**
 * Cancel a `running` run. Returns true when a running run was flipped to
 * `cancelled`; false when the run was already terminal or does not exist.
 */
export async function cancelRun(db: DbClient, id: string): Promise<boolean> {
  const now = new Date().toISOString()
  const result = await db`
    update translation_runs
    set status = ${'cancelled'},
        updated_at = ${now},
        finished_at = ${now}
    where id = ${id} and status = ${'running'}
  `
  return result.rowCount > 0
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function getTranslationRun(db: DbClient, id: string): Promise<TranslationRun | null> {
  const { rows } = await db<TranslationRunRow>`
    select * from translation_runs where id = ${id} limit 1
  `
  return rows[0] ? mapRun(rows[0]) : null
}

/** The single active (`running`) run for a locale, or null. */
export async function getActiveRunForLocale(
  db: DbClient,
  locale: string,
): Promise<TranslationRun | null> {
  const { rows } = await db<TranslationRunRow>`
    select * from translation_runs
    where locale = ${locale} and status = ${'running'}
    limit 1
  `
  return rows[0] ? mapRun(rows[0]) : null
}

/** Every `running` run across all locales — the scheduler's tick work list. */
export async function listRunningRuns(db: DbClient): Promise<TranslationRun[]> {
  const { rows } = await db<TranslationRunRow>`
    select * from translation_runs
    where status = ${'running'}
    order by created_at asc
  `
  return rows.map(mapRun)
}

/** Recent runs for a locale, newest first — the progress/history read. */
export async function listRecentRunsForLocale(
  db: DbClient,
  locale: string,
  limit = 10,
): Promise<TranslationRun[]> {
  const { rows } = await db<TranslationRunRow>`
    select * from translation_runs
    where locale = ${locale}
    order by created_at desc
    limit ${limit}
  `
  return rows.map(mapRun)
}
