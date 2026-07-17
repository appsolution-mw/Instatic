/**
 * Incremental (per-row) publish orchestrator.
 *
 * Drives one data row through the publish pipeline:
 *
 *   1. `persistDataRowPublish` — one short DB transaction (the data
 *      repository owns all SQL).
 *   2. Layer A — update the row's baked artefact in the ACTIVE slot in
 *      place, once per published locale (and prune the old path per locale
 *      when the effective slug changed).
 *   3. Layer B — bump the publish version so the render cache refreshes.
 *
 * Data access lives in `server/repositories/data/publish.ts`; this module
 * owns the sequencing, rendering, and disk artefacts. The dependency
 * direction is one-way: publish → repositories, never back.
 */
import type { DbClient } from '../db/client'
import type { DataRow, DataRowVersion } from '@core/data/schemas'
import { resolveTemplateChain } from '@core/templates'
import { hasLocaleTranslation, resolveSiteLocales, type ResolvedLocale, type RowLocalizations } from '@core/page-tree'
import {
  getPublishedDataRowByRoute,
  getRowTableRouteBase,
  getRowTableRouteInfo,
  persistDataRowPublish,
  previousRouteChanged,
  publicDataPath,
  type PreviousPublishedRoute,
} from '../repositories/data/publish'
import { getLatestPublishedSiteSnapshot } from '../repositories/publish'
import { renderPublishedDataRowTemplate } from './publicRenderer'
import { applyPublishedHtmlPipeline } from './publishedHtmlPipeline'
import { removeArtefactInPlace, updateArtefactInPlace } from './staticArtefact'
import { bumpPublishVersion, getPublishVersion, withPublishLock } from './publishState'

export interface PublishDataRowResult {
  row: DataRow
  version: DataRowVersion
}

export async function publishDataRow(
  db: DbClient,
  rowId: string,
  /**
   * The user attributed as the publisher. `null` is allowed for system
   * actors that have no user context — e.g. the scheduled-publish tick
   * (`server/publish/publishScheduler.ts`).
   */
  publisherUserId: string | null,
  uploadsDir?: string,
): Promise<PublishDataRowResult> {
  // Serialize against every other publish so the version read→bake→bump window
  // can't interleave and mis-stamp baked hole shells (ISS-038).
  return withPublishLock(() => publishDataRowLocked(db, rowId, publisherUserId, uploadsDir))
}

async function publishDataRowLocked(
  db: DbClient,
  rowId: string,
  publisherUserId: string | null,
  uploadsDir?: string,
): Promise<PublishDataRowResult> {
  const { row, version, previousRoute } = await persistDataRowPublish(db, rowId, publisherUserId)

  // Layer A: incremental artefact update outside the transaction.
  // Disk artefacts are derived state — errors are logged but do not fail
  // the publish. The next full publish (publishDraftSite) will rebuild.
  if (uploadsDir) {
    // Bake with the NEXT publish version — `bumpPublishVersion()` below is the
    // synchronous statement right after this await resolves, so a hole-shell
    // baked here carries the version that becomes current with no gap.
    const nextPublishVersion = getPublishVersion() + 1
    await writeDataRowArtefact(db, uploadsDir, row, previousRoute, nextPublishVersion).catch((err) => {
      console.error('[publish:row] static artefact write failed (live renderer remains active):', err)
    })
  }

  // Layer B: invalidate the in-memory render cache so the next visitor request
  // re-renders against the freshly committed row version.
  bumpPublishVersion()

  return { row, version }
}

/** The effective URL slug for a row under `locale` — the locale's translated
 * override when one exists, else the given primary slug. The default locale
 * IS the primary content, so it always uses `primarySlug` directly. */
function effectiveLocaleSlug(
  localizations: RowLocalizations | undefined,
  locale: ResolvedLocale,
  primarySlug: string,
): string {
  if (locale.isDefault) return primarySlug
  return localizations?.[locale.code]?.slug ?? primarySlug
}

/**
 * After a successful `persistDataRowPublish` transaction, write (or remove)
 * the disk artefact for the row's entry-template page — once per published
 * locale (mirrors the full-publish row bake in `bakeDataRows.ts`).
 *
 * The artefact is baked whether or not the template is fully static: a static
 * template bakes a complete document; a template with dynamic nodes bakes its
 * static SHELL with `<instatic-hole>` placeholders (the hole runtime hydrates each
 * fragment from `/_instatic/hole/`). Either way HTML + CSS + JS come from disk.
 *
 * Steps:
 *   1. Remove the old PRIMARY-locale artefact if the primary slug changed
 *      (old URL no longer valid) — unchanged from before localization.
 *   2. Look up the table route info and site snapshot.
 *   3. Per published locale: remove the old artefact if THIS locale's
 *      effective slug moved. The old effective slug comes from the OLD
 *      primary slug + the OLD translation map (`previousRoute.localizations`,
 *      frozen into the previously-active `data_row_versions` row), so every
 *      move is caught: a primary rename inherited by an override-less
 *      locale, a changed locale slug override, and a deleted override
 *      falling back to the primary slug. Then skip baking (and remove any
 *      stale artefact) when the hide-rule applies; otherwise render through
 *      the template (stamping `publishVersion` + `locale`) and write the
 *      artefact into the active slot.
 */
async function writeDataRowArtefact(
  db: DbClient,
  uploadsDir: string,
  publishedRow: DataRow,
  previousRoute: PreviousPublishedRoute | null,
  publishVersion: number,
): Promise<void> {
  const tableInfo = await getRowTableRouteInfo(db, publishedRow.id)
  if (!tableInfo) return

  // Remove the old PRIMARY-locale artefact when the row's primary slug
  // changed (old URL is now stale) — unchanged from before localization.
  if (previousRoute && previousRouteChanged(previousRoute, publishedRow.slug)) {
    const oldPath = publicDataPath(previousRoute.routeBase, previousRoute.slug)
    await removeArtefactInPlace(uploadsDir, oldPath).catch((err) => {
      console.error('[publish:row] failed to remove stale artefact at', oldPath, err)
    })
  }

  // Resolve the full template chain for this row's table (everywhere layout +
  // entry template). No chain → no entry route to bake.
  const siteSnapshot = await getLatestPublishedSiteSnapshot(db)
  if (!siteSnapshot) return

  const chain = resolveTemplateChain(siteSnapshot.site, { kind: 'entry', tableSlug: tableInfo.tableSlug })
  if (chain.length === 0) return

  // Fetch the full PublishedDataRow (needed for templateContext + media path).
  const publishedDataRow = await getPublishedDataRowByRoute(db, tableInfo.tableRouteBase, publishedRow.slug)
  if (!publishedDataRow) return

  const publishedLocales = resolveSiteLocales(siteSnapshot.site.settings).filter((l) => l.published)

  for (const locale of publishedLocales) {
    const newSlug = effectiveLocaleSlug(publishedDataRow.localizations, locale, publishedRow.slug)
    const newPath = locale.basePath + publicDataPath(tableInfo.tableRouteBase, newSlug)

    // Secondary-locale stale-path cleanup, mirroring the primary-locale
    // removal above per locale. The OLD effective slug is derived entirely
    // from the previous version's frozen state (primary slug + translation
    // map), so every kind of move prunes its stale artefact: a primary
    // rename inherited by an override-less locale, a changed locale slug
    // override, and a deleted override falling back to the primary slug.
    if (!locale.isDefault && previousRoute) {
      const oldSlug = effectiveLocaleSlug(previousRoute.localizations, locale, previousRoute.slug)
      if (previousRouteChanged({ ...previousRoute, slug: oldSlug }, newSlug)) {
        const oldPath = locale.basePath + publicDataPath(previousRoute.routeBase, oldSlug)
        await removeArtefactInPlace(uploadsDir, oldPath).catch((err) => {
          console.error('[publish:row] failed to remove stale artefact at', oldPath, err)
        })
      }
    }

    // `fallback: 'hide'` policy: a secondary locale with no translation entry
    // at all for this row is not routable there. Remove any stale artefact at
    // the current path (e.g. the translation was just deleted) instead of
    // (re)writing one the router would never resolve to.
    if (!locale.isDefault && locale.fallback === 'hide' && !hasLocaleTranslation(publishedDataRow.localizations, locale.code)) {
      await removeArtefactInPlace(uploadsDir, newPath).catch((err) => {
        console.error('[publish:row] failed to remove hidden-locale artefact at', newPath, err)
      })
      continue
    }

    const syntheticUrl = new URL(`http://localhost${newPath}`)
    const rendered = await renderPublishedDataRowTemplate(siteSnapshot, publishedDataRow, {
      db,
      url: syntheticUrl,
      publishVersion,
      locale,
    })
    if (!rendered) continue

    const html = await applyPublishedHtmlPipeline(rendered, db)
    await updateArtefactInPlace(uploadsDir, newPath, html)
  }
}

/** The implicit single locale used when no published site snapshot exists yet
 * — matches `resolveSiteLocales`'s single-locale default (`basePath: ''`), so
 * a `removeDataRowArtefact` call in that edge case still prunes the one path
 * a pre-localization publish could ever have baked. */
const IMPLICIT_DEFAULT_LOCALE: ResolvedLocale = {
  code: 'default',
  label: 'default',
  basePath: '',
  published: true,
  fallback: 'primary',
  isDefault: true,
}

/**
 * Remove a data row's baked Layer-A artefact from the active slot — for
 * EVERY published locale the row could have been baked under. Called when a
 * row leaves public visibility (unpublish, revert-to-draft, soft-delete) so
 * the static files stop being served — Layer A reads the disk slot with no
 * publishVersion awareness, so without this a retracted row stays public
 * (ISS-039). The route is resolved WITHOUT the `deleted_at is null` filter so
 * it still works after a soft delete. Best-effort: unresolved route or missing
 * file is a no-op (removeArtefactInPlace never throws on a missing file).
 *
 * `localizations` is the row's translation map (as of the version being
 * retracted) — pass it so a locale-specific translated slug prunes the right
 * path; omit it (or pass `null`) to prune every locale at the primary slug.
 */
export async function removeDataRowArtefact(
  db: DbClient,
  uploadsDir: string,
  rowId: string,
  slug: string,
  localizations?: RowLocalizations | null,
): Promise<void> {
  const routeBase = await getRowTableRouteBase(db, rowId)
  if (routeBase === null) return

  const siteSnapshot = await getLatestPublishedSiteSnapshot(db)
  const publishedLocales = siteSnapshot
    ? resolveSiteLocales(siteSnapshot.site.settings).filter((l) => l.published)
    : [IMPLICIT_DEFAULT_LOCALE]

  for (const locale of publishedLocales) {
    const localeSlug = effectiveLocaleSlug(localizations ?? undefined, locale, slug)
    await removeArtefactInPlace(uploadsDir, locale.basePath + publicDataPath(routeBase, localeSlug))
  }
}
