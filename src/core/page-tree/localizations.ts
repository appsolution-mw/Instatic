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

/**
 * Merge a translation `patch` into an `existing` locale override, returning a
 * new override. This is the SINGLE merge rule shared by the server apply path
 * (`POST /admin/api/cms/translate` with `apply: 'server'` and the bulk runner)
 * and the editor's `apply: 'return'` store action, so the two can never drift.
 *
 * Rule — the patch is a sparse overlay; it wins per LEAF, existing keys survive:
 *   - `slug`       — replaced when the patch carries one.
 *   - `cells`      — shallow-merged per field id (patch field wins).
 *   - `seo`        — shallow-merged per key (`title` / `description`).
 *   - `tree`       — merged per nodeId AND per prop within a node: a patched
 *                    node's props overlay the existing node's props rather than
 *                    replacing the node wholesale, so a partial (`'missing'`
 *                    mode) translation never drops a node's already-translated
 *                    sibling props.
 *   - `sourceHash` — replaced by the patch's (it is the primary-copy hash at
 *                    translation time; the fresher stamp wins).
 *
 * A key absent from the patch is left exactly as it was in `existing`.
 */
export function mergeLocaleOverridePatch(
  existing: LocaleContentOverride | undefined,
  patch: LocaleContentOverride,
): LocaleContentOverride {
  const merged: LocaleContentOverride = { ...existing }

  if (patch.slug !== undefined) merged.slug = patch.slug
  if (patch.cells) merged.cells = { ...existing?.cells, ...patch.cells }
  if (patch.seo) merged.seo = { ...existing?.seo, ...patch.seo }
  if (patch.tree) {
    const tree: Record<string, Record<string, unknown>> = { ...existing?.tree }
    for (const nodeId of Object.keys(patch.tree)) {
      tree[nodeId] = { ...existing?.tree?.[nodeId], ...patch.tree[nodeId] }
    }
    merged.tree = tree
  }
  if (patch.sourceHash !== undefined) merged.sourceHash = patch.sourceHash

  return merged
}
