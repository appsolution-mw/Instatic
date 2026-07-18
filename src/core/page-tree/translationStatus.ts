/**
 * Translation staleness core.
 *
 * A page's "translatable surface" is the set of human-authored strings a
 * translator would localize: the page slug, title, and every string-valued
 * translatable node prop. We serialize that surface to a canonical (key-sorted,
 * structure-independent) string and hash it. Storing the hash alongside a
 * locale override lets any surface decide whether the translation is still
 * `current` or has gone `outdated` because the primary copy changed.
 *
 * Registry-free by design: the "is this prop translatable?" decision is
 * injected as a predicate `(nodeType, propKey) => boolean`, so this module
 * never imports `@core/module-engine`. The admin builds the predicate from the
 * module registry (`(t, k) => isTranslatableProp(registry.get(t), k)`); the
 * predicate's `nodeType` argument is `node.moduleId`.
 *
 * Structural edits (move / wrap / reorder, class or inline-style changes,
 * non-translatable prop edits) MUST NOT change the canonical string or the
 * hash — only the translatable copy itself does.
 */
import type { Page } from './page'
import type { RowLocalizations } from './localizations'
import { hasLocaleTranslation } from './localize'

export type TranslationStatus = 'missing' | 'current' | 'outdated'

/** Predicate deciding whether a given module prop holds translatable copy. */
export type IsTranslatableProp = (nodeType: string, propKey: string) => boolean

/**
 * The page's translatable surface in object form: the slug, title, and every
 * string-valued translatable node prop keyed by `nodeId → { prop: string }`.
 * Nodes that contribute no translatable string are omitted entirely.
 *
 * This is the shared enumerator both the canonical-JSON hash and the AI
 * translation engine build on, so the "what is translatable" walk lives in ONE
 * place. The hash stableStringifies this shape; the engine turns each entry into
 * a request item. `title` is part of the hash surface (editing it marks
 * translations outdated) but has no per-locale override slot, so the engine's
 * inventory intentionally omits it.
 */
export interface TranslatableSurface {
  readonly slug: string
  readonly title: string
  readonly nodes: Record<string, Record<string, string>>
}

export function collectTranslatableSurface(
  page: Page,
  isTranslatable: IsTranslatableProp,
): TranslatableSurface {
  const nodes: Record<string, Record<string, string>> = {}

  for (const nodeId of Object.keys(page.nodes)) {
    const node = page.nodes[nodeId]
    const translatable: Record<string, string> = {}
    for (const propKey of Object.keys(node.props)) {
      const value = node.props[propKey]
      if (typeof value === 'string' && isTranslatable(node.moduleId, propKey)) {
        translatable[propKey] = value
      }
    }
    if (Object.keys(translatable).length > 0) {
      nodes[nodeId] = translatable
    }
  }

  return { slug: page.slug, title: page.title, nodes }
}

/** Canonical stringification of a collected page surface — the ONE serializer both the JSON and hash entries share. */
function canonicalSurfaceJson(surface: TranslatableSurface): string {
  return stableStringify({ nodes: surface.nodes, slug: surface.slug, title: surface.title })
}

/**
 * Stable, structure-independent JSON of the page's translatable surface:
 * `{ nodes: { [nodeId]: { [prop]: string } }, slug, title }`. Object keys are
 * emitted in sorted order so serialization never depends on insertion order.
 * Built on `collectTranslatableSurface` so the enumeration is never duplicated.
 */
export function canonicalTranslatableJson(
  page: Page,
  isTranslatable: IsTranslatableProp,
): string {
  return canonicalSurfaceJson(collectTranslatableSurface(page, isTranslatable))
}

/**
 * FNV-1a 64-bit hash of an arbitrary string, as 16 lowercase hex chars.
 * Implemented inline with BigInt over UTF-8 bytes so the result is identical
 * in the browser and in Bun (no `node:crypto`). Shared by every translatable
 * surface (pages and rows) so the two can never drift on the hash algorithm.
 */
function fnv1aHex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const MASK = (1n << 64n) - 1n
  const PRIME = 0x100000001b3n
  let hash = 0xcbf29ce484222325n
  for (const byte of bytes) {
    hash ^= BigInt(byte)
    hash = (hash * PRIME) & MASK
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * FNV-1a 64-bit hash of an ALREADY-collected page surface, as 16 lowercase hex
 * chars. For callers (the AI translation engine) that collected the surface for
 * another purpose and must not enumerate it a second time. Byte-identical to
 * `translatableSourceHash` — both go through `canonicalSurfaceJson`.
 */
export function translatableSurfaceHash(surface: TranslatableSurface): string {
  return fnv1aHex(canonicalSurfaceJson(surface))
}

/**
 * FNV-1a 64-bit hash of the canonical translatable string, as 16 lowercase hex
 * chars.
 */
export function translatableSourceHash(
  page: Page,
  isTranslatable: IsTranslatableProp,
): string {
  return translatableSurfaceHash(collectTranslatableSurface(page, isTranslatable))
}

/** Predicate deciding whether a given data-table cell field holds translatable copy. */
export type IsTranslatableField = (fieldId: string) => boolean

/**
 * Stable, structure-independent JSON of a data row's translatable surface:
 * `{ cells: { [fieldId]: string }, slug }`. Only string-valued cells whose
 * field the predicate admits are included; the row slug is always part of the
 * surface. Keys are emitted in sorted order (via `stableStringify`) so the
 * serialization never depends on cell insertion order.
 *
 * The predicate is injected (the field-type judgment lives in `@core/data`, so
 * this module never imports it). Callers that carry the slug as its own field
 * should exclude that field id from the predicate — the slug is already part of
 * the surface as the dedicated `slug` key and must not be double-counted.
 */
export function canonicalTranslatableRowJson(
  cells: Record<string, unknown>,
  slug: string,
  isTranslatableField: IsTranslatableField,
): string {
  return canonicalRowSurfaceJson(collectTranslatableRowSurface(cells, slug, isTranslatableField))
}

/** Canonical stringification of a collected row surface — shared by the JSON and hash entries. */
function canonicalRowSurfaceJson(surface: TranslatableRowSurface): string {
  return stableStringify({ cells: surface.cells, slug: surface.slug })
}

/**
 * A data row's translatable surface in object form: the slug plus every
 * string-valued cell the predicate admits, keyed by `fieldId → string`. The
 * row-level twin of `collectTranslatableSurface`, shared by the canonical hash
 * and the AI translation engine so the enumeration lives in ONE place.
 */
export interface TranslatableRowSurface {
  readonly slug: string
  readonly cells: Record<string, string>
}

export function collectTranslatableRowSurface(
  cells: Record<string, unknown>,
  slug: string,
  isTranslatableField: IsTranslatableField,
): TranslatableRowSurface {
  const translatableCells: Record<string, string> = {}
  for (const fieldId of Object.keys(cells)) {
    const value = cells[fieldId]
    if (typeof value === 'string' && isTranslatableField(fieldId)) {
      translatableCells[fieldId] = value
    }
  }
  return { slug, cells: translatableCells }
}

/**
 * FNV-1a 64-bit hash of a data row's canonical translatable surface (text-like
 * cell values + slug), as 16 lowercase hex chars. The row-level counterpart of
 * `translatableSourceHash`, sharing the same canonicalization and hash
 * internals so page and row staleness detection can never diverge.
 */
export function translatableRowSourceHash(
  cells: Record<string, unknown>,
  slug: string,
  isTranslatableField: IsTranslatableField,
): string {
  return translatableRowSurfaceHash(collectTranslatableRowSurface(cells, slug, isTranslatableField))
}

/**
 * FNV-1a 64-bit hash of an ALREADY-collected row surface — the row twin of
 * `translatableSurfaceHash`, byte-identical to `translatableRowSourceHash`.
 */
export function translatableRowSurfaceHash(surface: TranslatableRowSurface): string {
  return fnv1aHex(canonicalRowSurfaceJson(surface))
}

/**
 * Translation status of `page` for `localeCode`:
 *   - `missing`  — no localization entry for this locale at all.
 *   - `current`  — the entry's stored `sourceHash` matches the live hash.
 *   - `outdated` — the entry exists but has no `sourceHash`, or a stale one
 *                  (the primary copy changed since it was translated).
 */
export function translationStatusFor(
  page: Page,
  localeCode: string,
  isTranslatable: IsTranslatableProp,
): TranslationStatus {
  if (!hasLocaleTranslation(page.localizations, localeCode)) return 'missing'
  const storedHash = page.localizations?.[localeCode]?.sourceHash
  const liveHash = translatableSourceHash(page, isTranslatable)
  return storedHash === liveHash ? 'current' : 'outdated'
}

/**
 * Translation status of a data ROW for `localeCode` — the row-level twin of
 * `translationStatusFor`, using the same `missing`/`current`/`outdated`
 * semantics but hashing the row's translatable surface (text-like cells +
 * slug) via `translatableRowSourceHash`.
 */
export function translationStatusForRow(
  cells: Record<string, unknown>,
  slug: string,
  localizations: RowLocalizations | undefined,
  localeCode: string,
  isTranslatableField: IsTranslatableField,
): TranslationStatus {
  if (!hasLocaleTranslation(localizations, localeCode)) return 'missing'
  const storedHash = localizations?.[localeCode]?.sourceHash
  const liveHash = translatableRowSourceHash(cells, slug, isTranslatableField)
  return storedHash === liveHash ? 'current' : 'outdated'
}

// ---------------------------------------------------------------------------
// stableStringify — JSON.stringify with recursively sorted object keys.
// The surface only ever holds plain objects of strings, so this stays small.
// ---------------------------------------------------------------------------

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const parts = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
  return `{${parts.join(',')}}`
}
