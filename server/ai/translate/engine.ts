/**
 * Translation engine — one structured model call over a page's or row's
 * translatable surface, returning a `LocaleContentOverride` patch.
 *
 * `translatePage` / `translateRow`:
 *   1. Collect the translatable surface (`@core/page-tree` collectors).
 *   2. Build the request inventory (`./inventory`), filtered by `mode`:
 *        - `'all'`     — every translatable string.
 *        - `'missing'` — only strings without an existing override for the
 *          target locale (already-translated keys are counted as
 *          `skippedExisting`, never re-sent).
 *   3. Empty inventory ⇒ return `{ patch: null, translated: 0, … }` WITHOUT
 *      calling the model.
 *   4. Otherwise one `runStructured` call embeds the items as JSON and forces a
 *      single `submit_translations` tool call whose schema is a plain object of
 *      `{ id, text }` pairs (Anthropic-safe: no dynamic keys).
 *   5. Map the response back into a patch, stamping `sourceHash` from the
 *      PRIMARY surface.
 *
 * The engine never persists — the caller decides how to apply the patch. The
 * patch carries ONLY translated keys (a partial overlay to be MERGED into the
 * existing locale override); see `./inventory` for the contract.
 */

import { Type } from '@core/utils/typeboxHelpers'
import type { Page, RowLocalizations, SiteSettings, ResolvedLocale } from '@core/page-tree'
import {
  collectTranslatableSurface,
  collectTranslatableRowSurface,
  translatableSurfaceHash,
  translatableRowSurfaceHash,
  normalizePageSlug,
  resolveSiteLocales,
} from '@core/page-tree'
import { registry, isTranslatableProp } from '@core/module-engine'
// Side-effect: register the base modules so `registry.get(nodeType)` resolves.
// Without this the page predicate returns false for every prop and the whole
// body copy would be silently skipped (and a wrong empty-surface hash stamped).
// Mirrors `server/handlers/cms/pageDiff.ts` and `server/publish/publicRenderer.ts`.
import '@modules/base'
import { isTranslatableDataField } from '@core/data/fields'
import { POST_TYPE_FIELD_SLUG, type DataField } from '@core/data/schemas'
import { slugFromTitle } from '@core/utils/slug'
import type { DbClient } from '../../db/client'
import { runStructured, type StructuredUsage } from '../structured'
import {
  buildPageInventory,
  buildRowInventory,
  buildPatch,
  type SeoSource,
  type TranslateMode,
  type TranslationInventory,
} from './inventory'
import type { LocaleContentOverride } from '@core/page-tree'

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface TranslatePageOptions {
  readonly page: Page
  readonly siteSettings: SiteSettings
  /** Target locale code (BCP-47). Its label is resolved from `siteSettings`. */
  readonly targetLocale: string
  readonly mode: TranslateMode
  /** Explicit SEO source strings to translate; omitted ⇒ SEO is not translated. */
  readonly seo?: SeoSource
  readonly signal?: AbortSignal
  readonly actorUserId: string
}

export interface TranslateRowOptions {
  readonly cells: Record<string, unknown>
  readonly slug: string
  readonly localizations: RowLocalizations | undefined
  readonly fields: readonly DataField[]
  readonly siteSettings: SiteSettings
  readonly targetLocale: string
  readonly mode: TranslateMode
  readonly seo?: SeoSource
  readonly signal?: AbortSignal
  readonly actorUserId: string
}

export interface TranslateResult {
  /** The override patch (only translated keys + sourceHash), or `null` when nothing was translated. */
  readonly patch: LocaleContentOverride | null
  /** Strings written into the patch. */
  readonly translated: number
  /** Strings skipped because `'missing'` mode found an existing override. */
  readonly skippedExisting: number
  /** Response items defensively discarded (unknown or duplicate id). */
  readonly dropped: number
  readonly usage: StructuredUsage
  readonly costUsd: number
}

// ---------------------------------------------------------------------------
// Tool schema — a plain object root (no dynamic keys) so every provider,
// including Anthropic, accepts it as a tool input schema.
// ---------------------------------------------------------------------------

const TranslationItemsSchema = Type.Object({
  items: Type.Array(
    Type.Object({
      id: Type.String(),
      text: Type.String(),
    }),
  ),
})

const TRANSLATE_TOOL = {
  name: 'submit_translations',
  description:
    'Return the localized strings. Provide exactly one entry per requested id, ' +
    'echoing the id and giving its translated text.',
  inputSchema: TranslationItemsSchema,
}

const EMPTY_USAGE: StructuredUsage = {
  promptTokens: 0,
  completionTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
}

// ---------------------------------------------------------------------------
// Page translation
// ---------------------------------------------------------------------------

/**
 * Page prop predicate — true for a translatable prop of a base module. Exported
 * so the bulk runner's candidacy enumeration hashes the SAME surface the engine
 * translates (a divergent predicate would mis-classify pending items).
 */
export const pageTranslatablePropPredicate = (nodeType: string, propKey: string): boolean =>
  isTranslatableProp(registry.get(nodeType), propKey)

export async function translatePage(
  db: DbClient,
  opts: TranslatePageOptions,
): Promise<TranslateResult> {
  const { page, siteSettings, targetLocale, mode, seo, signal, actorUserId } = opts

  const surface = collectTranslatableSurface(page, pageTranslatablePropPredicate)
  const inventory = buildPageInventory(surface, page.localizations?.[targetLocale], mode, seo)
  if (inventory.items.length === 0) {
    return emptyResult(inventory)
  }

  const output = await runTranslation(db, {
    scope: 'site',
    siteSettings,
    targetLocale,
    inventory,
    signal,
    actorUserId,
  })

  const { patch, translated, dropped } = buildPatch(
    output.items,
    inventory.targets,
    normalizePageSlug,
    // Hash the surface we already collected — single enumeration, no re-walk.
    translatableSurfaceHash(surface),
  )

  return {
    patch,
    translated,
    skippedExisting: inventory.skippedExisting,
    dropped,
    usage: output.usage,
    costUsd: output.costUsd,
  }
}

// ---------------------------------------------------------------------------
// Row translation
// ---------------------------------------------------------------------------

/**
 * Row field predicate — true for a translatable cell of `fields` (excluding the
 * slug, carried separately). Exported for the bulk runner's candidacy
 * enumeration, for the same reason as `pageTranslatablePropPredicate`.
 */
export function rowTranslatableFieldPredicate(fields: readonly DataField[]): (fieldId: string) => boolean {
  const byId = new Map(fields.map((field) => [field.id, field]))
  return (fieldId: string): boolean => {
    // The slug is carried as the surface's dedicated `slug` key, never a cell.
    if (fieldId === POST_TYPE_FIELD_SLUG) return false
    const field = byId.get(fieldId)
    return field ? isTranslatableDataField(field) : false
  }
}

export async function translateRow(
  db: DbClient,
  opts: TranslateRowOptions,
): Promise<TranslateResult> {
  const { cells, slug, localizations, fields, siteSettings, targetLocale, mode, seo, signal, actorUserId } =
    opts

  const predicate = rowTranslatableFieldPredicate(fields)
  const surface = collectTranslatableRowSurface(cells, slug, predicate)
  const inventory = buildRowInventory(surface, localizations?.[targetLocale], mode, seo)
  if (inventory.items.length === 0) {
    return emptyResult(inventory)
  }

  const output = await runTranslation(db, {
    scope: 'content',
    siteSettings,
    targetLocale,
    inventory,
    signal,
    actorUserId,
  })

  const { patch, translated, dropped } = buildPatch(
    output.items,
    inventory.targets,
    slugFromTitle,
    // Hash the surface we already collected — single enumeration, no re-walk.
    translatableRowSurfaceHash(surface),
  )

  return {
    patch,
    translated,
    skippedExisting: inventory.skippedExisting,
    dropped,
    usage: output.usage,
    costUsd: output.costUsd,
  }
}

// ---------------------------------------------------------------------------
// Shared model call
// ---------------------------------------------------------------------------

interface RunTranslationArgs {
  readonly scope: 'site' | 'content'
  readonly siteSettings: SiteSettings
  readonly targetLocale: string
  readonly inventory: TranslationInventory
  readonly signal?: AbortSignal
  readonly actorUserId: string
}

interface TranslationOutput {
  readonly items: { readonly id: string; readonly text: string }[]
  readonly usage: StructuredUsage
  readonly costUsd: number
}

async function runTranslation(db: DbClient, args: RunTranslationArgs): Promise<TranslationOutput> {
  const locales = resolveSiteLocales(args.siteSettings)
  const source = locales.find((l) => l.isDefault) ?? locales[0]!
  const target = locales.find((l) => l.code === args.targetLocale) ?? {
    code: args.targetLocale,
    label: args.targetLocale,
  }

  const result = await runStructured(db, {
    scope: args.scope,
    tool: TRANSLATE_TOOL,
    system: buildSystemPrompt(source, target),
    user: buildUserPrompt(args.inventory),
    signal: args.signal,
    actorUserId: args.actorUserId,
  })

  return { items: result.output.items, usage: result.usage, costUsd: result.costUsd }
}

function emptyResult(inventory: TranslationInventory): TranslateResult {
  return {
    patch: null,
    translated: 0,
    skippedExisting: inventory.skippedExisting,
    dropped: 0,
    usage: EMPTY_USAGE,
    costUsd: 0,
  }
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function buildSystemPrompt(
  source: Pick<ResolvedLocale, 'code' | 'label'>,
  target: Pick<ResolvedLocale, 'code' | 'label'>,
): string {
  return [
    `You are a professional translator localizing website content from ` +
      `${source.label} (${source.code}) to ${target.label} (${target.code}).`,
    'You are given a JSON array of items, each with an "id" and a "text" to translate.',
    'Translate the "text" of every item and return one entry per id. Rules:',
    '- Preserve meaning, tone, and register.',
    '- Preserve inline HTML tags and their attributes exactly; translate only the human-readable text between them.',
    '- Preserve placeholders and template tokens (e.g. {name}, %s, {{count}}) exactly.',
    '- For the item whose id is "slug", translate it as short, lowercase, URL-safe words.',
    '- Return exactly one entry for every id you were given. Do not add, drop, rename, or invent ids.',
  ].join('\n')
}

function buildUserPrompt(inventory: TranslationInventory): string {
  const payload = inventory.items.map((item) => ({ id: item.id, text: item.text }))
  return `Translate the following items and return one entry per id:\n${JSON.stringify(payload)}`
}
