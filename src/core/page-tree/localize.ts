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

export function localizedPageSlug(page: Page, localeCode: string, isDefault: boolean): string {
  if (isDefault) return page.slug
  const slug = page.localizations?.[localeCode]?.slug
  return slug && slug.trim() !== '' ? slug : page.slug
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
