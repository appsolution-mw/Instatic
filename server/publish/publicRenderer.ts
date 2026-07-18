import '../../src/modules/base'
import '@core/loops/sources'
import { registry } from '@core/module-engine'
import { publishPage, buildPageAlternates, buildRowAlternates, buildLocaleNav } from '@core/publisher'
import { buildRouteFrame } from '@core/templates/contextFrames'
import { buildPublishedSiteCssBundle } from './siteCssBundle'
import { buildPublishedSiteModuleJsMap } from './moduleJsBundle'
import { resolveTemplateChain, resolveNotFoundTemplate, composeTemplateChain } from '@core/templates'
import type { TemplateRenderDataContext } from '@core/templates/dynamicBindings'
import { prefetchLoopData, publishedDataRowToLoopItem } from './loopPrefetch'
import { prefetchMediaAssets } from './mediaPrefetch'
import { getPublishVersion } from './publishState'
import {
  localizeCells,
  localizePage,
  localizedSeo,
  resolveSiteLocales,
} from '@core/page-tree'
import type { Page, ResolvedLocale, RowLocalizations, SiteDocument } from '@core/page-tree'
import type { SiteCssBundle, LocaleAlternate, LocaleNavTarget } from '@core/publisher'
import type { PublishedDataRow } from '@core/data/schemas'
import type { DbClient } from '../db/client'
import type { PublishedPageSnapshot } from '../repositories/publish'

/**
 * URL prefix where the Bun server exposes the per-site CSS bundle. Mirrors
 * `/_instatic/assets/` for runtime scripts. The matching route is registered in
 * `server/router.ts` and serves files with `Cache-Control: immutable`.
 */
const CSS_ASSET_BASE_URL = '/_instatic/css/'

/** URL prefix for the loop data endpoint serving infinite-load fragments. */
const LOOP_ENDPOINT_BASE_URL = '/_instatic/loop/'

/**
 * Renderer output — raw HTML body without plugin asset injection or the
 * `publish.html` filter applied. Post-processing runs ONCE at the
 * dispatcher (see `applyPublishedHtmlPipeline` in `server/router.ts`) so
 * every HTML-emitting path — pages, post templates, and the fallback
 * standalone data-row document — goes through the same pipeline. Adding
 * a new HTML-emitting code path means wiring it into the dispatcher
 * pipeline, not duplicating injection logic.
 */
export interface RendererOutput {
  html: string
  /** Identifies what was rendered, for the publish.html filter context. */
  pageId: string
  slug: string
  siteId: string
  /**
   * Sorted moduleIds whose published JS this page must load — already
   * intersected with the site module-JS map, so `injectModuleScripts` can
   * emit tags without any further lookup.
   */
  jsModuleIds: string[]
  /**
   * Publish version this page was rendered at (the bake passes the NEXT
   * version, live renders the current one) — stamped into module-js `?v=`
   * URLs so they cache-bust in lockstep with hole placeholders.
   */
  publishVersion: number
  /**
   * The CSS bundle this render's HTML actually references (`<link href>`
   * hashes). The publish-time bake writes these exact files into the slot so
   * every baked artefact's CSS is on disk — including hashes that only exist
   * for template-composed renders (entry templates wrap rows in a merged page
   * whose page-scoped `userStyles` hash can differ from any raw page's).
   */
  cssBundle: SiteCssBundle
}

interface RenderPublishedSnapshotContext {
  db: DbClient
  /** Optional request URL — when present, drives per-loop pagination. */
  url?: URL
  /**
   * Publish version to stamp into `<instatic-hole data-instatic-version>` placeholders.
   * Defaults to the live `getPublishVersion()`. The full/incremental publish
   * bakes shells BEFORE bumping the version, so it passes the next version
   * (`getPublishVersion() + 1`) here — otherwise every baked hole would carry
   * a stale version and the hole endpoint would refuse to hydrate it.
   */
  publishVersion?: number
  /**
   * Resolved locale for this request (Task 4/5's `resolveRequestLocale`).
   * For the default locale, `localizePage`/`localizeCells` both short-circuit
   * to the original reference. `buildLocaleMeta` still emits a default-locale
   * `localeMeta` (carrying only `lang` + the self-referencing hreflang set)
   * when the site publishes 2+ locales with a `siteUrl` — otherwise it returns
   * `undefined` and the render stays byte-identical to a pre-localization
   * publish (the single-language invariant).
   */
  locale?: ResolvedLocale
}

/**
 * Which shape `buildLocaleMeta` composes the page's public URL from —
 * page-kind renders key off the `Page` itself (`buildPageAlternates`
 * resolves its slug + root path); row-kind renders need the row's table
 * route base + slug, which `buildPageAlternates` doesn't know how to
 * compose (`buildRowAlternates` does).
 */
type AlternatesSource = { kind: 'page'; page: Page } | { kind: 'row'; routeBase: string; slug: string }

/**
 * Locale render context for `publishPage` — `<html lang>`, per-locale SEO
 * override, and hreflang alternates.
 *
 * For a SECONDARY locale it always carries `lang` + per-locale `seo` + the
 * alternate set. For the DEFAULT locale it is produced ONLY when the site
 * publishes 2+ locales with a `siteUrl` set (so the alternate list is
 * non-empty) — this makes hreflang reciprocal and self-referencing (spec §5),
 * carrying only `lang` (the default code) + the full alternates, with `seo`
 * left undefined so the default page's title/description stay untouched. It
 * returns `undefined` for a single-language site (no alternates) or when no
 * locale is in play at all, keeping that output byte-identical to a
 * pre-localization publish.
 */
function buildLocaleMeta(
  site: SiteDocument,
  locale: ResolvedLocale | undefined,
  localizations: RowLocalizations | undefined,
  alternatesSource: AlternatesSource | undefined,
): { lang: string; isDefault: boolean; seo?: { title?: string; description?: string }; alternates: LocaleAlternate[] } | undefined {
  if (!locale) return undefined
  const alternates = site.settings.siteUrl && alternatesSource
    ? alternatesSource.kind === 'page'
      ? buildPageAlternates({
          siteUrl: site.settings.siteUrl.replace(/\/+$/, ''),
          locales: resolveSiteLocales(site.settings),
          page: alternatesSource.page,
        })
      : buildRowAlternates({
          siteUrl: site.settings.siteUrl.replace(/\/+$/, ''),
          locales: resolveSiteLocales(site.settings),
          routeBase: alternatesSource.routeBase,
          slug: alternatesSource.slug,
          localizations,
        })
    : []
  // Default locale with no alternates = single-language site → emit no
  // localeMeta at all, so `<html lang>` fallback and hole placeholders stay
  // exactly as before localization shipped.
  if (locale.isDefault && alternates.length === 0) return undefined
  return {
    lang: locale.code,
    isDefault: locale.isDefault,
    // The default locale IS the primary content — no per-locale SEO override.
    seo: locale.isDefault ? undefined : localizedSeo(localizations, locale.code),
    alternates,
  }
}

/**
 * Shared render tail for both public paths. Given an already-resolved,
 * composed `merged` tree and its seed `templateContext`, this owns the
 * identical CSS-bundle build + loop/media prefetch + `publishPage` call +
 * publish-version stamping. The two public functions differ only in how they
 * resolve the chain and seed the context, plus which `pageId`/`slug` they
 * report — so any new `publishPage` option threads through here once.
 */
async function renderMergedTemplate(
  merged: Page,
  snapshot: PublishedPageSnapshot,
  templateContext: TemplateRenderDataContext | undefined,
  ctx: RenderPublishedSnapshotContext,
  localeMeta: ReturnType<typeof buildLocaleMeta>,
  navTarget: LocaleNavTarget,
): Promise<{ html: string; jsModuleIds: string[]; publishVersion: number; cssBundle: SiteCssBundle }> {
  const publishVersion = ctx.publishVersion ?? getPublishVersion()
  const moduleJsMap = buildPublishedSiteModuleJsMap(snapshot.site, registry)
  const [loopData, mediaAssets] = await Promise.all([
    prefetchLoopData(merged, snapshot.site, ctx.db, ctx.url),
    prefetchMediaAssets(merged, snapshot.site, registry, ctx.db),
  ])
  const cssBundle = buildPublishedSiteCssBundle(snapshot.site, registry, merged, publishVersion, { mediaAssets })
  const published = publishPage(merged, snapshot.site, registry, {
    templateContext,
    runtimeAssets: snapshot.runtimeAssets,
    runtimePackageImportmap: snapshot.runtimePackageImportmap,
    cssEmission: 'external',
    cssBundle,
    cssAssetBaseUrl: CSS_ASSET_BASE_URL,
    loopData,
    mediaAssets,
    loopEndpointBaseUrl: LOOP_ENDPOINT_BASE_URL,
    publishVersion,
    localeMeta,
    // `base.locale-switcher` nav — composed from the UNTRANSLATED target
    // (primary page / published row), never from `merged`, whose slug is the
    // localized and/or template slug (a default-locale link built from it
    // would point at the translated slug and 404).
    localeNav: buildLocaleNav({
      settings: snapshot.site.settings,
      localeCode: ctx.locale && !ctx.locale.isDefault ? ctx.locale.code : undefined,
      target: navTarget,
      // Published render → thread `siteUrl` so a domain locale links to its own
      // host absolutely (prefix locales stay relative).
      siteUrl: snapshot.site.settings.siteUrl,
    }),
  })
  // Per-page injection set = candidates from the render (emitted ∪ hole
  // subtrees) ∩ the site module-JS map — over-inclusive candidates from
  // unbaked holes are filtered down to modules that actually ship JS.
  const jsModuleIds = published.jsModuleIds.filter((id) => moduleJsMap.has(id))
  return { html: published.html, jsModuleIds, publishVersion, cssBundle }
}

export async function renderPublishedSnapshot(
  snapshot: PublishedPageSnapshot,
  ctx: RenderPublishedSnapshotContext,
): Promise<RendererOutput> {
  const primaryPage = snapshot.site.pages.find((candidate) => candidate.id === snapshot.pageRowId)
  if (!primaryPage) throw new Error(`Published page "${snapshot.pageRowId}" not found in snapshot`)

  // Locale meta is derived from the UNTRANSLATED primary page — its
  // `.localizations` map carries every locale's overrides, which is what
  // `buildPageAlternates` needs to build every locale's href, not just the
  // one being rendered.
  const localeMeta = buildLocaleMeta(snapshot.site, ctx.locale, primaryPage.localizations, { kind: 'page', page: primaryPage })
  // `localizePage` applies node-prop overrides keyed by the PRIMARY page's
  // node ids — it must run before `composeTemplateChain`, which rekeys
  // (prefixes) every node id when the page is spliced into a layout outlet.
  // Short-circuits to the same reference for the default locale (or no
  // locale at all), which is the byte-identical invariant.
  const page = ctx.locale ? localizePage(primaryPage, ctx.locale.code, ctx.locale.isDefault) : primaryPage

  // Wrap the page in any matching layout templates (everywhere → …), producing
  // one merged tree so the existing publish pipeline runs in a single pass.
  const chain = resolveTemplateChain(snapshot.site, { kind: 'page' })
  const merged = composeTemplateChain(chain, { kind: 'page', page })

  // Seed route frame from the actual request URL (when available) so
  // `{route.slug}` / `{route.path}` bindings resolve to live values.
  // publishPage falls back to the page permalink if no templateContext
  // is provided.
  const templateContext: TemplateRenderDataContext | undefined = ctx.url
    ? { entryStack: [], route: buildRouteFrame(ctx.url.toString()) }
    : undefined

  const rendered = await renderMergedTemplate(merged, snapshot, templateContext, ctx, localeMeta, {
    kind: 'page',
    page: primaryPage,
  })
  return { ...rendered, pageId: snapshot.pageRowId, slug: page.slug, siteId: snapshot.site.id }
}

/**
 * Render the site's `notFound` template — the body of every public 404
 * response. Composed exactly like a regular page: wrapped by the matching
 * `everywhere` layout chain so the 404 page carries the site chrome. Returns
 * `null` when the published site doesn't define a notFound template (callers
 * fall back to the bare JSON 404).
 */
export async function renderPublishedNotFound(
  snapshot: PublishedPageSnapshot,
  ctx: RenderPublishedSnapshotContext,
): Promise<RendererOutput | null> {
  const primaryPage = resolveNotFoundTemplate(snapshot.site)
  if (!primaryPage) return null

  const localeMeta = buildLocaleMeta(snapshot.site, ctx.locale, primaryPage.localizations, { kind: 'page', page: primaryPage })
  const page = ctx.locale ? localizePage(primaryPage, ctx.locale.code, ctx.locale.isDefault) : primaryPage

  const chain = resolveTemplateChain(snapshot.site, { kind: 'page' })
  const merged = composeTemplateChain(chain, { kind: 'page', page })

  const templateContext: TemplateRenderDataContext | undefined = ctx.url
    ? { entryStack: [], route: buildRouteFrame(ctx.url.toString()) }
    : undefined

  // A 404 render has no per-locale URL for "this content" — every locale
  // links its root.
  const rendered = await renderMergedTemplate(merged, snapshot, templateContext, ctx, localeMeta, {
    kind: 'roots',
  })
  return { ...rendered, pageId: page.id, slug: page.slug, siteId: snapshot.site.id }
}

export async function renderPublishedDataRowTemplate(
  snapshot: PublishedPageSnapshot,
  row: PublishedDataRow,
  ctx: RenderPublishedSnapshotContext,
): Promise<RendererOutput | null> {
  // Build the full chain (everywhere layout + entry template) and merge it into
  // one tree; the innermost outlet renders the current entry's body.
  const chain = resolveTemplateChain(snapshot.site, { kind: 'entry', tableSlug: row.tableSlug })
  if (chain.length === 0) return null // no entry template → 404 (unchanged behaviour)
  const merged = composeTemplateChain(chain, { kind: 'entry' })

  // Row content is localized by cell, not by page-tree node — there is no
  // `localizePage` equivalent here. Alternates are keyed off the row's table
  // route base + slug (`buildRowAlternates`), not a `Page`.
  const localeMeta = buildLocaleMeta(snapshot.site, ctx.locale, row.localizations, {
    kind: 'row',
    routeBase: row.tableRouteBase,
    slug: row.slug,
  })
  const cells = ctx.locale ? localizeCells(row.cells, row.localizations, ctx.locale.code) : row.cells

  // Seed the entry stack with the published row + route frame from the request
  // URL. Loop interceptors push/pop iteration items on top of this stack;
  // nodes outside any loop resolve their `currentEntry` bindings against this
  // seed. page/site/viewer frames are filled by `publishPage` from the document.
  const templateContext: TemplateRenderDataContext = {
    entryStack: [publishedDataRowToLoopItem({ ...row, cells })],
    ...(ctx.url ? { route: buildRouteFrame(ctx.url.toString()) } : {}),
  }

  const rendered = await renderMergedTemplate(merged, snapshot, templateContext, ctx, localeMeta, {
    kind: 'row',
    routeBase: row.tableRouteBase,
    slug: row.slug,
    localizations: row.localizations,
  })
  return { ...rendered, pageId: merged.id, slug: merged.slug, siteId: snapshot.site.id }
}
