/**
 * Public-site routing entrypoint.
 *
 * Every visitor request for an HTML page — whether the URL maps to a
 * stand-alone published page (`/about`) or to a content row rendered
 * through its postType's entry template (`/posts/hello-world`) — flows
 * through this module. There used to be two parallel router branches:
 *
 *   - `tryServePublishedPage`   → page lookup by slug → render
 *   - `tryServeContentRoute`    → row lookup by route → template render
 *
 * Both branches produced the same `RendererOutput` shape and both fed
 * the same `applyPublishedHtmlPipeline`. The split predates the
 * pages→data_rows migration: pages used to be their own table. After
 * the migration, pages, posts, and components are all `data_rows` —
 * the difference between them is just the lookup strategy, not the
 * publishing model.
 *
 * This module consolidates the public-route surface:
 *
 *   1. `resolvePublicRoute(db, url)` walks the lookup order (page slug
 *      → data-row route → row redirect) and returns a
 *      `PublicRouteResolution`.
 *   2. `renderPublicResolution(db, url, uploadsDir?)` handles the full
 *      request. Layer A: when `uploadsDir` is set and the URL has no
 *      real loop-pagination query params, it first tries `readArtefact` from the active
 *      publish slot. On a hit the pre-rendered HTML is returned
 *      immediately (no DB, no render). On a miss, it falls through to
 *      `resolvePublicRoute` + Layer B.
 *
 *      Layer B: a warm cache entry (only ever a 200 render at the current
 *      publish version) is served BEFORE route resolution, so cache hits do
 *      zero DB work. On a miss, redirects and not-founds resolve before the
 *      factory so they are never stored. The render factory is invoked at
 *      most once per concurrent key burst (single-flight) and its result is
 *      stored in the LRU keyed by (urlPath, canonicalQuery, publishVersion).
 *      The cache is invalidated by `bumpPublishVersion`, which fires on
 *      every mutation that changes what a published URL serves (publish,
 *      unpublish, soft-delete, table move).
 *
 * The `publicSlugFromPath` helper is exported because the loop runtime
 * (`server/handlers/cms/loop.ts`) needs the same path → slug
 * normalisation as the resolver does. Keeping the helper in one place
 * stops "the loop endpoint thinks `/about/` is a different slug than
 * `/about`" drift.
 *
 * Layer A disk-artefact contract:
 *   - Static artefacts are written at publish time by `publishDraftSite`
 *     (full publish) and `publishDataRow` (incremental publish).
 *   - `applyPublishedHtmlPipeline` fires at publish time for static
 *     routes — plugin frontend injections and filters are baked into
 *     the artefact. The disk path never calls the pipeline per request.
 *   - For non-static routes (loops, request-dependent bindings), the
 *     live-render fallback runs once per (urlPath, canonicalQuery, publishVersion)
 *     burst and the result is stored in the Layer B LRU.
 *   - Only requests whose canonical query is empty hit the disk path. Junk
 *     params collapse to empty; real `loop_<nodeId>_page` pagination always
 *     falls through so Layer A never serves stale pagination output.
 *
 * Locale resolution (host + path aware, Phase 4):
 *   - `renderPublicResolution` resolves `{ locale, innerPath }` from
 *     `url.pathname` + `url.hostname` against the memoised snapshot's
 *     `settings.localization` (`resolveSiteLocales` + `resolveRequestLocale`).
 *     A host equal to a published locale's `domain` short-circuits the prefix
 *     scan; otherwise the path prefix is stripped. The zero-DB Layer A / Layer B
 *     fast paths read settings from a DB-FREE `peek` of the memo (warm for
 *     essentially every real request — the publish bake pre-warms it); the
 *     authoritative resolution feeding the resolver + cache store loads the
 *     snapshot and, on a cold memo only, re-resolves against it so a prefix or
 *     domain locale still routes correctly on the first request. The resolved
 *     locale + loaded snapshot are threaded INTO `resolvePublicRoute` (one
 *     snapshot load per request). No published site → the single implicit
 *     default locale, identical to the pre-localization router.
 *   - `qualifiedPath = locale.basePath + innerPath` keys BOTH the Layer-A
 *     artefact read and the Layer-B cache entry. For default and prefix
 *     requests it equals `url.pathname` byte-for-byte (no cache-key churn); a
 *     domain-host request maps `/about` → `/fr/about`, converging on the same
 *     per-locale artefact/slot as the prefix form and closing the
 *     `example.fr/about` vs `example.com/about` LRU collision. The cache store
 *     key derives from the authoritative locale, so it never diverges from the
 *     resolved route (no cross-locale poisoning).
 *   - A domain locale reached at its PREFIX path on the canonical main host
 *     (host of `settings.siteUrl`) 301s to `<scheme>://<domain><innerPath>`
 *     (`domainLocaleForPrefixRequest`); any other host keeps serving the
 *     prefix. Never cached.
 *   - The default locale's lookup is byte-for-byte the original
 *     single-language logic (`resolveDefaultLocaleRoute`). A secondary,
 *     published locale matches translated slugs instead
 *     (`resolveSecondaryLocaleRoute`), honouring each locale's
 *     `fallback: 'primary' | 'hide'` policy for untranslated content.
 *   - The resolved `ResolvedLocale` is carried on the `page`/`row`
 *     resolution variants and threaded into the renderers. `publicRenderer.ts`
 *     applies `localizePage`/`localizeCells` and computes `<html lang>`,
 *     per-locale SEO, and hreflang alternates from it (Task 6). Absent, or
 *     `locale.isDefault`, output is byte-identical to the pre-localization
 *     renderer.
 */

import type { DbClient } from '../db/client'
import type { PublishedPageSnapshot } from '../repositories/publish'
import type { PublishedDataRow } from '@core/data/schemas'
import type { Page, ResolvedLocale, RowLocalizations, SiteDocument, SiteSettings } from '@core/page-tree'
import { isTemplatePage, resolveNotFoundTemplate } from '@core/templates'
import { DEFAULT_SITE_SETTINGS, hasLocaleTranslation, localizedPageSlug, resolveSiteLocales } from '@core/page-tree'
import {
  getDataRowRedirectByRoute,
  getPublishedDataRowByRoute,
  listPublishedDataRowsByRouteBase,
} from '../repositories/data/publish'
import { getPublishedPageBySlug, getPublishedPageSnapshotById } from '../repositories/publish'
import { applyPublishedHtmlPipeline } from './publishedHtmlPipeline'
import {
  renderPublishedDataRowTemplate,
  renderPublishedNotFound,
  renderPublishedSnapshot,
} from './publicRenderer'
import { NOT_FOUND_ARTEFACT_URL_PATH, readArtefact } from './staticArtefact'
import { getOrRender, peek } from './renderCache'
import { getLatestSnapshotForVersion, peekLatestSnapshotForVersion } from './publishedSnapshotCache'
import { getPublishVersion, registerVersionedCacheReset } from './publishState'
import { canonicalRenderQuery } from './loopPrefetch'
import { domainLocaleForPrefixRequest, parseCanonicalSite, resolveRequestLocale } from './localeRouting'

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/**
 * Normalise an inbound URL pathname to the slug used by the published-page
 * lookup. The empty path (`/`) maps to the canonical `index` slug.
 *
 * Shared with the loop runtime so per-page slug resolution stays consistent.
 */
function publicSlugFromPath(pathname: string): string {
  const trimmed = pathname.replace(/^\/+|\/+$/g, '')
  return trimmed === '' ? 'index' : trimmed
}

/**
 * Split a `/<table-route>/<row-slug>` pathname into its components, ready
 * for `getPublishedDataRowByRoute`. Returns `null` for paths that don't
 * have at least two segments — the caller should treat those as
 * "not a content-row URL" and move on.
 */
function contentRouteFromPath(pathname: string): { tableRouteBase: string; rowSlug: string } | null {
  const parts = pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  if (parts.length < 2) return null
  return {
    tableRouteBase: `/${parts.slice(0, -1).map((part) => decodeURIComponent(part)).join('/')}`,
    rowSlug: decodeURIComponent(parts[parts.length - 1]),
  }
}

// ---------------------------------------------------------------------------
// Route resolution
// ---------------------------------------------------------------------------

/**
 * Discriminated result of `resolvePublicRoute`. `not-found` means the
 * URL doesn't map to any published content; callers continue dispatch
 * to the next handler (e.g. the setup-wizard redirect). `redirect` is
 * an old row-slug → new path mapping; the caller emits a 301.
 */
type PublicRouteResolution =
  | { kind: 'page'; snapshot: PublishedPageSnapshot; locale: ResolvedLocale }
  | { kind: 'row'; snapshot: PublishedPageSnapshot; row: PublishedDataRow; locale: ResolvedLocale }
  | { kind: 'redirect'; location: string }
  | { kind: 'not-found' }

/**
 * The locale list every consumer of `resolvePublicRoute` derives from the
 * memoised site snapshot. When no site has been published yet, this falls
 * back to `resolveSiteLocales(DEFAULT_SITE_SETTINGS)` — the same single
 * implicit default locale (`basePath: ''`) the pre-localization router
 * always resolved to, so single-language behaviour is unchanged.
 */
function siteLocales(settings: SiteSettings | undefined): ResolvedLocale[] {
  return resolveSiteLocales(settings ?? DEFAULT_SITE_SETTINGS)
}

/** The explicit, non-empty translated slug for `localeCode`, or null when the
 * entry is absent or carries no slug override (content-only translation). */
function explicitLocaleSlug(localizations: RowLocalizations | undefined, localeCode: string): string | null {
  const slug = localizations?.[localeCode]?.slug
  return typeof slug === 'string' && slug.trim() !== '' ? slug : null
}

/**
 * Locate the page a secondary locale's URL resolves to. Two passes:
 *
 *   1. Explicit translated slug. Checked first so a translated slug always
 *      wins over a page whose PRIMARY slug happens to match the requested
 *      inner path — otherwise translating one page's slug to match another
 *      page's primary slug would silently steal that page's URL.
 *   2. Effective localized slug via `localizedPageSlug` — the slug override
 *      when non-empty, else the primary slug. This is what makes a
 *      content-only translation (a `localizations[locale]` entry with tree /
 *      SEO overrides but no slug) reachable at its primary slug, and — since
 *      `localizedPageSlug` returns the OVERRIDE for renamed pages — what
 *      keeps a page renamed in this locale unreachable at its old primary
 *      slug.
 *
 * Whether the match counts as translated for the `fallback: 'hide'` policy
 * is a separate question — the caller derives it from `hasLocaleTranslation`, not
 * from which pass matched.
 */
function findSecondaryLocalePage(
  site: SiteDocument,
  innerSlug: string,
  localeCode: string,
): Page | null {
  const routable = site.pages.filter((page) => !isTemplatePage(page))
  const translated = routable.find(
    (page) => explicitLocaleSlug(page.localizations, localeCode) === innerSlug,
  )
  if (translated) return translated
  return routable.find((page) => localizedPageSlug(page, localeCode, false) === innerSlug) ?? null
}

/**
 * Locate the data row a secondary locale's row-route resolves to. Mirrors
 * `findSecondaryLocalePage`'s effective-localized-slug semantics:
 *
 *   1. Primary-slug lookup (`getPublishedDataRowByRoute`, one indexed SQL
 *      query). The hit stands unless the row is RENAMED in this locale (a
 *      non-empty slug override that differs from the requested slug) — a
 *      content-only translation keeps its primary slug and is served here.
 *   2. On a miss (or a renamed-away hit), scan every row under the table's
 *      route base for an explicit translated-slug match. The scan is
 *      dialect-neutral JS filtering (the translated slug lives in JSON, not
 *      a column) over a per-publish-version memo — see
 *      `listPublishedRowsByRouteBaseCached`.
 *
 * As with pages, the `fallback: 'hide'` decision is derived by the caller
 * from `hasLocaleTranslation`, independent of which pass matched.
 */
async function findSecondaryLocaleRow(
  db: DbClient,
  route: { tableRouteBase: string; rowSlug: string },
  localeCode: string,
): Promise<PublishedDataRow | null> {
  const primaryRow = await getPublishedDataRowByRoute(db, route.tableRouteBase, route.rowSlug)
  if (primaryRow) {
    const override = explicitLocaleSlug(primaryRow.localizations, localeCode)
    if (override === null || override === route.rowSlug) return primaryRow
    // Renamed in this locale — the old primary slug is not an alias. Fall
    // through: another row's translated slug may legitimately be this slug.
  }

  const candidates = await listPublishedRowsByRouteBaseCached(db, route.tableRouteBase)
  return candidates.find(
    (row) => explicitLocaleSlug(row.localizations, localeCode) === route.rowSlug,
  ) ?? null
}

// ---------------------------------------------------------------------------
// Per-publish-version route-base row cache
// ---------------------------------------------------------------------------

/**
 * `listPublishedDataRowsByRouteBase` results, memoized per publish version.
 *
 * Without this, every secondary-locale row-route MISS (`/en/posts/<junk>` —
 * 404s are deliberately never stored in the Layer B cache) would re-run the
 * full route-base scan per request: an unbounded, bot-probeable cost. The
 * map value is the in-flight/settled promise, so concurrent misses for the
 * same base share one scan (single-flight per (version, routeBase)); a
 * publish bumps the version and the next read starts a fresh map.
 *
 * Only NON-EMPTY lists stay cached: route bases come from visitor URLs, so
 * caching empties would let garbage paths grow the map without bound. An
 * empty result re-queries next time, but that is a cheap indexed 0-row miss
 * — the expensive case (a base with many published rows) is exactly the one
 * that gets cached. Registered with the shared versioned-cache reset so
 * `resetPublishStateForTests()` / `renderCache.resetForTests()` clear it.
 */
let rowsByRouteBaseCache: { version: number; byBase: Map<string, Promise<PublishedDataRow[]>> } | null = null
registerVersionedCacheReset(() => { rowsByRouteBaseCache = null })

function listPublishedRowsByRouteBaseCached(db: DbClient, routeBase: string): Promise<PublishedDataRow[]> {
  const version = getPublishVersion()
  if (!rowsByRouteBaseCache || rowsByRouteBaseCache.version !== version) {
    rowsByRouteBaseCache = { version, byBase: new Map() }
  }
  const byBase = rowsByRouteBaseCache.byBase
  const cached = byBase.get(routeBase)
  if (cached) return cached
  const promise = listPublishedDataRowsByRouteBase(db, routeBase).then(
    (rows) => {
      if (rows.length === 0) byBase.delete(routeBase)
      return rows
    },
    (err: unknown) => {
      byBase.delete(routeBase)
      throw err
    },
  )
  byBase.set(routeBase, promise)
  return promise
}

/**
 * Default-locale lookup order for a public URL — byte-for-byte the
 * pre-localization behaviour, just parameterised on the already-resolved
 * `locale` and the locale-stripped `innerPath` (identical to `url.pathname`
 * for the default locale, which never carries a prefix):
 *
 *   1. Page snapshot at the full slug (`/about` → page row with slug
 *      `about`).
 *   2. Data row at `<route-base>/<row-slug>` (`/posts/hello` → row
 *      `hello` under postType `posts`).
 *   3. Redirect from a previous slug (the row was renamed; old URL →
 *      new path).
 *
 * Page lookup wins over row lookup when both shapes are possible — a
 * page with slug `posts/hello` shadows a row at the same URL. That
 * matches the pre-unification routing order (`tryServePublishedPage`
 * ran before `tryServeContentRoute` in the dispatcher).
 *
 * The row path also needs the site snapshot to find explicitly authored entry
 * templates; when there isn't one, we return `not-found` rather than inventing
 * a fallback document. `siteSnapshot` is passed in (already fetched by the
 * caller for locale resolution) rather than re-fetched here.
 */
async function resolveDefaultLocaleRoute(
  db: DbClient,
  siteSnapshot: PublishedPageSnapshot | null,
  innerPath: string,
  locale: ResolvedLocale,
  url: URL,
): Promise<PublicRouteResolution> {
  const pageSlug = publicSlugFromPath(innerPath)
  const pageSnapshot = await getPublishedPageBySlug(db, pageSlug)
  if (pageSnapshot) {
    const page = pageSnapshot.site.pages.find((p) => p.id === pageSnapshot.pageRowId)
    if (page && !isTemplatePage(page)) {
      return { kind: 'page', snapshot: pageSnapshot, locale }
    }
    // Template page (a layout/entry template): never directly routable — it
    // only ever wraps other content. Fall through to row/redirect/not-found.
  }

  // Data-row routes need at least `/table/slug` shape.
  const route = contentRouteFromPath(innerPath)
  if (!route) return { kind: 'not-found' }

  const row = await getPublishedDataRowByRoute(db, route.tableRouteBase, route.rowSlug)
  if (row) {
    // Row routes render through explicitly authored entry templates. A missing
    // site snapshot means there is no published template surface to consult, so
    // surface that as not-found rather than inventing a fallback document.
    if (!siteSnapshot) return { kind: 'not-found' }
    return { kind: 'row', snapshot: siteSnapshot, row, locale }
  }

  const redirect = await getDataRowRedirectByRoute(db, route.tableRouteBase, route.rowSlug)
  if (redirect) {
    return { kind: 'redirect', location: `${redirect.targetPath}${url.search}` }
  }

  return { kind: 'not-found' }
}

/**
 * Secondary-locale lookup order for a public URL, once `resolveRequestLocale`
 * has stripped the locale prefix down to `innerPath`. Mirrors
 * `resolveDefaultLocaleRoute`'s page-then-row order, but the slug match runs
 * against `localizedPageSlug` / `localizations` instead of the primary
 * `slug` column — see `findSecondaryLocalePage` / `findSecondaryLocaleRow`.
 *
 * The `fallback: 'hide'` policy applies to genuinely UNTRANSLATED content
 * only: a matched page/row with no `localizations[locale.code]` entry at all
 * (`hasLocaleTranslation`) 404s under 'hide' and renders primary content under
 * 'primary'. Any entry — slug override, content-only (tree/cells/SEO), or
 * both — counts as translated and always serves.
 *
 * Unlike the default-locale path, there is no redirect lookup here — a
 * renamed row's redirect record is keyed by primary slug only (Task 5 scope;
 * locale-aware redirects are not part of this phase).
 */
async function resolveSecondaryLocaleRoute(
  db: DbClient,
  siteSnapshot: PublishedPageSnapshot,
  innerPath: string,
  locale: ResolvedLocale,
): Promise<PublicRouteResolution> {
  const hidden = (localizations: RowLocalizations | undefined): boolean =>
    locale.fallback === 'hide' && !hasLocaleTranslation(localizations, locale.code)

  const innerSlug = publicSlugFromPath(innerPath)
  const page = findSecondaryLocalePage(siteSnapshot.site, innerSlug, locale.code)
  if (page && !hidden(page.localizations)) {
    const pageSnapshot = await getPublishedPageSnapshotById(db, page.id)
    if (pageSnapshot) return { kind: 'page', snapshot: pageSnapshot, locale }
  }

  const route = contentRouteFromPath(innerPath)
  if (!route) return { kind: 'not-found' }

  const row = await findSecondaryLocaleRow(db, route, locale.code)
  if (row && !hidden(row.localizations)) {
    return { kind: 'row', snapshot: siteSnapshot, row, locale }
  }

  return { kind: 'not-found' }
}

/**
 * Resolve a public URL to a page, a data row, a redirect, or not-found.
 *
 * Locale resolution does NOT happen here — the caller
 * (`renderPublicResolution`) resolves `{ locale, innerPath }` ONCE per request
 * (host + path aware) and threads both the already-loaded `siteSnapshot` and
 * the resolved locale in, so the whole request performs exactly one locale
 * resolution and one snapshot load. When no site has been published yet the
 * caller passes the single implicit default locale — identical to the
 * pre-localization router.
 *
 * The default locale's lookup (`resolveDefaultLocaleRoute`) is byte-for-byte
 * the original single-language logic. A secondary, published locale
 * (`resolveSecondaryLocaleRoute`) matches translated slugs instead, applying
 * each locale's `fallback: 'primary' | 'hide'` policy for untranslated
 * content. An unpublished locale's prefix never matches in
 * `resolveRequestLocale`, so it falls through to the default-locale lookup
 * on the still-prefixed path — which won't match any real slug, so it 404s.
 */
async function resolvePublicRoute(
  db: DbClient,
  url: URL,
  siteSnapshot: PublishedPageSnapshot | null,
  locale: ResolvedLocale,
  innerPath: string,
): Promise<PublicRouteResolution> {
  if (locale.isDefault) {
    return resolveDefaultLocaleRoute(db, siteSnapshot, innerPath, locale, url)
  }

  // A secondary locale only ever resolves when its `basePath`/`domain` matched
  // — which requires the locale list to have come from a real published site
  // snapshot (the implicit-default fallback list has exactly one, default,
  // entry). So `siteSnapshot` is always non-null here.
  if (!siteSnapshot) return { kind: 'not-found' }
  return resolveSecondaryLocaleRoute(db, siteSnapshot, innerPath, locale)
}

// ---------------------------------------------------------------------------
// Resolution → Response
// ---------------------------------------------------------------------------

/**
 * Materialise a public URL into the `Response` the visitor sees.
 *
 * Returns `null` for `not-found` so the router can fall through to its
 * next handler (e.g. the setup-wizard redirect).
 *
 * Layer A fast-path: when `uploadsDir` is provided AND the request URL's
 * canonical render query is empty, `readArtefact` is called first. On a hit
 * the pre-rendered HTML is returned immediately — no DB lookup, no render.
 * On a miss the resolution path below runs normally.
 *
 * Redirect and not-found resolutions are returned immediately without
 * consulting the cache — they are cheap to recompute and must not
 * poison the LRU.
 *
 * Layer B: the render + pipeline result for a 200 response is stored in
 * an in-memory LRU keyed by (urlPath, canonicalQuery). Entries become stale
 * when `bumpPublishVersion()` is called after any publish. Concurrent
 * requests for the same key share one in-flight factory (single-flight).
 *
 * A `row` resolution can still yield `null` here when the postType's
 * entry template selection misses (no matching template at all). That's
 * the same "render → 404" behaviour the pre-unification router had.
 */
export async function renderPublicResolution(
  db: DbClient,
  url: URL,
  uploadsDir?: string,
): Promise<Response | null> {
  // Canonicalise the query to the loop-pagination params the renderer actually
  // consumes. Junk params collapse to '' (so they never mint cache slots), and
  // real pagination keeps a bounded, canonical key (ISS-032).
  const canonicalQuery = canonicalRenderQuery(url.searchParams)

  // ── Fast-path locale resolution (DB-free) ────────────────────────────────
  // Settings come from a DB-FREE `peek` of the snapshot memo so the Layer A /
  // Layer B fast paths below stay zero-DB (the "serve entirely from disk"
  // guarantee). The memo is warm for essentially every request that matters:
  // the publish bake pre-warms it, and any prior request this version warms it.
  // `url.hostname` short-circuits to a domain locale; otherwise the path prefix
  // is stripped. `fastPath` (locale.basePath + innerPath) keys both the artefact
  // read and the cache lookup: for default/prefix requests it equals
  // `url.pathname`; a warm-memo domain-host request maps `/about` → `/fr/about`,
  // converging on the same per-locale slot as the prefix form and closing the
  // `example.fr/about` vs `example.com/about` LRU collision. A genuinely cold
  // memo (first request after a restart, nothing pre-warmed) has no settings, so
  // it resolves to the implicit default locale and `fastPath` collapses to
  // `url.pathname` — byte-identical pre-localization behaviour — while the
  // authoritative resolution below re-runs against the freshly loaded snapshot.
  const version = getPublishVersion()
  const peeked = peekLatestSnapshotForVersion(version)
  const fastLocales = siteLocales(peeked?.site.settings)
  const fast = resolveRequestLocale(url.pathname, fastLocales, url.hostname)
  const fastPath = `${fast.locale.basePath}${fast.innerPath}`

  // ── Canonical 301: main-host prefix path → the locale's own domain ───────
  // A domain locale reached at its PREFIX path on the canonical main host (the
  // host of `settings.siteUrl`) redirects to `<scheme>://<domain><innerPath>`
  // so the domain form is authoritative. Any other host (dev/unknown), or a
  // cold memo (no settings), returns null here and keeps serving the prefix
  // path. Never cached — cheap to recompute and it must not poison the LRU.
  const canonical = domainLocaleForPrefixRequest(
    url.pathname,
    fastLocales,
    url.hostname,
    peeked?.site.settings.siteUrl,
  )
  if (canonical) {
    // Non-null by construction: `domainLocaleForPrefixRequest` only fires when
    // it parsed the same siteUrl to a canonical host.
    const { scheme } = parseCanonicalSite(peeked?.site.settings.siteUrl)!
    const location = `${scheme}//${canonical.locale.domain!.trim().toLowerCase()}${canonical.innerPath}${url.search}`
    return new Response(null, { status: 301, headers: { location } })
  }

  // ── Layer A: disk artefact fast-path ─────────────────────────────────────
  // Only for requests whose canonical query is empty. Real loop pagination
  // (e.g. `?loop_x_page=2`) falls through to Layer B so it is never served the
  // canonical URL's baked HTML; junk query strings still hit the disk artefact.
  if (uploadsDir && canonicalQuery === '') {
    const html = await readArtefact(uploadsDir, fastPath)
    if (html !== null) {
      return new Response(html, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    }
  }

  // ── Layer B fast-path: serve a warm cached render before resolving ───────
  // Only 200 renders are ever stored, so a version-matched hit can be served
  // without touching the DB. Route retractions (unpublish, soft-delete, table
  // move) bump the publish version, which turns every cached entry into a
  // miss — a deleted route can never be served from a stale entry.
  const warm = peek({ urlPath: fastPath, queryString: canonicalQuery })
  if (warm) {
    return new Response(warm.body, { headers: warm.headers, status: warm.status })
  }

  // ── Authoritative resolution ─────────────────────────────────────────────
  // Load the snapshot for the resolver (a no-op memo read when `peek` was warm).
  // When the peek was warm the fast resolution is already authoritative and is
  // reused verbatim; when it was cold we re-run against the freshly loaded
  // snapshot so a prefix/domain locale still resolves correctly on the first
  // request. The cache STORE key derives from this authoritative locale, so it
  // never diverges from the resolved route — no cross-locale poisoning. Resolve
  // outside the cache factory so redirects and not-founds are never stored.
  const siteSnapshot = peeked ?? await getLatestSnapshotForVersion(db, version)
  const { locale, innerPath } = peeked
    ? fast
    : resolveRequestLocale(url.pathname, siteLocales(siteSnapshot?.site.settings), url.hostname)
  const cacheKey = { urlPath: `${locale.basePath}${innerPath}`, queryString: canonicalQuery }
  const resolution = await resolvePublicRoute(db, url, siteSnapshot, locale, innerPath)
  if (resolution.kind === 'not-found') return null
  if (resolution.kind === 'redirect') {
    return new Response(null, {
      status: 301,
      headers: { location: resolution.location },
    })
  }

  // ── Layer B: in-memory LRU cache for the expensive render path ───────────
  const cached = await getOrRender(
    cacheKey,
    async () => {
      const rendered = resolution.kind === 'page'
        ? await renderPublishedSnapshot(resolution.snapshot, { db, url, locale: resolution.locale })
        : await renderPublishedDataRowTemplate(resolution.snapshot, resolution.row, { db, url, locale: resolution.locale })
      if (!rendered) return null
      const html = await applyPublishedHtmlPipeline(rendered, db)
      return { body: html, headers: { 'content-type': 'text/html; charset=utf-8' }, status: 200 }
    },
  )
  if (!cached) return null
  return new Response(cached.body, { headers: cached.headers, status: cached.status })
}

// ---------------------------------------------------------------------------
// 404 page
// ---------------------------------------------------------------------------

/**
 * Materialise the site's 404 page for a GET that fell through every route.
 *
 * Serving order mirrors `renderPublicResolution`:
 *
 *   - Layer A: the locale-prefixed `<basePath>/404.html` artefact when the
 *     request resolves to a secondary locale (e.g. `/en/404`), falling back
 *     to the root `404.html` artefact baked by the full publish — disk reads
 *     only. Locale resolution here reads the site snapshot memo with `peek`
 *     (opportunistic, DB-free): in real traffic it's already warm because
 *     `resolvePublicRoute` (`renderPublicResolution`, called first by the
 *     dispatcher) unconditionally loads the same memo earlier in the same
 *     request. A cold memo (memo just reset, or this is the very first
 *     request after a restart) just skips the locale-prefixed attempt and
 *     serves the root artefact — Layer A never triggers a DB load of its
 *     own, which the "Layer A baked artefact" tests assert. This is the path
 *     bot probes and crawler noise hit.
 *   - Layer B fallback (no uploadsDir / bake failed): live render through the
 *     LRU under the reserved `/404` key, so a burst of misses renders once.
 *     The entry is stored as a 200 body (the cache only holds 200 renders);
 *     status 404 is stamped on the Response here. A direct GET of `/404`
 *     served through `renderPublicResolution` returns the same body with
 *     status 200 — identical to how static hosts treat `404.html`.
 *
 * Returns `null` when the published site has no notFound template (or nothing
 * is published at all) — the dispatcher then falls back to its bare JSON 404.
 *
 * The render is seeded with a synthetic `/404` URL (not the requested one) so
 * the cached body — like the baked artefact — is identical for every missed
 * path; request-dependent nodes are holes and hydrate per request anyway.
 *
 * Locale-prefixed 404 artefacts are baked starting in Task 7 — until then the
 * locale-prefixed read here always misses and falls through to the root
 * artefact / Layer B. Layer B itself DOES render locale-specific 404 content
 * (Task 6): once a snapshot is available (warm from Layer A's `peek`, or
 * loaded fresh for Layer B), the request path resolves a locale exactly like
 * `resolvePublicRoute` does, and the Layer B cache key is locale-prefixed
 * (`<basePath>/404`) so a secondary locale's rendered 404 can never be served
 * from — or evict — the default locale's cached entry.
 */
export async function renderNotFoundResponse(
  db: DbClient,
  url: URL,
  uploadsDir?: string,
): Promise<Response | null> {
  const htmlHeaders = { 'content-type': 'text/html; charset=utf-8' }

  // ── Layer A: baked 404 artefact ───────────────────────────────────────────
  // DB-free: `peek` never loads. See the docstring above for why this is warm
  // in practice. `warmSnapshot` carries forward into Layer B below so a warm
  // memo never triggers a second DB round-trip there.
  const warmSnapshot = uploadsDir ? peekLatestSnapshotForVersion(getPublishVersion()) : undefined
  if (uploadsDir && warmSnapshot) {
    const locales = siteLocales(warmSnapshot.site.settings)
    const { locale } = resolveRequestLocale(url.pathname, locales, url.hostname)
    if (!locale.isDefault) {
      const localizedHtml = await readArtefact(uploadsDir, `${locale.basePath}${NOT_FOUND_ARTEFACT_URL_PATH}`)
      if (localizedHtml !== null) {
        return new Response(localizedHtml, { status: 404, headers: htmlHeaders })
      }
    }
  }
  if (uploadsDir) {
    const html = await readArtefact(uploadsDir, NOT_FOUND_ARTEFACT_URL_PATH)
    if (html !== null) {
      return new Response(html, { status: 404, headers: htmlHeaders })
    }
  }

  // ── Layer B: live render through the LRU under a locale-prefixed /404 key ─
  // The snapshot must be resolved BEFORE the cache key/peek so the key is
  // always locale-correct — reuse the warm memo from Layer A when we have
  // one (keeping the common case DB-free up to this point); otherwise load
  // it fresh. Computing the key from a request-path-only guess (ignoring the
  // snapshot's locale settings) would risk stashing a secondary locale's
  // render under the default locale's key (or vice versa) on a cold memo.
  const snapshot = warmSnapshot ?? await getLatestSnapshotForVersion(db, getPublishVersion())
  if (!snapshot || !resolveNotFoundTemplate(snapshot.site)) return null

  const { locale } = resolveRequestLocale(url.pathname, siteLocales(snapshot.site.settings), url.hostname)
  const cacheKey = { urlPath: `${locale.basePath}${NOT_FOUND_ARTEFACT_URL_PATH}`, queryString: '' }
  const warm = peek(cacheKey)
  if (warm) {
    return new Response(warm.body, { headers: warm.headers, status: 404 })
  }

  const syntheticUrl = new URL(`${locale.basePath}${NOT_FOUND_ARTEFACT_URL_PATH}`, url.origin)
  const cached = await getOrRender(cacheKey, async () => {
    const rendered = await renderPublishedNotFound(snapshot, { db, url: syntheticUrl, locale })
    if (!rendered) return null
    const html = await applyPublishedHtmlPipeline(rendered, db)
    return { body: html, headers: htmlHeaders, status: 200 }
  })
  if (!cached) return null
  return new Response(cached.body, { headers: cached.headers, status: 404 })
}
