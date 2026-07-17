/**
 * Bulk translation runner — the leader-locked background scheduler behind the
 * "translate the whole site into locale X" runs (`translation_runs` table).
 *
 * Design
 * ──────
 * A run is a row in `translation_runs` (`server/repositories/translationRuns.ts`).
 * The tick loop selects every `running` run and, per run, translates a bounded
 * batch of PENDING items, advancing `done` / `failed` until the run reaches a
 * terminal status. Draft-only: each item is written through the SAME seq-stamped
 * headless path the interactive endpoint's server-apply mode uses
 * (`applyTranslationPatch`) — publish state is never touched.
 *
 * Enumeration / cursor decision — STATUS-DERIVED, no persisted item list
 * ─────────────────────────────────────────────────────────────────────
 * Each tick re-enumerates the candidate surface (all non-template pages + rows
 * of translatable content tables) and derives the pending set from CONTENT
 * STATE, not a snapshot:
 *
 *   pending(item) ⇔ translationStatus(item, locale) ≠ 'current'
 *                   AND the mode-filtered inventory has ≥1 string to translate.
 *
 * The row's own localization IS the cursor: a successful translate stamps
 * `sourceHash` (via `buildPatch`), flipping the item to `'current'`, so the next
 * tick skips it. This is idempotent and restart / leader-handoff safe with zero
 * extra persisted item state. The inventory-non-empty half of the predicate
 * excludes items the engine would short-circuit (empty surface, or 'missing'
 * mode with everything already overridden) — without it those never flip to
 * `'current'` and would loop forever.
 *
 * `total` is counted once at run start (`countPendingTranslationItems`, called
 * by the create endpoint). Per tick, `done = total − remaining` — self-correcting
 * and monotonic as the pending set shrinks.
 *
 * Termination / failure policy
 * ────────────────────────────
 *   • Empty pending set ⇒ run `completed` (done = total).
 *   • `AiNotConfiguredError` on any item ⇒ FAST-FAIL the whole run immediately
 *     (no point grinding every item through a provider that is not configured).
 *   • Any other per-item error ⇒ record the first error, continue. The failing
 *     item stays pending and is retried on later ticks, so a transient failure
 *     self-heals while other items make progress. A run that later COMPLETES
 *     clears the recorded error — a self-healed transient must not surface as
 *     a completed-with-error result.
 *   • A tick where NO item succeeded AND an error was recorded ⇒ the run is
 *     stuck (only deterministically-failing items remain), so it is failed with
 *     `failed` = the freshly enumerated remainder. This bounds a failing run to
 *     a single stalled tick and satisfies "every item fails ⇒ fail fast". The
 *     stall check is the per-tick SUCCESS COUNT, not a remaining-count
 *     comparison — an editor adding content mid-tick grows the pending set and
 *     would otherwise turn a fully-successful tick into a bogus failure.
 *   • Cancellation is honored between items: each item re-reads the run's status
 *     and bails the moment it is no longer `running`.
 *
 * Open-workspace hazard (documented, not guarded here)
 * ────────────────────────────────────────────────────
 * Bulk writes are HEADLESS by design. The interactive endpoint refuses server
 * apply while the ACTING user's own workspace is open, but a background run has
 * no acting session — OTHER users' open editor workspaces remain the same known
 * hazard every headless write shares until live-sync reconciliation lands. Open
 * editors see bulk results on reload; the sync seq (`applyTranslationPatch`
 * bumps it) drives the delta reconcile. Same note as `handlers/cms/translate.ts`.
 *
 * HA-safety mirrors the publish + plugin schedulers: leader election via the
 * shared `withSchedulerLeaderLock` with a NEW distinct advisory key. An
 * in-process reentrancy guard prevents overlapping ticks (a tick can exceed the
 * interval because each item is a full model round-trip).
 */
import type { DbClient } from '../../db/client'
import type { DataRow, DataTable } from '@core/data/schemas'
import type { CoreCapability } from '../../auth/capabilities'
import {
  collectTranslatableSurface,
  collectTranslatableRowSurface,
  translationStatusFor,
  translationStatusForRow,
} from '@core/page-tree'
import { withSchedulerLeaderLock } from '../../db/advisoryLock'
import { listDataRows, listDataTables } from '../../repositories/data'
import { getDraftSite } from '../../repositories/site'
import { pageFromRow } from '@core/data/pageFromRow'
import {
  finalizeRun,
  getTranslationRun,
  listRunningRuns,
  updateRunProgress,
  type TranslationRun,
  type TranslationRunMode,
} from '../../repositories/translationRuns'
import { AiNotConfiguredError } from '../structured'
import { getErrorMessage } from '@core/utils/errorMessage'
import { pageTranslatablePropPredicate, rowTranslatableFieldPredicate } from './engine'
import { buildPageInventory, buildRowInventory } from './inventory'
import { translateTarget } from './target'
import { applyTranslationPatch } from './serverApply'

// ---------------------------------------------------------------------------
// Capability constants — shared by the interactive endpoint and the runs endpoint.
// ---------------------------------------------------------------------------

/** Mirrors `update_page_content` (SITE_CONTENT_CAPS in tools/site/writeTools.ts). */
export const PAGE_WRITE_CAPS: readonly CoreCapability[] = ['site.content.edit', 'site.structure.edit']
/** Mirrors `content_update_document` (DOCUMENT_EDIT_CAPS in tools/content/writeTools.ts). */
export const ROW_WRITE_CAPS: readonly CoreCapability[] = ['content.edit.own', 'content.edit.any', 'content.manage']

const PAGES_TABLE_ID = 'pages'

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** How often the leader instance ticks running translation runs. */
const TICK_INTERVAL_MS = 5_000

/**
 * Max items translated per run per tick. Each item is a full provider
 * round-trip (the model call dominates every other cost), so this is
 * deliberately small: 4 keeps a single tick bounded to a handful of sequential
 * model calls — enough throughput for a background job without letting one tick
 * monopolize the process or pile up behind the 5s cadence. Remaining items are
 * picked up on the next tick.
 */
const TICK_BATCH_LIMIT = 4

/**
 * Postgres advisory-lock key — must be a bigint, distinct from the publish
 * (982410937) and plugin (712830541) scheduler keys so the three locks never
 * contend. Derived from djb2('instatic-translation-scheduler') mod 2^31.
 */
const ADVISORY_LOCK_KEY = 448190273

// ---------------------------------------------------------------------------
// Candidate enumeration
// ---------------------------------------------------------------------------

/** A translatable target with the loaded data the engine + write path need. */
export interface PendingTranslationItem {
  readonly kind: 'page' | 'row'
  readonly row: DataRow
  /** Present only for `kind: 'row'` — supplies the field defs. */
  readonly table?: DataTable
}

/**
 * A table whose rows are translatable content. Mirrors the interactive
 * endpoint's guard: the `pages` table is enumerated as page targets instead,
 * and structural system tables (components / layouts — system, non-`postType`)
 * carry no editorial content. Everything else (post types + non-system data
 * tables) yields row targets.
 */
function isTranslatableRowTable(table: DataTable): boolean {
  if (table.id === PAGES_TABLE_ID) return false
  if (table.system && table.kind !== 'postType') return false
  return true
}

/**
 * List the PENDING translation items for `locale` under `mode` — every
 * non-template page + translatable content row whose translation status is not
 * `'current'` AND that has at least one string the engine would translate.
 *
 * This is the runner's cursor: it re-derives from live content each tick, and
 * the create endpoint calls it once (via `countPendingTranslationItems`) to
 * stamp `total`. Pure reads — no model calls, no writes.
 */
export async function listPendingTranslationItems(
  db: DbClient,
  locale: string,
  mode: TranslationRunMode,
): Promise<PendingTranslationItem[]> {
  const pending: PendingTranslationItem[] = []

  // Pages — non-template rows of the `pages` table.
  const pageRows = await listDataRows(db, PAGES_TABLE_ID)
  for (const row of pageRows) {
    const page = pageFromRow(row)
    if (page.template?.enabled) continue // dynamic template pages render per row
    if (translationStatusFor(page, locale, pageTranslatablePropPredicate) === 'current') continue
    const surface = collectTranslatableSurface(page, pageTranslatablePropPredicate)
    const inventory = buildPageInventory(surface, page.localizations?.[locale], mode, undefined)
    if (inventory.items.length === 0) continue
    pending.push({ kind: 'page', row })
  }

  // Content rows — every translatable table's non-deleted rows.
  const tables = await listDataTables(db)
  for (const table of tables) {
    if (!isTranslatableRowTable(table)) continue
    const fieldPredicate = rowTranslatableFieldPredicate(table.fields)
    const rows = await listDataRows(db, table.id)
    for (const row of rows) {
      const status = translationStatusForRow(row.cells, row.slug, row.localizations, locale, fieldPredicate)
      if (status === 'current') continue
      const surface = collectTranslatableRowSurface(row.cells, row.slug, fieldPredicate)
      const inventory = buildRowInventory(surface, row.localizations?.[locale], mode, undefined)
      if (inventory.items.length === 0) continue
      pending.push({ kind: 'row', row, table })
    }
  }

  return pending
}

/** Count pending items for a locale+mode — the `total` a new run starts with. */
export async function countPendingTranslationItems(
  db: DbClient,
  locale: string,
  mode: TranslationRunMode,
): Promise<number> {
  const items = await listPendingTranslationItems(db, locale, mode)
  return items.length
}

// ---------------------------------------------------------------------------
// Tick loop
// ---------------------------------------------------------------------------

let tickTimer: ReturnType<typeof setInterval> | null = null
let ticking = false

/**
 * Start the bulk-translation tick. Idempotent — calling it twice on the same
 * process is a no-op. Wired from `server/plugins/runtime.ts` next to the
 * publish scheduler.
 */
export function startBulkTranslationScheduler(db: DbClient): void {
  if (tickTimer !== null) return
  tickTimer = setInterval(() => {
    void tickBulkTranslation(db).catch((err) => {
      console.error('[bulk-translate] tick failed:', err)
    })
  }, TICK_INTERVAL_MS)
}

/**
 * One iteration of the tick. Exported for tests — production uses
 * `startBulkTranslationScheduler` and lets `setInterval` drive.
 *
 * A reentrancy guard skips the tick if a previous one is still running: an item
 * is a full model round-trip, so a batch can outlast the interval and (on
 * SQLite, where the advisory lock is a no-op) two overlapping ticks would
 * otherwise double-process the same run.
 */
export async function tickBulkTranslation(db: DbClient): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    await withSchedulerLeaderLock(db, ADVISORY_LOCK_KEY, '[bulk-translate]', async () => {
      const runs = await listRunningRuns(db)
      for (const run of runs) {
        await processRun(db, run)
      }
    })
  } finally {
    ticking = false
  }
}

/** Process one bounded batch for a single running run. */
async function processRun(db: DbClient, run: TranslationRun): Promise<void> {
  const shell = await getDraftSite(db)
  if (!shell) {
    // No site document — nothing to translate. Fail the run rather than spin.
    await finalizeRun(db, run.id, { status: 'failed', done: run.done, failed: run.total, error: 'Site is not configured' })
    return
  }
  const siteSettings = shell.settings

  const pendingBefore = await listPendingTranslationItems(db, run.locale, run.mode)
  const remainingBefore = pendingBefore.length
  const doneBefore = Math.max(run.done, run.total - remainingBefore)

  if (remainingBefore === 0) {
    await finalizeRun(db, run.id, { status: 'completed', done: run.total, failed: 0, error: null })
    return
  }

  let firstError: string | null = run.error
  let succeeded = 0
  const batch = pendingBefore.slice(0, TICK_BATCH_LIMIT)

  for (const item of batch) {
    // Honor cancellation between items — re-read the authoritative status.
    const live = await getTranslationRun(db, run.id)
    if (!live || live.status !== 'running') return

    try {
      const result = await translateTarget(db, {
        kind: item.kind,
        row: item.row,
        table: item.table,
        siteSettings,
        targetLocale: run.locale,
        mode: run.mode,
        actorUserId: run.createdByUserId ?? item.row.updatedByUserId ?? '',
      })
      if (result.patch) {
        await applyTranslationPatch(db, {
          kind: item.kind,
          row: item.row,
          locale: run.locale,
          patch: result.patch,
          actorUserId: run.createdByUserId ?? item.row.updatedByUserId ?? '',
        })
        succeeded += 1
      }
      // A patch-less result means the model returned nothing usable for an item
      // the inventory said had work — treat it as a failure so a stalled tick is
      // caught below rather than silently re-queued forever.
      else {
        firstError ??= `No translation produced for ${item.kind} "${item.row.id}"`
      }
    } catch (err) {
      if (err instanceof AiNotConfiguredError) {
        // Fast-fail: the provider is not configured — no item can succeed.
        const remaining = (await listPendingTranslationItems(db, run.locale, run.mode)).length
        await finalizeRun(db, run.id, {
          status: 'failed',
          done: Math.max(doneBefore, run.total - remaining),
          failed: remaining,
          error: err.message,
        })
        return
      }
      firstError ??= getErrorMessage(err, 'Translation failed')
      console.error(`[bulk-translate] item ${item.kind}:${item.row.id} failed:`, err)
    }
  }

  // Recompute progress from live content state. `done` prefers the per-tick
  // success count over the remaining-derived value: an editor adding content
  // mid-run GROWS the pending set, and `total − remaining` would then
  // undercount (or go negative) even though every batch item succeeded. The
  // remaining-derived term still participates so external writers flipping
  // items to 'current' also advance the counter; `total` stays the cap.
  const remainingAfter = (await listPendingTranslationItems(db, run.locale, run.mode)).length
  const doneAfter = Math.min(run.total, Math.max(doneBefore + succeeded, run.total - remainingAfter))

  if (remainingAfter === 0) {
    // Everything is translated — including any item whose earlier transient
    // failure self-healed on a later tick. A completed run must not carry that
    // stale first-error, so it is cleared here.
    await finalizeRun(db, run.id, { status: 'completed', done: run.total, failed: 0, error: null })
    return
  }

  if (succeeded === 0 && firstError !== null) {
    // Every attempted item in this tick failed — the run cannot advance, so
    // fail it now instead of grinding the same errors forever. `failed` is the
    // freshly ENUMERATED remainder (never a derived count), so it can never
    // exceed what is actually still untranslated.
    await finalizeRun(db, run.id, {
      status: 'failed',
      done: doneAfter,
      failed: remainingAfter,
      error: firstError,
    })
    return
  }

  // Progress made — or a zero-success tick with NO recorded error, which only
  // happens when the pending set changed under us (external edits mid-tick):
  // that is growth, not a stall, so the run stays running. Deliberate
  // trade-off: if a future engine bug ever "succeeded" (patch applied, no
  // error) without flipping the item's status to 'current', this branch would
  // re-attempt it forever. `firstError` is what distinguishes the two — a
  // genuinely failing batch always records an error (throw or null patch),
  // while externally-grown work records none — so only error-free stalls are
  // treated as external growth.
  await updateRunProgress(db, run.id, { done: doneAfter, failed: 0, error: firstError })
}
