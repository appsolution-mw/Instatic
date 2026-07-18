/**
 * Server-side apply of a translation patch — the headless, seq-stamped draft
 * write behind `POST /admin/api/cms/translate` (`apply: 'server'`) and, later,
 * the bulk translation runner.
 *
 * It merges the engine's `LocaleContentOverride` patch into the target row's
 * `localizations_json` for one locale and persists it through the SAME
 * seq-stamping write path the transactional site-document save uses
 * (`allocateSiteSeq` + `applyDataRowChangesInTx`), so a reconnecting editor's
 * delta query (`rows where seq > cursor`) surfaces the change. Draft-only:
 * publish state is never touched.
 *
 * Fresh-read, never the pre-call snapshot
 * ───────────────────────────────────────
 * The caller loaded the row BEFORE the model call — seconds ago (endpoint), or
 * tens of seconds (bulk). A concurrent saved edit (a rows PATCH, a plugin/MCP
 * write, or another locale's server-apply) may have landed in that window.
 * Writing back the pre-call snapshot's `cells`/`slug`/`localizations` would
 * silently REVERT that edit and DROP any sibling-locale override written
 * meanwhile. So the write is built from a row RE-READ inside the transaction:
 * the fresh `cells`/`slug` are rewritten unchanged (a value-preserving no-op
 * that cannot clobber a concurrent primary edit) and the patch is merged into
 * the FRESH `localizations[locale]`, preserving every sibling-locale override.
 *
 * The repo layer has no localizations-only write — `updateDataRowDraftCells`
 * (which `applyDataRowChangesInTx` drives) always writes `cells` + `slug`, and
 * only `localizations` carries omit semantics. Re-reading and re-writing the
 * fresh `cells`/`slug` is therefore the narrowest safe write available, and
 * reuses the one seq-stamped path rather than adding a second one.
 *
 * Stale `sourceHash` is intended: the patch's `sourceHash` was computed from
 * the PRE-CALL primary surface. If the fresh row's primary changed meanwhile,
 * the merged override's stamped hash no longer matches the fresh primary, so
 * `translationStatusForRow` correctly reports `'outdated'` — the translation is
 * real but was produced against a now-superseded source. That is the right
 * signal, not a bug.
 *
 * For a content row (`kind: 'row'`) it additionally fires `content.entry.updated`
 * so the Content workspace + plugin listeners reconcile — matching the
 * rows-PATCH handler. Pages carry no such event (site content reconciles purely
 * on the sync seq).
 *
 * The merge is `mergeLocaleOverridePatch` from `@core/page-tree` — the one rule
 * the editor's return-mode apply also uses, so server and editor cannot drift.
 */
import type { DbClient } from '../../db/client'
import type { DataRow } from '@core/data/schemas'
import type { LocaleContentOverride, RowLocalizations } from '@core/page-tree'
import { mergeLocaleOverridePatch } from '@core/page-tree'
import { applyDataRowChangesInTx, getDataRow } from '../../repositories/data'
import { allocateSiteSeq } from '../../repositories/syncSequence'
import { emitContentEntryUpdated } from '../../publish/contentEvents'

export interface ApplyTranslationPatchInput {
  /** `page` targets a `pages` row; `row` targets a content row. */
  readonly kind: 'page' | 'row'
  /**
   * The pre-call target-row snapshot. Only its `id` is used for the write — the
   * row is RE-READ fresh inside the transaction (see module doc), so the rest of
   * this snapshot is deliberately NOT trusted for the write payload.
   */
  readonly row: DataRow
  readonly locale: string
  readonly patch: LocaleContentOverride
  readonly actorUserId: string
}

/**
 * Merge `patch` into `row.localizations[locale]` and persist it as a
 * seq-stamped draft write. Returns the new full localizations map (handy for
 * assertions and callers that want the post-merge state without a re-read).
 */
export async function applyTranslationPatch(
  db: DbClient,
  { kind, row, locale, patch, actorUserId }: ApplyTranslationPatchInput,
): Promise<RowLocalizations> {
  let localizations: RowLocalizations = {}

  await db.transaction(async (tx) => {
    // Re-read INSIDE the transaction — the passed `row` is a pre-call snapshot
    // and may be stale (see module doc). Build the write from the FRESH row so a
    // concurrent primary/sibling-locale edit is preserved, never reverted.
    const fresh = await getDataRow(tx, row.id)
    if (!fresh) {
      // The target was soft-deleted between the model call and the write. There
      // is nothing to translate into; surface it so the caller records a failure
      // (bulk) or toasts (interactive). A later run won't re-enumerate the row.
      throw new Error(`applyTranslationPatch: target row "${row.id}" no longer exists`)
    }

    const existing: RowLocalizations = fresh.localizations ?? {}
    localizations = {
      ...existing,
      [locale]: mergeLocaleOverridePatch(existing[locale], patch),
    }

    const seq = await allocateSiteSeq(tx)
    await applyDataRowChangesInTx(tx, {
      tableId: fresh.tableId,
      // Fresh cells + slug rewritten unchanged (value-preserving), only
      // localizations move. Draft-only — status / publish columns are untouched.
      writes: [{ id: fresh.id, cells: fresh.cells, slug: fresh.slug, localizations }],
      deleteIds: new Set(),
      actorUserId,
      seq,
    })
  })

  // Content rows drive the Content workspace + plugin listeners off the
  // content-event channel; a translation changes no PRIMARY cell, so the
  // changed-field list is empty. Pages have no equivalent event.
  if (kind === 'row') {
    await emitContentEntryUpdated(db, row.id, [], { kind: 'user', userId: actorUserId })
  }

  return localizations
}
