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
 * Stable, structure-independent JSON of the page's translatable surface:
 * `{ nodes: { [nodeId]: { [prop]: string } }, slug, title }`. Object keys are
 * emitted in sorted order so serialization never depends on insertion order.
 * Only string-valued translatable props are included; nodes that contribute no
 * translatable string are omitted entirely.
 */
export function canonicalTranslatableJson(
  page: Page,
  isTranslatable: IsTranslatableProp,
): string {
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

  return stableStringify({ nodes, slug: page.slug, title: page.title })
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
 * FNV-1a 64-bit hash of the canonical translatable string, as 16 lowercase hex
 * chars.
 */
export function translatableSourceHash(
  page: Page,
  isTranslatable: IsTranslatableProp,
): string {
  return fnv1aHex(canonicalTranslatableJson(page, isTranslatable))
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
  const translatableCells: Record<string, string> = {}
  for (const fieldId of Object.keys(cells)) {
    const value = cells[fieldId]
    if (typeof value === 'string' && isTranslatableField(fieldId)) {
      translatableCells[fieldId] = value
    }
  }
  return stableStringify({ cells: translatableCells, slug })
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
  return fnv1aHex(canonicalTranslatableRowJson(cells, slug, isTranslatableField))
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
