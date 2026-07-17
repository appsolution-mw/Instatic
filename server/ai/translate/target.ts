/**
 * `translateTarget` — the one place that turns a loaded `DataRow` (+ its table,
 * for row targets) into a `TranslateResult` by dispatching to the page or row
 * engine. Both the interactive endpoint (`handlers/cms/translate.ts`, server +
 * return apply) and the headless bulk runner (`bulkRunner.ts`) go through it,
 * so the option-building for `translatePage` / `translateRow` lives once.
 *
 * It performs NO capability, locale, or table-kind validation — callers own
 * that (the HTTP handler enforces per-kind caps + system-table guards; the bulk
 * runner only ever enumerates already-eligible targets). It performs NO write —
 * the caller decides whether to apply the patch (`applyTranslationPatch`).
 */
import type { DbClient } from '../../db/client'
import type { DataRow, DataTable } from '@core/data/schemas'
import type { SiteSettings } from '@core/page-tree'
import { pageFromRow } from '@core/data/pageFromRow'
import { translatePage, translateRow, type TranslateResult } from './engine'
import type { TranslateMode } from './inventory'

export interface TranslateTargetInput {
  /** `page` targets a `pages` row; `row` targets a content row (needs `table`). */
  readonly kind: 'page' | 'row'
  /** The already-loaded, non-deleted target row. */
  readonly row: DataRow
  /** The row's owning table — REQUIRED for `kind: 'row'` (supplies field defs). */
  readonly table?: DataTable
  readonly siteSettings: SiteSettings
  readonly targetLocale: string
  readonly mode: TranslateMode
  readonly signal?: AbortSignal
  readonly actorUserId: string
}

export async function translateTarget(
  db: DbClient,
  input: TranslateTargetInput,
): Promise<TranslateResult> {
  const { kind, row, table, siteSettings, targetLocale, mode, signal, actorUserId } = input

  if (kind === 'page') {
    return translatePage(db, {
      page: pageFromRow(row),
      siteSettings,
      targetLocale,
      mode,
      signal,
      actorUserId,
    })
  }

  if (!table) {
    throw new Error('translateTarget: a row target requires its owning table')
  }
  return translateRow(db, {
    cells: row.cells,
    slug: row.slug,
    localizations: row.localizations,
    fields: table.fields,
    siteSettings,
    targetLocale,
    mode,
    signal,
    actorUserId,
  })
}
