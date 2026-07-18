/**
 * Translation inventory — the pure, model-free core of the translate engine.
 *
 * A page's or row's translatable surface (from `@core/page-tree`'s collectors)
 * is turned into a flat list of `{ id, text }` request items plus a `targets`
 * map that records, for each id, WHERE its translation writes back into a
 * `LocaleContentOverride`. The id is an opaque, unique key used only to
 * round-trip strings through the model — mapping back is a `targets` lookup, NOT
 * string parsing, so an unusual character in a nodeId or prop key can never make
 * a translation land in the wrong slot.
 *
 * Id scheme (documented, stable — the endpoint and any golden tests depend on it):
 *   - `node:<nodeId>:<prop>` — a page node's translatable prop
 *   - `cell:<fieldId>`       — a data row's translatable cell
 *   - `slug`                 — the page/row slug
 * nodeIds are `nanoid()` values over a URL-safe alphabet (no colon), so the
 * `node:<nodeId>:<prop>` form is collision-free even though a prop key is
 * module-defined.
 *
 * SEO for rows: the built-in `seoTitle` / `seoDescription` cells are ordinary
 * translatable text fields, so they ride the `cell:<fieldId>` id — but their
 * WriteTarget is routed to `seo.title` / `seo.description`, because the Content
 * UI and the publisher read a row's localized SEO from `localizations[locale].seo`,
 * NOT from `.cells`. Routing is a WRITE-TARGET concern only: the collector still
 * counts these cells in the surface hash, so the translatable surface (and thus
 * the status hash) is unchanged.
 *
 * Patch contract: `buildPatch` returns a `LocaleContentOverride` carrying ONLY
 * the keys it just translated (plus `sourceHash`). It is a partial overlay, not
 * a replacement — the caller MERGES it into the existing locale override so
 * strings skipped in `'missing'` mode keep their prior translations. An empty
 * result (nothing translated) yields `patch: null`.
 */

import type { LocaleContentOverride } from '@core/page-tree'
import type { TranslatableSurface, TranslatableRowSurface } from '@core/page-tree'
import { POST_TYPE_FIELD_SEO_DESCRIPTION, POST_TYPE_FIELD_SEO_TITLE } from '@core/data/schemas'

export type TranslateMode = 'missing' | 'all'

/** One request/response unit: an opaque id and the string to translate. */
export interface InventoryItem {
  readonly id: string
  readonly text: string
}

/** Where a translated string writes back into a `LocaleContentOverride`. */
export type WriteTarget =
  | { readonly kind: 'node'; readonly nodeId: string; readonly prop: string }
  | { readonly kind: 'cell'; readonly fieldId: string }
  | { readonly kind: 'slug' }
  | { readonly kind: 'seo'; readonly key: 'title' | 'description' }

export interface TranslationInventory {
  readonly items: InventoryItem[]
  readonly targets: Map<string, WriteTarget>
  /** Strings excluded because `'missing'` mode found an existing override. */
  readonly skippedExisting: number
}

// ---------------------------------------------------------------------------
// Collector — accumulates items + targets, applying the mode filter.
// ---------------------------------------------------------------------------

function createCollector(mode: TranslateMode) {
  const items: InventoryItem[] = []
  const targets = new Map<string, WriteTarget>()
  let skippedExisting = 0

  function add(id: string, text: string, target: WriteTarget, existingValue: unknown): void {
    // Blank source strings carry nothing to translate — omit them (this is an
    // inventory concern only; it never affects the surface hash).
    if (text.trim() === '') return
    if (mode === 'missing' && existingValue !== undefined) {
      skippedExisting += 1
      return
    }
    items.push({ id, text })
    targets.set(id, target)
  }

  return {
    add,
    build(): TranslationInventory {
      return { items, targets, skippedExisting }
    },
  }
}

/**
 * Build the inventory for a page. `title` is deliberately excluded — it is part
 * of the hash surface but has no per-locale override slot.
 */
export function buildPageInventory(
  surface: TranslatableSurface,
  existing: LocaleContentOverride | undefined,
  mode: TranslateMode,
): TranslationInventory {
  const collector = createCollector(mode)

  for (const nodeId of Object.keys(surface.nodes)) {
    const props = surface.nodes[nodeId]
    for (const prop of Object.keys(props)) {
      collector.add(
        `node:${nodeId}:${prop}`,
        props[prop],
        { kind: 'node', nodeId, prop },
        existing?.tree?.[nodeId]?.[prop],
      )
    }
  }

  collector.add('slug', surface.slug, { kind: 'slug' }, existing?.slug)

  return collector.build()
}

/**
 * Build the inventory for a data row. The `seoTitle` / `seoDescription` built-in
 * cells keep their `cell:<fieldId>` id but are routed to the `seo` WriteTarget
 * (the Content UI + publisher read localized SEO from `localizations[locale].seo`,
 * not `.cells`), and their `'missing'`-mode existence check reads the `seo` slot
 * where the translation actually lands.
 */
export function buildRowInventory(
  surface: TranslatableRowSurface,
  existing: LocaleContentOverride | undefined,
  mode: TranslateMode,
): TranslationInventory {
  const collector = createCollector(mode)

  for (const fieldId of Object.keys(surface.cells)) {
    const text = surface.cells[fieldId]
    if (fieldId === POST_TYPE_FIELD_SEO_TITLE) {
      collector.add(`cell:${fieldId}`, text, { kind: 'seo', key: 'title' }, existing?.seo?.title)
    } else if (fieldId === POST_TYPE_FIELD_SEO_DESCRIPTION) {
      collector.add(`cell:${fieldId}`, text, { kind: 'seo', key: 'description' }, existing?.seo?.description)
    } else {
      collector.add(`cell:${fieldId}`, text, { kind: 'cell', fieldId }, existing?.cells?.[fieldId])
    }
  }

  collector.add('slug', surface.slug, { kind: 'slug' }, existing?.slug)

  return collector.build()
}

// ---------------------------------------------------------------------------
// Response mapping — turn the model's items back into an override patch.
// ---------------------------------------------------------------------------

export interface PatchBuildResult {
  readonly patch: LocaleContentOverride | null
  /** Response items successfully written into the patch. */
  readonly translated: number
  /** Response items with an unknown or duplicate id (defensively discarded). */
  readonly dropped: number
}

/**
 * Fold the model's response items into a `LocaleContentOverride` patch.
 *
 *   - Unknown ids (not in `targets`) and duplicate ids are dropped and counted.
 *   - A translated slug is normalized via `normalizeSlug`; a value that
 *     normalizes to empty is ignored (neither written nor counted as dropped).
 *   - Inventory ids the model omitted are simply left untranslated.
 *   - `sourceHash` is stamped from the PRIMARY surface so status can later
 *     detect primary-copy drift. It is only stamped when at least one key was
 *     translated (an all-empty patch is `null`).
 */
export function buildPatch(
  responseItems: readonly InventoryItem[],
  targets: ReadonlyMap<string, WriteTarget>,
  normalizeSlug: (raw: string) => string,
  sourceHash: string,
): PatchBuildResult {
  const tree: Record<string, Record<string, unknown>> = {}
  const cells: Record<string, unknown> = {}
  const seo: { title?: string; description?: string } = {}
  let slug: string | undefined
  let translated = 0
  let dropped = 0
  const seen = new Set<string>()

  for (const item of responseItems) {
    const target = targets.get(item.id)
    if (!target || seen.has(item.id)) {
      dropped += 1
      continue
    }
    seen.add(item.id)

    switch (target.kind) {
      case 'node': {
        ;(tree[target.nodeId] ??= {})[target.prop] = item.text
        translated += 1
        break
      }
      case 'cell': {
        cells[target.fieldId] = item.text
        translated += 1
        break
      }
      case 'slug': {
        const normalized = normalizeSlug(item.text)
        if (normalized !== '') {
          slug = normalized
          translated += 1
        }
        break
      }
      case 'seo': {
        seo[target.key] = item.text
        translated += 1
        break
      }
    }
  }

  const patch: LocaleContentOverride = {}
  if (Object.keys(tree).length > 0) patch.tree = tree
  if (Object.keys(cells).length > 0) patch.cells = cells
  if (slug !== undefined) patch.slug = slug
  if (seo.title !== undefined || seo.description !== undefined) patch.seo = seo

  if (Object.keys(patch).length === 0) {
    return { patch: null, translated, dropped }
  }
  patch.sourceHash = sourceHash
  return { patch, translated, dropped }
}
