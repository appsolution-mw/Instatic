/**
 * RowLocalizations — the per-row translation override layer.
 *
 * Stored in `data_rows.localizations_json` (and frozen into
 * `data_row_versions.localizations_json` at publish). The primary locale's
 * content in `cells_json` stays the single source of truth; each locale entry
 * here is a sparse overlay resolved by `localize.ts`. Structure (node
 * existence, order, children) is never localized.
 */
import { Type, type Static } from '@core/utils/typeboxHelpers'
import { compiledCheck } from '@core/utils/typeboxCompiler'

export const LocaleContentOverrideSchema = Type.Object({
  /** Translated URL slug for this locale (pages and collection rows). */
  slug: Type.Optional(Type.String()),
  /** Translated CMS field values, keyed by field id. */
  cells: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  /** Page-tree prop overrides, keyed by nodeId → { propKey: value }. */
  tree: Type.Optional(Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown()))),
  /** Per-locale SEO meta. */
  seo: Type.Optional(Type.Object({
    title: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
  })),
  /** Hash of the primary translatable content at translation time (staleness tracking). */
  sourceHash: Type.Optional(Type.String()),
})
export type LocaleContentOverride = Static<typeof LocaleContentOverrideSchema>

export const RowLocalizationsSchema = Type.Record(Type.String(), LocaleContentOverrideSchema)
export type RowLocalizations = Static<typeof RowLocalizationsSchema>

/** Tolerant boundary parse — a malformed payload degrades to "no translations". */
export function parseRowLocalizations(raw: unknown): RowLocalizations | undefined {
  return compiledCheck(RowLocalizationsSchema, raw) ? (raw as RowLocalizations) : undefined
}
