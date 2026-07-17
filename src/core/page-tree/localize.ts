/**
 * The single localization resolution engine. Editor canvas, publisher, and
 * AI tools all resolve locale content through these functions so fallback
 * semantics can never drift between surfaces.
 *
 * Rules:
 *   - The default locale IS the primary content — always returned as-is.
 *   - Overrides are sparse: per node, per prop; per cell field. Anything
 *     absent falls back to the primary value.
 *   - Structure always comes from the primary tree. Overrides referencing
 *     unknown nodeIds are silently ignored (the node was deleted).
 */
import type { Page } from './page'
import type { RowLocalizations } from './localizations'

type DataCells = Record<string, unknown>

/**
 * The effective URL slug for a data row (or any `localizations`-carrying
 * record) under a locale: the locale's `slug` override when it is a
 * non-blank string, else the primary slug. The default locale IS the
 * primary content, so it always resolves to `primarySlug`.
 *
 * This is the SINGLE slug-resolution rule shared by the public router
 * (`explicitLocaleSlug` applies the same trim-check), every publish-time
 * bake path, and hreflang/sitemap URL building — a blank override must
 * never make one surface advertise a URL another surface won't serve.
 */
export function localizedRowSlug(
  primarySlug: string,
  localizations: RowLocalizations | undefined,
  localeCode: string,
  isDefault: boolean,
): string {
  if (isDefault) return primarySlug
  const slug = localizations?.[localeCode]?.slug
  const trimmed = slug?.trim()
  // Return the TRIMMED override so a whitespace-padded value can never compose
  // an unroutable URL (the router matches on the trimmed slug); a blank
  // override falls back to the primary slug.
  return trimmed ? trimmed : primarySlug
}

export function localizedPageSlug(page: Page, localeCode: string, isDefault: boolean): string {
  return localizedRowSlug(page.slug, page.localizations, localeCode, isDefault)
}

/**
 * True when `localizations` carries ANY entry at all for `localeCode` — the
 * page/row has been translated into this locale in SOME form: a slug
 * override, content (tree/cell) overrides, SEO, or any combination. This is
 * the single definition of "translated" behind the `fallback: 'hide'` policy
 * (a content-only translation with no slug override still counts) — shared by
 * the public router's secondary-locale route resolution and every publish-time
 * bake path so the two can never drift on what counts as hidden.
 */
export function hasLocaleTranslation(
  localizations: RowLocalizations | undefined,
  localeCode: string,
): boolean {
  return localizations?.[localeCode] !== undefined
}

export function localizedSeo(
  localizations: RowLocalizations | undefined,
  localeCode: string,
): { title?: string; description?: string } | undefined {
  return localizations?.[localeCode]?.seo
}

export function localizePage(page: Page, localeCode: string, isDefault: boolean): Page {
  if (isDefault) return page
  const override = page.localizations?.[localeCode]
  if (!override) return page
  const treeOverrides = override.tree ?? {}
  const nodes = { ...page.nodes }
  for (const [nodeId, propsPatch] of Object.entries(treeOverrides)) {
    const node = nodes[nodeId]
    if (!node) continue // node deleted in primary — override is orphaned
    nodes[nodeId] = { ...node, props: { ...node.props, ...propsPatch } }
  }
  return { ...page, slug: localizedPageSlug(page, localeCode, isDefault), nodes }
}

export function localizeCells(
  cells: DataCells,
  localizations: RowLocalizations | undefined,
  localeCode: string,
): DataCells {
  const override = localizations?.[localeCode]?.cells
  if (!override) return cells
  return { ...cells, ...override }
}
