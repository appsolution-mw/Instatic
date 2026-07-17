/**
 * Pure helpers for per-locale editing of a content row's translatable surface.
 *
 * The Content workspace edits a data row's `localizations[locale]` overlay the
 * same way the site editor edits a page's overlay (P2-6): text-like cell fields
 * and the body write into `cells`, the row slug into `slug`, SEO into `seo`.
 * Each write is sparse — an empty value removes the override key so the field
 * inherits the primary value — and an override object that carries no content is
 * pruned entirely, so a row with no remaining overrides persists as "no
 * translations".
 *
 * These functions are pure (immutable `RowLocalizations` in, new one out) so the
 * draft hook can hold `localizations` in plain React state and unit tests can
 * exercise the routing without rendering.
 */
import { POST_TYPE_FIELD_SLUG, type DataTable } from '@core/data/schemas'
import { isTranslatableDataField } from '@core/data/fields'
import { slugFromTitle } from '@core/utils/slug'
import {
  mergeLocaleOverridePatch,
  translatableRowSourceHash,
  type LocaleContentOverride,
  type RowLocalizations,
} from '@core/page-tree'

/**
 * The predicate the row source hash uses: a cell field is part of the
 * translatable surface when its type is text-like. The slug is excluded here
 * because it is carried as the hash's dedicated `slug` key, never double-counted
 * as a cell.
 */
export function rowFieldTranslatable(collection: DataTable | null): (fieldId: string) => boolean {
  const byId = new Map((collection?.fields ?? []).map((field) => [field.id, field]))
  return (fieldId: string): boolean => {
    if (fieldId === POST_TYPE_FIELD_SLUG) return false
    const field = byId.get(fieldId)
    return field ? isTranslatableDataField(field) : false
  }
}

/** True when a locale override carries no translatable content (only maybe a hash). */
function isOverrideEmpty(entry: LocaleContentOverride): boolean {
  const noSlug = entry.slug === undefined
  const noCells = entry.cells === undefined || Object.keys(entry.cells).length === 0
  const noSeo = entry.seo === undefined || (entry.seo.title === undefined && entry.seo.description === undefined)
  return noSlug && noCells && noSeo
}

/**
 * Prune empty sub-objects on a locale's override, then drop the override — and
 * the whole map key — when nothing translatable is left.
 */
function pruneLocale(localizations: RowLocalizations, locale: string): RowLocalizations {
  const entry = localizations[locale]
  if (!entry) return localizations
  const next: LocaleContentOverride = { ...entry }
  if (next.cells && Object.keys(next.cells).length === 0) delete next.cells
  if (next.seo && next.seo.title === undefined && next.seo.description === undefined) delete next.seo
  if (isOverrideEmpty(next)) {
    const { [locale]: _dropped, ...rest } = localizations
    return rest
  }
  return { ...localizations, [locale]: next }
}

/**
 * Stamp the primary translatable-surface hash the first time a locale override
 * gains content (`sourceHash === undefined`), so translation status can later
 * detect primary-copy drift. Idempotent — a second call on an already-stamped
 * entry is a no-op. Mirrors the site editor's `stampLocaleSourceHash`.
 */
function stamp(
  entry: LocaleContentOverride,
  primaryCells: Record<string, unknown>,
  primarySlug: string,
  isTranslatableField: (fieldId: string) => boolean,
): LocaleContentOverride {
  if (entry.sourceHash !== undefined) return entry
  return { ...entry, sourceHash: translatableRowSourceHash(primaryCells, primarySlug, isTranslatableField) }
}

interface StampContext {
  primaryCells: Record<string, unknown>
  primarySlug: string
  isTranslatableField: (fieldId: string) => boolean
}

/**
 * Write a text-like cell override for `locale`. A blank value removes the key so
 * the field inherits the primary cell; a non-blank value sets it and stamps the
 * source hash on first content.
 */
export function setLocaleCell(
  localizations: RowLocalizations,
  locale: string,
  fieldId: string,
  value: string,
  ctx: StampContext,
): RowLocalizations {
  const current = localizations[locale] ?? {}
  const cells = { ...(current.cells ?? {}) }
  if (value.trim() === '') {
    delete cells[fieldId]
  } else {
    cells[fieldId] = value
  }
  let entry: LocaleContentOverride = Object.keys(cells).length > 0
    ? { ...current, cells }
    : (() => { const { cells: _c, ...rest } = current; return rest })()
  if (Object.keys(cells).length > 0) {
    entry = stamp(entry, ctx.primaryCells, ctx.primarySlug, ctx.isTranslatableField)
  }
  return pruneLocale({ ...localizations, [locale]: entry }, locale)
}

/**
 * Write the localized slug override; a blank value inherits the primary slug.
 *
 * The raw input is normalised through `slugFromTitle` — the SAME normaliser the
 * primary row-slug path uses (`useContentEntryDraft.persistedSlug`) — so a
 * localized slug like "Hallo Welt" becomes "hallo-welt". Storing the raw string
 * would produce unroutable URLs in the router, hreflang links, sitemap, and nav.
 */
export function setLocaleSlug(
  localizations: RowLocalizations,
  locale: string,
  slug: string,
  ctx: StampContext,
): RowLocalizations {
  const current = localizations[locale] ?? {}
  const normalized = slugFromTitle(slug)
  let entry: LocaleContentOverride
  if (normalized === '') {
    const { slug: _drop, ...rest } = current
    entry = rest
  } else {
    entry = stamp({ ...current, slug: normalized }, ctx.primaryCells, ctx.primarySlug, ctx.isTranslatableField)
  }
  return pruneLocale({ ...localizations, [locale]: entry }, locale)
}

/** Write a per-locale SEO override key (`title` | `description`); blank clears it. */
export function setLocaleSeo(
  localizations: RowLocalizations,
  locale: string,
  key: 'title' | 'description',
  value: string,
  ctx: StampContext,
): RowLocalizations {
  const current = localizations[locale] ?? {}
  const seo = { ...(current.seo ?? {}) }
  const trimmed = value.trim()
  if (trimmed === '') delete seo[key]
  else seo[key] = trimmed
  const hasSeo = seo.title !== undefined || seo.description !== undefined
  const entry: LocaleContentOverride = hasSeo
    ? stamp({ ...current, seo }, ctx.primaryCells, ctx.primarySlug, ctx.isTranslatableField)
    : (() => { const { seo: _s, ...rest } = current; return rest })()
  return pruneLocale({ ...localizations, [locale]: entry }, locale)
}

/** The override cell value for a locale/field, or `undefined` when inherited. */
export function localeCell(localizations: RowLocalizations, locale: string, fieldId: string): unknown {
  return localizations[locale]?.cells?.[fieldId]
}

/**
 * Apply an AI-generated translation patch (P3-7, `POST /admin/api/cms/translate`
 * with `apply: 'return'`) into the draft's `localizations` overlay for
 * `locale`, through the SAME merge rule (`mergeLocaleOverridePatch`) the
 * server `apply: 'server'` write path and the site editor's
 * `applyLocaleOverridePatch` store action use — sparse overlay, patch wins per
 * leaf, untouched keys survive.
 *
 * The patch's `sourceHash` is merged in AS-IS, never re-stamped: `stamp()`
 * above only fires from the field setters (`setLocaleCell` / `setLocaleSlug` /
 * `setLocaleSeo`), none of which this function calls. The engine already
 * stamps the hash from the PRIMARY surface at translation time, and
 * `useContentEntryDraft.saveDraft` threads the `localizations` state to the
 * server byte-for-byte (no server-side re-stamp either) — so the hash that
 * lands in `localizations_json` is exactly the one the patch carried.
 */
export function applyTranslationPatchToDraft(
  localizations: RowLocalizations,
  locale: string,
  patch: LocaleContentOverride,
): RowLocalizations {
  const merged = mergeLocaleOverridePatch(localizations[locale], patch)
  return pruneLocale({ ...localizations, [locale]: merged }, locale)
}
