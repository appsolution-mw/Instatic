/**
 * Server-side apply of a translation patch — the headless, seq-stamped draft
 * write behind `POST /admin/api/cms/translate` (`apply: 'server'`) and, later,
 * the bulk translation runner.
 *
 * It merges the engine's `LocaleContentOverride` patch into the target row's
 * `localizations_json` for one locale and persists it through the SAME
 * seq-stamping write path the transactional site-document save uses
 * (`allocateSiteSeq` + `applyDataRowChangesInTx`), so a reconnecting editor's
 * delta query (`rows where seq > cursor`) surfaces the change. No new SQL — the
 * row's `cells`/`slug`/`status` are rewritten UNCHANGED (draft-only: publish
 * state is never touched), only `localizations_json` moves.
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
import { applyDataRowChangesInTx } from '../../repositories/data'
import { allocateSiteSeq } from '../../repositories/syncSequence'
import { emitContentEntryUpdated } from '../../publish/contentEvents'

export interface ApplyTranslationPatchInput {
  /** `page` targets a `pages` row; `row` targets a content row. */
  readonly kind: 'page' | 'row'
  /** The already-loaded, non-deleted target row. */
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
  const existing: RowLocalizations = row.localizations ?? {}
  const localizations: RowLocalizations = {
    ...existing,
    [locale]: mergeLocaleOverridePatch(existing[locale], patch),
  }

  await db.transaction(async (tx) => {
    const seq = await allocateSiteSeq(tx)
    await applyDataRowChangesInTx(tx, {
      tableId: row.tableId,
      // Re-write cells + slug unchanged; only localizations move. Draft-only —
      // status / publish columns are untouched by this write path.
      writes: [{ id: row.id, cells: row.cells, slug: row.slug, localizations }],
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
